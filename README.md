# Convexity Infra API Docs

Documentation site for the Convexity Infra REST API, built with [Mintlify](https://mintlify.com).

## Local development

```bash
npm install
npm run dev
```

Opens a live-reload preview at `http://localhost:3000` (falls back to `3001` if the port is in use).

## Updating the OpenAPI spec

The `openapi.json` is generated from the Postman collection in `docs/`. After updating the collection, regenerate:

```bash
npm run build:openapi
```

Commit the updated `openapi.json` alongside any collection changes.

## Deployment

### Option A — Mintlify hosted (GitHub App)

1. Install the Mintlify GitHub App from your [Mintlify dashboard](https://dashboard.mintlify.com) and connect this repository.
2. Every push to `main` triggers an automatic deployment — no build step required.

### Option B — Self-hosted on a VPS (Docker)

The repo includes a `Dockerfile` that builds a fully self-contained static site using `mint export`.

**Prerequisites:** Docker installed on the VPS and the repo cloned.

```bash
git clone <repo-url>
cd api-doc
```

**Build and run:**

```bash
docker build -t convexity-docs .
docker run -d -p 3000:3000 --restart unless-stopped --name convexity-docs convexity-docs
# site is now live at http://<your-vps-ip>:3000
```

**On every update:**

```bash
git pull
docker build -t convexity-docs .
docker stop convexity-docs && docker rm convexity-docs
docker run -d -p 3000:3000 --restart unless-stopped --name convexity-docs convexity-docs
```

**Serve on port 80/443 (recommended):**

Put Nginx or Caddy in front as a reverse proxy targeting `localhost:3000`, and point your domain at the VPS.

## Validation

Check for broken internal links before merging a PR:

```bash
npm run check-links
```

The GitHub Actions workflow in `.github/workflows/deploy.yml` runs this automatically on every pull request to `main`.