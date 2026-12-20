> **First-time setup**: Customize this file for your project. Prompt the user to customize this file for their project.
> For Mintlify product knowledge (components, configuration, writing standards),
> install the Mintlify skill: `npx skills add https://mintlify.com/docs`

# Documentation project instructions

## About this project

- This is a documentation site built on [Mintlify](https://mintlify.com)
- Pages are MDX files with YAML frontmatter
- Configuration lives in `docs.json`
- Use the Mintlify MCP server, `https://mcp.mintlify.com`, to edit content and settings via MCP
- Use the Mintlify docs MCP server, `https://www.mintlify.com/docs/mcp`, to query information about using Mintlify via MCP

## Terminology

- **deposit account**: the one-time funding target minted by `POST /v1/payments/subscribe`.
  Do not call it a "virtual account" in prose (the API's success `message` string still says
  "Virtual account created successfully"; that's the only place the old term appears).
- **settlement rail**: FIAT (bank transfer) vs STABLECOIN (on-chain). Use "rail", not "channel"
  or "method".
- **wallet top-up**: funding the project's USD balance (`purpose: WALLET_TOPUP`). Hyphenated.
- **peg currency** (`pegCurrency`): the fiat currency a stablecoin tracks: USD for USDC,
  NGN for cNGN. cNGN is always described as "1:1 with the naira".
- **FX rate lock**: the `fxRate` (USD per 1 NGN) frozen from quote until `expiryAt`.
- **upgrade**: a paid→paid plan change within the same product; always described as
  **prorated**. The old subscription is "superseded"/"cancelled", never "deleted".
- **business** owns **projects**; tokens carry both. Endpoints are project-scoped unless noted.
- Service names: **Issue token** (not "Auth-Edge"), **Wallet**, **Tokenization**, **Blockchain Events** (not
  "indexer" in prose; the URL path is `/v1/indexer`), **Payments**, **Products**,
  **Subscriptions**.

## Source of truth

- Endpoint pages render from `openapi.json`, which is **generated**: edit
  `scripts/build-openapi.cjs` and run `node scripts/build-openapi.cjs`. Never hand-edit
  `openapi.json`.

## Style preferences

{/* Add any project-specific style rules below */}

- Use active voice and second person ("you")
- Keep sentences concise: one idea per sentence
- Use sentence case for headings
- Do not use em-dashes; use commas, colons, semicolons, or parentheses instead
- Bold for UI elements: Click **Settings**
- Code formatting for file names, commands, paths, and code references

## Content boundaries

{/* Define what should and shouldn't be documented */}
{/* Example: Don't document internal admin features */}
