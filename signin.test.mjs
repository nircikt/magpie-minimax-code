// Signing in with MiniMax Code's device flow, against a fake account host:
// the device code asked for as mcode asks (client mcode-public, PKCE S256),
// polled until it is approved, the account named by MiniMax's own user info.
import "./nonet.mjs"
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MiniMaxCodeAuthPlugin, MiniMaxCodeGlobalAuthPlugin, _internal } from "./index.mjs"
import { fakeMiniMax, json, jwtOf } from "./fake.mjs"

let f
let backupDir
const oldProfile = process.env.USERPROFILE
beforeAll(async () => {
  backupDir = await mkdtemp(join(tmpdir(), "mmc-signin-"))
  process.env.USERPROFILE = backupDir
})
afterAll(async () => {
  if (oldProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = oldProfile
  await rm(backupDir, { recursive: true, force: true })
})
afterEach(() => f?.close())

const userInfo = () => json({ statusInfo: { code: 0 }, data: { userInfo: { realUserID: "u-42", userEmail: "a@example.com", name: "Ann" } } })

test("the device flow signs in, the account named by its email", async () => {
  f = fakeMiniMax()
  let polls = 0
  f.route("POST /oauth2/device/code", () => json({
    device_code: "dev-1", user_code: "ABCD-EFGH", verification_uri: "https://account.example/device",
    verification_uri_complete: "https://account.example/device?code=ABCD-EFGH", expires_in: 60, interval: 0.01,
  }))
  f.route("POST /oauth2/token", () => (++polls < 3
    ? json({ error: "authorization_pending" }, 400)
    : json({ access_token: jwtOf({ sub: "s-1", account_id: "acc-1" }), refresh_token: "r-1", token_type: "Bearer", expires_in: 3600, scope: "agent.default" })))
  f.route("GET /v1/api/user/info", userInfo)

  const hooks = await MiniMaxCodeAuthPlugin({ client: {} })
  const [method] = hooks.auth.methods
  expect(method.type).toBe("oauth")
  const a = await method.authorize()
  expect(a.method).toBe("auto")
  expect(a.url).toBe("https://account.example/device?code=ABCD-EFGH")
  expect(a.instructions).toContain("ABCD-EFGH")
  const got = await a.callback()
  expect(got.type).toBe("success")
  expect(got.access).toBeDefined()
  expect(got.key).toBeUndefined()
  expect(got.refresh).toBe("r-1")
  expect(got.accountId).toBe("a@example.com")
  expect(got.uid).toBe("u-42")
  expect(got.realUserID).toBe("u-42")
  expect(got.expires).toBeGreaterThan(Date.now() + 3500_000)

  const dev = f.seen.find((r) => r.path === "/oauth2/device/code")
  expect(dev.form).toMatchObject({ client_id: "mcode-public", scope: "agent.default", audience: "agent-backend", code_challenge_method: "S256" })
  const tok = f.seen.filter((r) => r.path === "/oauth2/token")
  expect(tok.length).toBe(3)
  for (const t of tok) {
    expect(t.form).toMatchObject({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: "dev-1", client_id: "mcode-public" })
    // the verifier sent is the one the challenge was made of
    expect(createHash("sha256").update(t.form.code_verifier, "ascii").digest("base64url")).toBe(dev.form.code_challenge)
  }
  // the account was asked for with MiniMax Code's signature
  const info = f.seen.find((r) => r.path === "/v1/api/user/info")
  expect(info.headers.get("authorization")).toStartWith("Bearer ")
  expect(info.headers.get("x-signature")).toMatch(/^[0-9a-f]{32}$/)
})

test("MiniMax's own variant: no device code, the user code polled for, ends and interval in ms", async () => {
  f = fakeMiniMax()
  let polls = 0
  f.route("POST /oauth2/device/code", () => json({ user_code: "U-CODE", verification_url: "https://account.example/d", expired_in: Date.now() + 60_000, interval: 10 }))
  f.route("POST /oauth2/token", () => (++polls < 2
    ? json({ status: "pending" })
    : json({ access_token: "plain-token", refresh_token: "r-2", token_type: "Bearer", expires_in: 3600 })))
  f.route("GET /v1/api/user/info", () => json({}, 500)) // the account can't be named: the token's own says who

  const hooks = await MiniMaxCodeGlobalAuthPlugin({ client: {} })
  const a = await hooks.auth.methods[0].authorize()
  expect(a.url).toBe("https://account.example/d")
  const got = await a.callback()
  expect(got.type).toBe("success")
  expect(got.access).toBe("plain-token")
  expect(got.key).toBeUndefined()
  expect(got.accountId).toBe("MiniMax Code (Global)")
  for (const t of f.seen.filter((r) => r.path === "/oauth2/token")) {
    expect(t.form.user_code).toBe("U-CODE")
    expect(t.form.device_code).toBeUndefined()
  }
})

test("a sign-in turned down fails, saying so", async () => {
  f = fakeMiniMax()
  f.route("POST /oauth2/device/code", () => json({ device_code: "d", user_code: "c", verification_uri: "https://x/", expires_in: 60, interval: 0.01 }))
  f.route("POST /oauth2/token", () => json({ status: "denied" }))
  const hooks = await MiniMaxCodeAuthPlugin({ client: {} })
  const got = await (await hooks.auth.methods[0].authorize()).callback()
  expect(got.type).toBe("failed")
  expect(got.error).toContain("turned down")
})

test("an error that isn't pending ends the sign-in", async () => {
  f = fakeMiniMax()
  f.route("POST /oauth2/device/code", () => json({ device_code: "d", user_code: "c", verification_uri: "https://x/", expires_in: 60, interval: 0.01 }))
  f.route("POST /oauth2/token", () => json({ error: "invalid_client" }, 401))
  const hooks = await MiniMaxCodeAuthPlugin({ client: {} })
  const got = await (await hooks.auth.methods[0].authorize()).callback()
  expect(got.type).toBe("failed")
  expect(got.error).toContain("invalid_client")
})

test("the plugin keeps its own 0600 copy of a successful sign-in", async () => {
  f = fakeMiniMax()
  f.route("POST /oauth2/device/code", () => json({ device_code: "d", user_code: "BCDE", verification_uri: "https://x/", expires_in: 60, interval: 0.01 }))
  f.route("POST /oauth2/token", () => json({ access_token: "saved-token", refresh_token: "saved-refresh", token_type: "Bearer", expires_in: 3600 }))
  f.route("GET /v1/api/user/info", userInfo)
  const hooks = await MiniMaxCodeAuthPlugin({ client: {} })
  const got = await (await hooks.auth.methods[0].authorize()).callback()
  expect(got.type).toBe("success")
  const file = join(backupDir, ".cache", "magpie", "minimax-code-auth-u-42.json")
  const saved = JSON.parse(await readFile(file, "utf8"))
  expect(saved).toMatchObject({ type: "oauth", access: "saved-token", refresh: "saved-refresh" })
  expect(saved.key).toBeUndefined()
  // Windows has no POSIX 0600: chmod is best effort there, exact on Unix.
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600)
})

test("authorize answers at once even when the device-code host is slow", async () => {
  f = fakeMiniMax()
  f.route("POST /oauth2/device/code", async () => {
    await Bun.sleep(600)
    return json({ device_code: "slow", user_code: "SLOW", verification_uri: "https://x/slow", expires_in: 60, interval: 0.01 })
  })
  f.route("POST /oauth2/token", () => json({ access_token: "slow-token", refresh_token: "slow-refresh", token_type: "Bearer", expires_in: 3600 }))
  f.route("GET /v1/api/user/info", userInfo)
  const hooks = await MiniMaxCodeAuthPlugin({ client: {} })
  const t0 = Date.now()
  const a = await hooks.auth.methods[0].authorize()
  expect(Date.now() - t0).toBeLessThan(300)
  expect(a.url).toBe("https://account.minimax.cn/device")
  const got = await a.callback()
  expect(got).toMatchObject({ type: "success", access: "slow-token", refresh: "slow-refresh" })
})

test("a stale backup is renewed before it is restored, and the backup follows", async () => {
  f = fakeMiniMax()
  f.route("POST /oauth2/token", () => json({ access_token: "fresh-token", refresh_token: "fresh-refresh", token_type: "Bearer", expires_in: 3600 }))
  f.route("GET /v1/api/user/info", (r) => r.headers.get("authorization") === "Bearer fresh-token" ? userInfo() : json({ error: "expired" }, 401))
  const cache = join(backupDir, "stale-restore", "magpie")
  await mkdir(cache, { recursive: true })
  const file = join(cache, "minimax-code-auth-u-42.json")
  await writeFile(file, JSON.stringify({
    type: "oauth", access: "stale-token", refresh: "stale-refresh",
    expires: Date.now() - 60_000, uid: "u-42", backup: file,
    backedUpAt: new Date(Date.now() - 86_400_000).toISOString(),
  }))
  _internal.setPaths({ cache })
  try {
    const hooks = await MiniMaxCodeAuthPlugin({ client: {} })
    const got = await (await hooks.auth.methods[1].authorize()).callback()
    expect(got.type).toBe("success")
    expect(got.access).toBe("fresh-token")
    expect(got.refresh).toBe("fresh-refresh")
    expect(got.expires).toBeGreaterThan(Date.now() + 3500_000)
    expect(got.backup).toBe(file)
    const saved = JSON.parse(await readFile(file, "utf8"))
    expect(saved.access).toBe("fresh-token")
    expect(saved.refresh).toBe("fresh-refresh")
  } finally {
    _internal.setPaths({})
  }
})

test("restore takes the newest backup by its backed-up time, not its filename", async () => {
  f = fakeMiniMax()
  f.route("GET /v1/api/user/info", userInfo)
  const cache = join(backupDir, "newest-restore", "magpie")
  await mkdir(cache, { recursive: true })
  const older = join(cache, "minimax-code-auth-z.json")
  const newer = join(cache, "minimax-code-auth-a.json")
  await writeFile(older, JSON.stringify({
    type: "oauth", access: "older-token", refresh: "older-refresh",
    expires: Date.now() + 3600_000, uid: "u-old", backedUpAt: new Date(Date.now() - 86_400_000).toISOString(),
  }))
  await writeFile(newer, JSON.stringify({
    type: "oauth", access: "newer-token", refresh: "newer-refresh",
    expires: Date.now() + 3600_000, uid: "u-new", backedUpAt: new Date().toISOString(),
  }))
  _internal.setPaths({ cache })
  try {
    const hooks = await MiniMaxCodeAuthPlugin({ client: {} })
    const got = await (await hooks.auth.methods[1].authorize()).callback()
    expect(got.type).toBe("success")
    expect(got.access).toBe("newer-token")
    expect(got.uid).toBe("u-42") // the identity check names the account, not the filename
  } finally {
    _internal.setPaths({})
  }
})

test("a token renewal keeps the 0600 backup current", async () => {
  f = fakeMiniMax()
  f.route("POST /oauth2/device/code", () => json({ device_code: "d", user_code: "BCDE", verification_uri: "https://x/", expires_in: 60, interval: 0.01 }))
  f.route("POST /oauth2/token", (r) => r.form?.grant_type === "refresh_token"
    ? json({ access_token: "renewed-token", refresh_token: "renewed-refresh", token_type: "Bearer", expires_in: 3600 })
    : json({ access_token: "first-token", refresh_token: "first-refresh", token_type: "Bearer", expires_in: 3600 }))
  f.route("GET /v1/api/user/info", userInfo)
  const hooks = await MiniMaxCodeAuthPlugin({ client: {} })
  const got = await (await hooks.auth.methods[0].authorize()).callback()
  expect(got.type).toBe("success")
  expect(typeof got.backup).toBe("string")
  const renewed = await hooks.auth.refresh({ ...got, type: "oauth" })
  expect(renewed.access).toBe("renewed-token")
  expect(renewed.refresh).toBe("renewed-refresh")
  await Bun.sleep(20)
  const saved = JSON.parse(await readFile(got.backup, "utf8"))
  expect(saved.access).toBe("renewed-token")
  expect(saved.refresh).toBe("renewed-refresh")
  expect(saved.backup).toBe(got.backup)
})

test("the backup can be restored explicitly after the host lost the sign-in", async () => {
  f = fakeMiniMax()
  f.route("GET /v1/api/user/info", userInfo)
  const cache = join(backupDir, "restore-cache", "magpie")
  await mkdir(cache, { recursive: true })
  await writeFile(join(cache, "minimax-code-auth-u-42.json"), JSON.stringify({
    type: "oauth", access: "restored-token", refresh: "restored-refresh",
    expires: Date.now() + 3600_000, accountId: "lost@example.com", uid: "u-42",
  }))
  _internal.setPaths({ cache })
  try {
    const hooks = await MiniMaxCodeAuthPlugin({ client: {} })
    expect(hooks.auth.methods.length).toBe(2)
    const a = await hooks.auth.methods[1].authorize()
    expect(a.method).toBe("auto")
    const got = await a.callback()
    expect(got.type).toBe("success")
    expect(got.access).toBe("restored-token")
    expect(got.refresh).toBe("restored-refresh")
    expect(got.uid).toBe("u-42")
    expect(got.accountId).toBe("a@example.com")
  } finally {
    _internal.setPaths({})
  }
})
