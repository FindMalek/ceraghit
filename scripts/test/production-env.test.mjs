import assert from "node:assert/strict"
import { test } from "node:test"
import { checkProductionEnv, PRODUCTION_REQUIRED, productionEnv } from "../deploy/production-env.mjs"

const complete = {
  ...Object.fromEntries(PRODUCTION_REQUIRED.map((name) => [name, `value-of-${name}`])),
  DATABASE_URL: "postgresql://u:secret-pw@ep-x-123.eu-central-1.aws.neon.tech/neondb?sslmode=require",
  S3_ENDPOINT: "https://abc123.r2.cloudflarestorage.com",
}

test("a complete production environment passes", () => {
  assert.deepEqual(checkProductionEnv(complete), [])
})

test("missing secrets are listed by name, never with a value", () => {
  const { RESEND_API_KEY, SECRETS_KEY, ...rest } = complete
  const [problem, ...others] = checkProductionEnv({ ...rest, PRODUCTION_VERIFY: "true" })
  assert.equal(others.length, 0)
  assert.equal(
    problem,
    "missing in the GitHub production environment: RESEND_API_KEY, SECRETS_KEY, PRODUCTION_VERIFY_AUTH",
  )
})

test("a homelab database or bucket is refused and the url is not echoed", () => {
  const problems = checkProductionEnv({
    ...complete,
    DATABASE_URL: "postgresql://ceraghit:secret-pw@ceraghit-db-abc:5432/ceraghit",
    S3_ENDPOINT: "https://s3.findmalek.engineer",
  })
  assert.equal(problems.length, 2)
  assert.ok(problems.every((p) => !p.includes("secret-pw") && !p.includes("findmalek")))
})

test("verify is refused once production is on Dokploy", () => {
  const problems = checkProductionEnv({
    ...complete,
    PRODUCTION_VERIFY: "true",
    PRODUCTION_VERIFY_AUTH: "ops:pw",
    PROD_TARGET: "dokploy",
  })
  assert.match(problems.join(), /PROD_TARGET is already dokploy/)
})

test("the api env is strict production and never carries a mail redirect", () => {
  const { api } = productionEnv({ ...complete, MAIL_REDIRECT_TO: "inbox@example.com", MAILPIT_URL: "http://m:8025" })
  assert.equal(api.APP_ENV, "production")
  assert.equal(api.DEPLOY_ENV, "production")
  assert.equal(api.BOOTSTRAP, "false")
  assert.equal(api.ONLINE_PAYMENTS, "false")
  assert.equal("MAIL_REDIRECT_TO" in api, false)
  assert.equal("MAILPIT_URL" in api, false)
})
