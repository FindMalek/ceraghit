# deploy

Production is Vercel + Neon + Cloudflare R2, moving to Dokploy on the-keep (still Neon + R2) behind the `PROD_TARGET`
switch: see "production on Dokploy" below. Previews run on the-keep (Dokploy) with their own database and bucket.
Nothing is shared between the two: see `.cursor/rules/02-environments-and-payments.mdc` for the matrix.

## CI runners

CI (`ci.yml`) runs on GitHub-hosted `ubuntu-latest`. Preview, staging and deploy run on self-hosted runners on the-keep
(`runs-on: [self-hosted, the-keep]`); the small bookkeeping ones (commit lint, project board, PR auto-assign) use GitHub-hosted runners. Three runners, `the-keep-ceraghit-1..3`, live in `/opt/actions-runner/FindMalek/ceraghit-<n>` as
systemd services (`actions.runner.FindMalek-ceraghit.the-keep-ceraghit-<n>`); each runs one job at a time, so three
keep lint, types, test and build parallel. Node, pnpm and Bun come from the setup actions and are cached on the host.

- status: `gh api repos/FindMalek/ceraghit/actions/runners --jq '.runners[] | "\(.name) \(.status)"'`
- logs: `ssh the-keep 'journalctl -u actions.runner.FindMalek-ceraghit.the-keep-ceraghit-1 -n 50'`
- reinstall one: see `the-keep/player/docs/ci/self-hosted-runner.md`, with a fresh token from
  `gh api -X POST repos/FindMalek/ceraghit/actions/runners/registration-token`
- no GitHub cache: one pnpm store shared by all runners in `/opt/pnpm-store/shared` (`PNPM_STORE_DIR` in each runner's
  `.env`; warm it after a lockfile change with `pnpm fetch` from a single process, parallel cold installs saturate the
  home link and fail with `ETIMEDOUT`) and Docker layers in `/opt/buildx-cache/<app>` on the
  host (GitHub's cache service times out from the home connection and would only add a round trip). Prune with
  `docker builder prune -f --filter until=168h` and `rm -rf /opt/buildx-cache/*` if the disk fills
- the runner user is in the `docker` group (image builds, the Postgres service container): only this repo's own
  workflows should run here, never fork PRs

## previews (every PR from this repo)

`.github/workflows/preview.yml` on every PR push:

1. builds `ghcr.io/findmalek/ceraghit-{api,web,dashboard}:pr-<n>` (Turborepo remote cache + buildx cache), but only
   for the apps the PR affects (`turbo ls --affected`, dependents included). The others are retagged from `:main`
   (`docker buildx imagetools create`), which `.github/workflows/images-main.yml` rebuilds on every push to `main`.
   A change to `pnpm-lock.yaml`, `turbo.json`, root `package.json`, an app `Dockerfile` or `preview.yml` builds all
   three, and so does a missing `:main` image. The job summary lists which apps were built or reused. A new push to
   the same PR cancels the run in progress
2. Dokploy project `ceraghit-previews`: Postgres `ceraghit-db-pr-<n>` and the three apps on
   `pr-<n>.ceraghit.findmalek.engineer`, `pr-<n>-dashboard.…`, `pr-<n>-api.…`, `BOOTSTRAP=true` so the api migrates and
   seeds the catalogue and demo orders
3. a sticky PR comment (Vercel style) with status, visit links, dashboard login, database url and API docs, plus a GitHub
   deployment (`preview-pr-<n>`) so the PR shows "View deployment"
4. payments use the demo gateway
5. a Mailpit app `ceraghit-mail-pr-<n>` on `mail-pr-<n>.ceraghit.findmalek.engineer`, behind basic auth
   (`PREVIEW_MAILPIT_AUTH`, `user:password`), linked in the PR comment. The api reaches it over the internal network
   (`MAILPIT_URL=http://<app name>:8025`, its send endpoint accepts any caller, the UI and read api need the login), so
   every preview mail keeps its full body there and is still redirected to `MAIL_REDIRECT_TO`. Without the secret the
   preview has no catcher and mails go through Resend as before. E2E reads mails with `test/e2e/support/mailpit.ts`
   (`MAILPIT_URL=https://user:password@mail-pr-<n>.…`). The Mailpit app is deleted with the PR

Postgres is published on port `15000 + <n>` of the-keep (LAN and tailnet only). `pnpm db:shell pr-<n>` opens psql over ssh.
Closing the PR deletes the apps, database, uploads (`pr-<n>/` in `ceraghit-dev`) and marks the deployment inactive.

## staging (permanent, on the-keep)

`.github/workflows/staging.yml` redeploys `main` to fixed hosts, **by hand only** (Actions → Staging → Run workflow; a merge to `main` ships to Vercel, not here), in the Dokploy project `ceraghit-staging`
with its own Postgres: web https://ceraghit.findmalek.engineer, dashboard https://dashboard.ceraghit.findmalek.engineer,
api https://api.ceraghit.findmalek.engineer (docs at `/v1/docs`). It is a preview-grade environment: demo payments,
demo data, the dev bucket under `staging/`, `noindex`. Variables: `STAGING_WEB_HOST`,
`STAGING_DASHBOARD_HOST`, `STAGING_API_HOST`, `STAGING_ADMIN_EMAIL`, `STAGING_MAIL_REDIRECT_TO`; secret `STAGING_ADMIN_PASSWORD`.

## production (merge to main)

`.github/workflows/deploy.yml`, in the `production` GitHub environment. The repository variable `PROD_TARGET` picks
where: unset or `vercel` is the flow below, `dokploy` swaps step 2 for the homelab (next section). Migrations and the
owner login run first either way.

1. `migrate`: applies Drizzle migrations to Neon and creates the owner login if it does not exist (`admin-cli.ts`). An
   existing login keeps its password: the owner changes it in the dashboard (Profil, "Changer mon mot de passe"), and a
   deploy must not undo that. To make the `ADMIN_PASSWORD` secret win again (a lost password), set the repository
   variable `ADMIN_PASSWORD_ROTATE=1` for one deploy, then remove it; there is no email reset yet, so this is the recovery path.
   Previews and staging always rotate (`ADMIN_PASSWORD_ROTATE=true` in `scripts/deploy/dokploy.mjs`): their secret stays the source of truth.
2. `deploy`: `vercel pull`, `vercel build --prod` and `vercel deploy --prebuilt --prod` for `apps/api`, `apps/web`, `apps/dashboard` (Vercel's Git
   integration is **disconnected**, so Vercel posts no preview comments; deploys come only from this workflow)
3. `smoke`: `/health` must report `env:production` and `onlinePayments: false`, storefront and dashboard must answer

Git integration stays disconnected and each `apps/<app>/vercel.json` also sets `git.deploymentEnabled` (`"**": false, "main": true`),
so only `main` could ever build, even if Git is reconnected by mistake. `migrate` only runs on `refs/heads/main`, so a manual
"Deploy" run from another branch skips all three jobs.

The api does not migrate itself in production (`BOOTSTRAP=false`). The first real catalogue is loaded once with
`DATABASE_URL=<neon> pnpm db:seed:catalog`; after that the owner edits everything in the dashboard.

### production on Dokploy

Off until `PROD_TARGET=dokploy` (repository variable). Merging the code that supports it changes nothing: Vercel keeps
deploying and serving until the cutover below. Neon stays the database (managed backups and point-in-time restore for
real orders), R2 stays the bucket, Resend the mail; only the three apps move.

What `deploy.yml` does when it targets Dokploy (`dokploy` or a manual run with `verify` ticked):

1. `images`, in parallel with `migrate`: builds `ghcr.io/findmalek/ceraghit-{api,web,dashboard}:prod-<sha>` on the-keep.
   Production gets its own images because the web build bakes in `S3_PUBLIC_URL` (the CDN host the photo optimiser may
   fetch, `next.config.ts`) and both Next apps bake `NEXT_PUBLIC_GLITCHTIP_*`; the `:main` / `sha-` images keep them
   empty, which previews and staging need. `turbo.json` hashes `S3_PUBLIC_URL`, so the remote cache never hands back a
   build made without it.
2. `migrate`: unchanged, Neon first.
3. `deploy-dokploy`: `node scripts/deploy/dokploy.mjs production` updates the Dokploy project `ceraghit-production`
   (apps `ceraghit-api`, `ceraghit-web`, `ceraghit-dashboard`, no database of its own). It stops before touching Dokploy
   when a required name is missing (it prints the names, never values), when `DATABASE_URL` is not a Neon host or
   `S3_ENDPOINT` is not R2 (`scripts/deploy/production-env.mjs`, tested in `scripts/test/production-env.test.mjs`).
   Each app gets a rolling update (`start-first`, `rollback`): the old container serves until the new one passes its
   Docker health check, and a new one that never does is rolled back. Then the job checks on the swarm that every
   service runs the `prod-<sha>` image, and asks the origin itself (`--connect-to` 127.0.0.1): `/health` must say
   `env:production`, `db:true` and not `onlinePayments:true`, the storefront and `/login` must answer.
4. `smoke`: the public names, as before (until the DNS moves they still answer from Vercel).

Env of the apps: the same names as the Vercel table in "one-time setup", from the GitHub `production` environment only.
`PROXY_SECRET` is generated on the first deploy and kept in the api app's env (all three apps redeploy together; set the
`PROXY_SECRET` secret to pin a value). `DATABASE_URL` is the direct url `migrate` already uses: a long-running container
keeps its own pool (`DB_POOL_MAX=5`), so Neon's pooler is not needed; check the Neon compute allows the extra 5
connections while Vercel still runs. `TRUSTED_PROXY_HOPS` comes from `PRODUCTION_TRUSTED_PROXY_HOPS` (default 1).

### settings to add (GitHub, Settings, Environments, `production`)

Production names only. Preview and staging read the `GLITCHTIP_DSN` and `OPENOBSERVE_*` secrets and the `S3_ENDPOINT`
variable at repository level, so the production job uses distinct secret names and never falls back to theirs. Restrict
the `production` environment to the `main` branch (Settings, Environments, Deployment branches): it has no rule today,
and it now holds the vault key and the R2 write key.

| name | kind | value |
| :-- | :-- | :-- |
| `DATABASE_URL`, `CRON_SECRET` | secret | already there |
| `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | secret | the R2 values of the Vercel api project (also what `backup.yml` reads) |
| `RESEND_API_KEY` | secret | from the Vercel api project |
| `SECRETS_KEY` | secret | **the same key** as the Vercel api project (password manager). A different or missing key makes the api refuse to boot while the vault holds Aramex or Groq credentials |
| `PRODUCTION_VERIFY_AUTH` | secret | `user:password` for the verification hosts' basic auth, any new value |
| `PRODUCTION_EMAIL_FROM` | variable | `EMAIL_FROM` of the Vercel api project |
| `PRODUCTION_OPENOBSERVE_USER`, `PRODUCTION_OPENOBSERVE_PASSWORD` | secret, optional | the ingest-only `ceraghit-production` account. URL, org and stream are the shared variables `OPENOBSERVE_URL` (required for any export), `OPENOBSERVE_ORG`, `OPENOBSERVE_STREAM`; none is set yet, so telemetry is off until they are |
| `PRODUCTION_GLITCHTIP_DSN` | secret, optional | the `ceraghit-production` project DSN; also baked into the browser bundles |
| `PROXY_SECRET` | secret, optional | pins the shared proxy secret (otherwise generated once) |
| `PRODUCTION_S3_BUCKET`, `PRODUCTION_S3_PUBLIC_URL` | variable, optional | default `ceraghit-prod`, `https://cdn.ceraghit.com` |
| `PRODUCTION_CERT` | variable, optional | `letsencrypt` (default) or `none` with a Cloudflare origin certificate, see below |
| `PRODUCTION_TRUSTED_PROXY_HOPS` | variable, optional | 1 (default), 2 behind the Cloudflare proxy |
| `PRODUCTION_WEB_REDIRECT_HOSTS` | variable | `www.ceraghit.com`: extra storefront hosts, permanent redirect to `PRODUCTION_WEB_HOST`; the origin check fails if one does not redirect |
| `PROD_TARGET` | **repository** variable | `dokploy` at the cutover; unset means Vercel |

`DOKPLOY_API_KEY` and `DOKPLOY_PUBLIC_URL` are the repository ones previews use. The images are built on the box that
serves the shop: `prod-<sha>` images and `/opt/buildx-cache/prod-*` grow with every merge, prune them with the rest
(see "CI runners"); a full disk takes production down too. The images are public on GHCR (the repo
is public), so no pull token is needed.

### verify before the cutover

Actions, Deploy, Run workflow on `main` with **verify** ticked (refused once `PROD_TARGET` is `dokploy`). It runs
`migrate` (a no-op when `main` is already migrated), builds the images and deploys the production apps on
`prod.<PREVIEW_DOMAIN>`, `prod-dashboard.<PREVIEW_DOMAIN>`, `prod-api.<PREVIEW_DOMAIN>`
(`ceraghit.findmalek.engineer`, Let's Encrypt like staging), every host behind basic auth (`PRODUCTION_VERIFY_AUTH`).
Vercel and the public names are untouched. The run fails unless all three hosts answer 401 without the password. It is
also refused while `ceraghit-web` still holds the live storefront host (a rollback that unset `PROD_TARGET` too early).

These hosts **are production**: the real Neon data, the real R2 bucket, live Resend. Basic auth keeps visitors and
crawlers out (401 for anyone without it, so nothing gets indexed), and the scheduler keeps calling `api.ceraghit.com`, so
nothing runs there on its own. Check read-only: storefront pages and photos, product pages, language switch, dashboard
login and lists, `/health`. Do not place orders or save settings there (an order is a real order and mails real
people); dashboard uploads fail there anyway, the R2 CORS rule only allows the real origins.

### certificates and the Cloudflare proxy

Recommended: proxy on (orange cloud) for `ceraghit.com`, `www`, `api`, `dashboard`. The home address stays hidden, a new
home IP is absorbed (the records point at `home.findmalek.engineer`, which the DDNS keeps current, and Cloudflare follows
it), and Cloudflare's edge serves the public certificate. Traefik on the-keep has two resolvers: `letsencrypt` (HTTP-01,
what staging and the verification hosts use) and `vercel` (DNS-01 on the Vercel DNS zone `findmalek.engineer`, useless
for `ceraghit.com`). There is no Cloudflare DNS-01 resolver. So with the proxy on:

- **Cloudflare origin certificate (recommended, supported as is)**: SSL/TLS mode Full (strict); SSL/TLS, Origin Server,
  create a certificate for `ceraghit.com` and `*.ceraghit.com` (15 years); add it in Dokploy, Settings, Certificates
  (it lands in `/etc/dokploy/traefik/dynamic/certificates/`); set `PRODUCTION_CERT=none`. Traefik serves it for those
  names and does not ask Let's Encrypt for a name a loaded certificate covers. Only Cloudflare trusts it: the proxy must
  stay on for all four records, and the deploy's origin check uses `-k`.
- Let's Encrypt HTTP-01 through the proxy (`PRODUCTION_CERT=letsencrypt`) only works while Cloudflare passes
  `/.well-known/acme-challenge/` over plain HTTP: "Always Use HTTPS" off, or a rule exempting that path. Renewal breaks
  silently the day someone turns it on. Fine with the proxy off (grey cloud), which exposes the home IP.
- DNS-01 for `ceraghit.com` would need a `cloudflare` resolver in `/etc/dokploy/traefik/traefik.yml` with a
  zone-scoped `CF_DNS_API_TOKEN` on the Traefik container: not set up.

### real visitor address

Traefik replaces any `x-forwarded-for` from a peer it does not trust with the peer's address (checked on the-keep with a
whoami probe, 2026-12-01: a forged `1.2.3.4` was dropped). Behind the proxy that peer is a Cloudflare edge, so until
Traefik trusts Cloudflare every visitor looks like a Cloudflare address: rate limits and the login lock are shared by
everyone behind the same edge. Before the DNS flip, add Cloudflare's ranges (https://www.cloudflare.com/ips/) to
`entryPoints.websecure.forwardedHeaders.trustedIPs` in `/etc/dokploy/traefik/traefik.yml` and restart Traefik (every
homelab site blips for a few seconds), then set `PRODUCTION_TRUSTED_PROXY_HOPS=2`. Check with the forged-header probe
in "rate limits".

### cutover

1. Settings above added; a **verify** run green; the read-only checks done on the verification hosts.
2. Cloudflare: SSL/TLS Full (strict), origin certificate in Dokploy, `PRODUCTION_CERT=none`; Traefik trusts
   Cloudflare's ranges, `PRODUCTION_TRUSTED_PROXY_HOPS=2`; `PRODUCTION_WEB_REDIRECT_HOSTS=www.ceraghit.com`. The four
   records are DNS only with a 300 s TTL today, so resolvers drop the Vercel answers within 5 minutes of the change;
   once proxied, Cloudflare answers with its own addresses and an IP change at home never reaches visitors' caches.
3. Pause merges to `main`. Set `PROD_TARGET=dokploy`, then Actions, Deploy, Run workflow on `main` (verify **not**
   ticked). The production apps leave the verification hosts and their basic auth and take `ceraghit.com`,
   `www.ceraghit.com`, `dashboard.ceraghit.com`, `api.ceraghit.com`; the origin check must be green. Vercel still serves
   the public names and gets no new deploys from now on.
4. Check the origin before any visitor does, from outside the home network:
   `curl -k --resolve api.ceraghit.com:443:<home ip> https://api.ceraghit.com/health` (and `/` on `ceraghit.com`).
5. Cloudflare DNS, zone `ceraghit.com` (leave `cdn`, MX and the Resend SPF/DKIM records alone):

   | name | today | set to | proxy |
   | :-- | :-- | :-- | :-- |
   | `ceraghit.com` (`@`) | `A 76.76.21.21` | `CNAME home.findmalek.engineer` (Cloudflare flattens it at the apex) | proxied |
   | `www` | `CNAME cname.vercel-dns.com` | `CNAME home.findmalek.engineer` | proxied |
   | `api` | `CNAME cname.vercel-dns.com` | `CNAME home.findmalek.engineer` | proxied |
   | `dashboard` | `CNAME cname.vercel-dns.com` | `CNAME home.findmalek.engineer` | proxied |

6. Watch for an hour: run `uptime.yml` by hand; `https://api.ceraghit.com/health` says `production`; a dashboard login
   and a product photo upload (R2 CORS origins do not change); the forged-header probe; run one Trigger.dev task by hand
   (`CERAGHIT_API_URL` stays `https://api.ceraghit.com`, no change) and check its `job_runs` row; OpenObserve shows
   `ceraghit-*` traffic from the homelab. Resume merges: they now deploy to Dokploy.
7. After a few quiet days: confirm each Vercel project's Git integration is still disconnected (Settings, Git;
   `deploy.yml` stopped calling Vercel at step 3), then in a separate PR drop the Vercel job from `deploy.yml` and the
   `VERCEL_*` secrets.
8. Last, once nothing needs a fallback: copy anything still only in Vercel's env (compare with
   `vercel env ls production`) to the password manager, then delete the three Vercel **projects**
   `ceraghit-api|web|dashboard`. Not the team or account: the `findmalek.engineer` DNS zone, the DDNS behind
   `home.findmalek.engineer` and Traefik's `vercel` resolver live there.

### rollback

- Before the DNS flip: unset `PROD_TARGET` (or set `vercel`). Nothing public changed.
- A bad release on Dokploy: `ssh the-keep 'docker service rollback <service>'` (the swarm keeps the previous spec;
  service names in the deploy log) or set the previous `prod-<sha>` image in Dokploy and Deploy; then revert on `main`.
  Migrations are additive, so the older code runs on the newer schema.
- The homelab itself is the problem: Cloudflare records back to `A 76.76.21.21` and `CNAME cname.vercel-dns.com`,
  **DNS only** (Vercel terminates TLS itself), set `PROD_TARGET=vercel` and run Deploy so Vercel ships the current
  `main`. This is why the Vercel projects are deleted last.
- Data: unchanged, Neon point-in-time restore as in `docs/runbook.md`.

## migrations

Neon is migrated before the new code ships and a Vercel rollback keeps the new schema, so every migration must work with the
previous release: additive only (new tables, nullable columns or columns with a default, indexes, `ADD VALUE`, backfills).
To remove or reshape something, expand then contract over two releases: add the new column, backfill, ship code that reads
both; later drop the old one in its own PR, with a `-- destructive-ok: <reason>` line above the statement and the
`migration:destructive` label, which only the owner adds (`vars.ALLOW_DESTRUCTIVE_MIGRATION=true` for that deploy).
Only one open PR may add a migration at a time: the lowest PR number goes first, the next one waits, rebases on main and
runs `pnpm db:generate` again. `node scripts/check-migrations.mjs --base origin/main` checks a branch locally (the
`Migrations` workflow on PRs, and `deploy.yml` again before it touches Neon).

## photo storage (2.5 GB plan)

Every file sent to the bucket is a row in `uploads` (key, folder, bytes). The dashboard compresses each photo to WebP
(2400px long side, quality 0.86) before the direct upload, refuses an upload past `STORAGE_QUOTA_BYTES` (2.5 GB, in
`packages/sdk`) and shows the usage in Réglages. `POST /cron/media-cleanup` (bearer `CRON_SECRET`, daily, `cleanup-uploads` is an alias until the schedule moves) runs two tiers:

- abandoned: an upload in an image folder (`media/`, `products/`, `categories/`, `locations/`) never confirmed as media is deleted 48 h after signing
- unused: a confirmed library image nothing shows (no product, category or location, no `s3:` string, not pinned with `keep`) is marked `unused_since`, shown with a warning for its last 7 days and deleted 30 days after the mark; used again it is unmarked. Customer request photos follow the same 30 days
- never touched: referenced or pinned files, the original of a crop that is shown somewhere (`media.cropped_from_id`), bundled images, anything outside the image folders, keys in any `s3:` setting or registered in `STORAGE_REFERENCES` (`packages/orpc/src/lib/cleanup.ts`; other features that keep files in an image folder add their keys there)
- at most 200 files per run; rows go first (usage re-counted under a row lock), the R2 object after the commit, a failed removal is logged and counted in `errors`

Manual dry run, nothing is written or deleted (counts in the response and the `job_runs` row, keys in the api log):
`curl -X POST -H "authorization: Bearer $CRON_SECRET" "https://<api>/cron/media-cleanup?dryRun=1"`.
`cleanup-dev-bucket.yml` does the homelab bucket: files of closed PRs and anything older than 14 days except `staging/`
(staging is cleaned by the staging api's own run).

Jobs are `POST /cron/<name>` (bearer `CRON_SECRET`), each run is a row in `job_runs` and Réglages shows the last run of
every job with a stale warning. To add one, register it in `apps/api/src/cron.ts` and list it in
`packages/sdk/src/jobs.ts`. `release-holds` frees stock held by abandoned online checkouts; any scheduler can call it.

## rate limits

Limits are counted in the `rate_limits` table (fixed windows, shared by every api instance), keyed by the visitor's address:
login 5 failures per 15 min per address and 10 per hour per email, orders 10 per 10 min, order lookups 60 per 10 min,
unique piece requests 5 per hour, request photo uploads 12 per 10 min. Behind the `/api` proxy the api only sees the web
function, so the proxy forwards the real address in `x-ceraghit-client-ip` with `PROXY_SECRET`; the api ignores it without
the matching secret. The api never reads a client supplied `x-forwarded-for`: it uses the signed address, else the entry
of `x-forwarded-for` that its own edge appended, counted from the right (`TRUSTED_PROXY_HOPS`, default 0 = none), else
the socket address (one shared bucket when the host gives none). The web and dashboard proxies read the same header with
`TRUSTED_PROXY_HOPS` too (default 1). What each environment sets:

| environment | edge | api | web and dashboard |
| :-- | :-- | :-- | :-- |
| production (Vercel) | overwrites `x-forwarded-for` with the real address | `PROXY_SECRET`, `TRUSTED_PROXY_HOPS=1` (direct calls to the api origin) | `PROXY_SECRET`, default hops 1 |
| preview (homelab Traefik via Dokploy) | appends the peer it saw to `x-forwarded-for`, so the left entries are the client's | `PROXY_SECRET`, `TRUSTED_PROXY_HOPS=1` (the deploy script sets both) | `PROXY_SECRET`, default hops 1; set 2 if another proxy such as Cloudflare sits in front of Traefik |
| local, e2e, demo recorder | none | `APP_ENV=local` honours the rightmost `x-forwarded-for` entry, so fixtures and the recorder `ip` step pick their own address | no secret needed |

Choosing `TRUSTED_PROXY_HOPS` for an api behind Dokploy (`scripts/deploy/dokploy.mjs` reads `API_TRUSTED_PROXY_HOPS`, default 1):
Traefik alone in front of the api is 1, Cloudflare proxy (orange cloud) plus Traefik is 2. To check, call the api through its
public hostname from a known address with a forged header, `curl -H 'x-forwarded-for: 1.2.3.4' https://<api>/health`, then
read the client address the api logs or rate-limits on (a `rate_limits` row key, `select key from rate_limits order by 1 desc limit 5`
after a failed login). With the right count it is your real address and never `1.2.3.4`; if it is `1.2.3.4` the count is too low,
if it is a Cloudflare or Traefik address it is too high. Direct api callers depend on this number; calls through the web and
dashboard `/api` proxies carry the signed `x-ceraghit-client-ip` (`PROXY_SECRET`) and do not.

At the production cutover all three apps move to Dokploy together; `PRODUCTION_TRUSTED_PROXY_HOPS` sets the api and the
web and dashboard proxies to the same count (1 behind Traefik alone, 2 behind the Cloudflare proxy once Traefik trusts
Cloudflare's addresses). See "real visitor address" in "production on Dokploy".

Outside `APP_ENV=local` a spoofed `x-forwarded-for` therefore changes nothing. The daily cleanup also deletes counters older than a day. To unlock the owner right away:
`delete from rate_limits where key like 'login:%'`. Optional on top: Vercel WAF rate limiting rules.

## scheduled jobs

Every job is `POST /cron/<name>` on the api (bearer `CRON_SECRET`), idempotent, and records each run in `job_runs`;
Réglages shows the last run of each job and warns when one is stale. The endpoint doesn't care who calls it, so the
scheduler can change without touching the api.

| job | schedule (Africa/Tunis) | stale after |
| :-- | :-- | :-- |
| `cleanup-uploads` (abandoned uploads, unused library, rate limits, mail log) | daily 03:15 | 26 h |
| `media-cleanup` (the same cleanup without the aliases) | daily 03:30 | 26 h |
| `release-holds` (stock held by abandoned checkouts) | hourly :05 | 2 h |
| `track-shipments` (Aramex poll) | every 3 h | 4 h |
| `retry-mail` (failed Resend sends) | every 30 min | 90 min |
| `ai-usage-rollover` (closes the AI quota, monthly) | 1st, 00:05 | 32 days |

The schedule still calls `cleanup-uploads` and not `media-cleanup`, because the alias is what also sweeps `rate_limits`
and the mail log; moving the daily call to `media-cleanup` is a separate change.

Trigger.dev is the only scheduler. The GitHub cron `cleanup-uploads.yml` was removed (#302): running both was harmless
(idempotent) but wasteful. Confirm the last run under Réglages.

Every job whose handler is registered in `apps/api/src/cron.ts` has a task in `apps/jobs/src/schedules.ts`;
`media-cleanup` has a handler but no task yet (see above). `track-shipments` does nothing until shipping is switched to
Aramex with complete credentials.

`apps/jobs` is the scheduler: a Trigger.dev project on the self-hosted instance https://trigger.findmalek.engineer,
part of the Lyterion stack on the-keep (its `infra/` owns the compose file, its CI upgrades it). One `schedules.task`
per job, which only calls the endpoint; the api keeps the body, the advisory lock and the `job_runs` row. `trigger.dev`
and `@trigger.dev/sdk` are pinned to the server version (`4.7.3`) in `apps/jobs/package.json`: upgrade them with the
stack, never alone. `.github/workflows/jobs.yml` deploys `--env prod` on a merge to `main` that touches `apps/jobs/**`
or `packages/sdk/src/jobs.ts`.

To add a job: register the handler in `apps/api/src/cron.ts`, list it in `packages/sdk/src/jobs.ts`, then add its
`schedules.task` in `apps/jobs/src/schedules.ts` **once the endpoint answers** (a task calling a missing endpoint gets a
404 and aborts every run).

Owner setup, once:

1. Create the project "ceraghit" on https://trigger.findmalek.engineer, with a `prod` and a `staging` environment.
2. Set two variables per environment, in the Trigger webapp, nothing else: `CERAGHIT_API_URL` and `CRON_SECRET`. `prod`
   is `https://api.ceraghit.com` with the production secret; `staging` is `https://api.ceraghit.findmalek.engineer`
   with a different one. No database, bucket, mail, payment or vault credential ever reaches the homelab.
3. A personal access token (Trigger profile → access tokens) as the `production` environment secret
   `TRIGGER_ACCESS_TOKEN`, and the project ref (`proj_…`) as the repository variable `TRIGGER_PROJECT_REF`. Without
   both, `jobs.yml` skips.
4. Run each task once from the Trigger dashboard and check the `job_runs` row on Réglages.

The-keep down means no job runs: the stale warning makes it visible. The fallback is Vercel Cron, which sends `GET`
with `authorization: Bearer $CRON_SECRET`: add `crons: [{ path, schedule }]` to `apps/api/vercel.json` and accept `GET`
on `/cron/*` only when the `user-agent` is `vercel-cron/1.0`. Not enabled, and never alongside Trigger.dev: one
scheduler at a time.

## one-time setup

**Vercel, the short way**: `cp docs/production.env.example .env.production.local`, fill it in, `npx vercel@65.9.0 login`, then
`scripts/vercel-setup.sh <team-slug>`, then `scripts/github-setup.sh` for the GitHub `production` environment. It creates and links `ceraghit-api|web|dashboard`, disconnects their Git
integration and pushes the production env vars; it prints the project ids to put in GitHub. Then add the domains in each
project. The long way, by hand:

**Vercel** (team: yours, Pro): create three projects (`ceraghit-api|web|dashboard`) and set **Root Directory** to `apps/<app>` (with "include source files outside the root directory" on): `deploy.yml` runs the
CLI from the repo root, and running it inside `apps/<app>` breaks the monorepo file paths (`File does not exist: apps/api/node_modules/...`). `scripts/vercel-setup.sh` sets this for you. Settings → Git →
never connect (`git.deploymentEnabled` in each `apps/<app>/vercel.json` limits builds to `main` anyway); add the env vars below to each.
Domains: `ceraghit.com` (web, `www` redirects to it), `dashboard.ceraghit.com`, `api.ceraghit.com`.

**DNS for ceraghit.com** (Cloudflare, registrar and nameservers): add each domain in its Vercel project, then create the
records Vercel shows (apex `A 76.76.21.21`, subdomains `CNAME cname.vercel-dns.com`) as **DNS only** (grey cloud), since
Vercel terminates TLS. `cdn.ceraghit.com` is attached to the R2 bucket from the R2 dashboard (Custom domains), no record to
write by hand. Resend needs its SPF/DKIM records on the same zone, and `commandes@ceraghit.com` as `EMAIL_FROM`.

| project | env (Production only) |
| :-- | :-- |
| api | `APP_ENV=production`, `DEPLOY_ENV=production`, `DATABASE_URL` (Neon **pooled** url), `DB_POOL_MAX=5`, `WEB_URL`, `API_PUBLIC_URL`, `ONLINE_PAYMENTS=false` (no card gateway: `true` is refused at boot), `SEED_DEMO=false`, `BOOTSTRAP=false`, `S3_ENDPOINT`, `S3_REGION=auto`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_PUBLIC_URL`, `RESEND_API_KEY`, `EMAIL_FROM` (an address on a domain verified in Resend, `onboarding@resend.dev` is refused). `MAIL_REDIRECT_TO` stays unset, production refuses it, `PROXY_SECRET` (required, 24+ random characters), `SECRETS_KEY` (optional until a provider reads the vault, then required; vault master key, api only, see `docs/secrets.md`), `OPENOBSERVE_URL`, `OPENOBSERVE_ORG=default`, `OPENOBSERVE_USER`, `OPENOBSERVE_PASSWORD`, `OPENOBSERVE_STREAM=ceraghit`, `LOG_LEVEL=info` (telemetry, see below), optional `GLITCHTIP_DSN` and `GLITCHTIP_ENV=production` (error tracking, see below) |
| web | `APP_ENV=production`, `DEPLOY_ENV=production`, `API_URL` (api origin), `WEB_URL`, `S3_ENDPOINT`, `S3_PUBLIC_URL` (same values as the api: no keys; the CSP reads them at runtime, and `S3_PUBLIC_URL` must also be set at **build** time: `next.config.ts` turns it into `images.remotePatterns` so uploaded photos are resized by Next from the CDN host instead of served full size), `PROXY_SECRET` (same value as the api), `OPENOBSERVE_*` and `LOG_LEVEL` (same values as the api), optional `GLITCHTIP_DSN`, `GLITCHTIP_ENV=production`, and at build time `NEXT_PUBLIC_GLITCHTIP_DSN`, `NEXT_PUBLIC_GLITCHTIP_ENV=production` |
| dashboard | `APP_ENV=production`, `DEPLOY_ENV=production`, `API_URL`, `WEB_URL`, `S3_ENDPOINT`, `S3_PUBLIC_URL`, `PROXY_SECRET` (same value as the api), `OPENOBSERVE_*` and `LOG_LEVEL` (same values as the api), optional `GLITCHTIP_*` and `NEXT_PUBLIC_GLITCHTIP_*` as on web |

## observability

All three apps send traces, structured logs and business metrics to OpenObserve (`https://o2.findmalek.engineer`) over
OTLP/HTTP with basic auth, service names `ceraghit-api`, `ceraghit-web`, `ceraghit-dashboard`, tagged
`deployment.environment` (`local`, `pr-<n>`, `staging`, `production`). Nothing leaves while `OPENOBSERVE_URL`,
`OPENOBSERVE_USER` and `OPENOBSERVE_PASSWORD` are unset, and a missing value never blocks a boot (one warning line in
production).

- production: the five values come from `docs/production.env.example`, pushed by `scripts/vercel-setup.sh`; use the
  ingest-only service account `ceraghit-production`.
- previews and staging: repo variables `OPENOBSERVE_URL`, `OPENOBSERVE_ORG`, `OPENOBSERVE_STREAM` and secrets
  `OPENOBSERVE_USER`, `OPENOBSERVE_PASSWORD` (the `ceraghit-preview` account), read by `preview.yml` / `staging.yml`
  and passed to the Dokploy apps.
- dashboards, alerts and metric names: `docs/observability/README.md`, `dashboard.json` and `alerts.json`.
- error tracking (optional): GlitchTip, `docs/observability/glitchtip.md`. Env table:

| name | where | notes |
| :-- | :-- | :-- |
| `GLITCHTIP_DSN` | api, web, dashboard | unset = off; `APP_ENV=local` never starts it |
| `GLITCHTIP_ENV` | same | `preview` or `production`, must equal `APP_ENV` (boot refuses otherwise) |
| `NEXT_PUBLIC_GLITCHTIP_DSN`, `NEXT_PUBLIC_GLITCHTIP_ENV` | web, dashboard, build time | browser reporting; opens the CSP `connect-src` to the GlitchTip origin only when set |
| `GLITCHTIP_RELEASE`, `GLITCHTIP_SAMPLE_RATE` | optional | release defaults to the git sha |

  Production uses the `ceraghit-production` project DSN, previews and staging the `ceraghit-preview` one (repository secret
  `GLITCHTIP_DSN`, passed by `preview.yml` / `staging.yml` to `dokploy.mjs`, server side only).

**Neon**: one project, production branch; keep the pooled connection string as `DATABASE_URL`.

**Cloudflare R2**: bucket `ceraghit-prod`, a public custom domain (`cdn.<domain>`) for `S3_PUBLIC_URL`, an API token scoped
to that bucket, and a CORS rule allowing `PUT` from the dashboard **and the web** origins (product photos are uploaded by
the dashboard, customer photos on `/custom` by the storefront, both straight to the bucket; the web ones are limited to
5 MB and signed with their exact size and type). Exact rules, nothing else (no `*`, `GET`/`HEAD` only from the dashboard, for the tutorial videos: without that rule the hosted videos do not play at all, the api never sends CORS headers either):

```json
[{ "AllowedOrigins": ["https://ceraghit.com", "https://dashboard.ceraghit.com"], "AllowedMethods": ["PUT"], "AllowedHeaders": ["content-type"], "MaxAgeSeconds": 3600 },
 { "AllowedOrigins": ["https://dashboard.ceraghit.com"], "AllowedMethods": ["GET", "HEAD"], "MaxAgeSeconds": 3600 }]
```

**Garage** (the-keep): bucket `ceraghit-dev` with key `ceraghit-dev-key` (previews and local), CORS allowing `PUT` from
`*.ceraghit.findmalek.engineer` and `PUT`/`GET`/`HEAD` from `https://ceraghit.findmalek.engineer` (the wildcard does
not cover the staging storefront), and `GET` from the dashboard preview origins (one rule per origin: Garage sends the whole list
in `Access-Control-Allow-Origin` when a rule has several, which browsers refuse).

**DNS** (Vercel DNS, `findmalek.engineer`): `ceraghit` and `*.ceraghit` CNAME → `home.findmalek.engineer`.

**GitHub** repo variables: `PREVIEW_ENABLED=true` (previews) and later `DEPLOY_ENABLED=true` (production deploys, only once the `production` environment is complete), `DOKPLOY_PUBLIC_URL`, `PREVIEW_DOMAIN=ceraghit.findmalek.engineer`,
`PREVIEW_DB_HOST` (the-keep tailnet ip), `S3_ENDPOINT`, `PREVIEW_S3_BUCKET=ceraghit-dev`, `PREVIEW_ADMIN_EMAIL`, `PREVIEW_MAIL_REDIRECT_TO` (inbox that gets every preview email, still also kept in the preview's Mailpit),
`TURBO_API=https://turbo.findmalek.engineer`, `TURBO_TEAM=ceraghit`.
Repo secrets (preview scope): `DOKPLOY_API_KEY`, `TURBO_TOKEN`, `PREVIEW_ADMIN_PASSWORD`, `PREVIEW_MAILPIT_AUTH` (`user:password` for the preview mail UI), `PREVIEW_S3_ACCESS_KEY_ID`,
`PREVIEW_S3_SECRET_ACCESS_KEY`, optional `GHCR_READ_TOKEN`
(classic PAT `read:packages`), `PROJECT_TOKEN` (classic PAT `project`, for `project.yml`).
Production on Dokploy adds its own names: "settings to add" in "production on Dokploy".
`production` environment variables: `PRODUCTION_WEB_HOST`,
`PRODUCTION_API_HOST`, `PRODUCTION_DASHBOARD_HOST`, `ADMIN_EMAIL`, `TRIGGER_PROJECT_REF` (see "scheduled jobs"). `production` environment secrets: `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID_API|WEB|DASHBOARD`, `CRON_SECRET`,
`DATABASE_URL` (Neon, direct url for migrations), `ADMIN_PASSWORD`, `TRIGGER_ACCESS_TOKEN`.

## check before the first production deploy

- api on Vercel: `apps/api/api/index.ts` re-exports the fetch handler and `vercel.json` rewrites every path to it. Verify
  `/health` and a `/rpc` call on the first deploy; if the function entry needs another shape, only `apps/api/api` changes.

## security headers

- **web and dashboard** (`proxy.ts`, built by `buildCsp` in `packages/sdk/src/security.ts`): a nonce CSP per request
  (`script-src 'self' 'nonce-…' 'strict-dynamic'`, `style-src 'self' 'unsafe-inline'`, `frame-ancestors 'none'`,
  `object-src 'none'`), `Cross-Origin-Opener-Policy: same-origin`, and HSTS (`max-age=63072000; includeSubDomains; preload`)
  only when `APP_ENV=production`. The bucket hosts come from `S3_ENDPOINT` and `S3_PUBLIC_URL` (images and the presigned
  PUT), the dashboard also allows the storefront origin for catalogue photos (`WEB_URL`), `https://www.youtube-nocookie.com`
  frames and `https://i.ytimg.com` thumbnails (Aide page); forms may only target the app itself.
  Pages must stay dynamic (a prerendered page has no nonce).
- `CSP_REPORT_ONLY=true` on a web or dashboard app turns the policy into `Content-Security-Policy-Report-Only`
  (use it to try a new third party before enforcing).
- **api**: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, HSTS in production, `Cache-Control: no-store`
  on `/rpc`, `/v1`, `/health`, `/cron`. No `Access-Control-Allow-Origin` is ever sent: browsers only call the
  `/api` proxy of their own app. `/v1/docs`, `/v1/openapi.json` (and `/`, `/docs`) answer 404 in production, they stay on
  local and previews.
- **cookies**: the admin cookie is `HttpOnly; SameSite=Lax; Priority=High`, `Secure` outside local. It stays `Lax` and not
  `Strict` so a link to the dashboard from an email or chat keeps the session. The locale cookie is `Lax`, `Secure` in
  production; the currency cookie is only read (a local/preview testing aid).

## mail log

Every mail goes through `deliverMail` and leaves a row in `mail_log` (sent or failed, with the real recipient and the
body). Transient errors (network, 429, 5xx) are retried twice; a failure shows up under "Emails en échec" in the dashboard
with a banner until the owner resends or dismisses it. The same daily `cleanup-uploads` call deletes rows older than 90
days (bodies hold customer details).

## uptime and backups

- **uptime** (`.github/workflows/uptime.yml`, every 30 min, GitHub-hosted so it never depends on the-keep): api `/health`
  must answer `"env":"production"` and `"db":true`, the storefront `/` and `/shop` and the dashboard `/login` must be 200,
  and every certificate must have more than 14 days left. A failure opens or comments on one issue titled `production down`
  with the `incident` label; the next green run closes it. Skipped unless `vars.DEPLOY_ENABLED` is `true`.
- **database backup** (`.github/workflows/backup.yml`, Sundays 02:30 UTC): `pg_dump --format=custom` encrypted with `age`
  to `BACKUP_AGE_RECIPIENT`, uploaded to the `ceraghit-backup` R2 bucket as `db/YYYY-MM-DD.dump.age`. Keep the age private
  key offline with the owner.
- **media backup**: the same run syncs `ceraghit-prod` to `ceraghit-backup/media/` and moves deletions to
  `media-deleted/<date>/` so an accidental delete is recoverable for 90 days.
- **restore drill**: restore the last dump into a Neon branch (`pg_restore`), point a local api at it read-only, count
  orders, products and media, then delete the branch. Do it once and note the date in the handover docs.
- GitHub secrets in the `production` environment: `BACKUP_S3_ENDPOINT`, `BACKUP_S3_ACCESS_KEY_ID`,
  `BACKUP_S3_SECRET_ACCESS_KEY`, and the source `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`.
  Variables: `BACKUP_AGE_RECIPIENT`, optional `BACKUP_S3_BUCKET` (default `ceraghit-backup`), `PRODUCTION_API_HOST`,
  `PRODUCTION_WEB_HOST`, `PRODUCTION_DASHBOARD_HOST`.

### backup setup, what the owner adds

A failed scheduled backup opens (or comments on) one issue titled `backup failed`; the first step of the run lists any
missing setting by name and fails before dumping anything. Add these in GitHub, Settings, Environments, `production`
(names only, values never go in the repo or an issue):

- Secrets: `DATABASE_URL`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`, `S3_ENDPOINT`,
  `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
- Variable: `BACKUP_AGE_RECIPIENT`, the age **public** key (`age1...`, made with `age-keygen`; keep the private key offline).
  Optional `BACKUP_S3_BUCKET` (default `ceraghit-backup`, a bucket separate from `ceraghit-prod`).

Then run the workflow once with "Run workflow" and check that `db/<date>.dump.age` exists in the backup bucket. Manual
runs do not open the issue, only scheduled ones.

## vercel free-tier cpu

The Hobby team has 4 h/month of Fluid Active CPU, **shared by every project of the team**; going over pauses them all, shop
included. Measured 26 Oct to 25 Nov: 3 h 36 used, `ceraghit-api` 47 min, `ceraghit-web` 47 min, `ceraghit-dashboard` 4 min.

- the storefront pages are `force-dynamic` (CSP nonce), so each page view, bots included, re-renders. The public reads
  in `apps/web/lib/api.ts` (product pages included) go through `unstable_cache` (1 h, shared data cache, errors not cached). After an admin write or
  a new order (a released hold included) the api calls `POST /api/revalidate` on the shop (bearer `PROXY_SECRET`), so edits show at once. Checkout
  re-validates every piece server-side, so a stale list cannot sell something gone. An expired entry is still served once
  while it refreshes, so a change nothing announced (an edit made straight in the database) can show late after a quiet spell.
- api cold starts: `build:vercel` splits the bundle, and react-email, the AI SDK and the telemetry SDK are imported only
  when used (about half the CPU of a cold start). Keep heavy, rarely used libraries behind `await import()` of a module of
  ours (split chunks do not give named exports for a CommonJS package imported directly).
- links do not prefetch (`Link` in `apps/web/i18n/navigation.ts`): every page is rendered per request, so one `/shop` view
  used to run about 50 functions. Opt a link back in with `prefetch` only if its target is static.
- share cards (`opengraph-image`) are cached by the CDN for a day; the proxy strips their cookie so it can.
- polling and probes: dashboard polls every 2 to 5 min, uptime every 30 min, `retry-mail` every 30 min.
- bots (not in code, set on the web project's Firewall): AI Crawlers deny, AI Assistants log, Bot Protection log, and a
  rate limit of 300 requests per minute per IP on `^(/(en|ar|fr))?/(shop|product)(/.*)?$` (Next prefetches product
  pages, so keep it generous). Bot Protection stays on log: set to challenge it would fail `uptime.yml`, which curls the
  shop. Two more rules: deny paths ending `.php` or starting `/wp-` and the SemrushBot agent; challenge AS50300 and
  AS132203 (datacentre crawlers seen posing as browsers).
- check: Team usage, Fluid Active CPU by project, daily bars. Runtime logs of `ceraghit-api` (Hobby keeps 1 h): the
  `POST /rpc/public/{site/images,catalog/*}` bursts should be about one per read per hour (more after a deploy or an edit).
