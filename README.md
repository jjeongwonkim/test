# Newsletter Tracking Relay

The relay runs on Cloudflare Workers and D1. It responds to clicks with an article redirect, serves a transparent GIF for email opens, and lets the newsletter sender import the resulting events.

D1 stores opaque tokens, public article URLs, event types, and timestamps. Recipient identities are mapped to tokens in the sender's database. An image load estimates an open because mail programs can block or preload images.

## Deploy with Workers Free

These steps use Workers Free, a D1 database, and a `workers.dev` HTTPS address. See the [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [D1 limits](https://developers.cloudflare.com/d1/platform/limits/).

1. Set up a Workers Free account and a `workers.dev` subdomain. Set `CLOUDFLARE_ACCOUNT_ID` and provide `CLOUDFLARE_API_TOKEN` through your terminal or CI secret store. Scope the token to the account with Workers Scripts and D1 write permissions.
2. Install dependencies with `npm ci` on Node.js 22.19 or later.
3. Create D1 with `npx wrangler d1 create newsletter-tracking-relay --update-config=false`. Copy `wrangler.jsonc` to `wrangler.production.json` and replace the placeholder `database_id` with the returned ID. Keep the configured D1 database across deployments.
4. Apply the database migration and deploy the Worker.

   ```sh
   npx wrangler d1 migrations apply DB --remote --config wrangler.production.json --force
   npx wrangler deploy --config wrangler.production.json
   npx wrangler secret put RELAY_API_TOKEN --config wrangler.production.json
   ```

5. Set `RELAY_API_TOKEN` to a random secret of at least 32 characters and configure the sender with that same secret and the Worker HTTPS address. Use `GET /health` to verify the deployed database binding before sending email.

A deployment pipeline can run the same migration and deploy commands with its account credentials and its production configuration. The sender needs outbound HTTPS access to the Worker.

## Sender API

- `POST /v1/targets` requires a bearer token. The JSON body contains a `targets` array of up to 256 objects. Each requires a UUID `token` and accepts an HTTP(S) `destination`. Omit the destination for an open pixel. Successful registration returns HTTP 204. Register targets before sending email.
- `GET /r/{token}` records qualifying clicks and returns HTTP 302. `GET /o/{token}.gif` records the first qualifying image request per open token and returns a GIF.
- `GET /v1/events?after=0&limit=500` requires the same bearer token and returns events in ID order. Apply the events and save their last ID in one transaction. Subsequent requests send the saved ID as `after`.

## Local verification

Run `npm ci` and then `npm test`. The test runs a local Worker with a temporary D1 database and exercises registration, redirect, pixel responses, and the authenticated event feed.
