# CS2 session record Worker

A small Cloudflare Worker that fetches a Leetify profile, counts the newest Premier session, and returns a Fossabot-ready plain-text record.

## Configure

Requirements: Node.js and npm, plus a Cloudflare account with Workers access.

Install dependencies:

```sh
npm install
```

For local development, copy `.dev.vars.example` to `.dev.vars` and set `STEAM64_ID` and `ADMIN_TOKEN`. `.dev.vars` is git-ignored. For production, set both values as Worker secrets during the deployment steps below. The Steam64 ID must be a 17-digit ID.

The admin token protects the manual-match API. Use a long random value and keep it private.

## Manual matches

Create a D1 database, bind it in Wrangler, and apply the migration before deploying:

```sh
npx wrangler d1 create cs
```

Copy the `database_id` printed by the create command into `wrangler.toml` in place of `REPLACE_WITH_D1_DATABASE_ID`, then apply the migration and deploy:

```sh
npx wrangler d1 migrations apply cs2-session-record --remote
npx wrangler secret put STEAM64_ID
npx wrangler secret put ADMIN_TOKEN
npm run deploy
```

The migrations create the manual match table and add a persistent Leetify match link. When upgrading an existing deployment, apply pending migrations to both databases before deploying:

```sh
npx wrangler d1 migrations apply DB --remote
npx wrangler d1 migrations apply DB --remote --config wrangler.preview-migrations.toml
```

For local development, apply migrations with `npx wrangler d1 migrations apply DB --local`.

Previews use a separate D1 database so manual test entries cannot affect production. Its binding and migration config are in `wrangler.toml` and `wrangler.preview-migrations.toml`. Apply Preview migrations and deploy with:

```sh
npx wrangler d1 migrations apply DB --remote --config wrangler.preview-migrations.toml
npx wrangler preview --name master
```

Open `https://cs2-session-record.vi-higino.workers.dev/admin/matches`, enter the admin token once per browser session, tap **Win**, **Loss**, or **Tie**, then enter the rating change or switch to **Enter rank** to type the resulting rank directly. Choose now, 5/10/15 minutes ago, or a custom finish time, review the summary, and confirm. The date/time picker and match list use America/Sao_Paulo. You can delete an entry individually or use **Delete all matches matched with Leetify** to remove only linked manual entries after confirmation.

`!record` merges saved matches with Leetify's recent history, newest first. When a Leetify match appears later, the Worker links it to a manual entry if outcome and rank match exactly and the finish times are within 24 hours. The closest candidate is linked first, one-to-one. A linked row remains in D1 as a fallback after Leetify drops that match from recent history; while Leetify still has it, the API match is used. The manual list shows **Matched with Leetify** for linked entries. `!rank` uses the rank from the newest merged match and returns `CS2: N/A` if no match history is available.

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
https://cs2-session-record.vi-higino.workers.dev/cs2/record
```

You can also bind a custom domain or route to this Worker in Cloudflare. The Worker exposes `GET /cs2/record` and `GET /cs2/rank`.

## Fossabot

Use this command, replacing the host with the URL printed by `wrangler deploy`:

```text
CS2: $(customapi https://cs2-session-record.vi-higino.workers.dev/cs2/record)
```

Successful responses contain only a record such as `3W-2L-1T | +450`. If no previous session is available, the rating portion is `N/A`.

Create a Fossabot custom command with trigger `!rank` and this response:

```text
$(customapi https://cs2-session-record.vi-higino.workers.dev/cs2/rank)
```

That endpoint returns only text in the form `CS2: 12,345`. Both endpoints share the same 60-second Leetify profile cache.

## Session and cache behavior

The Worker merges Leetify and D1 matches newest first and ends the current session at a gap of six hours or more. The rating difference uses the newest merged match's rank (including a manual match) minus the rank on the older match immediately before that gap. If there is no previous session, it returns `N/A`. Invalid or incomplete Leetify data returns a generic `502` plain-text message and is not cached.

Successful records are cached for 60 seconds through the Workers Cache API and returned with `Cache-Control: public, max-age=60, s-maxage=60`. Concurrent cache misses in the same Worker isolate share one Leetify fetch. Cache API entries are local to the data center that created them, so requests handled in another data center may refresh separately. A Durable Object is not used because this endpoint does not need globally coordinated single-fetch behavior; adding one would introduce persistent coordination and deployment configuration for a small, inexpensive lookup.

The Leetify request has an 8-second timeout. Upstream failures and parsing errors are logged on the Worker while public responses omit internal details.

## Test and type check

```sh
npm test
npm run typecheck
```

Tests cover session outcome counts, the six-hour boundary, multiple sessions, rating comparison, empty and malformed history, upstream failures, concurrent misses, cache hits and expiration, persistent delayed-match reconciliation, one-to-one linking, match history fallback, newest-match rank selection, and authenticated manual-match CRUD.
