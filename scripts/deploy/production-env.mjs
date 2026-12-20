// Production on Dokploy (`dokploy.mjs production`): what the three apps get, built only from the GitHub `production`
// environment. Kept apart from dokploy.mjs so the guards are testable without a Dokploy server.

/** Secrets and variables the production apps cannot boot or work without. Names only ever reach a log line. */
export const PRODUCTION_REQUIRED = [
  "IMAGE_TAG",
  "PROD_WEB_HOST",
  "PROD_API_HOST",
  "PROD_DASHBOARD_HOST",
  "DATABASE_URL",
  "S3_ENDPOINT",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "S3_PUBLIC_URL",
  "RESEND_API_KEY",
  "EMAIL_FROM",
  "SECRETS_KEY",
  "CRON_SECRET",
]

const CERTIFICATE_TYPES = ["letsencrypt", "none"]

function hostOf(value) {
  try {
    return new URL(value).hostname
  } catch {
    return null
  }
}

/** Every reason not to deploy, as text without any value in it. Empty means go. */
export function checkProductionEnv(env) {
  const problems = []
  const verify = env.PRODUCTION_VERIFY === "true"
  const missing = PRODUCTION_REQUIRED.filter((name) => !env[name])
  if (verify && !env.PRODUCTION_VERIFY_AUTH) missing.push("PRODUCTION_VERIFY_AUTH")
  if (missing.length) problems.push(`missing in the GitHub production environment: ${missing.join(", ")}`)
  if (verify && env.PROD_TARGET === "dokploy")
    problems.push("verify would move the live apps to the verification hosts: PROD_TARGET is already dokploy")
  if (verify && env.PRODUCTION_VERIFY_AUTH && !/^[^:]+:.+$/.test(env.PRODUCTION_VERIFY_AUTH))
    problems.push("PRODUCTION_VERIFY_AUTH must be user:password")
  // The homelab runs staging and previews next to production: refuse anything that is not the managed services.
  if (env.DATABASE_URL && !hostOf(env.DATABASE_URL)?.endsWith(".neon.tech"))
    problems.push("DATABASE_URL is not a Neon host: production never uses a homelab database")
  if (env.S3_ENDPOINT && !hostOf(env.S3_ENDPOINT)?.endsWith(".r2.cloudflarestorage.com"))
    problems.push("S3_ENDPOINT is not Cloudflare R2: production never uses the homelab bucket")
  if (env.PRODUCTION_CERT && !CERTIFICATE_TYPES.includes(env.PRODUCTION_CERT))
    problems.push(`PRODUCTION_CERT must be one of ${CERTIFICATE_TYPES.join(", ")}`)
  return problems
}

/** Env of the api, and what web and dashboard add to the shared front env. Never the preview helpers. */
export function productionEnv(env) {
  const hops = env.API_TRUSTED_PROXY_HOPS || "1"
  return {
    api: {
      APP_ENV: "production",
      DEPLOY_ENV: "production",
      BOOTSTRAP: "false",
      SEED_DEMO: "false",
      ONLINE_PAYMENTS: "false",
      DATABASE_URL: env.DATABASE_URL,
      DB_POOL_MAX: env.DB_POOL_MAX || "5",
      S3_ENDPOINT: env.S3_ENDPOINT,
      S3_REGION: "auto",
      S3_BUCKET: env.S3_BUCKET,
      S3_ACCESS_KEY_ID: env.S3_ACCESS_KEY_ID,
      S3_SECRET_ACCESS_KEY: env.S3_SECRET_ACCESS_KEY,
      S3_PUBLIC_URL: env.S3_PUBLIC_URL,
      RESEND_API_KEY: env.RESEND_API_KEY,
      EMAIL_FROM: env.EMAIL_FROM,
      SECRETS_KEY: env.SECRETS_KEY,
      CRON_SECRET: env.CRON_SECRET,
    },
    front: {
      S3_ENDPOINT: env.S3_ENDPOINT,
      S3_PUBLIC_URL: env.S3_PUBLIC_URL,
      TRUSTED_PROXY_HOPS: hops,
    },
  }
}

/** `www.ceraghit.com` style aliases of the storefront, redirected to its main host. */
export const redirectHosts = (value) =>
  (value ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean)
