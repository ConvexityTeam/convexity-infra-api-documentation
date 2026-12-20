#!/usr/bin/env node
/**
 * Build openapi.json from the Postman collection in docs/.
 *
 * The Postman collection is the source of truth for paths, methods, request
 * bodies, and example responses. This script normalizes Postman variables and
 * literal ids into OpenAPI path templates, merges duplicate operations, and
 * enriches each operation with curated schema/param/description metadata defined
 * in OVERRIDES below. Re-run after the collection changes:  npm run build:openapi
 */
const fs = require('fs');
const path = require('path');

const COLLECTION = path.join(__dirname, '..', 'docs', 'cNGN Infra.postman_collection.json');
const OUT = path.join(__dirname, '..', 'openapi.json');

// Paths carry the /v1 version prefix, so each server is a bare host.
// The playground runs in the browser, so it can only call a server the browser can
// reach: localhost only works when the docs are run locally against a local API, while
// the hosted "Try it" needs a public URL. Listing several renders a server dropdown —
// the first is the default. Swap the public entry for your staging/tunnel URL as needed.
const SERVERS = [
  { url: 'https://api.convexity.tools', description: 'Production' },
];

// Inbound provider callbacks — these are delivered TO your backend by KoraPay and the
// chain indexer, not called by API consumers. They are intentionally left out of the
// public endpoint reference (webhook concepts live in the guides).
const SKIP = new Set([
  'POST /v1/payments/subscribe/webhook/kora',
  'POST /v1/payments/subscribe/webhook/transfer',
  'GET /v1/indexer/logs',
  'GET /v1/indexer/logs/{id}',
  'POST /v1/indexer/logs/resend',
  // Live routes left out of the public reference on purpose.
  'GET /v1/wallet/hd/count',
  'GET /v1/wallet/hd/enabled',
  'POST /v1/wallet/hd/deactivate/{walletId}',
]);

// Testing against an ngrok free tunnel: flip this to true to inject a
// `ngrok-skip-browser-warning` header into every operation so the "Try it" console
// receives JSON instead of ngrok's browser interstitial. Set back to false and rebuild
// before publishing — this header must not ship in the production spec.
const NGROK_TESTING = false;
const NGROK_HEADER = {
  name: 'ngrok-skip-browser-warning',
  in: 'header',
  required: true,
  schema: { type: 'string', default: 'true' },
  example: 'true',
  description:
    "Bypasses the ngrok free-tier browser interstitial so the tunnel returns JSON. **Testing only** — set `NGROK_TESTING = false` in `scripts/build-openapi.cjs` and rebuild before publishing.",
};

const CODE_TEXT = {
  200: 'OK', 201: 'Created', 202: 'Accepted',
  400: 'Bad request', 401: 'Unauthorized', 402: 'Payment required',
  403: 'Forbidden', 404: 'Not found', 422: 'Unprocessable entity',
  429: 'Too many requests', 503: 'Service unavailable',
};

const CHAIN_TYPE = { type: 'string', enum: ['EVM', 'SOLANA', 'XLM', 'XBN'], description: '`XLM` is Stellar, and `XBN` is Bantu.' };
const NETWORKS = ['ATC', 'BSC', 'ETH', 'BASE', 'POL', 'SOL', 'LISK'];

// Required on value-moving wallet operations (transfer, sign) to make retries safe.
const IDEMPOTENCY_KEY = {
  name: 'Idempotency-Key',
  in: 'header',
  required: true,
  schema: { type: 'string' },
  example: '0c1d2e3f-4a5b-6c7d-8e9f-001122334455',
  description:
    'Unique client-generated key (use a UUID) that makes this request safe to retry. A retry sent with the same key returns the original result instead of submitting again. See [Idempotency](/getting-started/conventions#idempotency).',
};

// ---------------------------------------------------------------------------
// Curated metadata, keyed by "METHOD <normalized-path>".
// ---------------------------------------------------------------------------
const OVERRIDES = {
  'POST /v1/oauth/token': {
    tag: 'Auth-Edge',
    operationId: 'generateToken',
    summary: 'Generate token',
    description: 'Exchange a project API key for a short-lived OAuth 2.0 bearer token using the `client_credentials` grant. No `Authorization` header is required; supply the API key as `client_secret` in the request body.',
    security: [{}],
    requestBody: {
      schema: {
        type: 'object',
        required: ['grant_type', 'client_secret'],
        properties: {
          grant_type: { type: 'string', enum: ['client_credentials'], description: 'Must be `client_credentials`.' },
          client_secret: { type: 'string', description: 'Project API key.' },
          scope: { type: 'string', description: 'Space-separated scopes (max 500 chars). Omit for full access.' },
        },
      },
    },
    addResponses: {
      400: { example: { error: 'invalid_request', error_description: 'grant_type must be client_credentials' } },
      401: { example: { error: 'invalid_client', error_description: 'Missing API key. Supply client_secret in the body.' } },
      403: { example: { error: 'unauthorized_client', error_description: 'This key is not permitted to request the token.' } },
      503: { example: { error: 'temporarily_unavailable', error_description: 'The signing service is temporarily unavailable.' } },
    },
  },

  'POST /v1/projects/api-keys/regenerate': {
    tag: 'Projects',
    operationId: 'regenerateApiKeys',
    summary: 'Regenerate API keys',
    description: 'Replaces the calling project\'s secret API key (`sk_...`) and emails the new one to the business\'s registered address. The key is **never** returned in the response. The old key stops working within 30 seconds: see [Regenerating API keys](/api-reference/projects/overview#regenerating-api-keys).',
  },
  'GET /v1/projects/ip-whitelist': {
    tag: 'Projects',
    operationId: 'listIpWhitelist',
    summary: 'List IP whitelist',
    description: 'Returns the IP addresses allowed to exchange the project\'s API key for a token.',
  },
  'POST /v1/projects/ip-whitelist': {
    tag: 'Projects',
    operationId: 'addIpToWhitelist',
    summary: 'Add IP to whitelist',
    description: 'Adds an IP address to the project\'s whitelist. Once the whitelist has an entry, token requests from any other address are rejected with `403`.',
    requestBody: {
      schema: {
        type: 'object',
        required: ['ipAddress'],
        properties: {
          ipAddress: { type: 'string', description: 'A valid IPv4 or IPv6 address to allow.' },
          label: { type: 'string', description: 'Optional human-readable label (e.g. `Production server`).' },
        },
      },
    },
  },
  'DELETE /v1/projects/ip-whitelist/{id}': {
    tag: 'Projects',
    operationId: 'removeIpFromWhitelist',
    summary: 'Remove IP from whitelist',
    description: 'Removes an IP address from the project\'s whitelist by its entry id. Returns `404` if the entry does not exist.',
    params: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Whitelist entry id.' }],
  },

  'GET /v1/payments': {
    tag: 'Payments',
    operationId: 'listPayments',
    summary: 'List project payments',
    description: 'Returns a paginated list of payments for the calling project, newest first.',
    params: [
      { name: 'page', in: 'query', schema: { type: 'integer', default: 1 }, description: 'Page number.' },
      { name: 'pageSize', in: 'query', schema: { type: 'integer', default: 20 }, description: 'Items per page (max 100).' },
      { name: 'purpose', in: 'query', schema: { type: 'string', enum: ['SUBSCRIPTION', 'WALLET_TOPUP'] }, description: 'Filter by payment purpose.' },
      { name: 'status', in: 'query', schema: { type: 'string', enum: ['PENDING', 'SUCCESS', 'FAILED', 'REFUNDED'] }, description: 'Filter by payment status.' },
      { name: 'subscriptionId', in: 'query', schema: { type: 'string' }, description: 'Filter by subscription id.' },
    ],
  },
  'GET /v1/payments/subscription/{subscriptionId}': {
    tag: 'Payments',
    operationId: 'listSubscriptionPayments',
    summary: 'Get subscription payments',
    description: 'Returns all payments tied to a single subscription (not paginated), newest first.',
    params: [
      { name: 'subscriptionId', in: 'path', required: true, schema: { type: 'string' }, description: 'The subscription id to fetch payments for.' },
    ],
  },
  'POST /v1/payments/subscribe': {
    tag: 'Payments',
    operationId: 'createDepositAccount',
    summary: 'Create deposit account',
    description:
      'Creates a one-time deposit account that funds a wallet top-up or a subscription, depending on `purpose`.\n\nYou get one account per active settlement rail, so the response may hold both a `FIAT` bank account and a `STABLECOIN` deposit wallet. Pass `providerType` to request a single rail. A free ($0) plan activates immediately and returns an empty `data` array.\n\n`data` is **always an array**. Branch on each account\'s `kind`: a `FIAT` account has bank fields only, and a `STABLECOIN` account has on-chain fields only.\n\nAmounts are priced at the returned `fxRate`, which is locked until `expiryAt`. If the project already has an active paid plan for the same product, the request is treated as an upgrade and prorated.\n\nSee [Fund and subscribe](/guides/fund-and-subscribe) for the full flow, including how to display each rail to a payer.',
    params: [
      { name: 'providerType', in: 'query', schema: { type: 'string', enum: ['FIAT', 'STABLECOIN'] }, description: 'Restrict settlement to one rail. Omit to mint an account for every active provider.' },
    ],
    requestBody: {
      schema: {
        type: 'object',
        required: ['purpose'],
        properties: {
          purpose: { type: 'string', enum: ['WALLET_TOPUP', 'SUBSCRIPTION'], description: 'Settlement target for the funded account.' },
          amount: { type: 'number', description: 'Wallet top-up: positive amount in USD major units (e.g. `15` = $15). The account is bound to this exact amount.' },
          planId: { type: 'integer', description: 'Subscription: positive plan id to subscribe to. Renewals and upgrades are resolved server-side from this; no subscription id is sent.' },
          billingCycle: { type: 'string', enum: ['MONTHLY', 'YEARLY'], description: 'Subscription: **required**. Sizes the paid period.' },
          description: { type: 'string', description: 'Free-text note (max 500 chars).' },
        },
      },
    },
    setResponses: {
      200: {
        description: 'OK: one account per active provider (empty for a free plan).',
        schema: {
          type: 'object',
          properties: {
            status: { type: 'boolean' },
            message: { type: 'string' },
            data: {
              type: 'array',
              description: 'One account per active provider. Empty (`[]`) for a free ($0) plan.',
              items: {
                oneOf: [
                  {
                    type: 'object',
                    title: 'FiatAccount',
                    description: 'Bank-transfer deposit account. Carries bank keys only.',
                    required: ['kind', 'accountNumber', 'accountName', 'bankName', 'bankCode'],
                    properties: {
                      kind: { type: 'string', enum: ['FIAT'], description: 'Rail discriminant.' },
                      accountNumber: { type: 'string', description: 'Virtual bank account number to pay into.' },
                      accountName: { type: 'string', description: 'Account holder name.' },
                      bankName: { type: 'string', description: 'Bank the account is held with.' },
                      bankCode: { type: 'string', description: 'Bank code.' },
                      reference: { type: 'string', description: 'Reference tying the funding to this account.' },
                      amountExpected: { type: 'number', description: 'Amount to pay, in NGN.' },
                      fxRate: { type: 'number', description: 'NGN/USD rate (USD per 1 NGN) the quote was priced at, locked until `expiryAt`; settlement uses this rate.' },
                      expiryAt: { type: 'string', format: 'date-time', description: 'ISO 8601 expiry. Pay before this time (~1h).' },
                    },
                  },
                  {
                    type: 'object',
                    title: 'StablecoinAccount',
                    description: 'On-chain deposit wallet. Carries on-chain keys only.',
                    required: ['kind', 'walletAddress'],
                    properties: {
                      kind: { type: 'string', enum: ['STABLECOIN'], description: 'Rail discriminant.' },
                      walletAddress: { type: 'string', description: 'Temporary on-chain deposit address to send tokens to.' },
                      token: { type: 'string', description: 'Token symbol (e.g. `USDC`, `cNGN`).' },
                      pegCurrency: { type: 'string', enum: ['USD', 'NGN'], description: 'Fiat currency the token is pegged to: `USD` (USDC) or `NGN` (cNGN, 1:1 naira).' },
                      contractAddress: { type: 'string', description: 'Token contract address.' },
                      network: { type: 'string', description: 'Chain family (e.g. `EVM`).' },
                      blockchainNetwork: { type: 'string', description: 'Human-readable network name (e.g. `Base`).' },
                      chainId: { type: 'integer', description: 'EVM chain id (e.g. `8453`).' },
                      reference: { type: 'string', description: 'Reference tying the funding to this wallet.' },
                      amountExpected: { type: 'number', description: 'Amount to send, in token major units (e.g. `15` = 15 USDC). Denominated in the token\'s peg currency.' },
                      amountExpectedNgn: { type: 'number', description: 'Naira value to display to the payer. Present only for naira-pegged tokens (cNGN), where it equals `amountExpected`.' },
                      fxRate: { type: 'number', description: 'NGN/USD rate (USD per 1 NGN) the quote was priced at, locked until `expiryAt`; settlement uses this rate.' },
                      expiryAt: { type: 'string', format: 'date-time', description: 'ISO 8601 expiry. Send before this time (~30m).' },
                    },
                  },
                ],
                discriminator: { propertyName: 'kind' },
              },
            },
          },
        },
        examples: {
          fiat: {
            summary: 'FIAT: bank transfer',
            value: { status: true, message: 'Virtual account created successfully', data: [{ kind: 'FIAT', accountNumber: '0123456789', accountName: 'Acme Ltd / Konga', bankName: 'Providus Bank', bankCode: '001', reference: 'ref-1', amountExpected: 7500, fxRate: 0.000665, expiryAt: '2026-07-03T12:00:00.000Z' }] },
          },
          stablecoin: {
            summary: 'STABLECOIN: USD-pegged (USDC)',
            value: { status: true, message: 'Deposit wallet created successfully', data: [{ kind: 'STABLECOIN', walletAddress: '0x9aE4f2b1c3D5e6F7089a1B2c3D4e5F60718293aA', token: 'USDC', pegCurrency: 'USD', contractAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', network: 'EVM', blockchainNetwork: 'Base', chainId: 8453, reference: 'ref-2', amountExpected: 15, fxRate: 0.000665, expiryAt: '2026-07-03T11:30:00.000Z' }] },
          },
          stablecoinCngn: {
            summary: 'STABLECOIN: naira-pegged (cNGN)',
            value: { status: true, message: 'Deposit wallet created successfully', data: [{ kind: 'STABLECOIN', walletAddress: '0xEf6943Cc49A77EE4008e4228A96ca64d9D04a01D', token: 'cNGN', pegCurrency: 'NGN', contractAddress: '0xe2387F04d3858e7Cb64Ef5Ed6617f9B2fcEEAfa2', network: 'EVM', blockchainNetwork: 'Base', chainId: 8453, reference: 'ref-3', amountExpected: 22556.39, amountExpectedNgn: 22556.39, fxRate: 0.000665, expiryAt: '2026-07-03T11:30:00.000Z' }] },
          },
          freePlan: {
            summary: 'Free plan: activated, no account',
            value: { status: true, message: 'Subscription created successfully', data: [] },
          },
        },
      },
    },
  },

  'GET /v1/products': {
    tag: 'Products',
    operationId: 'listProducts',
    summary: 'List products',
    description: 'Returns a paginated list of active products.',
    params: [
      { name: 'page', in: 'query', schema: { type: 'integer', default: 1 }, description: '1-based page number.' },
      { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 }, description: 'Page size (max 200).' },
    ],
  },
  'GET /v1/products/{productId}': {
    tag: 'Products',
    operationId: 'getProduct',
    summary: 'Get product by id',
    description: 'Returns a single product by its numeric id.',
    params: [
      { name: 'productId', in: 'path', required: true, schema: { type: 'integer' }, description: 'Positive product id.' },
    ],
  },

  'GET /v1/subscriptions/plans': {
    tag: 'Subscriptions',
    operationId: 'listPlans',
    summary: 'List plans',
    description: 'Returns all active plans, including their quotas and credit rates.',
  },
  'GET /v1/subscriptions/plans/product/{productId}': {
    tag: 'Subscriptions',
    operationId: 'listPlansByProduct',
    summary: 'List plans by product',
    description: 'Returns the active plans for a single product. Public: no authentication required.',
    security: [{}],
    params: [
      { name: 'productId', in: 'path', required: true, schema: { type: 'integer' }, description: 'Positive product id to list plans for.' },
    ],
  },
  'GET /v1/subscriptions': {
    tag: 'Subscriptions',
    operationId: 'listSubscriptions',
    summary: 'List my subscriptions',
    description: "Returns a paginated list of the calling project's subscriptions. Requires a token carrying project + business context.",
    params: [
      { name: 'page', in: 'query', schema: { type: 'integer', default: 1 }, description: '1-based page number.' },
      { name: 'pageSize', in: 'query', schema: { type: 'integer', default: 20 }, description: 'Items per page (max 100).' },
    ],
  },
  'GET /v1/subscriptions/{id}': {
    tag: 'Subscriptions',
    operationId: 'getSubscription',
    summary: 'Get my subscription',
    description: 'Returns a single subscription owned by the calling project. Returns `404` if it does not exist or is not owned by your project.',
    params: [
      { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Subscription id.' },
    ],
  },

  'POST /v1/wallet/hd/generate': {
    tag: 'Wallet',
    operationId: 'generateWallets',
    summary: 'Generate wallets',
    description: 'Derives one new address on the business HD tree. The key is generated inside the HSM and never leaves it unencrypted; the response contains the address only (see [Key custody](/api-reference/wallet/overview#key-custody)). Requires the `wallet.hd.generate` capability and an `Idempotency-Key` header. See [Idempotency](/getting-started/conventions#idempotency).',
    params: [IDEMPOTENCY_KEY],
    requestBody: {
      schema: {
        type: 'object',
        required: ['chainType'],
        properties: {
          chainType: CHAIN_TYPE,
          purpose: { type: 'string', enum: ['deposit', 'withdrawal', 'custody', 'general'], default: 'general', description: 'Logical tag for the address.' },
        },
      },
    },
  },
  'GET /v1/wallet/hd': {
    tag: 'Wallet',
    operationId: 'listWallets',
    summary: 'List wallets',
    description: 'Lists derived wallets for the business, with optional filters. Requires `wallet.hd.generate`.',
    params: [
      { name: 'chainType', in: 'query', schema: CHAIN_TYPE, description: 'Filter by chain.' },
      { name: 'isActive', in: 'query', schema: { type: 'boolean' }, description: 'Filter by active state.' },
      { name: 'limit', in: 'query', schema: { type: 'integer', default: 50 }, description: 'Page size.' },
      { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 }, description: 'Offset for pagination.' },
    ],
  },
  'GET /v1/wallet/hd/address/{address}': {
    tag: 'Wallet',
    operationId: 'getWalletByAddress',
    summary: 'Get wallet by address',
    description: 'Fetches a single wallet by its on-chain address. Requires `wallet.hd.generate`.',
    params: [
      { name: 'address', in: 'path', required: true, schema: { type: 'string' }, description: 'On-chain address.' },
      { name: 'chainType', in: 'query', schema: CHAIN_TYPE, description: 'Disambiguate the chain.' },
    ],
  },
  'GET /v1/wallet/hd/address-index/{addressIndex}': {
    tag: 'Wallet',
    operationId: 'getWalletByAddressIndex',
    summary: 'Get wallet by address index',
    description: 'Fetches a wallet by its HD `addressIndex`. Requires `wallet.hd.generate`.',
    params: [
      { name: 'addressIndex', in: 'path', required: true, schema: { type: 'integer' }, description: 'Non-negative address index.' },
      { name: 'chainType', in: 'query', schema: CHAIN_TYPE, description: 'Chain to resolve the index on.' },
    ],
  },
  'POST /v1/wallet/hd/sign': {
    tag: 'Wallet',
    operationId: 'signTransaction',
    summary: 'Sign and broadcast transaction',
    description: 'Signs a transaction with one of your business wallets and **broadcasts it on-chain**. On EVM, describe the call (`to`, `data`). On Solana, Stellar, and Bantu, send a base64 transaction.\n\nOn EVM and Solana, a platform paymaster pays the gas, so the wallet needs no native coin. On Stellar and Bantu, the signing wallet pays the fee in XLM or XBN.\n\nSee the payloads for [EVM](/guides/wallet/evm#call-a-contract), [Solana](/guides/wallet/solana#sign-and-broadcast-your-own-transaction), and [Stellar and Bantu](/guides/wallet/stellar#sign-and-broadcast-your-own-transaction).\n\n**Asynchronous by default**: the API answers `202` with a `PENDING` transaction. To get the outcome, poll [Get transaction by id](/api-reference/wallet/get-transaction-by-id) or pass a `webhookUrl`. See [Transfer lifecycle](/api-reference/wallet/overview#transfer-lifecycle-and-outcome-delivery). Pass `waitForCompletion: true` to hold the request open and get `200` with the broadcast result instead.\n\nRequires the `wallet.transaction.total` capability and an [`Idempotency-Key`](/getting-started/conventions#idempotency) header.\n\nOn mainnet, it counts toward your plan\'s [monthly transaction limit](/api-reference/wallet/overview#plan-limits). Past the limit, it returns `429`.',
    params: [IDEMPOTENCY_KEY],
    requestBody: {
      schema: {
        type: 'object',
        required: ['chainType', 'addressIndex', 'transaction'],
        properties: {
          chainType: CHAIN_TYPE,
          addressIndex: { type: 'integer', description: 'HD index of the signing wallet.' },
          chainId: { type: 'integer', description: 'Target chain id (e.g. `8453`). Required for EVM.' },
          network: { type: 'string', enum: ['MAINNET', 'TESTNET'], default: 'MAINNET', description: 'Solana, Stellar, and Bantu only. On Solana, `TESTNET` is devnet. EVM uses `chainId` instead.' },
          transaction: {
            description: 'EVM: an object describing the call. Solana: a base64-encoded serialized transaction. Stellar and Bantu: a base64 transaction envelope (XDR).',
            oneOf: [
              {
                type: 'object',
                title: 'EVM',
                required: ['to', 'data'],
                properties: {
                  to: { type: 'string', description: 'Contract address.' },
                  data: { type: 'string', description: 'Calldata (hex).' },
                  value: { type: 'string', description: 'Must be `"0"`. To send native coins, use [Initiate transfer](/api-reference/wallet/initiate-transfer).' },
                  gasLimit: { type: 'string', description: 'Optional gas limit for the call.' },
                },
              },
              { type: 'string', title: 'Solana, Stellar, or Bantu', description: 'Solana: a base64-encoded legacy transaction. Stellar and Bantu: a base64 transaction envelope (XDR) whose source is the signing wallet.' },
            ],
          },
          waitForCompletion: { type: 'boolean', description: 'Optional. `true` holds the request open for the relay outcome (`200` with `txHash`) instead of `202` + poll. Defaults to `false`.' },
          webhookUrl: { type: 'string', format: 'uri', maxLength: 2048, description: 'Optional. POST the final transaction here once execution settles (`wallet.sign.completed` / `wallet.sign.failed`). HTTPS only in production; private/internal hosts rejected. Delivery is signed and retried. See [Outcome webhook](/api-reference/wallet/overview#outcome-webhook).' },
          webhookSecret: { type: 'string', minLength: 16, maxLength: 256, description: 'Optional (requires `webhookUrl`). Your own HMAC key for the webhook signature: verify deliveries with the value you sent. Held in memory only; never persisted or logged.' },
        },
      },
      examples: {
        asyncWithWebhook: {
          summary: 'Asynchronous with webhook',
          value: { chainType: 'EVM', chainId: 8453, addressIndex: 12, transaction: { to: '0x2222222222222222222222222222222222222222', value: '0', data: '0xa9059cbb…' }, webhookUrl: 'https://example.com/hooks/wallet', webhookSecret: 'a-secret-you-generate-and-keep' },
        },
        waitForCompletion: {
          summary: 'Synchronous (wait for completion)',
          value: { chainType: 'EVM', chainId: 8453, addressIndex: 12, transaction: { to: '0x2222222222222222222222222222222222222222', value: '0', data: '0xa9059cbb…' }, waitForCompletion: true },
        },
        solana: {
          summary: 'Solana transaction',
          value: { chainType: 'SOLANA', network: 'TESTNET', addressIndex: 1, transaction: '<base64 transaction>' },
        },
        stellar: {
          summary: 'Stellar transaction (the signing wallet pays the fee)',
          value: { chainType: 'XLM', network: 'TESTNET', addressIndex: 1, transaction: '<base64 transaction envelope>' },
        },
      },
    },
    setResponses: {
      200: {
        description: 'OK: returned only with `waitForCompletion: true`, once the transaction has settled.',
        example: {
          status: true,
          message: 'Transaction signed successfully',
          data: {
            signedTransaction: {
              txHash: '0x5c504ed432cb51138bcf09aa5e8a410dd4a1e204ef84bfed1be16dfba1b22060',
              gasUsed: '92410',
              feeWei: '924100000000',
              from: '0x71C7656EC7ab88b098defB751B7401B5f6d8976F',
              relayer: '0x4444444444444444444444444444444444444444',
            },
          },
        },
      },
      202: {
        description: 'Accepted (default): the transaction is recorded and is being broadcast. Poll `GET /v1/wallet/transaction/{transactionId}` until `status` is `COMPLETED` or `FAILED`, or receive the outcome at `webhookUrl`.',
        example: {
          status: true,
          message: 'Sign accepted',
          data: {
            id: '9a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9',
            type: 'CONTRACT_CALL',
            chainType: 'EVM',
            network: 'MAINNET',
            chainId: 8453,
            signerType: 'BUSINESS_HD',
            fromAddress: '0x71C7656EC7ab88b098defB751B7401B5f6d8976F',
            addressIndex: 12,
            toAddress: '0x2222222222222222222222222222222222222222',
            amount: null,
            tokenAddress: null,
            data: '0xa9059cbb…',
            value: '0',
            txHash: null,
            status: 'PENDING',
            gasUsed: null,
            feeWei: null,
            explorerUrl: 'https://basescan.org',
            explorerTxUrl: null,
            createdAt: '2026-07-12T10:00:00.000Z',
            updatedAt: '2026-07-12T10:00:00.000Z',
          },
        },
      },
    },
  },
  'POST /v1/wallet/transaction': {
    tag: 'Wallet',
    operationId: 'initiateTransfer',
    summary: 'Initiate transfer',
    description: 'Sends a token or native transfer from one of your business wallets.\n\n**Asynchronous by default**: the API answers `202` with a `PENDING` transaction. To get the outcome, poll [Get transaction by id](/api-reference/wallet/get-transaction-by-id) or pass a `webhookUrl`. See [Transfer lifecycle](/api-reference/wallet/overview#transfer-lifecycle-and-outcome-delivery). Pass `waitForCompletion: true` to hold the request open (typically 3 to 30 seconds) and get `201` (completed) or `422` (failed) instead.\n\nGas is free on testnet and charged to your USD balance on mainnet. The sending wallet pays its own fee instead for native coins (ETH, BNB, SOL) and for everything on Stellar and Bantu. See the payloads for [EVM](/guides/wallet/evm), [Solana](/guides/wallet/solana), and [Stellar and Bantu](/guides/wallet/stellar). Requires the `wallet.transaction.total` capability and an [`Idempotency-Key`](/getting-started/conventions#idempotency) header.\n\nOn mainnet, it counts toward your plan\'s [monthly transaction limit](/api-reference/wallet/overview#plan-limits). Past the limit, it returns `429`.',
    params: [IDEMPOTENCY_KEY],
    requestBody: {
      schema: {
        type: 'object',
        required: ['fromAddress', 'toAddress', 'amount', 'chainType'],
        properties: {
          fromAddress: { type: ['string', 'integer'], description: 'Sending wallet: either a full address (e.g. `0x71C7…976F`) or its HD `addressIndex` (e.g. `12`).' },
          toAddress: { type: 'string', description: 'Recipient address.' },
          amount: { type: 'string', description: "Amount in the token's major unit, as a decimal string (e.g. `\"150.00\"` for 150 USDC)." },
          chainType: CHAIN_TYPE,
          chainId: { type: 'integer', description: 'Target chain id. Use `84532` for Base Sepolia. Required for EVM.' },
          network: { type: 'string', enum: ['MAINNET', 'TESTNET'], default: 'MAINNET', description: 'Solana, Stellar, and Bantu only. On Solana, `TESTNET` is devnet. EVM uses `chainId` instead.' },
          tokenAddress: { type: 'string', description: 'ERC-20 token contract, Solana mint, or `CODE:ISSUER` on Stellar and Bantu. **If you omit it, the native coin is sent** (ETH, BNB, SOL, XLM, XBN).' },
          memo: { type: 'string', description: 'Optional. Stellar and Bantu only. Exchanges often need it to credit the right customer. Up to 28 bytes of text, or a whole number when `memoType` is `id`.' },
          memoType: { type: 'string', enum: ['text', 'id'], default: 'text', description: 'Optional (requires `memo`). Use the type the recipient asks for.' },
          cNGN: { type: 'boolean', description: 'Optional. Marks the token as cNGN. Requires `tokenAddress`. Defaults to `false`.' },
          waitForCompletion: { type: 'boolean', description: 'Optional. `true` holds the request open for the final outcome (`201`/`422`) instead of `202` + poll. Defaults to `false`.' },
          webhookUrl: { type: 'string', format: 'uri', maxLength: 2048, description: 'Optional. POST the final transaction here once execution settles (`wallet.transfer.completed` / `wallet.transfer.failed`). HTTPS only in production; private/internal hosts rejected. Delivery is signed and retried. See [Outcome webhook](/api-reference/wallet/overview#outcome-webhook).' },
          webhookSecret: { type: 'string', minLength: 16, maxLength: 256, description: 'Optional (requires `webhookUrl`). Your own HMAC key for the webhook signature: verify deliveries with the value you sent. Held in memory only; never persisted or logged.' },
        },
      },
      examples: {
        byAddressIndex: {
          summary: 'From HD address index, with webhook',
          value: { fromAddress: 12, toAddress: '0x2222222222222222222222222222222222222222', amount: '150.00', chainType: 'EVM', chainId: 8453, tokenAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', webhookUrl: 'https://example.com/hooks/wallet', webhookSecret: 'a-secret-you-generate-and-keep' },
        },
        byAddress: {
          summary: 'From full wallet address',
          value: { fromAddress: '0x71C7656EC7ab88b098defB751B7401B5f6d8976F', toAddress: '0x2222222222222222222222222222222222222222', amount: '150.00', chainType: 'EVM', chainId: 8453, tokenAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
        },
        waitForCompletion: {
          summary: 'Synchronous (wait for completion)',
          value: { fromAddress: 12, toAddress: '0x2222222222222222222222222222222222222222', amount: '150.00', chainType: 'EVM', chainId: 8453, tokenAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', waitForCompletion: true },
        },
        nativeCoin: {
          summary: 'EVM native coin (the sender pays gas)',
          value: { fromAddress: 12, toAddress: '0x2222222222222222222222222222222222222222', amount: '0.05', chainType: 'EVM', chainId: 8453 },
        },
        solanaToken: {
          summary: 'Solana token',
          value: { fromAddress: 1, toAddress: 'AynDabXXzcjU9h3shGkXqKfYnwCgn8jY9vdeYcpJARiP', amount: '10', chainType: 'SOLANA', network: 'TESTNET', tokenAddress: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU' },
        },
        solanaSol: {
          summary: 'SOL (the sender pays the fee)',
          value: { fromAddress: 1, toAddress: 'AynDabXXzcjU9h3shGkXqKfYnwCgn8jY9vdeYcpJARiP', amount: '0.01', chainType: 'SOLANA', network: 'TESTNET' },
        },
        stellarToken: {
          summary: 'Stellar token (the sender pays the fee)',
          value: { fromAddress: 1, toAddress: 'GAHMWPA2NBLMK6KJOGBYNU3ISEJNWDKQMILRZO2EJBPWGIKXLQT7S3SZ', amount: '10', chainType: 'XLM', network: 'TESTNET', tokenAddress: 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5' },
        },
        bantuMemo: {
          summary: 'XBN with a memo',
          value: { fromAddress: 1, toAddress: 'GAHMWPA2NBLMK6KJOGBYNU3ISEJNWDKQMILRZO2EJBPWGIKXLQT7S3SZ', amount: '25.5', chainType: 'XBN', network: 'MAINNET', memo: '1048576', memoType: 'id' },
        },
      },
    },
    setResponses: {
      202: {
        description: 'Accepted (default): the transfer is recorded and executing. Poll `GET /v1/wallet/transaction/{transactionId}` until `status` is `COMPLETED` or `FAILED`, or receive the outcome at `webhookUrl`.',
        example: {
          status: true,
          message: 'Transfer accepted',
          data: {
            id: '9a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9',
            type: 'TRANSFER',
            chainType: 'EVM',
            network: 'MAINNET',
            chainId: 8453,
            signerType: 'BUSINESS_HD',
            fromAddress: '0x71C7656EC7ab88b098defB751B7401B5f6d8976F',
            addressIndex: 12,
            toAddress: '0x2222222222222222222222222222222222222222',
            amount: '150.00',
            tokenAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            data: null,
            value: null,
            txHash: null,
            status: 'PENDING',
            gasUsed: null,
            feeWei: null,
            explorerUrl: 'https://basescan.org',
            explorerTxUrl: null,
            createdAt: '2026-07-10T19:00:00.000Z',
            updatedAt: '2026-07-10T19:00:00.000Z',
          },
        },
      },
    },
  },
  'GET /v1/wallet/transaction/history': {
    tag: 'Wallet',
    operationId: 'getTransactionHistory',
    summary: 'Get transaction history',
    description: "Returns a paginated history of the business's transactions. Requires `wallet.hd.generate`.",
    params: [
      { name: 'chainType', in: 'query', schema: CHAIN_TYPE, description: 'Filter by chain.' },
      { name: 'status', in: 'query', schema: { type: 'string' }, description: 'Filter by status (e.g. `COMPLETED`).' },
      { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 }, description: 'Page size.' },
      { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 }, description: 'Offset for pagination.' },
    ],
  },
  'GET /v1/wallet/transaction/{id}': {
    tag: 'Wallet',
    operationId: 'getTransaction',
    summary: 'Get transaction by id',
    description: 'Fetches a single transaction record. This is the **authoritative** view of a transfer\'s outcome: poll it after an async `202` (e.g. every 2–3s) until `status` is `COMPLETED` or `FAILED`, and use it to confirm any [outcome webhook](/api-reference/wallet/overview#outcome-webhook) you receive. Requires `wallet.hd.generate`.',
    params: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Transaction id (`data.id` from the initiate response).' }],
  },
  'GET /v1/wallet/balance': {
    tag: 'Wallet',
    operationId: 'getBalance',
    summary: 'Get balance',
    description: "Returns the business's spendable USD balance (used to pay gas on sponsored mainnet transactions). Requires `wallet.hd.generate`.",
  },
  'GET /v1/wallet/rpc/chains': {
    tag: 'Wallet',
    operationId: 'getSupportedChains',
    summary: 'Get supported chains',
    description: 'Lists the chains the platform can sign and broadcast on.',
  },

  'GET /v1/indexer/events': {
    tag: 'Indexer',
    operationId: 'listEventCatalog',
    summary: 'List event catalog',
    description: 'Returns the catalog of subscribable event keys. Requires `indexer.subscribe.evm`.',
    params: [{ name: 'family', in: 'query', schema: { type: 'string', enum: ['EVM', 'SOL'] }, description: 'Filter by family. Omit for all families.' }],
  },
  'POST /v1/indexer/subscriptions': {
    tag: 'Indexer',
    operationId: 'createSubscription',
    summary: 'Create subscription',
    description: 'Creates a subscription that streams decoded events for a contract to your webhook. Requires `indexer.subscribe.evm`, whatever the network. Returns `429` if your plan\'s subscription limit is reached. The response includes `signingSecret` **only on creation**; store it securely.',
    requestBody: {
      schema: {
        type: 'object',
        required: ['network', 'contractAddress', 'webhookUrl'],
        properties: {
          network: { type: 'string', enum: NETWORKS },
          contractAddress: { type: 'string', description: 'Contract to watch (1–128 chars).' },
          webhookUrl: { type: 'string', format: 'uri', description: 'HTTPS URL to deliver events to.' },
          events: { type: 'array', items: { type: 'string' }, description: 'Catalog keys to subscribe to (each 1–64 chars).' },
        },
      },
    },
  },
  'GET /v1/indexer/subscriptions': {
    tag: 'Indexer',
    operationId: 'listIndexerSubscriptions',
    summary: 'List subscriptions',
    description: "Lists the project's subscriptions. Requires `indexer.subscribe.evm`.",
    params: [
      { name: 'page', in: 'query', schema: { type: 'integer', default: 1 }, description: 'Page number.' },
      { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 }, description: 'Page size (max 200).' },
    ],
  },
  'GET /v1/indexer/subscriptions/{id}': {
    tag: 'Indexer',
    operationId: 'getIndexerSubscription',
    summary: 'Get subscription',
    description: 'Fetches one subscription. Requires `indexer.subscribe.evm`.',
    params: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Subscription id.' }],
  },
  'PATCH /v1/indexer/subscriptions/{id}': {
    tag: 'Indexer',
    operationId: 'updateIndexerSubscription',
    summary: 'Update subscription',
    description: "Updates a subscription's webhook, events, or status. At least one field is required. Requires `indexer.subscribe.evm`.",
    params: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Subscription id.' }],
    requestBody: {
      schema: {
        type: 'object',
        minProperties: 1,
        properties: {
          webhookUrl: { type: 'string', format: 'uri', description: 'New HTTPS URL.' },
          events: { type: 'array', items: { type: 'string' }, description: 'Replacement event keys (≥1).' },
          status: { type: 'string', enum: ['active', 'paused'], description: 'Use Delete for removal.' },
        },
      },
    },
  },
  'POST /v1/indexer/subscriptions/{id}/rotate-secret': {
    tag: 'Indexer',
    operationId: 'rotateSigningSecret',
    summary: 'Rotate signing secret',
    description: 'Generates a new signing secret and invalidates the old one. Requires `indexer.subscribe.evm`. The response includes the new `signingSecret` once.',
    params: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Subscription id.' }],
  },
  'DELETE /v1/indexer/subscriptions/{id}': {
    tag: 'Indexer',
    operationId: 'deleteIndexerSubscription',
    summary: 'Delete subscription',
    description: 'Soft-deletes a subscription (sets `status` to `deleted`; deliveries stop). Requires `indexer.subscribe.evm`.',
    params: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Subscription id.' }],
  },

  // ---- Tokenization (from docs/tokenization.json → "Tokenization Service") ----
  'POST /v1/tokens': {
    tag: 'Tokenization',
    operationId: 'createToken',
    summary: 'Create token',
    description: 'Issues a new tokenized asset and deploys it on the target chain. For a `YIELD_BEARING` token, supply `yieldParams`. Returns immediately with a `PENDING` token plus a deployment `operationRef` and `txHash`.',
    params: [IDEMPOTENCY_KEY],
    requestBody: {
      schema: {
        type: 'object',
        required: ['ticker', 'name', 'chain', 'decimals', 'assetClass', 'tokenType'],
        properties: {
          ticker: { type: 'string', description: 'Short token symbol (e.g. `ACMB3`).' },
          name: { type: 'string', description: 'Full token name.' },
          price: { type: 'number', description: 'Issue price per token in fiat major units.' },
          chain: { type: 'string', description: 'Target chain (e.g. `BASE`).' },
          decimals: { type: 'integer', description: 'Token decimals (e.g. `18`).' },
          assetClass: { type: 'string', description: 'Asset class (e.g. `MONEY_MARKET`).' },
          tokenType: { type: 'string', enum: ['ASSET', 'YIELD_BEARING'], description: '`ASSET` for a plain token; `YIELD_BEARING` for one that pays yield.' },
          maxShareholders: { type: 'integer', description: 'Maximum holders; `0` for unlimited.' },
          maxTokensPerInvestor: { type: 'integer', description: 'Per-investor cap; `0` for unlimited.' },
          lockUpDuration: { type: 'integer', description: 'Lock-up in seconds; `0` for none.' },
          yieldParams: {
            type: 'object',
            description: 'Required when `tokenType` is `YIELD_BEARING`.',
            properties: {
              annualRate: { type: 'number', description: 'Annual yield rate (percentage).' },
              maturityDate: { type: 'string', description: 'Maturity date (`YYYY-MM-DD`).' },
              firstCouponDate: { type: 'string', description: 'First coupon date (`YYYY-MM-DD`).' },
              couponInterval: { type: 'integer', description: 'Coupon interval in days.' },
              dayCount: { type: 'string', description: 'Day-count convention (e.g. `ACT_365`).' },
              faceValuePerToken: { type: 'number', description: 'Face value per token in fiat major units.' },
              gracePeriod: { type: 'integer', description: 'Grace period in seconds.' },
              callable: { type: 'boolean', description: 'Whether the instrument is callable.' },
              callDate: { type: 'string', description: 'Call date (`YYYY-MM-DD`), if callable.' },
            },
          },
        },
      },
    },
  },
  'GET /v1/tokens': {
    tag: 'Tokenization',
    operationId: 'listTokens',
    summary: 'List tokens',
    description: 'Returns a paginated list of tokens for the calling project.',
    params: [
      { name: 'page', in: 'query', schema: { type: 'integer', default: 1 }, description: 'Page number.' },
      { name: 'pageSize', in: 'query', schema: { type: 'integer', default: 20 }, description: 'Items per page.' },
    ],
  },
  'GET /v1/tokens/{id}': {
    tag: 'Tokenization',
    operationId: 'getToken',
    summary: 'Get token',
    description: 'Fetches a single token by id, including its per-chain deployment details.',
    params: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Token id.' }],
  },
  'GET /v1/tokens/holders': {
    tag: 'Tokenization',
    operationId: 'getTokenHolders',
    summary: 'Token holders',
    description: 'Returns the paginated list of holder wallet addresses and balances for a token on a chain.',
    params: [
      { name: 'tokenId', in: 'query', required: true, schema: { type: 'string' }, description: 'Token id.' },
      { name: 'chain', in: 'query', schema: { type: 'string' }, description: 'Chain to read balances on (e.g. `BASE`).' },
    ],
  },
  'POST /v1/tokens/mint': {
    tag: 'Tokenization',
    operationId: 'mintToken',
    summary: 'Mint token',
    description: 'Mints new units of a token to a recipient address.',
    params: [IDEMPOTENCY_KEY],
    requestBody: {
      schema: {
        type: 'object',
        required: ['tokenId', 'chain', 'toAddress', 'amount'],
        properties: {
          tokenId: { type: 'string', description: 'Token to mint.' },
          chain: { type: 'string', description: 'Target chain (e.g. `BASE`).' },
          toAddress: { type: 'string', description: 'Recipient wallet address.' },
          amount: { type: 'number', description: 'Amount to mint, in token units.' },
          memo: { type: 'string', description: 'Optional note recorded with the operation.' },
        },
      },
    },
  },
  'POST /v1/tokens/burn': {
    tag: 'Tokenization',
    operationId: 'burnToken',
    summary: 'Burn token',
    description: 'Burns units of a token from a holder address.',
    params: [IDEMPOTENCY_KEY],
    requestBody: {
      schema: {
        type: 'object',
        required: ['tokenId', 'chain', 'fromAddress', 'amount'],
        properties: {
          tokenId: { type: 'string', description: 'Token to burn.' },
          chain: { type: 'string', description: 'Target chain (e.g. `BASE`).' },
          fromAddress: { type: 'string', description: 'Holder address to burn from.' },
          amount: { type: 'number', description: 'Amount to burn, in token units.' },
          memo: { type: 'string', description: 'Optional note recorded with the operation.' },
        },
      },
    },
  },
  'POST /v1/tokens/transfer': {
    tag: 'Tokenization',
    operationId: 'transferToken',
    summary: 'Transfer token',
    description: 'Transfers token units between holder addresses.',
    params: [IDEMPOTENCY_KEY],
    requestBody: {
      schema: {
        type: 'object',
        required: ['tokenId', 'chain', 'fromAddress', 'toAddress', 'amount'],
        properties: {
          tokenId: { type: 'string', description: 'Token to transfer.' },
          chain: { type: 'string', description: 'Target chain (e.g. `BASE`).' },
          fromAddress: { type: 'string', description: 'Sending holder address.' },
          toAddress: { type: 'string', description: 'Recipient address.' },
          amount: { type: 'number', description: 'Amount to transfer, in token units.' },
          memo: { type: 'string', description: 'Optional note recorded with the operation.' },
        },
      },
    },
  },
  'POST /v1/tokens/register-wallet': {
    tag: 'Tokenization',
    operationId: 'registerTokenWallet',
    summary: 'Register wallet',
    description: 'Registers (whitelists) a wallet address so it can hold a given token.',
    params: [IDEMPOTENCY_KEY],
    requestBody: {
      schema: {
        type: 'object',
        required: ['tokenId', 'chain', 'walletAddress'],
        properties: {
          tokenId: { type: 'string', description: 'Token to register the wallet for.' },
          chain: { type: 'string', description: 'Target chain (e.g. `BASE`).' },
          walletAddress: { type: 'string', description: 'Wallet address to register.' },
        },
      },
    },
  },
  'GET /v1/tokens/transactions': {
    tag: 'Tokenization',
    operationId: 'listTokenTransactions',
    summary: 'List transactions',
    description: 'Returns token transactions, optionally filtered by token.',
    params: [{ name: 'tokenId', in: 'query', schema: { type: 'string' }, description: 'Filter by token id.' }],
    addResponses: {
      200: { example: { status: true, message: 'Transactions retrieved successfully', data: { items: [{ id: '019edeb3-55c4-770e-9dbc-d1c61fb90bc1', tokenId: '019edea4-e84d-722d-94ec-cb0fd331693d', chain: 'BASE', type: 'TRANSFER', status: 'CONFIRMED', amount: '5', txHash: '0x6cab56e2c35ee6de578b5a670ba4109389c4206c99558d8b420ef405c40c42f9' }], total: 1, page: 1, pageSize: 20 } } },
    },
  },
  'GET /v1/tokens/transactions/{ref}': {
    tag: 'Tokenization',
    operationId: 'getTokenTransaction',
    summary: 'Get transaction',
    description: 'Fetches a single token transaction by its reference.',
    params: [{ name: 'ref', in: 'path', required: true, schema: { type: 'string' }, description: 'Transaction reference (`operationRef` or id).' }],
  },
  'PATCH /v1/tokens/yield': {
    tag: 'Tokenization',
    operationId: 'updateTokenYield',
    summary: 'Update yield',
    description: 'Updates the annual yield rate for a yield-bearing token.',
    requestBody: {
      schema: {
        type: 'object',
        required: ['tokenId', 'chain', 'annualRate'],
        properties: {
          tokenId: { type: 'string', description: 'Yield-bearing token id.' },
          chain: { type: 'string', description: 'Target chain (e.g. `BASE`).' },
          annualRate: { type: 'number', description: 'New annual yield rate (percentage).' },
        },
      },
    },
  },
  'POST /v1/tokens/yield/distribute': {
    tag: 'Tokenization',
    operationId: 'distributeYield',
    summary: 'Distribute yield',
    description: 'Funds and distributes a yield payout to holders. Unclaimed funds may be reclaimed after `reclaimAfter`.',
    params: [IDEMPOTENCY_KEY],
    requestBody: {
      schema: {
        type: 'object',
        required: ['tokenId', 'chain', 'fundAmount'],
        properties: {
          tokenId: { type: 'string', description: 'Yield-bearing token id.' },
          chain: { type: 'string', description: 'Target chain (e.g. `BASE`).' },
          fundAmount: { type: 'number', description: 'Amount to fund the distribution, in fiat major units.' },
          reclaimAfter: { type: 'integer', description: 'Seconds after which unclaimed funds may be reclaimed.' },
          memo: { type: 'string', description: 'Optional note.' },
        },
      },
    },
    addResponses: {
      200: { example: { status: true, message: 'Yield distribution submitted', data: { operationRef: 'distribute_2b1f0a9c1111', txHash: '0x49421ecd74477e30c6a4afa42d5358aabf9d4472c77bd2f955426a3660c904a3' } } },
    },
  },
  'POST /v1/tokens/yield/pay-coupon': {
    tag: 'Tokenization',
    operationId: 'payCoupon',
    summary: 'Pay coupon',
    description: 'Pays the scheduled coupon for a yield-bearing token. Set `pushYield` to push funds to investors rather than letting them claim.',
    params: [IDEMPOTENCY_KEY],
    requestBody: {
      schema: {
        type: 'object',
        required: ['tokenId', 'chain'],
        properties: {
          tokenId: { type: 'string', description: 'Yield-bearing token id.' },
          chain: { type: 'string', description: 'Target chain (e.g. `BASE`).' },
          pushYield: { type: 'boolean', description: 'Push the coupon to investors instead of letting them claim.' },
          reclaimAfter: { type: 'integer', description: 'Seconds after which unclaimed funds may be reclaimed.' },
          memo: { type: 'string', description: 'Optional note.' },
        },
      },
    },
    addResponses: {
      200: { example: { status: true, message: 'Coupon payment submitted', data: { operationRef: 'coupon_5e6f7a8b2c4d', txHash: '0x6cab56e2c35ee6de578b5a670ba4109389c4206c99558d8b420ef405c40c42f9' } } },
    },
  },
  'POST /v1/tokens/yield/claim': {
    tag: 'Tokenization',
    operationId: 'claimYield',
    summary: 'Claim yield',
    description: "Claims an investor's yield for a given distribution snapshot.",
    params: [IDEMPOTENCY_KEY],
    requestBody: {
      schema: {
        type: 'object',
        required: ['tokenId', 'chain', 'investorAddressIndex', 'snapshotId'],
        properties: {
          tokenId: { type: 'string', description: 'Yield-bearing token id.' },
          chain: { type: 'string', description: 'Target chain (e.g. `BASE`).' },
          investorAddressIndex: { type: 'integer', description: 'HD address index of the claiming investor.' },
          snapshotId: { type: 'integer', description: 'Distribution snapshot to claim against.' },
        },
      },
    },
    addResponses: {
      200: { example: { status: true, message: 'Yield claimed successfully', data: { txHash: '0x24ca59aefb20b47e08423edef8bcd5b3838c06cf921710eff484fcbc4dee65a9' } } },
    },
  },
  'POST /v1/tokens/yield/redeem': {
    tag: 'Tokenization',
    operationId: 'redeemPrincipal',
    summary: 'Redeem principal',
    description: 'Redeems principal to holders at maturity. Set `pushYield` to push funds to investors rather than letting them claim.',
    params: [IDEMPOTENCY_KEY],
    requestBody: {
      schema: {
        type: 'object',
        required: ['tokenId', 'chain'],
        properties: {
          tokenId: { type: 'string', description: 'Yield-bearing token id.' },
          chain: { type: 'string', description: 'Target chain (e.g. `BASE`).' },
          pushYield: { type: 'boolean', description: 'Push redeemed funds to investors instead of letting them claim.' },
        },
      },
    },
    addResponses: {
      200: { example: { status: true, message: 'Principal redeemed successfully', data: { txHash: '0x581941f1a8de6b04f8d8debc82fcd8a0239ef14dda221bb52e6450442d7880de' } } },
    },
  },
};

const TAGS = [
  { name: 'Auth-Edge', description: 'OAuth 2.0 token issuance. Exchange a project API key for a short-lived bearer token that authorizes every other Infra API call.' },
  { name: 'Projects', description: 'Manage the calling project itself: regenerate its secret API key and control which IP addresses may authenticate with it.' },
  { name: 'Payments', description: 'List project and subscription payments, and create deposit accounts for wallet top-ups and subscriptions.' },
  { name: 'Products', description: 'Browse the products and capabilities available to your project. Each product maps to a plan and a set of capability keys.' },
  { name: 'Subscriptions', description: "List available plans and manage your project's subscriptions." },
  { name: 'Wallet', description: 'Create HD wallets, read balances, send transfers, and sign and broadcast transactions. Wallets belong to the business in your token: using another business\'s wallet returns `403`.' },
  { name: 'Indexer', description: 'Subscribe to decoded on-chain events, receive signed webhooks, and inspect or replay delivery logs. Every endpoint requires a token with project + business context and a per-operation capability.' },
  { name: 'Tokenization', description: 'Issue and manage tokenized real-world assets: create tokens, mint, burn, transfer, manage holders and registered wallets, and run yield operations (coupons, distributions, claims, and principal redemption).' },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function looseParse(s) {
  if (typeof s !== 'string') return s;
  try { return JSON.parse(s); } catch (e) {}
  const t = s.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/,(\s*[}\]])/g, '$1');
  try { return JSON.parse(t); } catch (e) { return s; }
}

function normPath(p) {
  p = p.replace(/\{\{(\w+)\}\}/g, '{$1}');
  p = p.replace(/\/:([A-Za-z_]\w*)/g, '/{$1}');
  if (p.startsWith('/indexer')) p = '/v1' + p;
  if (p.startsWith('/tokens')) p = '/v1' + p;
  p = p.replace(/\/address\/0x[0-9a-fA-F]+/, '/address/{address}');
  p = p.replace(/\/address-index\/\d+/, '/address-index/{index}');
  p = p.replace(/\/deactivate\/[0-9a-fA-F-]{36}/, '/deactivate/{walletId}');
  p = p.replace(/\/transaction\/[0-9a-fA-F-]{36}/, '/transaction/{transactionId}');
  return p;
}

function sanitizeKey(name) {
  return String(name || 'example').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '') || 'example';
}

function walk(items, trail, acc) {
  for (const it of items || []) {
    if (it.item) { walk(it.item, trail.concat(it.name), acc); continue; }
    if (!it.request) continue;
    const r = it.request;
    const url = r.url;
    const rawPath = (typeof url === 'object' && url.path) ? '/' + url.path.join('/') : '';
    const query = (typeof url === 'object' && url.query) ? url.query : [];
    let body = null;
    if (r.body && r.body.mode === 'raw') body = r.body.raw;
    acc.push({
      name: it.name,
      method: (r.method || 'GET').toUpperCase(),
      rawPath,
      queryKeys: query.map((q) => q.key),
      body,
      responses: it.response || [],
    });
  }
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------
const collection = JSON.parse(fs.readFileSync(COLLECTION, 'utf8'));
const reqs = [];
walk(collection.item, [], reqs);

// Tokenization endpoints live in a separate collection. Pull in ONLY the
// "Tokenization Service" folder so unrelated services in that file are ignored.
const TOK_COLLECTION = path.join(__dirname, '..', 'docs', 'tokenization.json');
if (fs.existsSync(TOK_COLLECTION)) {
  const tokCol = JSON.parse(fs.readFileSync(TOK_COLLECTION, 'utf8'));
  const findFolder = (items, name) => {
    for (const it of items || []) {
      if (it.item && it.name === name) return it;
      if (it.item) { const f = findFolder(it.item, name); if (f) return f; }
    }
    return null;
  };
  const tokFolder = findFolder(tokCol.item, 'Tokenization Service');
  if (tokFolder) walk(tokFolder.item, [], reqs);
}

// Group by "METHOD <normalized-path>"
const groups = new Map();
for (const rq of reqs) {
  const key = rq.method + ' ' + normPath(rq.rawPath);
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(rq);
}

const paths = {};
const missing = [];

for (const [key, sources] of groups) {
  if (SKIP.has(key)) continue;
  const ov = OVERRIDES[key];
  if (!ov) { missing.push(key); continue; }
  const sp = key.indexOf(' ');
  const method = key.slice(0, sp).toLowerCase();
  const route = key.slice(sp + 1);

  // Parameters: start from override, ensure all path tokens + query keys covered.
  const params = (ov.params || []).map((p) => ({ ...p }));
  const have = new Set(params.map((p) => p.in + ':' + p.name));
  const pathTokens = (route.match(/\{(\w+)\}/g) || []).map((m) => m.slice(1, -1));
  for (const tok of pathTokens) {
    if (!have.has('path:' + tok)) params.push({ name: tok, in: 'path', required: true, schema: { type: 'string' } });
  }
  for (const qk of new Set(sources.flatMap((s) => s.queryKeys))) {
    if (!have.has('query:' + qk)) params.push({ name: qk, in: 'query', schema: { type: 'string' } });
  }
  params.forEach((p) => { if (p.in === 'path') p.required = true; });
  if (NGROK_TESTING) params.push({ ...NGROK_HEADER });

  // Request body
  let requestBody;
  const bodied = sources.filter((s) => s.body != null && s.body !== '');
  if (ov.requestBody || bodied.length) {
    const content = { 'application/json': {} };
    if (ov.requestBody && ov.requestBody.schema) content['application/json'].schema = ov.requestBody.schema;
    if (ov.requestBody && ov.requestBody.examples) {
      content['application/json'].examples = ov.requestBody.examples;
    } else if (bodied.length === 1) {
      content['application/json'].example = looseParse(bodied[0].body);
    } else if (bodied.length > 1) {
      const examples = {};
      bodied.forEach((s) => { examples[sanitizeKey(s.name)] = { summary: s.name, value: looseParse(s.body) }; });
      content['application/json'].examples = examples;
    }
    requestBody = { required: true, content };
  }

  // Responses: collect from Postman, grouped by code, then merge addResponses.
  const byCode = {};
  for (const s of sources) {
    for (const rsp of s.responses) {
      const code = String(rsp.code || 200);
      (byCode[code] = byCode[code] || []).push({ name: rsp.name, value: looseParse(rsp.body) });
    }
  }
  const responses = {};
  for (const code of Object.keys(byCode).sort()) {
    const list = byCode[code];
    const desc = CODE_TEXT[code] || 'Response';
    const media = { schema: { type: 'object' } };
    if (list.length === 1) media.example = list[0].value;
    else {
      media.examples = {};
      list.forEach((e, i) => { media.examples[sanitizeKey(e.name) || ('example_' + i)] = { summary: String(e.name).replace(/ [—–] /, ': '), value: e.value }; });
    }
    responses[code] = { description: desc, content: { 'application/json': media } };
  }
  if (ov.addResponses) {
    for (const code of Object.keys(ov.addResponses)) {
      if (responses[code]) continue;
      responses[code] = {
        description: CODE_TEXT[code] || 'Response',
        content: { 'application/json': { schema: { type: 'object' }, example: ov.addResponses[code].example } },
      };
    }
  }
  // setResponses fully REPLACES the response for a code (schema + examples), for
  // operations whose real contract is richer than the raw Postman example (e.g. a
  // discriminated union). Unlike addResponses, it overwrites an existing code.
  if (ov.setResponses) {
    for (const code of Object.keys(ov.setResponses)) {
      const r = ov.setResponses[code];
      const media = {};
      if (r.schema) media.schema = r.schema;
      if (r.examples) media.examples = r.examples;
      else if (r.example !== undefined) media.example = r.example;
      responses[code] = { description: r.description || CODE_TEXT[code] || 'Response', content: { 'application/json': media } };
    }
  }

  const op = {
    tags: [ov.tag],
    summary: ov.summary,
    operationId: ov.operationId,
    description: ov.description,
  };
  if (params.length) op.parameters = params;
  if (requestBody) op.requestBody = requestBody;
  op.responses = responses;
  if (ov.security) op.security = ov.security;

  paths[route] = paths[route] || {};
  paths[route][method] = op;
}

if (missing.length) {
  console.error('No override for:\n  ' + missing.join('\n  '));
  process.exit(1);
}

const spec = {
  openapi: '3.1.0',
  info: {
    title: 'Convexity Infra API',
    version: '1.0.0',
    description:
      'REST API reference for Convexity Infra: the backend services your business integrates to build and operate on-chain products. Every response is wrapped in a `{ status, message, data }` envelope and authorized with an OAuth 2.0 bearer token minted by Auth-Edge.',
    contact: { name: 'Convexity Infra', url: 'https://withconvexity.com', email: 'infra@withconvexity.com' },
  },
  servers: SERVERS,
  security: [{ bearerAuth: [] }],
  tags: TAGS,
  paths,
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'OAuth 2.0 access token from Auth-Edge.' },
      basicAuth: { type: 'http', scheme: 'basic', description: 'Project API key as HTTP Basic credentials.' },
    },
  },
};

// Redact any credentials that leak in from the source collection's examples, so the
// published spec never ships a real API key or token. Examples are illustrative only.
let out = JSON.stringify(spec, null, 2) + '\n';
out = out
  .replace(/sk_(?:live_|test_)?[A-Za-z0-9]{16,}/g, 'sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')
  .replace(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, 'eyJhbGciOiJSUzI1NiIsImtpZCI6...');
fs.writeFileSync(OUT, out);
const opCount = Object.values(paths).reduce((a, m) => a + Object.keys(m).length, 0);
console.log(`Wrote ${OUT}`);
console.log(`Paths: ${Object.keys(paths).length}  Operations: ${opCount}  (from ${reqs.length} requests)`);

// ---------------------------------------------------------------------------
// Generate one MDX stub per operation under api-reference/<tag>/<slug>.mdx.
// Each stub carries `openapi: "METHOD /path"` frontmatter so Mintlify renders the
// full endpoint page; this lets navigation place endpoints individually (an object
// overview page followed by its endpoints, per resource). The slug is the kebab-cased
// summary, which matches Mintlify's own endpoint URLs so existing redirects stay valid.
const API_DIR = path.join(__dirname, '..', 'api-reference');
const kebab = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
let pageCount = 0;
for (const [route, methods] of Object.entries(paths)) {
  for (const [method, op] of Object.entries(methods)) {
    const tagSlug = kebab((op.tags && op.tags[0]) || 'api');
    const dir = path.join(API_DIR, tagSlug);
    fs.mkdirSync(dir, { recursive: true });
    const slug = kebab(op.summary || op.operationId);
    const title = String(op.summary || slug).replace(/"/g, '\\"');
    const fm = `---\ntitle: "${title}"\nopenapi: "${method.toUpperCase()} ${route}"\n---\n`;
    fs.writeFileSync(path.join(dir, `${slug}.mdx`), fm);
    pageCount++;
  }
}
console.log(`Endpoint pages: ${pageCount}`);
