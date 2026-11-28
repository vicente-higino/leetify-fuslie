# CS2 session record Worker

A small Cloudflare Worker that fetches a Leetify profile, counts the newest Premier session, and returns a Fossabot-ready plain-text record.

## Configure

Requirements: Node.js and npm, plus a Cloudflare account with Workers access.

Install dependencies:

```sh
npm install
```

Set the Steam64 ID as a Worker secret. The configured value must be a 17-digit Steam64 ID.

```sh
npx wrangler secret put STEAM64_ID
```

For local development, copy `.dev.vars.example` to `.dev.vars` and adjust `STEAM64_ID`. `.dev.vars` is git-ignored.

The Worker reads `STEAM64_ID` from its environment, so you can point it at another profile by changing the secret and deploying the updated secret. No profile ID is embedded in the source code.

## Develop and deploy

Run a local Worker:

```sh
npm run dev
```

Deploy:

```sh
npm run deploy
```

Wrangler prints the deployed `workers.dev` URL. The endpoint is:

```text
https://cs2-session-record.<your-account-subdomain>.workers.dev/cs2/record
```

You can also bind a custom domain or route to this Worker in Cloudflare. The Worker exposes `GET /cs2/record` and `GET /cs2/rank`.

## Fossabot

Use this command, replacing the host with the URL printed by `wrangler deploy`:

```text
CS2: $(customapi https://cs2-session-record.<your-account-subdomain>.workers.dev/cs2/record)
```

Successful responses contain only a record such as `3W-2L-1T | +450`. If no previous session is available, the rating portion is `N/A`.

Create a Fossabot custom command with trigger `!rank` and this response:

```text
$(customapi https://cs2-session-record.<your-account-subdomain>.workers.dev/cs2/rank)
```

That endpoint returns only text in the form `CS2: 12,345`. Both endpoints share the same 60-second profile cache.

## Session and cache behavior

The Worker walks `recent_matches` newest first and ends the current session at a gap of six hours or more. The rating difference uses the rank on the older match immediately before that gap. Invalid or incomplete Leetify data returns a generic `502` plain-text message and is not cached.

Successful records are cached for 60 seconds through the Workers Cache API and returned with `Cache-Control: public, max-age=60, s-maxage=60`. Concurrent cache misses in the same Worker isolate share one Leetify fetch. Cache API entries are local to the data center that created them, so requests handled in another data center may refresh separately. A Durable Object is not used because this endpoint does not need globally coordinated single-fetch behavior; adding one would introduce persistent coordination and deployment configuration for a small, inexpensive lookup.

The Leetify request has an 8-second timeout. Upstream failures and parsing errors are logged on the Worker while public responses omit internal details.

## Test and type check

```sh
npm test
npm run typecheck
```

Tests cover session outcome counts, the six-hour boundary, multiple sessions, rating comparison, empty and malformed history, upstream failures, concurrent misses, cache hits and expiration, and the rank endpoint.
