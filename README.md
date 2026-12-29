# Newsletter Tracking Relay

This service records article clicks and email image loads received over the public internet. The newsletter sender registers opaque tokens and their article destinations over an authenticated HTTPS connection. A click returns a redirect to the registered destination. An email image request returns a transparent GIF.

The relay database stores tokens, article URLs, event types, and timestamps. It receives no email addresses or newsletter content. The sender retains the mapping from tokens to recipients in its own database. An image load is an estimate of an open because mail clients can block or preload images.

## Run with Docker

1. Set `RELAY_API_TOKEN` to a random value of at least 32 characters in a local `relay.env` file. Give the same value to the sender.
2. Build and start the service.

   ```sh
   docker build -t newsletter-tracking-relay .
   docker run -d --name newsletter-tracking-relay \
     --env-file relay.env -p 127.0.0.1:8080:8080 \
     -v tracking-relay-data:/data newsletter-tracking-relay
   ```

3. Route a public HTTPS hostname to port 8080 through your hosting provider or reverse proxy. Health checks use `GET /health`.

Use a single instance with a persistent volume. Keep the volume across redeployments so previously issued links and event IDs remain valid. The sender requires outbound HTTPS access to the relay. During ingress configuration, set a request-body limit for the public service and restrict access logging of token-bearing paths.

## Sender integration

- `POST /v1/targets` registers up to 256 targets. Send a `Bearer` token in the Authorization header and a JSON body with a `targets` array. Each entry contains a UUID `token` and optional HTTP(S) `destination`. Leave the destination out for an open pixel. Successful registration returns HTTP 204. Register targets before sending email.
- `GET /r/{token}` records qualifying article clicks and returns HTTP 302. `GET /o/{token}.gif` records the first qualifying image request per open token.
- `GET /v1/events?after=0&limit=500` returns events ordered by ID. Use the same Authorization header. A sender should apply the events and save their last ID in one transaction. Subsequent requests send that ID as `after`.

GitHub hosts the source. A deployment workflow can build and deploy this container once the hosting target is selected.

## Verify locally

```sh
python -m pip install -r requirements.txt httpx pytest
python -m pytest -q
```
