#!/usr/bin/env node
// Per-PR previews, the permanent staging and production (once `PROD_TARGET=dokploy`) on the-keep through the Dokploy API,
// see docs/deploy.md.
import { randomBytes } from "node:crypto"
import { appendFileSync } from "node:fs"
import { checkProductionEnv, productionEnv, redirectHosts } from "./production-env.mjs"

const MODE = process.argv[2]
const COMMENT_MARKER = "<!-- ceraghit-preview -->"
const PREVIEW_PROJECT = "ceraghit-previews"
const STAGING_PROJECT = "ceraghit-staging"
const PRODUCTION_PROJECT = "ceraghit-production"
const POLL_INTERVAL_MS = 5_000
const POLL_TIMEOUT_MS = 15 * 60_000
const COMMENT_TITLE =
  "**Preview deployments** on the-keep (Dokploy). Learn more in [docs/deploy.md](../blob/main/docs/deploy.md)."
const IMAGE = (app, tag) => `ghcr.io/findmalek/ceraghit-${app}:${tag}`
const MAILPIT_IMAGE = "axllent/mailpit:v1.33.1"

function requireEnv(name) {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

const DOKPLOY_URL = requireEnv("DOKPLOY_URL").replace(/\/$/, "")
const DOKPLOY_API_KEY = requireEnv("DOKPLOY_API_KEY")

async function dokploy(path, body) {
  const isQuery = body === undefined
  const res = await fetch(`${DOKPLOY_URL}/api/${path}`, {
    method: isQuery ? "GET" : "POST",
    headers: { "x-api-key": DOKPLOY_API_KEY, "content-type": "application/json" },
    body: isQuery ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`dokploy ${path} ${res.status}: ${text}`)
  return text ? JSON.parse(text) : null
}

const query = (path, params) => dokploy(`${path}?${new URLSearchParams(params)}`)

async function findProject(name) {
  const projects = await dokploy("project.all")
  return projects.find((p) => p.name === name) ?? null
}

async function ensureEnvironment(projectName) {
  let project = await findProject(projectName)
  if (!project) {
    await dokploy("project.create", {
      name: projectName,
      description: "managed by ceraghit scripts/deploy/dokploy.mjs",
    })
    project = await findProject(projectName)
  }
  const environment = project?.environments?.[0]
  if (!environment) throw new Error(`no environment in project ${projectName}`)
  return { ...environment, projectId: project.projectId, projectName }
}

function parseEnvBlock(text) {
  return Object.fromEntries(
    (text ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  )
}

const envText = (vars) =>
  Object.entries(vars)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${v}`)
    .join("\n")

// project.all can hide postgres services from an api key, so the id is also kept in the api app's env.
async function storedPostgresId(environment, apiAppName) {
  const app = environment.applications?.find((a) => a.name === apiAppName)
  if (!app) return null
  const { env } = await query("application.one", { applicationId: app.applicationId })
  return parseEnvBlock(env).CERAGHIT_DB_POSTGRES_ID ?? null
}

async function ensurePostgres(environment, name, apiAppName) {
  const knownId =
    (await storedPostgresId(environment, apiAppName)) ?? environment.postgres?.find((p) => p.name === name)?.postgresId
  if (knownId) return query("postgres.one", { postgresId: knownId })
  const created = await dokploy("postgres.create", {
    name,
    appName: name,
    databaseName: "ceraghit",
    databaseUser: "ceraghit",
    databasePassword: randomBytes(18).toString("hex"),
    dockerImage: "postgres:17-alpine",
    environmentId: environment.environmentId,
  })
  const postgresId =
    created?.postgresId ??
    (await ensureEnvironment(environment.projectName)).postgres.find((p) => p.name === name)?.postgresId
  await dokploy("postgres.deploy", { postgresId })
  return query("postgres.one", { postgresId })
}

const postgresUrl = (pg) =>
  `postgresql://${pg.databaseUser}:${pg.databasePassword}@${pg.appName}:5432/${pg.databaseName}`

async function ensureApplication(environment, name) {
  const existing = environment.applications?.find((a) => a.name === name)
  if (existing) return existing
  await dokploy("application.create", { name, appName: name, environmentId: environment.environmentId })
  const fresh = await ensureEnvironment(environment.projectName)
  const app = fresh.applications.find((a) => a.name === name)
  if (!app) throw new Error(`application ${name} was not created`)
  return app
}

async function ensureDomain(applicationId, host, port) {
  const domains = await query("domain.byApplicationId", { applicationId })
  if (domains.some((d) => d.host === host)) return
  await dokploy("domain.create", {
    host,
    port,
    https: true,
    certificateType: "letsencrypt",
    applicationId,
    domainType: "application",
  })
}

async function appEnv(environment, name) {
  const app = environment.applications?.find((a) => a.name === name)
  return app ? parseEnvBlock((await query("application.one", { applicationId: app.applicationId })).env) : {}
}

/** Basic auth in front of every host of the app (verification), or none. Dokploy strips the header before the app. */
async function syncBasicAuth(applicationId, auth) {
  const { security = [] } = await query("application.one", { applicationId })
  const username = auth?.slice(0, auth.indexOf(":"))
  const password = auth?.slice(auth.indexOf(":") + 1)
  const kept = auth ? security.find((s) => s.username === username) : undefined
  if (auth && kept) await dokploy("security.update", { securityId: kept.securityId, username, password })
  else if (auth) await dokploy("security.create", { applicationId, username, password })
  for (const s of security) if (s !== kept) await dokploy("security.delete", { securityId: s.securityId })
}

/** Exactly these hosts: verification hosts are dropped when the live ones take over, and the other way round. */
async function syncDomains(applicationId, hosts, port, certificateType) {
  const domains = await query("domain.byApplicationId", { applicationId })
  const wanted = (d) => hosts.includes(d.host) && d.certificateType === certificateType && d.port === port
  // Create first: a live host whose certificate type changes keeps routing until its replacement exists.
  for (const host of hosts) {
    if (domains.some((d) => d.host === host && wanted(d))) continue
    await dokploy("domain.create", {
      host,
      port,
      https: true,
      certificateType,
      applicationId,
      domainType: "application",
    })
  }
  for (const d of domains) if (!wanted(d)) await dokploy("domain.delete", { domainId: d.domainId })
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

async function syncRedirects(applicationId, aliases, host) {
  const { redirects = [] } = await query("application.one", { applicationId })
  const wanted = aliases.map((alias) => ({
    regex: `^https?://${escapeRegex(alias)}/(.*)`,
    replacement: `https://${host}/\${1}`,
    permanent: true,
  }))
  const same = (r, w) => r.regex === w.regex && r.replacement === w.replacement && r.permanent === w.permanent
  for (const r of redirects)
    if (!wanted.some((w) => same(r, w))) await dokploy("redirects.delete", { redirectId: r.redirectId })
  for (const w of wanted)
    if (!redirects.some((r) => same(r, w))) await dokploy("redirects.create", { applicationId, ...w })
}

/** Production only: auth, hosts, aliases, and a rolling update that keeps the old container until the new one is healthy. */
async function configureProduction(applicationId, app) {
  const { auth, certificateType, aliases = [] } = app.production
  const hosts = [app.host, ...aliases]
  // The verification hosts serve production data: auth exists before they do, and goes only after they are gone.
  if (auth) {
    await syncBasicAuth(applicationId, auth)
    await syncDomains(applicationId, hosts, app.port, certificateType)
  } else {
    await syncDomains(applicationId, hosts, app.port, certificateType)
    await syncBasicAuth(applicationId, auth)
  }
  await syncRedirects(applicationId, aliases, app.host)
  await dokploy("application.update", {
    applicationId,
    updateConfigSwarm: { Parallelism: 1, Order: "start-first", FailureAction: "rollback" },
  })
}

async function deployApp(environment, app) {
  const { applicationId } = await ensureApplication(environment, app.name)
  // Only a long-lived read token: Dokploy keeps registry logins for the whole box, and a workflow's own token expires
  // with the run, after which every pull on the-keep (other apps too) gets "denied". Without one, pull anonymously.
  const token = app.publicImage ? undefined : process.env.GHCR_READ_TOKEN
  await dokploy("application.saveDockerProvider", {
    applicationId,
    dockerImage: app.image,
    registryUrl: token ? "ghcr.io" : null,
    username: token ? requireEnv("GHCR_USERNAME") : null,
    password: token ?? null,
  })
  await dokploy("application.saveEnvironment", {
    applicationId,
    env: envText(app.env),
    buildArgs: null,
    buildSecrets: null,
    createEnvFile: false,
  })
  if (app.production) await configureProduction(applicationId, app)
  else await ensureDomain(applicationId, app.host, app.port)
  await dokploy("application.deploy", { applicationId })
  const { appName } = await query("application.one", { applicationId })
  return { ...app, applicationId, appName, projectId: environment.projectId, status: "building" }
}

async function waitForApps(deployed, onChange) {
  const started = Date.now()
  const pending = new Map(deployed.map((d) => [d.applicationId, d]))
  while (pending.size > 0) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
    for (const [id, app] of pending) {
      const { applicationStatus } = await query("application.one", { applicationId: id })
      if (applicationStatus === "done" || applicationStatus === "error") {
        app.status = applicationStatus === "done" ? "ready" : "failed"
        pending.delete(id)
        await onChange()
      }
    }
    if (Date.now() - started > POLL_TIMEOUT_MS) {
      for (const app of pending.values()) app.status = "failed"
      await onChange()
      break
    }
  }
  return deployed.every((d) => d.status === "ready")
}

/** Registry pulls from the home connection time out now and then: an app that failed gets one more deploy. */
async function waitWithRetry(deployed, onChange) {
  if (await waitForApps(deployed, onChange)) return true
  const failed = deployed.filter((d) => d.status === "failed")
  for (const app of failed) {
    console.warn(`${app.label} failed, deploying it once more`)
    app.status = "building"
    await dokploy("application.deploy", { applicationId: app.applicationId })
  }
  await onChange()
  await waitForApps(failed, onChange)
  return deployed.every((d) => d.status === "ready")
}

/**
 * OpenObserve and GlitchTip from whatever the calling workflow passed: the preview accounts for previews and staging,
 * the production ones (only ever mapped in the production job of deploy.yml) for production.
 */
function telemetryEnv(appEnv) {
  return {
    OPENOBSERVE_URL: process.env.OPENOBSERVE_URL,
    OPENOBSERVE_ORG: process.env.OPENOBSERVE_ORG,
    OPENOBSERVE_USER: process.env.OPENOBSERVE_USER,
    OPENOBSERVE_PASSWORD: process.env.OPENOBSERVE_PASSWORD,
    OPENOBSERVE_STREAM: process.env.OPENOBSERVE_STREAM,
    // GlitchTip: GLITCHTIP_ENV must equal APP_ENV or the api refuses to boot. Without a DSN nothing is set.
    ...(process.env.GLITCHTIP_DSN
      ? { GLITCHTIP_DSN: process.env.GLITCHTIP_DSN, GLITCHTIP_ENV: appEnv === "production" ? "production" : "preview" }
      : {}),
    LOG_LEVEL: process.env.LOG_LEVEL || "info",
  }
}

/** The api goes first: web and dashboard reach it by its swarm service name on dokploy-network. */
async function deployAll(environment, { tag, hosts, apiEnv, mailAuth, frontEnv = {}, proxySecret, production }) {
  const suffix = tag.startsWith("pr-") ? `-${tag}` : ""
  const urls = Object.fromEntries(Object.entries(hosts).map(([k, h]) => [k, `https://${h}`]))
  // Shared by the three apps so the api trusts the visitor address the web and dashboard proxies forward. Production
  // keeps one across deploys (the api also uses it to refresh the shop cache), previews get a fresh one.
  proxySecret ??= randomBytes(24).toString("hex")
  // The api sends over the internal network, so only the UI and the read api sit behind the basic auth.
  const mail =
    hosts.mail && mailAuth
      ? await deployApp(environment, {
          name: `ceraghit-mail${suffix}`,
          label: "mail",
          image: MAILPIT_IMAGE,
          publicImage: true,
          host: hosts.mail,
          port: 8025,
          env: { MP_MAX_MESSAGES: "2000", MP_UI_AUTH: mailAuth, MP_SEND_API_AUTH_ACCEPT_ANY: "true" },
        })
      : null
  const api = await deployApp(environment, {
    name: `ceraghit-api${suffix}`,
    label: "api",
    image: IMAGE("api", tag),
    host: hosts.api,
    port: 3001,
    production,
    env: {
      NODE_ENV: "production",
      WEB_URL: urls.web,
      API_PUBLIC_URL: urls.api,
      PROXY_SECRET: proxySecret,
      // 1 = Traefik alone in front; 2 = Cloudflare proxy + Traefik. How to pick: "rate limits" in docs/deploy.md.
      TRUSTED_PROXY_HOPS: process.env.API_TRUSTED_PROXY_HOPS || "1",
      MAILPIT_URL: mail ? `http://${mail.appName}:8025` : undefined,
      ...telemetryEnv(apiEnv.APP_ENV),
      ...apiEnv,
    },
  })
  const front = {
    API_URL: `http://${api.appName}:3001`,
    WEB_URL: urls.web,
    APP_ENV: apiEnv.APP_ENV,
    DEPLOY_ENV: apiEnv.DEPLOY_ENV || tag,
    PROXY_SECRET: proxySecret,
    S3_ENDPOINT: process.env.S3_ENDPOINT,
    ...telemetryEnv(apiEnv.APP_ENV),
    ...frontEnv,
  }
  const web = await deployApp(environment, {
    name: `ceraghit-web${suffix}`,
    label: "web",
    image: IMAGE("web", tag),
    host: hosts.web,
    port: 3000,
    production: production && { ...production, aliases: production.webAliases },
    env: front,
  })
  const dashboard = await deployApp(environment, {
    name: `ceraghit-dashboard${suffix}`,
    label: "dashboard",
    image: IMAGE("dashboard", tag),
    host: hosts.dashboard,
    port: 3002,
    production,
    env: front,
  })
  return mail ? [web, dashboard, api, mail] : [web, dashboard, api]
}

/** Previews never get live keys: the gateway is always the demo checkout. */
function previewApiEnv() {
  return {
    APP_ENV: "preview",
    ADMIN_EMAIL: process.env.ADMIN_EMAIL,
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
    // Demo environments: the secret stays the source of truth. Production never sets this, see docs/deploy.md.
    ADMIN_PASSWORD_ROTATE: "true",
    MAIL_REDIRECT_TO: process.env.MAIL_REDIRECT_TO,
    S3_ENDPOINT: process.env.S3_ENDPOINT,
    S3_REGION: process.env.S3_REGION || "garage",
    S3_BUCKET: process.env.PREVIEW_S3_BUCKET,
    S3_ACCESS_KEY_ID: process.env.PREVIEW_S3_ACCESS_KEY_ID,
    S3_SECRET_ACCESS_KEY: process.env.PREVIEW_S3_SECRET_ACCESS_KEY,
    BOOTSTRAP: "true",
    SEED_DEMO: "true",
  }
}

const STATUS = { building: "🔄 Building", ready: "✅ Ready", failed: "❌ Failed", deleted: "🗑 Deleted" }

function renderAccess(access) {
  if (!access) return []
  return [
    "",
    `**Preview access** · \`${access.tag}\``,
    "",
    "| | |",
    "| :-- | :-- |",
    `| Dashboard login | https://${access.dashboardHost} · \`${access.email}\` / \`${access.password}\` |`,
    `| Payments | ${access.payments} |`,
    `| Database (LAN / tailnet) | \`${access.databaseUrl}\` |`,
    `| psql on the server | \`pnpm db:shell ${access.tag}\` |`,
    `| Drizzle Studio | \`DATABASE_URL='${access.databaseUrl}' pnpm db:studio\` |`,
    `| Uploads | \`${access.bucket}/${access.tag}/\` on ${access.s3} |`,
    `| API docs | https://${access.apiHost}/v1/docs |`,
    ...(access.mailHost
      ? [`| Mail catcher | https://${access.mailHost} (basic auth, \`PREVIEW_MAILPIT_AUTH\`) |`]
      : []),
    "",
    "<sub>Seeded with the real catalogue and two months of demo orders in TND and EUR. Everything here is deleted when the PR closes.</sub>",
  ]
}

function renderComment(rows, access) {
  const updated = new Date().toLocaleString("en-GB", {
    timeZone: "Africa/Tunis",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  })
  const lines = rows.map((row) => {
    const inspect = row.applicationId
      ? ` ([Inspect](${DOKPLOY_URL}/dashboard/project/${row.projectId}/services/application/${row.applicationId}))`
      : ""
    const preview = row.status === "ready" && row.host ? `[Visit preview](https://${row.host})` : ""
    return `| **${row.label}** | ${STATUS[row.status]}${inspect} | ${preview} | ${updated} |`
  })
  return [
    COMMENT_MARKER,
    COMMENT_TITLE,
    "",
    "| App | Status | Preview | Updated (Tunis) |",
    "| :--- | :----- | :------ | :------ |",
    ...lines,
    ...renderAccess(access),
  ].join("\n")
}

async function github(path, init = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${requireEnv("GITHUB_TOKEN")}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
  })
  if (!res.ok) throw new Error(`github ${path} ${res.status}: ${await res.text()}`)
  return res.status === 204 ? null : res.json()
}

async function upsertComment(body) {
  const repo = requireEnv("GITHUB_REPOSITORY")
  const pr = requireEnv("PR_NUMBER")
  const comments = await github(`/repos/${repo}/issues/${pr}/comments?per_page=100`)
  const existing = comments.find((c) => c.body?.startsWith(COMMENT_MARKER))
  if (existing) {
    await github(`/repos/${repo}/issues/comments/${existing.id}`, { method: "PATCH", body: JSON.stringify({ body }) })
  } else {
    await github(`/repos/${repo}/issues/${pr}/comments`, { method: "POST", body: JSON.stringify({ body }) })
  }
}

/** A GitHub deployment per PR, so the PR shows a "View deployment" button like Vercel's does. */
async function markDeployment(pr, state, url) {
  const repo = requireEnv("GITHUB_REPOSITORY")
  const environment = `preview-pr-${pr}`
  if (state === "success" || state === "failure") {
    const deployment = await github(`/repos/${repo}/deployments`, {
      method: "POST",
      body: JSON.stringify({
        ref: process.env.HEAD_SHA || requireEnv("GITHUB_SHA"),
        environment,
        auto_merge: false,
        required_contexts: [],
        transient_environment: true,
        description: "Preview on the-keep",
      }),
    })
    await github(`/repos/${repo}/deployments/${deployment.id}/statuses`, {
      method: "POST",
      body: JSON.stringify({ state, environment_url: url, auto_inactive: true }),
    })
    return
  }
  const deployments = await github(`/repos/${repo}/deployments?environment=${environment}&per_page=100`)
  for (const d of deployments) {
    await github(`/repos/${repo}/deployments/${d.id}/statuses`, {
      method: "POST",
      body: JSON.stringify({ state: "inactive" }),
    })
  }
}

const previewHosts = (pr, domain) => ({
  web: `pr-${pr}.${domain}`,
  dashboard: `pr-${pr}-dashboard.${domain}`,
  api: `pr-${pr}-api.${domain}`,
  mail: `mail-pr-${pr}.${domain}`,
})

/** Previews publish their database on 15000 + PR number: LAN and tailnet only, the router forwards nothing there. */
const previewDbPort = (pr) => 15000 + (Number(pr) % 1000)

/** One admin per preview, generated on the first deploy and kept in the api app's env for the PR's lifetime. */
async function previewAdmin(environment, apiAppName, pr) {
  const app = environment.applications?.find((a) => a.name === apiAppName)
  const current = app ? parseEnvBlock((await query("application.one", { applicationId: app.applicationId })).env) : {}
  return {
    email: current.ADMIN_EMAIL || `admin.pr${pr}@ceraghit.test`,
    password: current.ADMIN_PASSWORD || randomBytes(12).toString("base64url"),
  }
}

async function previewUp() {
  const pr = requireEnv("PR_NUMBER")
  const tag = `pr-${pr}`
  const mailAuth = process.env.PREVIEW_MAILPIT_AUTH
  if (!mailAuth) console.warn("PREVIEW_MAILPIT_AUTH is not set: this preview has no mail catcher")
  const hosts = previewHosts(pr, requireEnv("PREVIEW_DOMAIN"))
  if (!mailAuth) delete hosts.mail
  const environment = await ensureEnvironment(PREVIEW_PROJECT)
  await upsertComment(
    renderComment(Object.keys(hosts).map((label) => ({ label, host: hosts[label], status: "building" }))),
  )
  const pg = await ensurePostgres(environment, `ceraghit-db-${tag}`, `ceraghit-api-${tag}`)
  const port = previewDbPort(pr)
  if (pg.externalPort !== port)
    await dokploy("postgres.saveExternalPort", { postgresId: pg.postgresId, externalPort: port })
  const admin = await previewAdmin(environment, `ceraghit-api-${tag}`, pr)
  const access = {
    tag,
    ...admin,
    databaseUrl: `postgresql://${pg.databaseUser}:${pg.databasePassword}@${requireEnv("PREVIEW_DB_HOST")}:${port}/${pg.databaseName}`,
    bucket: process.env.PREVIEW_S3_BUCKET || "(no bucket)",
    s3: process.env.S3_ENDPOINT || "",
    apiHost: hosts.api,
    dashboardHost: hosts.dashboard,
    mailHost: hosts.mail,
    payments: "demo gateway (pick paid or failed)",
  }
  const deployed = await deployAll(environment, {
    tag,
    hosts,
    mailAuth,
    apiEnv: {
      ...previewApiEnv(),
      ADMIN_EMAIL: admin.email,
      ADMIN_PASSWORD: admin.password,
      DATABASE_URL: postgresUrl(pg),
      CERAGHIT_DB_POSTGRES_ID: pg.postgresId,
      DEPLOY_ENV: tag,
    },
  })
  await upsertComment(renderComment(deployed))
  const ok = await waitWithRetry(deployed, () =>
    upsertComment(renderComment(deployed, deployed.every((d) => d.status === "ready") ? access : undefined)),
  )
  await markDeployment(pr, ok ? "success" : "failure", `https://${hosts.web}`).catch((e) =>
    console.warn("deployment status", e.message),
  )
  if (!ok) process.exitCode = 1
}

async function previewDown() {
  const tag = `pr-${requireEnv("PR_NUMBER")}`
  const project = await findProject(PREVIEW_PROJECT)
  const environment = project?.environments?.[0]
  if (!environment) return
  const postgresId = await storedPostgresId(environment, `ceraghit-api-${tag}`)
  const rows = []
  for (const app of environment.applications ?? []) {
    if (!app.name.endsWith(`-${tag}`)) continue
    await dokploy("application.delete", { applicationId: app.applicationId })
    rows.push({ label: app.name.replace(/^ceraghit-/, "").replace(`-${tag}`, ""), status: "deleted" })
  }
  if (postgresId) await dokploy("postgres.remove", { postgresId })
  if (rows.length) await upsertComment(renderComment(rows))
  await markDeployment(requireEnv("PR_NUMBER"), "inactive").catch((e) => console.warn("deployment status", e.message))
}

async function commentFailed() {
  await upsertComment(renderComment(["web", "dashboard", "api"].map((label) => ({ label, status: "failed" }))))
}

/** Permanent staging: `main` on fixed hosts with its own database. Same guards as a preview, never live payments. */
async function staging() {
  const tag = requireEnv("IMAGE_TAG")
  const hosts = {
    web: requireEnv("STAGING_WEB_HOST"),
    dashboard: requireEnv("STAGING_DASHBOARD_HOST"),
    api: requireEnv("STAGING_API_HOST"),
  }
  const environment = await ensureEnvironment(STAGING_PROJECT)
  const pg = await ensurePostgres(environment, "ceraghit-db", "ceraghit-api")
  const deployed = await deployAll(environment, {
    tag,
    hosts,
    apiEnv: {
      ...previewApiEnv(),
      DATABASE_URL: postgresUrl(pg),
      CERAGHIT_DB_POSTGRES_ID: pg.postgresId,
      DEPLOY_ENV: "staging",
    },
  })
  const ok = await waitWithRetry(deployed, async () => {})
  for (const d of deployed) console.info(`${d.label}: ${d.status} https://${d.host}`)
  if (!ok) process.exitCode = 1
}

/**
 * Production: Neon, R2 and Resend from the GitHub `production` environment, no database of its own and none of the
 * preview helpers. `PRODUCTION_VERIFY=true` puts the same apps on verification hosts behind basic auth before the DNS
 * cutover; a live run drops those hosts and the auth again. Runbook: "production on Dokploy" in docs/deploy.md.
 */
async function production() {
  const problems = checkProductionEnv(process.env)
  if (problems.length) {
    for (const p of problems) console.error(`::error::${p}`)
    process.exitCode = 1
    return
  }
  const verify = process.env.PRODUCTION_VERIFY === "true"
  const hosts = {
    web: process.env.PROD_WEB_HOST,
    dashboard: process.env.PROD_DASHBOARD_HOST,
    api: process.env.PROD_API_HOST,
  }
  const environment = await ensureEnvironment(PRODUCTION_PROJECT)
  // PROD_TARGET can be unset during a rollback while the apps still hold the live names: verify would take them.
  const liveHost = process.env.PRODUCTION_LIVE_WEB_HOST
  const web = environment.applications?.find((a) => a.name === "ceraghit-web")
  if (verify && liveHost && web) {
    const domains = await query("domain.byApplicationId", { applicationId: web.applicationId })
    if (domains.some((d) => d.host === liveHost)) {
      console.error(`::error::ceraghit-web still serves ${liveHost}: verify would take the live site off`)
      process.exitCode = 1
      return
    }
  }
  const current = await appEnv(environment, "ceraghit-api")
  const { api, front } = productionEnv(process.env)
  const deployed = await deployAll(environment, {
    tag: requireEnv("IMAGE_TAG"),
    hosts,
    apiEnv: api,
    frontEnv: front,
    proxySecret: process.env.PROXY_SECRET || current.PROXY_SECRET,
    production: {
      auth: verify ? process.env.PRODUCTION_VERIFY_AUTH : undefined,
      certificateType: process.env.PRODUCTION_CERT || "letsencrypt",
      webAliases: verify ? [] : redirectHosts(process.env.PROD_WEB_REDIRECT_HOSTS),
    },
  })
  const ok = await waitWithRetry(deployed, async () => {})
  for (const d of deployed) console.info(`${d.label}: ${d.status} https://${d.host} (service ${d.appName})`)
  // The workflow checks on the swarm that each service really runs the new image (a failed start rolls back).
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `services=${deployed.map((d) => `${d.label}=${d.appName}=${d.image}`).join(" ")}\n`,
    )
  if (!ok) process.exitCode = 1
}

const MODES = {
  "preview-up": previewUp,
  "preview-down": previewDown,
  "comment-failed": commentFailed,
  staging,
  production,
}
const run = MODES[MODE]
if (!run) {
  console.error(`unknown mode "${MODE}", expected ${Object.keys(MODES).join(" | ")}`)
  process.exit(1)
}
await run()
