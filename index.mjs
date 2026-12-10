// OpenCode provider plugins for MiniMax Code (mcode) accounts: the credits
// a MiniMax Code account gets (the daily check-in's among them) and its
// M Plan, on MiniMax Code's own models.
//   - minimax-code:        the China site (account.minimax.cn, agent.minimax.cn)
//   - minimax-code-global: the international site (account.minimax.io, agent.minimax.io)
// An account signs in here, with MiniMax Code's device sign-in (OAuth 2
// device flow with PKCE, client mcode-public): nothing is read from or
// written to MiniMax Code's own sign-in (~/.minimax). Its chats are
// Anthropic messages at <agent>/mavis/api/v1/llm/v1/messages, sent with
// MiniMax Code's headers. The account's daily check-in (每日签到) is
// claimed with the same token, on the minimax-cloud endpoints.

import { createHash, randomBytes, randomUUID } from "node:crypto"
import { chmod, mkdir, open, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { compactToolsOn, createConnectorTools } from "./connector-tools.mjs"
import { createWebTools } from "./web-tools.mjs"
import { mediaConfigModels, setNativeFetch, withMediaModels, createSearchHook, handleMediaFetch } from "./native.mjs"
import { offPeakWindow } from "./src/activity.mjs"

// Accounts are short-lived OAuth sign-ins: magpie schedules auth.refresh
// only for an oauth-shaped record (skill §1 #5, 2026-12-10 live test).
// Read `key` too for accounts another host wrote that way, but every write
// here keeps `access` + type oauth so renewal stays alive and the account
// can be signed out by the host. `key` in memory is just a convenience.
const keyOf = (a) => (a?.access && a?.key !== a.access ? a.access : a?.key ?? a?.access)
const usable = (a) => Boolean(a && keyOf(a) && (a.type === "api" || a.type === "oauth" || !a.type))
const inMemory = (a) => (a ? { ...a, key: keyOf(a), access: keyOf(a) } : a)
const storedShape = (a) => {
  if (!a) return a
  const access = keyOf(a)
  const { key, ...rest } = a
  const type = a.type === "api" && !a.refresh ? "api" : "oauth"
  return { ...rest, access, type }
}

const CLIENT_ID = "mcode-public"
const SCOPE = "agent.default"
const AUDIENCE = "agent-backend"
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"
const EARLY_MS = 2 * 60 * 1000 // a token this close to its end is refreshed before a request
const LEAD_MS = 10 * 60 * 1000 // and this close, magpie renews it ahead of time (auth.refresh)
const SIGN_IN_MS = 10 * 60 * 1000 // when the device code gives no end of its own
const KEEP_RENEWED_MS = 30 * 24 * 3600 * 1000 // how long a refresh's result answers for the token it spent
const SIGN_SECRET = "I*7Cf%WZ#S&%1RlZJ&C2" // MiniMax Code's request signing (x-signature)
const NPM = "@ai-sdk/anthropic"
// the key the Anthropic SDK is given in MiniMax Code: a placeholder, the
// account going in Authorization
const PLACEHOLDER_KEY = "sk-xxx"

// Each site's hosts, as MiniMax Code's prod build has them. Tests point
// these at fakes of their own.
const SITES = {
  "minimax-code": {
    id: "minimax-code",
    name: "MiniMax Code",
    region: "cn",
    lang: "zh",
    account: "https://account.minimax.cn", // OAuth
    deviceUrl: "https://account.minimax.cn/device", // shown while the device code is still being fetched
    llm: "https://agent.minimax.cn", // chats and the model list
    agent: "https://agent.minimaxi.com", // the account and its membership
    agentFallback: "https://agent.minimax.cn", // the same account API, when agent.minimaxi.com can't be reached
    platform: "https://www.minimaxi.com", // the M Plan's windows
  },
  "minimax-code-global": {
    id: "minimax-code-global",
    name: "MiniMax Code (Global)",
    region: "en",
    lang: "en",
    account: "https://account.minimax.io",
    deviceUrl: "https://account.minimax.io/device",
    llm: "https://agent.minimax.io",
    agent: "https://agent.minimax.io",
    platform: "https://platform.minimax.io",
  },
}

const api = (site) => site.llm + "/mavis/api/v1/llm/v1"
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// magpie 0.1.5560 injects its own fetch as the factory's second argument:
// it owns the proxy and DNS policy, so every outbound request here uses it
// when it is given. Tests and OpenCode fall back to the global fetch.
let injectedFetch
function setFetchImpl(fn) {
  injectedFetch = typeof fn === "function" ? fn : undefined
}
const fetchOf = () => injectedFetch ?? globalThis.fetch

// config/cache paths are resolved at call time: the host's HOME can change
// between plugin loads in tests, and the self-owned backup must follow it.
let pathsOverride = {}
function setPaths(paths = {}) { pathsOverride = { ...paths } }
const configDir = () => pathsOverride.config ?? join(homedir(), ".config", "magpie")
const cacheDir = () => pathsOverride.cache ?? join(homedir(), ".cache", "magpie")
const md5 = (s) => createHash("md5").update(s).digest("hex")
const str = (o, k) => (typeof o?.[k] === "string" && o[k].trim() ? o[k].trim() : undefined)
const pos = (o, k) => (typeof o?.[k] === "number" && Number.isFinite(o[k]) && o[k] > 0 ? o[k] : undefined)
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : undefined)
const num = (v) => {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v)
  return undefined
}

// ---- a request to one of a site's hosts ------------------------------------------

// MiniMax's international hosts sit behind Akamai, which answers a request
// from a mainland-China network with a 307 to the China site
// (agent.minimax.io → agent.minimaxi.com, X-From: ak). The China site turns
// the international token away ({"error":"invalid access token"}), so a
// fetch that follows the redirect reads as a refused sign-in on every
// call: the account card, the check-in, the chats (hetingyi, #666). The
// two sites' tokens are not interchangeable either way.
//
// So every request to a site's hosts goes with redirect "manual": a
// redirect on the same host is followed (up to five), one to another host
// is an OtherSite, which says where it went and what to do, and is never
// taken for a refused sign-in (no refresh is spent on it).
class OtherSite extends Error {
  constructor(site, what, from, to, status) {
    const hint = site.region === "en"
      ? `MiniMax does that for a network in mainland China; set a proxy outside mainland China for ${site.name}`
      : `MiniMax sends some networks to its other site; set a proxy for ${site.name} on a network it serves from ${from.host}`
    super(`${what}: ${from.host} sent the request on to ${to.host} (HTTP ${status}), which doesn't take ${site.name}'s sign-in. ${hint}.`)
    this.from = from.host
    this.to = to.host
    this.status = status
  }
}

const REDIRECTS = new Set([301, 302, 303, 307, 308])

// siteFetch is fetch(url, init) for a request to one of site's hosts, with
// a redirect to another host thrown as an OtherSite.
async function siteFetch(site, url, init = {}, what = site.name) {
  let at = new URL(url)
  let method = init.method ?? "GET"
  let body = init.body
  for (let hop = 0; ; hop++) {
    const res = await fetchOf()(at.toString(), { ...init, method, body, redirect: "manual" })
    const loc = REDIRECTS.has(res.status) ? res.headers.get("location") : null
    if (!loc) return res
    let next
    try {
      next = new URL(loc, at)
    } catch {
      return res
    }
    if (next.host !== at.host) {
      await res.body?.cancel().catch(() => {})
      throw new OtherSite(site, what, at, next, res.status)
    }
    // the same host: followed as fetch would, a body sent again only when
    // it can be
    const again = res.status === 307 || res.status === 308
    if (hop >= 5 || (again && body !== undefined && body !== null && typeof body !== "string")) return res
    await res.body?.cancel().catch(() => {})
    if (!again && method !== "GET" && method !== "HEAD") {
      method = "GET"
      body = undefined
    }
    at = next
  }
}

// ---- the models -------------------------------------------------------------

// The limits the endpoint really allows, for the models whose advertised
// ones are MiniMax Code's conservative declaration. Its model config says
// 512K/128K for the M3 family, but the endpoint accepts 1,048,576 input
// tokens and 524,288 output tokens for every one of them: a request of
// 1,048,140 input tokens is answered, one of 1,048,700 is refused with
// "context window exceeds limit (2013)", and max_tokens of 524,288 is
// accepted where 600,000 is refused with "does not support max tokens >
// 524288". The advertised numbers are the same for a signed-in account and
// for nobody, so they are not a plan's limit, and an agent that believes
// them compacts its history about half way too early.
//
// M4 is measured the same way, on MiniMax Code's endpoint: an input of
// 1,048,536 tokens with max_tokens 16 is answered, and one of 1,048,546 is
// refused with "context window exceeds limit (2013)" (the probe steps ten
// tokens at a time, so the cap is in [1,048,536, 1,048,545]); max_tokens of
// 262,144 is accepted where 262,145 is refused with "does not support max
// tokens > 262144". Its model config declares 400,000/128,000 and offers
// 1,000,000 at higher usage, so an agent that believes it compacts a
// quarter of the way in. Every boundary probe used max_tokens 16, so
// whether max_tokens counts against the input cap is not established.
const VERIFIED_LIMITS = {
  "MiniMax-M3.1-Flash": { context: 1048576, output: 524288 },
  "MiniMax-M3.1-Flash-Preview": { context: 1048576, output: 524288 },
  "MiniMax-M3": { context: 1048576, output: 524288 },
  "MiniMax-M4": { context: 1048536, output: 262144 },
}

// limits is a model's context and output: the verified ones where they are
// known, the advertised ones otherwise.
function limits(id, context, output) {
  const v = VERIFIED_LIMITS[id]
  return {
    context: v ? v.context : context ?? 0,
    output: v ? v.output : output ?? 0,
  }
}

// MiniMax Code's own list, for when the live one can't be had.
// thinking: "switchable" (on or off), "forced_on" (always on, at an effort)
// inputs: what its modalities.input says the model takes (#985)
const MODELS = [
  { id: "MiniMax-M4", name: "MiniMax-M4", context: 1048536, output: 262144, inputs: ["text", "image", "video"], thinking: "forced_on", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "MiniMax-M3.1-Flash", name: "MiniMax-M3.1-Flash", context: 1048576, output: 524288, inputs: ["text", "image", "video"], thinking: "forced_on", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "MiniMax-M3", name: "MiniMax-M3", context: 1048576, output: 524288, inputs: ["text", "image", "video"], thinking: "switchable", efforts: [] },
  // Still answered by the endpoint after the live catalogue dropped them.
  { id: "MiniMax-M3.1-Flash-Preview", name: "M3.1-Flash-Preview", context: 1048576, output: 524288, inputs: ["text", "image", "video"], thinking: "forced_on", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "MiniMax-M2.7", name: "MiniMax-M2.7", context: 200000, output: 128000, inputs: ["text"], thinking: "on", efforts: [] },
  { id: "MiniMax-M2.7-highspeed", name: "MiniMax-M2.7-highspeed", context: 200000, output: 128000, inputs: ["text"], thinking: "on", efforts: [] },
]

// MODALITIES are the input kinds a model can be said to take, in
// OpenCode's order.
const MODALITIES = ["text", "image", "audio", "video", "pdf"]

// inputsOf is what the model takes as this host can send it (#985). In
// magpie the gateway writes the Anthropic body itself and the fetch below
// sends it on as it is, so a video or audio block reaches MiniMax. In
// OpenCode the body is @ai-sdk/anthropic's, which throws on a file part
// that isn't an image, a PDF or text ("media type: video/mp4"), so there
// they are left out and OpenCode tells the user the model can't read it.
function inputsOf(m, magpie) {
  const said = m.inputs ?? ["text"]
  return MODALITIES.filter((k) => k === "text" || (said.includes(k) && (magpie || (k !== "video" && k !== "audio"))))
}

// attachment is whether the model takes files: as its config says when it
// says, else whether it takes anything but text.
const attachment = (m, inputs) => (typeof m.attachment === "boolean" ? m.attachment : inputs.length > 1)

// variants are a model's reasoning levels as @ai-sdk/anthropic options,
// sent as MiniMax Code sends them: adaptive thinking at an effort
// (output_config.effort), "none" turning thinking off where it can be.
function variants(m) {
  const out = {}
  if (m.thinking === "switchable") out.none = { thinking: { type: "disabled" } }
  if (m.efforts?.length) for (const e of m.efforts) out[e] = { thinking: { type: "adaptive" }, effort: e }
  else if (m.thinking === "switchable") out.high = { thinking: { type: "adaptive" } }
  return out
}

const reasons = (m) => m.thinking !== "off"

function configModels(magpie) {
  return {
    ...Object.fromEntries(MODELS.map((m) => {
      const inputs = inputsOf(m, magpie)
      return [m.id, {
        name: m.name,
        reasoning: reasons(m),
        tool_call: true,
        attachment: attachment(m, inputs),
        modalities: { input: inputs, output: ["text"] },
        limit: limits(m.id, m.context, m.output),
        cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        variants: variants(m),
      }]
    })),
    ...mediaConfigModels(),
  }
}

function modelOf(site, provider, m, magpie) {
  const inputs = inputsOf(m, magpie)
  return {
    id: m.id,
    providerID: provider.id,
    name: m.name,
    api: { id: m.id, url: api(site), npm: NPM },
    status: "active",
    headers: {},
    options: {},
    // written at both levels: magpie has read the top-level field for tools
    // in some 0.1.5560 builds, capabilities.toolcall in others
    toolcall: true,
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: limits(m.id, m.context, m.output),
    capabilities: {
      temperature: true,
      reasoning: reasons(m),
      attachment: attachment(m, inputs),
      toolcall: true,
      input: Object.fromEntries(MODALITIES.map((k) => [k, inputs.includes(k)])),
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: variants(m),
  }
}

// parseModels reads MiniMax Code's model config ({providers:[{providerId:
// "minimax", config:{models:{<id>:{…}}, model_order?}}]}) as models.
function parseModels(body) {
  const p = (Array.isArray(body?.providers) ? body.providers : []).find((x) => x?.providerId === "minimax")
  const ms = obj(obj(p?.config)?.models)
  if (!ms) return []
  const order = Array.isArray(p.config.model_order) ? p.config.model_order.filter((id) => ms[id]) : []
  const whitelist = Array.isArray(p.config.whitelist) && p.config.whitelist.length ? p.config.whitelist : undefined
  const ids = [...order, ...Object.keys(ms).filter((id) => !order.includes(id))]
    .filter((id) => !whitelist || whitelist.includes(id))
  const out = []
  for (const id of ids) {
    const d = obj(ms[id])
    if (!d || !id.trim()) continue
    const input = (Array.isArray(d.modalities?.input) ? d.modalities.input : [])
      .filter((k) => typeof k === "string").map((k) => k.toLowerCase())
    // a model said to take attachments takes images, as before #985
    if (d.attachment === true && !input.includes("image")) input.push("image")
    const mode = str(d.thinking_config, "mode")
    const efforts = (d.thinking?.effortOptions ?? d.thinking?.effort_options ?? d.effort_options ?? [])
      .filter((e) => typeof e === "string" && e && e !== "default" && e !== "none")
    out.push({
      id,
      name: str(d, "name") ?? id,
      context: num(d.limit?.context) ?? 0,
      output: num(d.limit?.output) ?? 0,
      inputs: ["text", ...input.filter((k) => k !== "text")],
      ...(typeof d.attachment === "boolean" ? { attachment: d.attachment } : {}),
      thinking: mode === "switchable" ? "switchable"
        : mode === "forced_off" ? "off"
        : mode === "forced_on" ? "forced_on"
        : d.reasoning === false ? "off" : "on",
      efforts,
    })
  }
  return out
}

// An upstream that answered but yielded no models is a failed catalogue, not
// a real empty list: mark the fallback so the host does not cache the static
// snapshot as this account's live list (contract §P4.1).
const fellBack = (models) => Object.assign({}, models, { [Symbol.for("magpie.fellBack")]: true })

// liveModels asks MiniMax Code's model config, as mcode does at start: the
// signed-in account's first, then, when that is refused, no one's.
async function liveModels(site, access) {
  const url = new URL("/mavis/api/v1/models", site.llm)
  url.searchParams.set("region", site.region)
  url.searchParams.set("buildEnv", "prod")
  const ask = (auth) => siteFetch(site, url, {
    headers: { Accept: "application/json", ...(auth ? { Authorization: "Bearer " + auth } : {}) },
    signal: AbortSignal.timeout(10000),
  })
  let res = await ask(access)
  if (res.status === 401 || res.status === 403) {
    // The rejected reply's body is never read; cancel it so the connection
    // isn't held until GC when the public list is asked instead.
    await res.body?.cancel()
    res = await ask("")
  }
  if (!res.ok) throw new Error(`${site.name}'s models: HTTP ${res.status}`)
  return parseModels(await res.json())
}

// ---- signing in (OAuth device flow) ---------------------------------------------

class OAuthError extends Error {
  constructor(code, status, message) {
    super(message ?? `MiniMax's sign-in server said ${code}${status ? ` (HTTP ${status})` : ""}`)
    this.code = code
    this.httpStatus = status
  }
}

// postForm posts an OAuth form, as MiniMax Code's client does; ok is false
// when the answer is an HTTP error or carries an "error".
async function postForm(site, url, fields, timeoutMs = 30000) {
  const res = await siteFetch(site, url, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  }, "sign-in")
  const text = await res.text() // preserve transport errors while reading the body
  let body
  try {
    body = obj(JSON.parse(text))
  } catch {}
  if (!body) throw new OAuthError("invalid_json_response", res.status)
  const error = str(body, "error")
  return { ok: res.ok && !error, status: res.status, body, error }
}

const jwt = (t) => {
  try {
    return obj(JSON.parse(Buffer.from(String(t).split(".")[1] ?? "", "base64url").toString("utf8")))
  } catch {
    return undefined
  }
}

// token reads a token answer: refresh is the one to keep when none is sent.
function token(body, refresh) {
  const access = str(body, "access_token")
  const expiresIn = pos(body, "expires_in")
  if (!access || !expiresIn) throw new OAuthError("invalid_token_response")
  const claims = jwt(access)
  return {
    access,
    refresh: str(body, "refresh_token") ?? refresh ?? "",
    expires: Date.now() + expiresIn * 1000,
    subject: str(claims, "sub"),
    accountID: str(claims, "account_id"),
  }
}

async function startDevice(site) {
  const verifier = randomBytes(32).toString("base64url")
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url")
  const r = await postForm(site, site.account + "/oauth2/device/code", {
    client_id: CLIENT_ID,
    scope: SCOPE,
    audience: AUDIENCE,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })
  if (!r.ok) throw new OAuthError(r.error ?? "oauth_request_failed", r.status)
  const b = r.body
  const userCode = str(b, "user_code")
  const deviceCode = str(b, "device_code")
  const expiredIn = pos(b, "expired_in")
  // MiniMax's own variant: no device_code, the user code polled for, an
  // end that may be an at-ms, an interval in ms
  const byUser = !deviceCode && !!userCode && expiredIn !== undefined
  const uri = str(b, "verification_uri") ?? str(b, "verification_url")
  const at = expiredIn === undefined ? undefined : expiredIn < 1e12 ? expiredIn : Math.ceil((expiredIn - Date.now()) / 1000)
  const expiresIn = pos(b, "expires_in") ?? (at > 0 ? at : undefined)
  const interval = pos(b, "interval")
  if (!(deviceCode ?? (byUser ? userCode : undefined)) || !userCode || !uri) throw new OAuthError("invalid_device_authorization_response")
  return {
    verifier,
    userCode,
    poll: byUser ? { user_code: userCode } : { device_code: deviceCode },
    url: str(b, "verification_uri_complete") ?? uri,
    deadline: Date.now() + (expiresIn ? expiresIn * 1000 : SIGN_IN_MS),
    intervalMs: byUser && interval !== undefined ? interval : (interval ?? 5) * 1000,
  }
}

// Only device-code polling is retried. Refresh tokens may be single-use.
function transientDeviceError(e) {
  const code = e?.code ?? e?.cause?.code
  if (["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED", "EAI_AGAIN"].includes(code) || e?.name === "TimeoutError") return true
  if (!(e instanceof OAuthError)) return false
  const status = e.httpStatus
  if (["invalid_grant", "access_denied", "expired_token", "invalid_client", "unauthorized_client"].includes(e.code)) return false
  return status === 408 || status === 429 || status >= 500 && status <= 599 ||
    e.code === "invalid_json_response" && status === 400
}

async function pollDevice(site, d) {
  let wait = d.intervalMs
  let failures = 0
  let delay = wait
  while (Date.now() < d.deadline) {
    await sleep(Math.min(delay, Math.max(0, d.deadline - Date.now())))
    if (Date.now() >= d.deadline) break
    let r
    try {
      r = await postForm(site, site.account + "/oauth2/token", {
        grant_type: DEVICE_GRANT,
        ...d.poll,
        client_id: CLIENT_ID,
        code_verifier: d.verifier,
      }, Math.max(1, Math.min(30000, d.deadline - Date.now())))
      if (!r.ok && r.error !== "authorization_pending" && r.error !== "slow_down") {
        throw new OAuthError(r.error ?? "device_authorization_failed", r.status)
      }
    } catch (e) {
      if (!transientDeviceError(e) || ++failures > 3) throw e
      delay = Math.max(wait, Math.min(30000, Math.max(wait, 1000) * 2 ** failures))
      // Fixed text and numeric status only: never log forms, URLs or tokens.
      console.warn(`MiniMax device authorization: temporary transport/response failure${e.httpStatus ? ` (HTTP ${e.httpStatus})` : ""}; retry ${failures}/3`)
      continue
    }
    failures = 0
    delay = wait
    const status = str(r.body, "status")
    if (r.ok && status === "pending" || r.error === "authorization_pending") continue
    if (r.ok && status === "slow_down" || r.error === "slow_down") {
      wait += 5000
      delay = wait
      continue
    }
    if (r.ok && (status === "denied" || status === "access_denied")) throw new OAuthError("access_denied", 0, "the sign-in was turned down")
    if (r.ok && (status === "expired" || status === "expired_token")) throw new OAuthError("expired_token", 0, "the sign-in code expired")
    if (r.ok) return token(r.body)
    throw new OAuthError(r.error ?? "device_authorization_failed", r.status)
  }
  throw new OAuthError("expired_token", 0, "the sign-in code expired")
}

// refreshToken trades a refresh token for a new access token.
async function refreshToken(site, refresh) {
  const r = await postForm(site, site.account + "/oauth2/token", {
    grant_type: "refresh_token",
    refresh_token: refresh,
    client_id: CLIENT_ID,
    scope: SCOPE,
    audience: AUDIENCE,
  })
  if (!r.ok) throw new OAuthError(r.error ?? "oauth_request_failed", r.status)
  return token(r.body, refresh)
}

// signedOut is the one answer that means the account is signed out, as
// MiniMax Code reads it: invalid_grant with HTTP 400. Anything else (a
// 5xx, a timeout, another error) is passing, and the sign-in is kept.
const signedOut = (e) => e instanceof OAuthError && e.code === "invalid_grant" && e.httpStatus === 400

class SignInExpired extends Error {
  constructor(site) {
    super(`this ${site.name} account is signed out; sign in again`)
    this.signIn = "expired"
  }
}

// ---- MiniMax Code's signed account API -------------------------------------------

// signed is a request of MiniMax Code's account API, signed as mcode signs
// one: yy over the path and query, the body ("{}" for a GET) and the time;
// x-signature over the time (and the body of a POST).
function signed(site, path, { access, userID, body, origin = site.agent, query, now = Date.now(), tz = new Date().getTimezoneOffset() * -60, platform = process.platform } = {}) {
  const url = new URL(path, origin)
  url.search = new URLSearchParams({
    device_platform: "mcode", biz_id: "3", app_id: "3001", version_code: "22201",
    ...query,
    unix: String(now), timezone_offset: String(tz), sys_language: site.lang, lang: site.lang,
    device_id: "0", os_name: platform, browser_name: "mcode", user_id: String(userID ?? "").trim() || "0", client: "mcode",
  }).toString()
  const at = url.pathname + url.search
  const ts = Math.floor(now / 1000)
  const json = body === undefined ? undefined : JSON.stringify(body)
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": "MiniMaxCode",
    Authorization: "Bearer " + access,
    yy: json === undefined ? md5(`${encodeURIComponent(at)}_{}${md5(String(now))}ooui`) : md5(`${encodeURIComponent(at)}_${json}${md5(String(now))}ooui`),
    "x-timestamp": String(ts),
    "x-signature": json === undefined ? md5(`${ts}${SIGN_SECRET}`) : md5(`${ts}${SIGN_SECRET}${json}`),
  }
  return { url: url.toString(), init: { method: json === undefined ? "GET" : "POST", headers, ...(json === undefined ? {} : { body: json }) } }
}

class AccountRefused extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

// checked throws on an answer MiniMax's account API says failed in its body.
function checked(env, what) {
  const si = obj(env.statusInfo)
  if (typeof si?.code === "number" && si.code !== 0) {
    if (si.code === 1000048) throw new AccountRefused(`${what}: the sign-in was refused`)
    throw new Error(`${what}: ${str(si, "message") ?? str(si, "msg") ?? "status " + si.code}`)
  }
  const br = obj(env.base_resp)
  if (typeof br?.status_code === "number" && br.status_code !== 0) throw new Error(`${what}: ${str(br, "status_msg") ?? "status " + br.status_code}`)
  return env
}

// unreached is a fetch that never got an HTTP answer: a TLS error (an
// issuer certificate it couldn't get, an expired or unknown chain), a
// refused or reset connection, a name that didn't resolve. A timeout or an
// abort is not one, and neither is a redirect to the other site.
function unreached(e) {
  if (e instanceof OtherSite) return false
  const name = e?.name ?? e?.cause?.name
  if (name === "TimeoutError" || name === "AbortError") return false
  // Only the errors that mean "no HTTP answer from this host" may trigger
  // the other host. A TypeError/ReferenceError from a bad body or a broken
  // call would just fail the same way there and hide the real cause.
  const code = String(e?.code ?? e?.cause?.code ?? "")
  if (/^(ECONN|ENOTFOUND|EAI_AGAIN|ENET|EHOST|EPIPE|ERR_TLS|ERR_SSL|UNABLE_TO|DEPTH_ZERO|CERT_|SELF_SIGNED)/i.test(code)) return true
  const msg = String(e?.cause?.message ?? e?.message ?? "")
  if (/unable to get issuer|unable to verify|certificate|self.signed|socket hang up|connection (refused|reset)|TLS|SSL/i.test(msg)) return true
  return false
}

// whyUnreached is a fetch error as one line, its code first when it has
// one (Bun puts it on the error, Node on its cause).
function whyUnreached(e) {
  const code = e?.code ?? e?.cause?.code
  const msg = e?.cause?.message ?? e?.message ?? String(e)
  return code && !String(msg).includes(code) ? `${code}: ${msg}` : String(msg)
}

// accountCall sends one call of the account API. The China site serves
// that API on agent.minimaxi.com and on agent.minimax.cn, with the same
// tokens and the same answers. A call agent.minimaxi.com can't be reached
// for is sent once to agent.minimax.cn: its chain (WoTrus DV Server CA
// under USERTrust) failed with "unable to get issuer certificate" on one
// Windows machine for hours while agent.minimax.cn's verified
// (youyo.p_10001, plugins#757). Only a call that got no HTTP answer goes
// again: a 401, any other status, a business error in the body, a
// redirect and a timeout are the answer, and are never sent twice.
async function accountCall(site, path, opts, what) {
  // One fresh timeout per host, not one for the whole call: the fallback
  // exists for a host whose TLS chain stalls for ~15s. A shared signal
  // spent by that first attempt would make the second host time out at
  // once and the fallback would never really run.
  const origin = opts?.origin ?? site.agent
  const send = (o) => {
    const { url, init } = signed(site, path, { ...opts, origin: o })
    // Keep the per-host timeout (the fallback host needs its own budget),
    // but honour a caller's cancellation too — the usage card's host signal
    // is the only way magpie can stop a slow card read.
    const signal = AbortSignal.any([AbortSignal.timeout(15000), ...(opts?.signal ? [opts.signal] : [])])
    return siteFetch(site, url, { ...init, signal }, what)
  }
  let res
  try {
    res = await send(origin)
  } catch (e) {
    const alt = origin === site.agent ? site.agentFallback : undefined
    if (!alt || alt === origin || !unreached(e)) throw e
    try {
      res = await send(alt)
    } catch (e2) {
      if (!unreached(e2)) throw e2
      throw new Error(`${what}: ${new URL(origin).host} couldn't be reached (${whyUnreached(e)}), nor ${new URL(alt).host} (${whyUnreached(e2)})`)
    }
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {})
    throw new AccountRefused(`${what}: the sign-in was refused (HTTP ${res.status})`, res.status)
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw Object.assign(new Error(`${what}: HTTP ${res.status}`), { status: res.status })
  }
  let env
  try {
    env = obj(JSON.parse(await res.text()))
  } catch {}
  if (!env) throw new Error(`${what}: not JSON`)
  return checked(env, what)
}

// identity is who the account is: its MiniMax user id, email and name.
async function identity(site, access, signal) {
  const env = await accountCall(site, "/v1/api/user/info", { access, signal }, "account")
  const d = obj(env.data)
  const u = obj(d?.userInfo) ?? obj(d?.user_info) ?? obj(env.userInfo) ?? obj(env.user_info)
  const id = str(u, "realUserID") ?? str(u, "real_user_id")
  if (!id) throw new Error("account: no user id in the reply")
  const first = (...ks) => ks.map((k) => str(u, k)).find(Boolean)
  return { realUserID: id, email: first("userEmail", "email", "userMail", "user_email"), name: first("name", "userName", "user_name") }
}

// membershipOf reads a membership answer (or a workspace) as mcode does.
function membershipOf(e) {
  const d = obj(e?.data)
  const pick = (k) => e?.[k] ?? d?.[k]
  const s = (k) => (typeof pick(k) === "string" && pick(k).trim() ? pick(k).trim() : undefined)
  const has = typeof pick("has_token_plan") === "boolean" ? pick("has_token_plan") : undefined
  const ends = num(pick("token_plan_expires_at"))
  const sum = obj(e?.op_credit_summary) ?? obj(d?.op_credit_summary)
  const bal = str(sum, "total_remaining_amount") ?? (() => {
    const v = pick("opcredit_balance")
    return typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined
  })()
  return {
    ...(has !== undefined ? { hasTokenPlan: has } : {}),
    ...(s("op_group_id") ? { opGroupId: s("op_group_id") } : {}),
    ...(s("token_plan_tier") ? { tier: s("token_plan_tier") } : {}),
    ...(ends > 0 ? { expiresAt: ends } : {}),
    ...(bal !== undefined ? { balance: bal } : {}),
  }
}

// membership is the account's plan and credits: its own workspace's
// (workspace_type 0), with what the membership API says of that workspace.
async function membership(site, access, userID, signal) {
  let ws
  try {
    const env = await accountCall(site, "/matrix/api/v1/user/get_user_extra_info", { access, userID, body: {}, signal }, "workspace")
    const list = Array.isArray(env.workspaces) ? env.workspaces : Array.isArray(env.data?.workspaces) ? env.data.workspaces : []
    for (const w of list) {
      if (num(w?.workspace_type) !== 0) continue
      const id = typeof w.workspace_id === "number" && w.workspace_id >= 0 ? w.workspace_id : str(w, "workspace_id")
      if (id !== undefined) {
        ws = { id, m: membershipOf(w) }
        break
      }
    }
  } catch (e) {
    if (e instanceof AccountRefused || e instanceof OtherSite) throw e
    try {
      return membershipOf(await accountCall(site, "/matrix/api/v1/commerce/get_membership_info", { access, userID, body: {}, signal }, "membership"))
    } catch (e2) {
      // neither is on this site: the international one answers both with
      // 404 "404 page not found" (#666), so its plan is unknown, not Free,
      // and the card goes on with the credits ledger
      if (e.status === 404 && e2.status === 404 && !(e2 instanceof AccountRefused)) return { unknown: true }
      throw e2
    }
  }
  if (!ws) return {}
  try {
    const m = membershipOf(await accountCall(site, "/matrix/api/v1/commerce/get_membership_info", { access, userID, body: { workspace_id: ws.id }, signal }, "membership"))
    const has = ws.m.hasTokenPlan === true || m.hasTokenPlan === true ? true : ws.m.hasTokenPlan === false || m.hasTokenPlan === false ? false : undefined
    return { ...ws.m, ...m, ...(has !== undefined ? { hasTokenPlan: has } : {}), ...(ws.m.opGroupId || m.opGroupId ? { opGroupId: ws.m.opGroupId ?? m.opGroupId } : {}) }
  } catch (e) {
    if (e instanceof AccountRefused) throw e
    return ws.m
  }
}

// planWindows reads the plan's windows, each model group's interval and week,
// "general" the plan's own, the rest aside. It reads the console's reply
// (planQuota), which says what MiniMax granted this account: "24%" used of
// "150%". Whatever a plan was given, an older plan's boost or a tier's own
// allowance, is that total, and a total other than 100 shows as a count in
// points ("126 / 150 %"). An item bucket counts its items.
//
// coding_plan/remains, the fallback, has only a whole remaining share, with
// weekly_boost_permille beside it; its count is that share multiplied, as
// MiniMax's CLI does, up to 1.5 points off.
//
// A model's window at status 3 is unlimited, and said so on "general"; both
// at status 3 with zero totals is a bucket the plan doesn't have.
function planWindows(body) {
  const br = obj(body?.base_resp)
  if (br && typeof br.status_code === "number" && br.status_code !== 0) throw new Error(str(br, "status_msg") ?? `MiniMax said ${br.status_code}`)
  if (!br && !Array.isArray(body?.model_remains)) throw new Error("no plan in the reply")
  const ms = (n) => (n < 1e12 ? n * 1000 : n)
  const zero = (v) => num(v) === 0
  const pct = (v) => {
    const n = Number.parseFloat(v)
    return Number.isFinite(n) ? n : undefined
  }
  const out = []
  for (const k of Array.isArray(body.model_remains) ? body.model_remains : []) {
    const name = String(k?.model_name ?? "").trim()
    if (!name || (num(k.current_interval_status) === 3 && num(k.current_weekly_status) === 3 && zero(k.current_interval_total_count) && zero(k.current_weekly_total_count))) continue
    const general = name.toLowerCase() === "general"
    for (const x of [
      { left: num(k.current_interval_remaining_percent), status: num(k.current_interval_status) ?? 0, start: num(k.start_time) ?? 0, end: num(k.end_time) ?? 0, week: false,
        told: pct(k.current_interval_used_percent), total: pct(k.current_interval_total_percent), items: num(k.current_interval_used_count), of: num(k.current_interval_total_count) },
      { left: num(k.current_weekly_remaining_percent), status: num(k.current_weekly_status) ?? 0, start: num(k.weekly_start_time) ?? 0, end: num(k.weekly_end_time) ?? 0, week: true,
        told: pct(k.current_weekly_used_percent), total: pct(k.current_weekly_total_percent) ?? (num(k.weekly_boost_permille) > 1000 ? num(k.weekly_boost_permille) / 10 : undefined), items: num(k.current_weekly_used_count), of: num(k.current_weekly_total_count) },
    ]) {
      if (x.status !== 3 && x.status !== 2 && x.left === undefined && x.told === undefined) continue
      let span = 0
      if (x.start > 0 && x.end > x.start) span = ms(x.end) - ms(x.start)
      else if (x.week) span = 7 * 86400_000
      const own = x.week ? "7 days"
        : span > 86400_000 && span % 86400_000 === 0 ? `${span / 86400_000} days`
        : span >= 3600_000 && span % 3600_000 === 0 ? `${span / 3600_000} hours`
        : span > 0 ? `${Math.floor(span / 60_000)} minutes`
        : "Allowance"
      if (x.status === 3) {
        if (general) out.push({ name: own, display: "Unlimited", aside: true })
        continue
      }
      const total = x.total > 0 ? x.total : 100
      const used = x.status === 2 ? 100
        : x.told !== undefined ? Math.max(0, Math.min(100, (x.told / total) * 100))
        : Math.max(0, Math.min(100, 100 - x.left))
      const w = { used }
      if (span) w.span = span / 1000
      if (x.end > 0) w.resetsAt = new Date(ms(x.end)).toISOString()
      if (x.items >= 0 && x.of > 0 && x.items <= x.of) {
        w.amount = x.status === 2 ? x.of : x.items
        w.limit = x.of
        if (name.toLowerCase() === "video") w.unit = "videos"
      } else if (total !== 100) {
        w.limit = total
        w.amount = x.status === 2 ? total : x.told ?? (used * total) / 100
        w.unit = "%"
      }
      w.name = own
      if (!general) {
        w.name = name[0].toUpperCase() + name.slice(1) + " · " + w.name
        w.aside = true
      }
      out.push(w)
    }
  }
  return out
}

// magpie gives the whole usage call 20 seconds, and the console's endpoints
// aren't documented, so a stalled one gets little of that. The fallback's 10
// keeps planQuota within the 15 that 0.2.1 could take.
const CONSOLE_MS = 5000
const FALLBACK_MS = 10000

// planQuota asks the console's own reply first, then coding_plan/remains.
async function planQuota(site, access, group, signal) {
  const headers = { Accept: "application/json", Authorization: "Bearer " + access, ...(group ? { "X-Group-Id": group } : {}) }
  const withSignal = (ms) => AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])])
  try {
    const res = await siteFetch(site, site.platform + "/backend/account/token_plan/remains_percent", { headers, signal: withSignal(CONSOLE_MS) }, "M Plan")
    if (res.ok) {
      const body = await res.json()
      if (Array.isArray(body?.model_remains) && body.model_remains.length && !body.base_resp?.status_code) return planWindows(body)
    }
  } catch {}
  const res = await siteFetch(site, site.platform + "/v1/api/openplatform/coding_plan/remains", { headers, signal: withSignal(FALLBACK_MS) }, "M Plan")
  if (!res.ok) throw new Error(`M Plan: HTTP ${res.status}`)
  return planWindows(await res.json())
}

// planTitle is the subscription's name as the console says it,
// "TokenPlanMax-年度会员"; undefined when it can't be read, and usageOf names
// the tier instead.
async function planTitle(site, access, group, signal) {
  try {
    const res = await siteFetch(site, site.platform + "/v1/api/openplatform/charge/combo/cycle_audio_resource_package?biz_line=2&cycle_type=1&resource_package_type=7", {
      headers: { Accept: "application/json", Authorization: "Bearer " + access, ...(group ? { "X-Group-Id": group } : {}) },
      signal: AbortSignal.any([AbortSignal.timeout(CONSOLE_MS), ...(signal ? [signal] : [])]),
    }, "M Plan")
    if (!res.ok) return undefined
    const t = (await res.json())?.current_subscribe?.current_subscribe_title
    return typeof t === "string" && t.trim() ? t.trim() : undefined
  } catch {
    return undefined
  }
}

// ---- reset cards ----------------------------------------------------------------

// An M Plan's reset cards (重置卡, MiniMax's 完全重置). One used starts the
// plan's limits again: the text allowance's 5 hours and week, and video's
// day. It doesn't lengthen the subscription or add credits, and it can't
// be undone. MiniMax grants them now and then, each with its own end, and
// they need an M Plan to be used.
//
// MiniMax's own clients list and use them on the console's account API,
// with the same client and headers as remains_percent: MiniMax Code's SDK
// (resetCard: list, use, queryFlows) and the console's usage page.
//   GET  /backend/account/reset_card/list?page=1&size=20
//     → { cards: [{ card_id, expire_time (ms), source_type, out_biz_no }], total, base_resp }
//   POST /backend/account/reset_card/use { source_type, out_biz_no }
//     → { outcome, base_resp }
// A base_resp other than 0 failed. MiniMax Code reads the outcome as:
// SUCCESS reset; REPLAYED the card was used already and nothing was reset
// again; EXPIRED and NOT_FOUND the card can't be used; LOCK_BUSY another
// reset is running; RETRYABLE_FAIL try again; anything else unknown.
const RESET_PAGE = 20
const RESET_PAGES = 5

// resetCards is the account's cards that can still be used, the one that
// runs out first first.
async function resetCards(site, access, group, now = Date.now(), signal) {
  const headers = { Accept: "application/json", Authorization: "Bearer " + access, ...(group ? { "X-Group-Id": group } : {}) }
  const out = []
  // Each page gets its own console budget: a shared signal let one slow
  // page spend all five seconds and made every later page fail at once.
  // A caller's signal (the usage card's host) still caps them all.
  const pageSignal = () => AbortSignal.any([AbortSignal.timeout(CONSOLE_MS), ...(signal ? [signal] : [])])
  for (let page = 1; page <= RESET_PAGES; page++) {
    const res = await siteFetch(site, `${site.platform}/backend/account/reset_card/list?page=${page}&size=${RESET_PAGE}`, { headers, signal: pageSignal() }, "reset cards")
    if (!res.ok) throw new Error(`reset cards: HTTP ${res.status}`)
    const body = await res.json()
    baseOk(body, "reset cards")
    const cards = Array.isArray(body?.cards) ? body.cards : []
    out.push(...cards)
    if (!cards.length || out.length >= (num(body?.total) ?? 0)) break
  }
  return out
    .filter((c) => obj(c) && c.source_type != null && c.out_biz_no != null && num(c.expire_time) > now)
    .sort((a, b) => num(a.expire_time) - num(b.expire_time))
}

// baseOk throws when a console reply's base_resp says it failed.
function baseOk(body, what) {
  const br = obj(body?.base_resp)
  if (!br || br.status_code !== 0) throw new Error(`${what}: ${str(br, "status_msg") ?? (br ? `MiniMax said ${br.status_code}` : "no answer")}`)
}

// resetsOf is the card's count of resets and when each runs out.
function resetsOf(cards) {
  if (!cards.length) return undefined
  const at = (c) => new Date(num(c.expire_time)).toISOString()
  return { count: cards.length, until: at(cards[0]), each: cards.map((c) => ({ until: at(c) })) }
}

// The card's button, in the window's language as magpie shows it.
const RESET_ACTION = {
  id: "reset",
  label: "Use a reset",
  labels: { zh: "用一张重置卡", "zh-TW": "用一張重置卡", ja: "リセットを使う", de: "Reset einlösen" },
  confirm: "Use the reset that runs out first? The plan's 5-hour and weekly limits, and video's daily one, start again. The subscription isn't lengthened and no credits are added. It can't be undone.",
  confirms: {
    zh: "使用最早到期的一张重置卡？套餐的 5 小时限额、周限额和视频的当日限额会重新开始。不延长订阅有效期，不增加积分余额。使用后无法撤销。",
    "zh-TW": "使用最早到期的一張重置卡？方案的 5 小時限額、週限額和影片的當日限額會重新開始。不延長訂閱有效期，不增加積分餘額。使用後無法撤銷。",
    ja: "期限が最も早いリセットを使いますか？プランの5時間・週の上限と動画の1日の上限がリセットされます。サブスクリプションは延長されず、クレジットも増えません。元に戻せません。",
    de: "Den Reset einlösen, der zuerst abläuft? Die 5-Stunden- und Wochenlimits des Plans und das Tageslimit für Videos beginnen neu. Das Abo wird nicht verlängert, und es kommen keine Credits dazu. Das lässt sich nicht rückgängig machen.",
  },
}

// useReset uses the account's reset that runs out first, and says what
// came of it; what didn't reset is thrown.
async function useReset(site, access, group) {
  const [card] = await resetCards(site, access, group)
  if (!card) throw new Error("No reset is left to use")
  const res = await siteFetch(site, `${site.platform}/backend/account/reset_card/use`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: "Bearer " + access, ...(group ? { "X-Group-Id": group } : {}) },
    body: JSON.stringify({ source_type: card.source_type, out_biz_no: card.out_biz_no }),
    signal: AbortSignal.timeout(FALLBACK_MS),
  }, "reset")
  if (!res.ok) throw new Error(`reset: HTTP ${res.status}; read the card again before trying another`)
  const body = await res.json()
  baseOk(body, "reset")
  switch (body?.outcome) {
    case "SUCCESS":
      return { message: "The plan's limits are reset", messages: { zh: "额度已重置", "zh-TW": "額度已重置", ja: "上限をリセットしました", de: "Die Limits sind zurückgesetzt" } }
    case "REPLAYED":
      return { message: "That reset was used already; nothing was reset again", messages: { zh: "该次重置已使用，本次未再次重置", "zh-TW": "該次重置已使用，本次未再次重置", ja: "このリセットは使用済みのため、再度のリセットはしていません", de: "Dieser Reset war schon eingelöst; es wurde nichts erneut zurückgesetzt" } }
    case "EXPIRED":
    case "NOT_FOUND":
      throw new Error("That reset has run out or is gone; nothing was reset")
    case "LOCK_BUSY":
      throw new Error("Another reset is running for this account; try again in a moment")
    case "RETRYABLE_FAIL":
      throw new Error("MiniMax couldn't reset now; nothing was reset, try again")
    default:
      throw new Error(`MiniMax's answer (${JSON.stringify(body?.outcome ?? null)}) doesn't say whether the reset was used; read the card again before trying another`)
  }
}

// credits says a balance as a count of credits: "1234.50" is "1234.5 credits".
function credits(b) {
  const n = Number(b)
  if (!Number.isFinite(n)) return String(b)
  return (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")) + " credits"
}

// ---- the credits ledger ----------------------------------------------------------

// MiniMax's own client lists the account's credits batch by batch in
// Settings → Usage → Credit details (积分明细): GET
// /minimax-cloud/api/v1/credit/details, page_number, page_size 20 and
// include_expired, answering { details, total_count }. Each batch has
// credit_type (1 purchased, 2 check-in), granted_amount, consumed_amount
// and remaining_amount as decimal strings ("1,200.5"; a remaining below 0
// is 0), granted_at_ms and expire_at_ms; a batch past expire_at_ms is
// Expired. It goes as the check-in's calls go, to the account host.
const LEDGER_PAGE = 20
const LEDGER_PAGES = 10
// A usage card has roughly 20 seconds from magpie; the ledger is asked last,
// after the plan windows. Ten pages at 15s each would blow that budget. Cap
// the whole ledger read so a slow account shows the rest of the card instead
// of holding it until the host gives up.
const LEDGER_BUDGET_MS = 12000

// amountOf reads a ledger amount as the client does; null when it isn't one.
function amountOf(v, clampNegative = false) {
  if (v === null || v === undefined || v === "") return null
  let t = String(v).replace(/,/g, "").trim()
  if (clampNegative && t.startsWith("-")) return /^\d+(\.\d+)?$/.test(t.slice(1)) ? 0 : null
  if (!/^\d+(\.\d+)?$/.test(t)) return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

// ledgerBatches is the batches of every page, or null when the list
// couldn't be read whole: a part of the ledger would tell a wrong share.
async function ledgerBatches(site, access, userID, budgetMs = LEDGER_BUDGET_MS, signal) {
  const out = []
  const deadline = Date.now() + budgetMs
  for (let page = 1; page <= LEDGER_PAGES; page++) {
    // No time left for another page: an unfinished ledger must not count as
    // a whole one, so return null and leave the balance alone.
    if (Date.now() >= deadline || signal?.aborted) return null
    // The whole ledger has LEDGER_BUDGET_MS, not each page: a page that
    // stalls must not spend the next page's time too. accountCall adds its
    // own 15s guard; this one ends at the remaining ledger budget.
    const left = Math.max(1, Math.min(15000, deadline - Date.now()))
    const pageSignal = AbortSignal.any([AbortSignal.timeout(left), ...(signal ? [signal] : [])])
    let env
    try {
      env = await accountCall(site, "/minimax-cloud/api/v1/credit/details", {
        access, userID, origin: site.agent, signal: pageSignal,
        query: { ...CHECKIN_QUERY, page_number: String(page), page_size: String(LEDGER_PAGE), include_expired: "true" },
      }, "credits")
    } catch (e) {
      if (e?.name === "TimeoutError" || e?.name === "AbortError" || pageSignal.aborted) return null
      throw e
    }
    const d = Array.isArray(env.details) ? env : obj(env.data)
    if (!Array.isArray(d?.details) || typeof d.total_count !== "number") return null
    out.push(...d.details)
    if (out.length >= d.total_count || !d.details.length) return out.length >= d.total_count ? out : null
  }
  return null
}

// creditsWindow is the batches not yet expired as one window: what they
// granted, what of it is used, and when the soonest of them runs out. None
// when no batch is live or a batch can't be read.
function creditsWindow(batches, now = Date.now()) {
  let total = 0, left = 0, soonest
  for (const b of batches) {
    const granted = amountOf(b?.granted_amount), rest = amountOf(b?.remaining_amount, true), exp = Number(b?.expire_at_ms)
    if (b?.credit_type !== 1 && b?.credit_type !== 2) continue
    // Expired batches are left out before their fields are trusted: the
    // ledger is read with include_expired, and an old batch with a missing
    // or oddly shaped amount/expiry must not hide the live ones. Only a
    // batch that is still live has its fields checked (and can fail the
    // whole window, so a wrong share is never shown).
    if (Number.isFinite(exp) && exp <= now) continue
    if (granted === null || rest === null || !Number.isFinite(exp)) return undefined
    total += granted
    left += Math.min(rest, granted)
    if (rest > 0 && (!soonest || exp < soonest.at)) soonest = { at: exp, n: rest }
  }
  if (!(total > 0)) return undefined
  const used = Math.max(0, total - left)
  const round = (n) => Math.round(n * 100) / 100
  return {
    name: "Credits",
    used: (100 * used) / total,
    display: `${round(used)} / ${round(total)}`,
    amount: round(used),
    limit: round(total),
    unit: "credits",
    ...(soonest ? { runsOutAt: new Date(soonest.at).toISOString(), runsOut: round(soonest.n) } : {}),
  }
}

// usageOf is the card: the plan (the console's title, else its tier, else
// Free), the credits left, and the plan's windows when there are any. Plus,
// Max and Ultra are Token Plan's tiers, which M Plan's Go, Explore and Build
// replaced for new subscribers.
function usageOf(m, windows = []) {
  const line = /^(plus|max|ultra)$/i.test(m.tier ?? "") ? "Token Plan " : "M Plan "
  const plan = m.hasTokenPlan ? (m.title ?? (m.tier ? line + m.tier : "M Plan")) : m.unknown ? undefined : "Free"
  return {
    ...(plan ? { plan } : {}),
    ...(m.hasTokenPlan && m.expiresAt ? { until: new Date(m.expiresAt < 1e12 ? m.expiresAt * 1000 : m.expiresAt).toISOString() } : {}),
    ...(m.balance !== undefined ? { balance: credits(m.balance) } : {}),
    windows,
  }
}

// ---- check-in ----------------------------------------------------------------

// MiniMax pays a few credits for the daily check-in (每日签到). The panel
// lists the week's seven days — status 1 not started, 2 claimable, 3
// claimed, 4 not available — and the claim answers 1 claimed now or 2
// already today. Both calls use the same signed account client as the rest
// of the account API: the gateway checks the signature, and a Bearer-only
// Bun fetch is not what MiniMax Code sends.
//
// They go as MiniMax Code's own /checkin sends them (its daily-check-in
// gateway, 0.6.12): as the account, user_id its realUserID — MiniMax Code
// won't ask without one, and every minimax-cloud call it makes names the
// user — and the desktop's device_platform web, is_desktop 1 and its
// version. Its host is the account API's (agent.minimaxi.com on the China
// site, agent.minimax.io on the international one), not the chat host:
// MiniMax Code's minimax-cloud origin table has these.
//
// A 401 there ({"error":"invalid access token"}) is answered as MiniMax
// Code answers it: the sign-in renewed (a newer token if one is had, else
// refreshed), the user id read again for that token, and the check-in
// asked once more. The chat path does the same on its 401, which is why a
// token minimax-cloud turned away still chatted (Magic_zero on Discord).
const CHECKIN_QUERY = { device_platform: "web", is_desktop: "1", desktop_version: "0.6.12" }

async function checkinCall(site, access, userID, path, body) {
  const opts = { access, userID, origin: site.agent, query: CHECKIN_QUERY }
  if (body !== undefined) opts.body = body
  return accountCall(site, path, opts, "check-in")
}

// checkinOf reads the panel and claims today: claimed (checked in now,
// credit = the points it paid), done (already today), inactive (the day
// hasn't started, or the panel has none), ineligible (the day isn't
// available); a throw is failed. streak counts the claimed days up to and
// including today.
async function checkinOf(site, access, userID) {
  if (!String(userID ?? "").trim()) userID = (await identity(site, access)).realUserID
  const panel = await checkinCall(site, access, userID, "/minimax-cloud/api/v1/signin/status")
  const days = Array.isArray(panel?.data?.days) ? panel.data.days : null
  if (!days?.length) throw new Error("check-in: no panel in the reply")
  const sorted = [...days].sort((a, b) => (a?.day_no ?? 0) - (b?.day_no ?? 0))
  if (sorted.length !== 7 || sorted.some((d, i) => d?.day_no !== i + 1)) throw new Error("check-in: malformed panel")
  const todays = sorted.filter((d) => d?.is_today)
  const claimable = sorted.filter((d) => d?.status === 2)
  if (todays.length > 1 || claimable.length > 1) throw new Error("check-in: malformed panel")
  const today = todays[0]
  if (!today) return { outcome: "inactive" }
  const streakFrom = (i) => {
    let n = 0
    for (let j = i; j >= 0 && sorted[j]?.status === 3; j--) n++
    return n
  }
  if (today.status === 3) {
    const points = pos(today, "points")
    return { outcome: "done", ...(points ? { credit: points } : {}), streak: streakFrom(sorted.indexOf(today)) }
  }
  if (today.status === 2) {
    const claim = await checkinCall(site, access, userID, "/minimax-cloud/api/v1/signin/claim", {})
    const r = pos(claim?.data, "claim_result")
    const credit = pos(claim?.data, "points")
    const got = { ...(credit ? { credit } : {}), streak: streakFrom(sorted.indexOf(today) - 1) + 1 }
    if (r === 1) return { outcome: "claimed", ...got }
    if (r === 2) return { outcome: "done", ...got }
    throw new Error(`check-in: unknown claim_result ${JSON.stringify(claim?.data?.claim_result)}`)
  }
  if (today.status === 4) return { outcome: "ineligible" }
  return { outcome: "inactive" } // 1: the day hasn't started
}

// A streamed answer can get stuck after its headers: MiniMax sometimes
// answers 200 + text/event-stream and then sends only ": keepalive" while
// the model is rate-limited, with no real event ever. A header timeout
// already spent by then cannot catch it, and the host has been seen to
// swallow AbortSignal. So watch the body itself: only a real "data:" line
// renews the timer (a comment/heartbeat does not), and going idle injects
// an error event and ends the stream. Bytes are otherwise passed through
// untouched, and a client that breaks early cancels the upstream reader.
const BODY_IDLE_MS = 45000
// A 200 + SSE answer can still carry a MiniMax business refusal inside a
// data frame. Left alone the host reads an empty answer and calls it a
// success; turning it into an Anthropic error frame fails the request
// honestly without buffering the stream.
function sseRefusal(part) {
  if (/\bevent:\s*error\b/.test(part)) return undefined
  let data = ""
  for (const line of String(part).split(/\r?\n/)) {
    if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).trimStart()
  }
  if (!data.trim()) return undefined
  return businessRefusal(data)
}

const sseErrorFrame = (message) => new TextEncoder().encode(
  'event: error\ndata: {"type":"error","error":{"type":"upstream_business_error","message":' + JSON.stringify(String(message || "upstream refused the request")) + '}}\n\n'
)

function withStreamWatchdog(res, idleMs = BODY_IDLE_MS) {
  if (!res.ok || !res.body || !/text\/event-stream/i.test(res.headers.get("content-type") ?? "")) return res
  const input = res.body.getReader()
  const enc = new TextEncoder()
  const decoder = new TextDecoder()
  let buf = ""
  let timer
  let idleReject
  const arm = () => {
    clearTimeout(timer)
    if (!idleMs) return
    idleReject = new Promise((_, rej) => {
      timer = setTimeout(() => rej(Object.assign(new Error(`stream body idle ${idleMs}ms`), { bodyIdle: true })), idleMs)
    })
    idleReject.catch(() => {}) // a race that already lost must not reject unhandled
  }
  arm()
  const stream = new ReadableStream({
    async pull(ctrl) {
      try {
        // A heartbeat resolves read() but does not renew the timer, so a
        // genuinely stalled body still trips the watchdog.
        const { done, value } = idleMs ? await Promise.race([input.read(), idleReject]) : await input.read()
        if (done) {
          clearTimeout(timer)
          const last = sseRefusal(buf)
          if (last) {
            ctrl.enqueue(sseErrorFrame(last.msgs[0]))
            try { await input.cancel() } catch {}
            ctrl.close()
            return
          }
          ctrl.close()
          return
        }
        // Renew on any real "data:" line visible in the bytes so far, not
        // only on a whole "\n\n"-closed event: a TCP/proxy chunk can split a
        // line (data: {"a":   /   1}\n\n) and the answer is still arriving.
        // A line starts at the beginning of the stream or after any newline,
        // which covers CRLF too. Comments/heartbeats have no "data:" prefix.
        buf += decoder.decode(value, { stream: true })
        if (/(?:^|\n)data:/.test(buf)) arm()
        const parts = buf.split(/\r?\n\r?\n/)
        buf = parts.pop() ?? ""
        for (const part of parts) {
          const refused = sseRefusal(part)
          if (!refused) continue
          clearTimeout(timer)
          ctrl.enqueue(sseErrorFrame(refused.msgs[0]))
          try { await input.cancel() } catch {}
          ctrl.close()
          return
        }
        ctrl.enqueue(value)
      } catch (e) {
        clearTimeout(timer)
        if (e?.bodyIdle) {
          ctrl.enqueue(enc.encode('event: error\ndata: {"type":"error","error":{"type":"body_idle_timeout","message":"the answer stopped streaming; please retry"}}\n\n'))
        } else {
          ctrl.error(e)
          try { await input.cancel() } catch {}
          return
        }
        try { await input.cancel() } catch {}
        ctrl.close()
      }
    },
    async cancel(reason) {
      clearTimeout(timer)
      try { await input.cancel(reason) } catch {}
    },
  })
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(stream, { status: res.status, statusText: res.statusText, headers })
}

// raceCancel resolves with p's outcome, but ends early with a { cancelled }
// rejection when signal fires first. The underlying promise is NOT rejected:
// callers share it (a renewal in flight is one request for chat, media and
// the usage card alike), and aborting it would fail the unrelated ones. A
// late rejection from p is caught and dropped here.
function raceCancel(p, signal) {
  if (!signal) return p
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      const e = new Error("cancelled")
      e.cancelled = true
      reject(e)
    }
    const cleanup = () => signal.removeEventListener("abort", onAbort)
    if (signal.aborted) return onAbort()
    signal.addEventListener("abort", onAbort, { once: true })
    p.then(
      (v) => { cleanup(); resolve(v) },
      (e) => { cleanup(); reject(e) },
    )
  })
}

// ---- requests -----------------------------------------------------------------

// RATE says a refusal is about request rate or permissions, not about the
// account running out of credits. Checked first so "rate limit exceeded"
// or "insufficient permissions" never turn into a false credit warning
// (which would make magpie skip its back-off retry and tell the user to
// top up). A bare "limit" or "insufficient" is far too wide for that.
const RATE = /rate[ _-]?limit|too many requests|per[ _-]?minute|throttl|slow down|permission|forbidden|权限不足|无权/i

// QUOTA says a refusal is about the account's credits or plan running out.
// Kept to credit-specific wording: a bare "limit" also matches "rate limit
// exceeded", and a bare "insufficient" matches "insufficient permissions".
const QUOTA = /insufficient[ _-]?(?:balance|credit|fund|quota)|usage[ _-]?limit|balance|credit|quota|exhaust|余额|积分|额度|不足|用完|上限/i

// QUOTA_HINT turns a bare "insufficient balance" into something the user can
// act on. MiniMax's own wording (e.g. "insufficient balance (1008)") says
// neither that the plugin is fine nor what to do next; without this the
// account is rested for another one and the user just sees a 429. Kept in
// the message so magpie shows it and the agent can relay it.
const QUOTA_HINT = "每日签到可领积分、23:00–09:00 闲时订阅额度按 0.5× 扣除，或换用 M3.1-Flash；账号余额不足"
// 尾部的「账号余额不足」不是给用户看的累赘：magpie 网关按错误体文案把 429
// 分成 failCredit（立即透传）和 failRate（指数退避重试）。「余额不足」同时
// 命中 creditWords 和 brokeWords，让网关 fail-fast，不再空转 30–50 秒。

// A 200 carrying a JSON refusal is still a refusal. MiniMax puts the code in
// base_resp.status_code and the readable reason in any of several message
// fields; a Chat response with type:"message" or a null error is success.
function businessRefusal(text) {
  let v
  try { v = JSON.parse(text) } catch { return undefined }
  if (!v || typeof v !== "object") return undefined
  const msgs = [v?.error?.message, v?.message, v?.msg, v?.base_resp?.status_msg]
    .filter((s) => typeof s === "string" && s.trim())
  const code = Number(v?.base_resp?.status_code)
  const badCode = Number.isFinite(code) && code !== 0
  const badError = v?.error && typeof v.error === "object" && (str(v.error, "message") || str(v.error, "type"))
  if (!badCode && !badError && v?.type !== "error") return undefined
  return { msgs }
}

// A 429 the host can read must say when to come back: keep the upstream's
// value when it sent one, otherwise give a conservative minute. Credit
// refusals are not retried here, but the gateway still requires the header.
function withRetryAfter(headers) {
  if (!headers.has("Retry-After")) headers.set("Retry-After", "60")
  return headers
}

// answer is the upstream's answer as magpie reads it: a refusal for running
// out of credits a 429 (so another account can take over), the sign-in
// noted as kept, or renewed when this request refreshed it.
async function answer(res, renewed) {
  const headers = new Headers(res.headers)
  headers.set("X-Magpie-Sign-In", renewed && res.ok ? "renewed" : "kept")
  if (res.status !== 402 && res.status !== 403 && res.status !== 429) {
    // A refusal can arrive as HTTP 200 with a JSON business envelope (A1:
    // "provider test" would fake a ✓ and the agent would read the error as
    // an answer). Normalize it before the host sees it, even when the caller
    // asked for a stream: the body tells us which it really is. SSE is
    // passed through untouched, without buffering a single byte.
    if (res.ok && /application\/json/i.test(headers.get("content-type") ?? "")) {
      const text = await res.text()
      headers.delete("content-length")
      headers.delete("content-encoding")
      const refused = businessRefusal(text)
      if (refused) {
        const credit = refused.msgs.some((s) => QUOTA.test(s)) && !refused.msgs.some((s) => RATE.test(s))
        headers.set("content-type", "application/json")
        withRetryAfter(headers)
        if (credit) return new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "usage limit reached: " + refused.msgs[0] + " · " + QUOTA_HINT } }), { status: 429, statusText: "Too Many Requests", headers })
        return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: refused.msgs[0] || "upstream refused the request" } }), { status: 400, statusText: "Bad Request", headers })
      }
      return new Response(text, { status: res.status, statusText: res.statusText, headers })
    }
    // fetch has already decoded a compressed body; a surviving
    // content-encoding would make the host decode it a second time.
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
  const text = await res.text()
  headers.delete("content-length")
  headers.delete("content-encoding")
  let msg = text.trim()
  let msgs = [msg]
  let v
  try { v = JSON.parse(text) } catch {}
  // Scan every message field, not just the first non-null one: the real
  // credit wording can sit in base_resp.status_msg while error.message holds
  // a generic "request failed". When JSON has no readable message at all,
  // do not judge the whole body — an error.type of "rate_limit_error"
  // carries "limit" and would be mistaken for credit exhaustion.
  if (v && typeof v === "object") {
    msgs = [v?.error?.message, v?.message, v?.msg, v?.base_resp?.status_msg]
      .filter((s) => typeof s === "string" && s.trim())
    msg = msgs[0] ?? ""
  }
  // Only a refusal that is about credits/plan is a quota exhaustion: a
  // 429 for rate, or a 403 for something else, is the upstream's answer and
  // goes on as it came (with its own Retry-After, for instance). Judge the
  // message fields, never the whole body: an error.type of "rate_limit_error"
  // would otherwise match "limit" and turn a plain rate limit into a
  // false credit warning. RATE wins over QUOTA so "rate limit exceeded"
  // stays a rate limit even though it contains "limit".
  const creditRefusal = msgs.some((s) => QUOTA.test(s)) && !msgs.some((s) => RATE.test(s))
  if (!creditRefusal) return new Response(text, { status: res.status, statusText: res.statusText, headers })
  // An already-shaped 429 from the upstream stays a 429; a 402/403 becomes
  // one so magpie can rest this account and take another. Both carry the
  // hint so the user learns why and what to do, not just a bare number.
  headers.set("content-type", "application/json")
  withRetryAfter(headers)
  return new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "usage limit reached: " + msg + " · " + QUOTA_HINT } }), { status: 429, statusText: "Too Many Requests", headers })
}

// ---- the plugins ----------------------------------------------------------------

// MiniMax spends a refresh token once: the refresh gives a new one, and
// the old one asked again is invalid_grant, which signs the account out
// (MiniMax Code takes a lock across its processes for it). So a refresh
// token is never sent twice from here.
//
// renewing is each refresh under way, by site and the refresh token it
// spends; renewed is what each gave, by the token it spent. A token MiniMax
// has spent never works again, so what it gave answers for it as long as
// this process runs (KEEP_RENEWED_MS): a request that read the old token
// after the refresh was saved joins it rather than spending the old token
// again, and so does magpie's renewal when the save of what auth.refresh
// gave never reached the disk. It used to be kept one minute once saved,
// and magpie's save was taken as made: a write magpie failed (a file
// another program held on Windows) left the spent token on disk, and the
// next renewal, a minute or more later, sent it again, and MiniMax's
// invalid_grant signed the account out (Tiemo404 on X).
const renewing = new Map()
const renewed = new Map()

// latest is the sign-in a with the newest tokens this process got for it.
function latest(site, a) {
  for (let i = 0; i < 16 && a.refresh; i++) {
    const done = renewed.get(site.id + "\n" + a.refresh)
    if (!done) break
    a = { ...a, ...done.got }
  }
  return a
}

// forgetOld drops what refreshes gave longer ago than KEEP_RENEWED_MS.
function forgetOld() {
  for (const [k, d] of renewed) if (Date.now() - d.at >= KEEP_RENEWED_MS) renewed.delete(k)
}

// renew spends a's refresh token, once: those who come while it runs wait
// for it. save keeps what it gave; one it says failed is marked unsaved,
// and saved again at the next use (unsavedSince). Given magpie's client, a
// renewal in a request is made under the account's renewal lock (inLock):
// another host of magpie's (one restarted while the old one finishes its
// calls, a CLI's) renews the same sign-in under it, and both spending it
// had MiniMax answer invalid_grant, signing the account out (plugins#332).
// Under the lock the sign-in as stored is read again, and one another host
// renewed and saved meanwhile is taken rather than spent again. magpie's
// auth.refresh holds the lock already and passes no client.
function renew(site, a, save, client, accountID = site.id) {
  const key = site.id + "\n" + a.refresh
  const r = renewing.get(key)
  if (r) return r
  if (!client) return spend(site, a, save, key)
  // the spend is shared (renewing) only once the lock is held: magpie's
  // own renewal, holding it, then never waits on one waiting for it
  return inLock(client, accountID, async (stored) => {
    // a sign-in of another account with the same provider id is not this
    // one's newer token, even if it happens to be in the same store
    const same = stored?.accountId === a.accountId || Boolean(a.uid && stored?.uid === a.uid)
    if (same && usable(stored) && stored.refresh) {
      // through what this process renewed it to, a save of which may not
      // have reached the store yet
      const now = latest(site, stored)
      if (now.refresh !== a.refresh) return { access: keyOf(now), refresh: now.refresh, expires: now.expires }
    }
    const done = renewed.get(key)
    if (done) return done.got
    return spend(site, a, save, key)
  })
}

// spend is renew's refresh of a, one at a time per refresh token.
function spend(site, a, save, key) {
  let r = renewing.get(key)
  if (!r) {
    r = (async () => {
      const t = await refreshToken(site, a.refresh)
      const got = { access: t.access, refresh: t.refresh, expires: t.expires }
      forgetOld()
      const d = { got, at: Date.now() }
      renewed.set(key, d)
      const rec = { ...a, ...got }
      if ((await save(storedShape(rec))) === false) d.unsaved = true
      // A backup made at sign-in holds the refresh token this renewal just
      // spent. Keep it current, or an explicit restore after the host lost
      // the sign-in would hand MiniMax a spent token and fail.
      void refreshBackup(site, rec).catch(() => {})
      return got
    })().finally(() => renewing.delete(key))
    renewing.set(key, r)
  }
  return r
}

const fileLocks = new Map()
const safeName = (id) => String(id).replace(/[^A-Za-z0-9._-]/g, "_")

// The sign-in as the host has it on disk. A stub auth.lock (magpie answers
// methods it lacks with one that never calls fn) still gives this process the
// other process's rotated token once the file lock is held.
async function storedOf(id) {
  try {
    const all = JSON.parse(await readFile(join(configDir(), "plugin-auth.json"), "utf8"))
    return all?.[id]
  } catch { return undefined }
}

// A cross-process mutex for the one-time refresh token. client.auth.lock is
// used when magpie really runs it; otherwise this file lock keeps two plugin
// instances from spending the same refresh token at once. The in-process
// queue makes waiters fair, the mtime makes a lock left by a dead process
// stale, and a failed refresh always releases the file.
async function withFileLock(id, fn) {
  const file = join(tmpdir(), `minimax-code-refresh-${safeName(id)}.lock`)
  const prev = fileLocks.get(file) ?? Promise.resolve()
  let release
  const cur = new Promise((r) => { release = r })
  fileLocks.set(file, cur)
  await prev.catch(() => {})
  try {
    let handle
    for (let i = 0; i < 200; i++) {
      try {
        handle = await open(file, "wx")
        break
      } catch (e) {
        if (e?.code !== "EEXIST") throw e
        try {
          const st = await stat(file)
          if (Date.now() - st.mtimeMs > 60_000) await unlink(file).catch(() => {})
        } catch {}
        await sleep(50)
      }
    }
    if (!handle) throw new Error(`timed out waiting for ${id}'s refresh lock`)
    try {
      return await fn()
    } finally {
      try { await handle.close() } catch {}
      await unlink(file).catch(() => {})
    }
  } finally {
    if (fileLocks.get(file) === cur) fileLocks.delete(file)
    release()
  }
}

// inLock runs fn(stored) holding magpie's renewal lock of the account
// (client.auth.lock), stored being its sign-in as saved now. When magpie has
// no real lock (OpenCode, an older magpie, a stub that never calls fn, or a
// lock that failed before fn ran) the file lock above is used instead.
async function inLock(client, id, fn) {
  const lock = client?.auth?.lock
  if (typeof lock === "function") {
    let ran = false
    let out
    try {
      await lock.call(client.auth, { path: { id } }, async (stored) => {
        ran = true
        out = await fn(stored)
      })
    } catch (e) {
      if (ran) throw e
    }
    if (ran) return out
  }
  return withFileLock(id, async () => fn(await storedOf(id)))
}

// unsavedSince says a refresh this process made from the stored sign-in a
// on never reached the store: a holds a refresh token MiniMax has spent.
function unsavedSince(site, a) {
  for (let i = 0; i < 16 && a.refresh; i++) {
    const done = renewed.get(site.id + "\n" + a.refresh)
    if (!done) return false
    if (done.unsaved) return true
    a = { ...a, ...done.got }
  }
  return false
}

// SETTLE_MS are the waits, one after another, for a save another process
// of magpie's may be making when MiniMax turned a refresh token away as
// spent: the two spent it at once, and the one MiniMax answered saves what
// it got a moment after. The account is signed out only once the store
// still holds the token turned away after them (plugins#1909).
const SETTLE_MS = [250, 500, 750]

// storedNewer is the sign-in as stored now when it holds a refresh token
// other than those named (spent ones), waiting SETTLE_MS for one; else
// undefined.
async function storedNewer(getAuth, ...spent) {
  for (const ms of [0, ..._internal.settleMs]) {
    if (ms) await sleep(ms)
    const now = await getAuth().catch(() => undefined)
    if (usable(now) && now.refresh && !spent.includes(now.refresh)) return now
  }
}

function accountSession(site, client, accountID = site.id) {
  // save keeps a renewed sign-in, tried three times: MiniMax has spent the
  // token it replaces, so one that never reaches the store signs the account
  // out at the next start (plugins#1909). One that fails is said in
  // magpie's log, and saved again at the account's next use (fresh).
  const save = async (a) => {
    if (typeof client?.auth?.set !== "function") return undefined
    let why
    for (let i = 0; i < 3; i++) {
      if (i) await sleep(100 * i)
      try {
        await client.auth.set({ path: { id: accountID }, body: a })
        return true
      } catch (e) {
        why = e
      }
    }
    try {
      await client.app?.log?.({ body: { service: site.id, level: "error", message: `saving the renewed ${site.name} sign-in: ${why?.message ?? why}; tried again at its next use` } })
    } catch {}
    return false
  }

  // fresh is the account with an access token that isn't about to end,
  // refreshed (and saved) when it is, or when MiniMax turned away the
  // access token rejected and no newer one is had. renewed says the
  // token isn't the one getAuth read: this call or another refreshed it.
  const fresh = async (getAuth, rejected, again = 0) => {
    const stored = await getAuth()
    if (!usable(stored)) throw new Error(`${site.name} isn't signed in`)
    const a = inMemory(latest(site, stored))
    const newer = a.access !== stored.access
    // a refresh whose save failed: saved now, the store still holding the
    // token it spent
    if (newer && unsavedSince(site, stored) && (await save(storedShape({ ...stored, ...a })))) {
      for (let b = stored, i = 0; i < 16 && b.refresh; i++) {
        const done = renewed.get(site.id + "\n" + b.refresh)
        if (!done) break
        delete done.unsaved
        b = { ...b, ...done.got }
      }
    }
    if (rejected !== undefined && a.access !== rejected) return { a, renewed: true }
    const force = rejected !== undefined
    if (!force && !(a.expires && Date.now() >= a.expires - EARLY_MS)) return { a, renewed: newer }
    if (!a.refresh) {
      // force means this exact token was just turned away by MiniMax. With
      // no refresh token there is nothing to replace it, so handing it back
      // only buys a second guaranteed 401 on the retry. Mark the sign-in
      // spent instead so the host asks the user to sign in again. Without a
      // refusal, a token still inside its life is used as-is.
      if (force) throw new SignInExpired(site)
      if (Date.now() < a.expires) return { a, renewed: newer }
      throw new SignInExpired(site)
    }
    try {
      return { a: { ...a, ...(await renew(site, a, save, client, accountID)) }, renewed: true }
    } catch (e) {
      if (signedOut(e)) {
        // spent by someone else (magpie's renewal, another process of
        // magpie's), who saved the new one, or is saving it: that one is
        // used. Signed out only when the store still holds the one turned
        // away (plugins#1909).
        const now = again < 3 ? await storedNewer(getAuth, a.refresh, stored.refresh) : undefined
        if (now) return fresh(getAuth, rejected, again + 1)
        throw new SignInExpired(site)
      }
      // passing: the token in hand may still do
      if (!force && Date.now() < a.expires) return { a, renewed: newer }
      throw Object.assign(new Error(`${site.name} token refresh: ${e?.message ?? e}`), { signIn: "kept" })
    }
  }
  return fresh
}

// A sign-in this plugin made is backed up by the plugin itself: magpie's
// in-memory account store can lose keys on a restart, and a key the host
// forgot is a key the user cannot get back from MiniMax. One file per uid,
// 0600, beside magpie's config but not inside it (skill B1/H3).
async function backupSignIn(site, record) {
  const dir = cacheDir()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const uid = String(record.uid || "account").replace(/[^A-Za-z0-9._-]/g, "_")
  const file = join(dir, `${site.id}-auth-${uid}.json`)
  record.backup = file
  record.backedUpAt = new Date().toISOString()
  await writeFile(file, JSON.stringify({ ...storedShape(record), backedUpAt: record.backedUpAt }, null, 2), { mode: 0o600 })
  await chmod(file, 0o600)
  return file
}

// refreshBackup keeps the 0600 copy made at sign-in current after a token
// rotation. Only a record that names its own backup is updated, so a test or
// another host's account can never make this plugin overwrite an unrelated
// file in the cache directory.
async function refreshBackup(site, record) {
  if (typeof record?.backup !== "string") return false
  const uid = String(record.uid || "account").replace(/[^A-Za-z0-9._-]/g, "_")
  const file = join(cacheDir(), `${site.id}-auth-${uid}.json`)
  if (record.backup !== file) return false
  try { await stat(file) } catch { return false }
  const backedUpAt = new Date().toISOString()
  await writeFile(file, JSON.stringify({ ...storedShape(record), backup: file, backedUpAt }, null, 2), { mode: 0o600 })
  await chmod(file, 0o600)
  return true
}

// The explicit restore path. This is a method the user chooses; it never
// resurrects a sign-in the user deliberately removed. Backups are verified
// against MiniMax before they are handed to the host, newest first. A backup
// written at sign-in can be older than its access token, and a refresh token
// is single-use, so a stale access token is renewed before the identity check
// and the backup is brought up to date.
async function restoreSignIn(site) {
  let names
  try { names = await readdir(cacheDir()) } catch { names = [] }
  const candidates = []
  for (const name of names) {
    if (!name.startsWith(`${site.id}-auth-`) || !name.endsWith(".json")) continue
    const file = join(cacheDir(), name)
    let rec, info
    try {
      rec = JSON.parse(await readFile(file, "utf8"))
      info = await stat(file)
    } catch { continue }
    if (!usable(rec) || !rec.refresh) continue
    const at = Date.parse(rec.backedUpAt) || info.mtimeMs || 0
    candidates.push({ rec, file, at })
  }
  candidates.sort((a, b) => b.at - a.at)
  for (const { rec, file } of candidates) {
    let access = keyOf(rec)
    let refresh = rec.refresh
    let expires = rec.expires
    try {
      // The access token is short-lived; the refresh token is the durable
      // part. Renew first when the access token is at or near its end.
      if (!(expires && Date.now() < expires - 60_000)) {
        const t = await refreshToken(site, refresh)
        access = t.access
        refresh = t.refresh || refresh
        expires = t.expires
      }
      const who = await identity(site, access)
      const uid = who.realUserID || rec.uid || ""
      const record = {
        ...rec,
        access,
        refresh,
        expires,
        accountId: who.email || who.name || rec.accountId || uid || site.name,
        uid,
        realUserID: who.realUserID,
        ...(who.email ? { email: who.email } : {}),
        ...(who.name ? { name: who.name } : {}),
        backup: file,
        backedUpAt: new Date().toISOString(),
      }
      // Keep the backup itself current, so a second restore uses the token
      // this one just spent rather than the one it replaced.
      await refreshBackup(site, record).catch(() => {})
      return { ...record, type: "success" }
    } catch {}
  }
  return { type: "failed", error: `no valid ${site.name} backup to restore` }
}

function makePlugin(site) {
  return async ({ client, magpie } = {}, options = {}) => {
    setFetchImpl(options?.fetch)
    setNativeFetch(options?.fetch)
    const fresh = accountSession(site, client)
    // magpie's host (OpenCode has no magpie): see inputsOf
    const host = Boolean(magpie)

    // one conversation id for requests that come with none of their own
    const session = randomUUID()

    return {
      config: async (config) => {
        config.provider ??= {}
        config.provider[site.id] ??= {}
        const p = config.provider[site.id]
        p.name ??= site.name
        p.npm ??= NPM
        p.api ??= api(site)
        p.models = { ...configModels(host), ...(p.models ?? {}) }
      },
      // Magpie lists this beside Tavily and the rest, signed in as this site
      search: createSearchHook(site, (access, path, body, opts) => postTool(site, access, path, body, opts)),
      // the conversation's id, which MiniMax Code sends with each request
      "chat.headers": async (input, output) => {
        const id = input?.model?.providerID ?? input?.provider?.info?.id
        if (id !== site.id || !input?.sessionID) return
        output.headers["X-Mavis-Session-Id"] = input.sessionID
      },
      provider: {
        id: site.id,
        // MiniMax Code's live list, when it answers; else the list above
        async models(provider, { auth }) {
          if (!usable(auth)) return provider.models
          try {
            const { a } = await fresh(async () => auth)
            const ms = await liveModels(site, a.access)
            if (!ms.length) return fellBack(provider.models)
            return withMediaModels(Object.fromEntries(ms.map((m) => [m.id, modelOf(site, provider, m, host)])), site, provider)
          } catch (e) {
            if (e instanceof SignInExpired) throw e
            return provider.models
          }
        },
      },
      auth: {
        provider: site.id,
        // magpie renews the sign-in LEAD_MS before its end, once for the
        // account, before its requests, models and usage ask for it; the
        // check before each request below stays for OpenCode, which
        // doesn't call this
        refreshLead: LEAD_MS,
        rotating: true,
        async refresh(auth) {
          if (!usable(auth) || !auth.refresh) return undefined
          const a = inMemory(latest(site, auth))
          // renewed here already, the store not yet saying so
          if (keyOf(a) !== keyOf(auth) && Date.now() < a.expires - LEAD_MS) return storedShape(a)
          try {
            // magpie saves what this gives, in the oauth shape its
            // renewal scheduler reads
            return storedShape(await renew(site, a, async () => true))
          } catch (e) {
            if (signedOut(e)) throw new SignInExpired(site)
            throw e
          }
        },
        async loader(getAuth) {
          const auth = await getAuth()
          if (!usable(auth)) return {}
          return {
            baseURL: api(site),
            apiKey: PLACEHOLDER_KEY,
            async fetch(input, init) {
              const req = input instanceof Request ? input : null
              let body = init?.body
              if (body === undefined && req) body = await req.clone().arrayBuffer()
              const url = req ? req.url : input instanceof URL ? input.href : input
              const send = (a) => {
                const headers = new Headers(init?.headers ?? req?.headers)
                headers.delete("content-length")
                headers.set("Authorization", "Bearer " + a.access)
                headers.set("x-api-key", PLACEHOLDER_KEY)
                headers.set("User-Agent", "MiniMaxAgent")
                headers.set("X-Mavis-Agent-Id", "main")
                headers.set("X-Mavis-Timezone-Offset", String(new Date().getTimezoneOffset() * -60))
                if (!headers.get("X-Mavis-Session-Id")) headers.set("X-Mavis-Session-Id", session)
                if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01")
                // MiniMax answers a stream it is asked to compress as one gzip
                // member, flushed when the answer is done: the events of a
                // streamed answer all arrive at once, and the first token
                // waits for the last. Asked uncompressed, it sends the
                // events as they come. A non-streamed JSON answer has no
                // such problem; letting it compress saves ~6x on text and
                // far more on long tool results.
                const stream = /text\/event-stream/i.test(headers.get("accept") ?? "") || (() => {
                  try {
                    const raw = typeof body === "string" ? body
                      : body instanceof Uint8Array ? new TextDecoder().decode(body)
                      : undefined
                    return raw ? JSON.parse(raw)?.stream === true : false
                  } catch { return false }
                })()
                if (stream) headers.set("accept-encoding", "identity")
                else headers.delete("accept-encoding")
                const send = () => siteFetch(site, url, { ...init, method: init?.method ?? req?.method ?? "POST", headers, body }, "chat")
                return send().then((r) => withStreamWatchdog(r))
              }
              let { a, renewed: did } = await fresh(getAuth)
              // A 401 is renewed per tool call inside the transport, and
              // only that call is asked again: retrying the whole media
              // request would run a paid generate_image a second time when
              // the 401 came on the get_asset_url after it.
              const mediaRequest = makeTokenRequest(site, a.access, async (rejected) => {
                ;({ a } = await fresh(getAuth, rejected))
                did = true
                return a.access
              })
              let res
              try {
                res = await handleMediaFetch(url, {
                  method: init?.method ?? req?.method ?? "POST",
                  body,
                  headers: init?.headers ?? req?.headers,
                  signal: init?.signal ?? req?.signal,
                }, { request: mediaRequest, siteId: site.id })
                if (res) return answer(res, did)
                res = await send(a)
                if (res.status === 401) {
                  // the token was turned away before its end: a newer one
                  // if there is one, else refreshed, and sent once more
                  ;({ a } = await fresh(getAuth, a.access))
                  did = true
                  res = await send(a)
                }
              } catch (e) {
                // sent on to the other site: not the account's fault, so
                // neither a refused sign-in nor a refresh
                if (!(e instanceof OtherSite)) throw e
                return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: e.message } }), {
                  status: 502,
                  statusText: "Bad Gateway",
                  headers: { "content-type": "application/json", "X-Magpie-Sign-In": did ? "renewed" : "kept" },
                })
              }
              return answer(res, did)
            },
          }
        },
        // Stop waiting for a promise on cancellation without rejecting the
        // promise itself: fresh()/spend() shares one in-flight renewal across
        // chat, media and this card. Passing the signal into that chain would
        // abort the shared refresh and fail unrelated requests; racing here
        // ends only the card read, leaving the renewal to finish and save.
        async usage(getAuth, provider, opts) {
          // magpie passes a cancellation signal as the third argument
          // (contract: usage(getAuth, provider, {signal,...})). Honour it on
          // every account call below so a card it no longer needs stops.
          const signal = opts?.signal
          if (signal?.aborted) return { error: "cancelled", signIn: "kept" }
          const auth = await getAuth()
          if (!usable(auth)) return { error: "not signed in" }
          let a, did
          try {
            ;({ a, renewed: did } = await raceCancel(fresh(getAuth), signal))
          } catch (e) {
            if (e?.cancelled) return { error: "cancelled", signIn: "kept" }
            return { error: e?.message ?? String(e), ...(e?.signIn ? { signIn: e.signIn } : {}) }
          }
          try {
            const who = a.realUserID ? { realUserID: a.realUserID, email: a.email, name: a.name } : await identity(site, a.access, signal)
            // The ledger depends only on the identity, not on membership or
            // the plan windows: start it now and collect it with the rest,
            // so a slow ledger is not another serial leg of the card read.
            const ledger = ledgerBatches(site, a.access, who.realUserID, LEDGER_BUDGET_MS, signal).catch(() => undefined)
            const m = await membership(site, a.access, who.realUserID, signal)
            let windows = []
            let error
            let title
            let cards = []
            let batches
            if (m.hasTokenPlan && m.opGroupId) {
              // asked together: a stalled title costs its 5 seconds at most, not 5 more after the windows
              ;[windows, title, cards, batches] = await Promise.all([
                planQuota(site, a.access, m.opGroupId, signal).catch((e) => {
                  error = e?.message ?? String(e)
                  return []
                }),
                planTitle(site, a.access, m.opGroupId, signal),
                // the reset cards; none shown when they can't be read
                resetCards(site, a.access, m.opGroupId, Date.now(), signal).catch(() => []),
                ledger,
              ])
            } else batches = await ledger
            const resets = resetsOf(cards)
            // the credits as a share of what the live batches granted
            // (#393); beside an M Plan they are its fallback, aside. A
            // ledger that can't be read leaves the balance alone.
            const cw = batches && creditsWindow(batches)
            if (cw) windows = [...windows, m.hasTokenPlan ? { ...cw, aside: true } : cw]
            // The off-peak double-quota activity (23:00–09:00 UTC+8) is a
            // client-side rule with no claim API. Show subscribers an aside
            // line with the current status and the next change-over; it
            // costs no network and reports nothing about the balance.
            const offPeak = offPeakWindow(m.hasTokenPlan)
            if (offPeak) windows = [...windows, offPeak]
            return {
              ...usageOf(title ? { ...m, title } : m, windows),
              ...(resets ? { resets } : {}),
              // magpie shows the button and runs it on the user's click (action)
              ...(resets && magpie?.cardActions ? { actions: [RESET_ACTION] } : {}),
              ...(error ? { error } : {}),
              user: who.email || who.name || who.realUserID,
              signIn: did ? "renewed" : "kept",
            }
          } catch (e) {
            if (e?.cancelled || (signal?.aborted && e?.name === "AbortError")) return { error: "cancelled", signIn: "kept" }
            return { error: e?.message ?? String(e), signIn: "kept" }
          }
        },
        // the card's button: the reset that runs out first used, on the
        // user's click in magpie alone
        async action(getAuth, provider, { id } = {}) {
          if (id !== RESET_ACTION.id) throw new Error(`${site.name}'s card has no action ${JSON.stringify(String(id))}`)
          const auth = await getAuth()
          if (!usable(auth) || !auth.refresh) throw new Error("not signed in")
          const { a } = await fresh(getAuth)
          const who = a.realUserID ? { realUserID: a.realUserID } : await identity(site, a.access)
          const m = await membership(site, a.access, who.realUserID)
          if (!m.hasTokenPlan || !m.opGroupId) throw new Error("A reset needs an M Plan")
          return useReset(site, a.access, m.opGroupId)
        },
        // the daily check-in (每日签到): magpie runs it once a day per
        // account, and its Check in now button asks right away; the
        // outcome lands on the account's Usage card.
        async checkin(getAuth) {
          const auth = await getAuth()
          if (!usable(auth) || !auth.refresh) return { outcome: "failed", message: "not signed in" }
          let a
          try {
            ;({ a } = await fresh(getAuth))
          } catch (e) {
            return { outcome: "failed", message: e?.message ?? String(e), ...(e?.signIn ? { signIn: e.signIn } : {}) }
          }
          const failed = (e) => ({ outcome: "failed", message: e?.message ?? String(e), ...(e?.signIn ? { signIn: e.signIn } : {}) })
          try {
            return await checkinOf(site, a.access, a.realUserID)
          } catch (e) {
            if (!(e instanceof AccountRefused && e.status === 401)) return failed(e)
            // MiniMax Code's /checkin on a 401: renewed, and asked once more
            try {
              ;({ a } = await fresh(getAuth, a.access))
            } catch (e2) {
              return e2 instanceof SignInExpired ? failed(e2) : failed(e)
            }
            try {
              return await checkinOf(site, a.access, undefined)
            } catch (e2) {
              return failed(e2)
            }
          }
        },
        methods: [
          {
            type: "oauth",
            label: `${site.name} account`,
            async authorize() {
              // Skill §1 #4: authorize must answer at once. The device-code
              // request is started but never waited on past a 150ms budget;
              // if it is slow, the browser opens the site's device page and
              // callback() waits for the code and does the polling.
              const pending = startDevice(site)
              // A callback may never be opened: keep the rejected device
              // request from becoming an unhandled rejection after the
              // 150ms race has already answered the host.
              pending.catch(() => {})
              const quick = await Promise.race([pending, sleep(150).then(() => null)])
              const finish = async () => {
                try {
                  const d = await pending
                  const t = await pollDevice(site, d)
                  let who = {}
                  try {
                    who = await identity(site, t.access)
                  } catch {}
                  const uid = who.realUserID ?? t.accountID ?? t.subject ?? ""
                  const record = {
                    access: t.access,
                    refresh: t.refresh,
                    expires: t.expires,
                    accountId: who.email || who.name || uid || site.name,
                    uid,
                    ...(who.realUserID ? { realUserID: who.realUserID } : {}),
                    ...(who.email ? { email: who.email } : {}),
                    ...(who.name ? { name: who.name } : {}),
                  }
                  try {
                    await backupSignIn(site, record)
                  } catch (e) {
                    // A full disk must not turn a usable sign-in into a
                    // failed one; the account is in magpie's store either way.
                    try { await client?.app?.log?.({ body: { service: site.id, level: "warn", message: "could not back up the new sign-in: " + (e?.message ?? e) } }) } catch {}
                  }
                  // OAuth-shaped record, type last so recordOf cannot
                  // overwrite it: magpie renews only an oauth sign-in.
                  return { ...record, type: "success" }
                } catch (e) {
                  return { type: "failed", error: `${site.name} sign-in: ${e?.message ?? e}` }
                }
              }
              return quick
                ? {
                    url: quick.url,
                    instructions: `Sign in to ${site.name} in the browser and confirm the code ${quick.userCode}; this finishes by itself.`,
                    method: "auto",
                    callback: finish,
                  }
                : {
                    url: site.deviceUrl,
                    instructions: `Open ${site.name}'s device page and approve the sign-in request; the code appears there and this finishes by itself.`,
                    method: "auto",
                    callback: finish,
                  }
            },
          },
          {
            type: "oauth",
            label: `Restore ${site.name} from this plugin's backup`,
            async authorize() {
              // Explicit, never automatic: a sign-out must stay a sign-out.
              // The backup was written 0600 when the user signed in, and is
              // checked against MiniMax before it is handed to the host.
              return {
                url: site.account,
                instructions: `Restore the newest valid ${site.name} sign-in saved by this plugin; no browser step is needed.`,
                method: "auto",
                callback: async () => restoreSignIn(site),
              }
            },
          },
        ],
      },
    }
  }
}

// Tools run outside a chat account's scope. Read the explicitly selected
// account afresh for each call; the site's first stored account is the default.
function toolHttpError(site, status) {
  return Object.assign(new Error(site.name + " tool API: HTTP " + status), { status })
}

function redactSecrets(message, secrets) {
  let out = String(message)
  for (const secret of secrets) if (secret) out = out.replaceAll(secret, "<redacted>")
  return out
}

function toolRequestInit(site, access, path, body, abort) {
  return {
    url: new URL(path, site.llm).href,
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "MiniMaxAgent", Authorization: "Bearer " + access },
      body: JSON.stringify(body ?? {}),
      signal: abort,
    },
    what: site.name + " tool API",
  }
}

// MiniMax reports some account refusals inside the envelope (HTTP 200)
// rather than as an HTTP status. These codes, from MiniMax's published
// error code list, are thrown with the HTTP status they mean, so magpie
// rests the account for search the way it does for a real 429 or 402:
// rate, token, connection and plan-window limits are 429; no balance or
// credit is 402. Any other code is thrown with no status.
const REFUSAL_STATUS = new Map([
  [1002, 429], [1039, 429], [1041, 429], [1045, 429], [2045, 429], [2056, 429], [2062, 429],
  [1008, 402], [2053, 402],
])
function envelopeError(code, message) {
  const err = new Error("MiniMax tool API: " + (message ?? "status " + code))
  const status = REFUSAL_STATUS.get(code)
  if (status) err.status = status
  return err
}

// parseToolEnvelope reads one tool API response: a non-OK status is
// thrown with that status (so a 401 can be renewed), then the JSON
// envelope and base_resp are checked the same way for chat tools and
// the native media/search path.
async function parseToolEnvelope(res, site, abort) {
  if (!res.ok) throw toolHttpError(site, res.status)
  let env
  try { env = obj(JSON.parse(await res.text())) } catch {
    abort.throwIfAborted()
    throw new Error("MiniMax tool API: invalid JSON response")
  }
  if (!env) throw new Error("MiniMax tool API: expected a JSON object")
  if (env.code !== undefined) {
    const { code: rawCode, message, ...payload } = env
    const code = num(rawCode)
    if (code === undefined) throw new Error("MiniMax tool API: invalid response code")
    if (code !== 0) throw envelopeError(code, str(env, "message"))
    if (env.base_resp === undefined) env = { ...payload, base_resp: { status_code: code, status_msg: message } }
  }
  if (env.base_resp !== undefined) {
    const br = obj(env.base_resp)
    const code = br && num(br.status_code)
    if (code === undefined) throw new Error("MiniMax tool API: invalid base_resp")
    if (code !== 0) throw envelopeError(code, str(br, "status_msg"))
  }
  checked(env, "MiniMax tool API")
  abort.throwIfAborted()
  return env
}

async function postTool(site, access, path, body, { signal, timeoutMs = 30000 } = {}) {
  const abort = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
  abort.throwIfAborted()
  const req = toolRequestInit(site, access, path, body, abort)
  const res = await siteFetch(site, req.url, req.init, req.what)
  try {
    return await parseToolEnvelope(res, site, abort)
  } catch (e) {
    e.message = redactSecrets(e.message, [access])
    throw e
  }
}

// makeTokenRequest is the tool transport for one signed-in account. Like
// createToolRequest, a 401 is renewed per HTTP call: renewAccess(rejected)
// gives a newer token, and only the call that got the 401 is sent again.
// Later calls keep the newer token. Without renewAccess a 401 is thrown
// with its status.
function makeTokenRequest(site, access, renewAccess) {
  let current = access
  const secrets = new Set([access])
  const request = async (siteID, path, body, { signal, timeoutMs = 30000 } = {}) => {
    if (siteID !== site.id) throw new Error("account must belong to the selected MiniMax Code site")
    const abort = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
    abort.throwIfAborted()
    const send = (token) => {
      abort.throwIfAborted()
      const req = toolRequestInit(site, token, path, body, abort)
      return siteFetch(site, req.url, req.init, req.what)
    }
    try {
      const sent = current
      let res = await send(sent)
      if (res.status === 401 && renewAccess) {
        await res.body?.cancel()
        // another call may have renewed it already
        if (current === sent) current = await renewAccess(sent)
        secrets.add(current)
        res = await send(current)
      }
      return await parseToolEnvelope(res, site, abort)
    } catch (e) {
      e.message = redactSecrets(e.message, secrets)
      throw e
    }
  }
  // One connector-catalog read per media operation. This request is made
  // fresh for each chat fetch and is bound to one account, so every tool
  // call in that operation (upload, generate, asset url…) can safely share
  // the first catalog read. catalog() only uses this slot when present; the
  // tools plugin's long-lived request stays fresh as before.
  request.catalogCache = new Map()
  return request
}

function createToolRequest({ client, directory }) {
  const sessions = new Map()
  return async (siteID, path, body, { signal, timeoutMs = 30000, account } = {}) => {
    const site = SITES[siteID]
    if (!site) throw new Error("unknown MiniMax Code site")
    let id = account
    const belongs = (key) => typeof key === "string" && (key === site.id || key.startsWith(site.id + "#") && key.length > site.id.length + 1)
    if (id !== undefined && !belongs(id))
      throw new Error("account must belong to the selected MiniMax Code site")
    if (!directory) throw new Error("MiniMax tools require Magpie's config directory")
    const abort = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
    abort.throwIfAborted()
    // Stop this tool promptly while a shared token rotation finishes and saves.
    const wait = async (pending) => {
      let onAbort
      const cancelled = new Promise((_, reject) => {
        onAbort = () => reject(abort.reason)
        abort.addEventListener("abort", onAbort, { once: true })
      })
      try {
        abort.throwIfAborted()
        return await Promise.race([pending, cancelled])
      } finally { abort.removeEventListener("abort", onAbort) }
    }
    const getAuth = async () => {
      let store
      try {
        store = obj(JSON.parse(await readFile(join(directory, "plugin-auth.json"), "utf8")))
      } catch (e) {
        if (e.code === "ENOENT") throw new Error("Sign in to " + site.name + " in Magpie before using its tools")
        throw new Error("MiniMax tools: Magpie's plugin-auth.json could not be read")
      }
      if (!store) throw new Error("MiniMax tools: invalid Magpie account store")
      // Resolve once per call so a retry stays on the same account. The
      // default is the one magpie's host takes for a request that names
      // none (accountsOf): the bare site id, else the first key by name,
      // never the order the file happens to hold them in.
      id ??= Object.keys(store).filter(belongs).sort((x, y) => (x === site.id ? -1 : y === site.id ? 1 : x < y ? -1 : x > y ? 1 : 0))[0] ?? site.id
      return Object.hasOwn(store, id) ? store[id] : undefined
    }
    await wait(getAuth())
    if (!sessions.has(id)) sessions.set(id, accountSession(site, client, id))
    const fresh = sessions.get(id)
    let { a } = await wait(fresh(getAuth))
    const secrets = new Set([a.access, a.refresh].filter(Boolean))
    const send = (auth) => {
      abort.throwIfAborted()
      const req = toolRequestInit(site, auth.access, path, body, abort)
      return siteFetch(site, req.url, req.init, req.what)
    }
    try {
      let res = await send(a)
      // A 401 means the request was refused before execution. Transport
      // failures and business errors are surfaced, never replayed.
      if (res.status === 401) {
        await res.body?.cancel()
        ;({ a } = await wait(fresh(getAuth, a.access)))
        secrets.add(a.access)
        if (a.refresh) secrets.add(a.refresh)
        res = await send(a)
      }
      return await parseToolEnvelope(res, site, abort)
    } catch (e) {
      abort.throwIfAborted()
      e.message = redactSecrets(e.message, secrets)
      throw e
    }
  }
}

export const MiniMaxCodeToolsPlugin = async (input, options = {}) => {
  setFetchImpl(options?.fetch)
  setNativeFetch(options?.fetch)
  const request = createToolRequest(input)
  const compact = { compactTools: compactToolsOn(options) }
  return { tool: { ...createConnectorTools(request, compact).tool, ...createWebTools(request) } }
}

export const MiniMaxCodeAuthPlugin = makePlugin(SITES["minimax-code"])
export const MiniMaxCodeGlobalAuthPlugin = makePlugin(SITES["minimax-code-global"])

// for tests
export const _internal = { settleMs: SETTLE_MS, SITES, MODELS, createToolRequest, postTool, makeTokenRequest, parseToolEnvelope, toolHttpError, signed, md5, parseModels, planWindows, membershipOf, usageOf, resetCards, resetsOf, useReset, RESET_ACTION, credits, creditsWindow, ledgerBatches, variants, renewing, renewed, startDevice, pollDevice, checkinOf, unreached, withStreamWatchdog, setPaths, setFetchImpl }
