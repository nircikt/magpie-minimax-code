// A chat goes out as MiniMax Code sends one: the account in Authorization,
// the SDK's key a placeholder, MiniMax Code's User-Agent and X-Mavis-*
// headers, the conversation's id from magpie's session.
import "./nonet.mjs"
import { afterEach, expect, test } from "bun:test"
import { MiniMaxCodeAuthPlugin, MiniMaxCodeGlobalAuthPlugin } from "./index.mjs"
import { fakeMiniMax, json } from "./fake.mjs"

let f
afterEach(() => f?.close())

const auth = { type: "oauth", access: "tok", refresh: "r", expires: Date.now() + 3600_000 }
const body = '{"model":"MiniMax-M3.1-Flash-Preview","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}'

test("a chat carries MiniMax Code's headers", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", () => json({ type: "message", content: [] }))
  const hooks = await MiniMaxCodeAuthPlugin({ client: {} })
  const opts = await hooks.auth.loader(async () => auth)
  expect(opts.baseURL).toBe(f.origin + "/mavis/api/v1/llm/v1")
  expect(opts.apiKey).toBe("sk-xxx")
  // magpie's chat.headers hook gives the conversation's id
  const out = { headers: {} }
  await hooks["chat.headers"]({ sessionID: "ses_1", model: { providerID: "minimax-code", id: "MiniMax-M3" }, provider: { info: { id: "minimax-code" } } }, out)
  expect(out.headers).toEqual({ "X-Mavis-Session-Id": "ses_1" })
  // as the host sends it: the SDK's key, the hook's headers, the body
  const res = await opts.fetch(opts.baseURL + "/messages", {
    method: "POST",
    headers: new Headers({ "x-api-key": "sk-xxx", "content-type": "application/json", "anthropic-beta": "interleaved-thinking-2025-05-14", ...out.headers }),
    body,
  })
  expect(res.status).toBe(200)
  expect(res.headers.get("X-Magpie-Sign-In")).toBe("kept")
  const r = f.seen.at(-1)
  expect(r.path).toBe("/mavis/api/v1/llm/v1/messages")
  expect(r.text).toBe(body)
  expect(r.headers.get("authorization")).toBe("Bearer tok")
  expect(r.headers.get("x-api-key")).toBe("sk-xxx")
  expect(r.headers.get("user-agent")).toBe("MiniMaxAgent")
  expect(r.headers.get("x-mavis-agent-id")).toBe("main")
  expect(r.headers.get("x-mavis-session-id")).toBe("ses_1")
  expect(r.headers.get("x-mavis-timezone-offset")).toBe(String(new Date().getTimezoneOffset() * -60))
  expect(r.headers.get("anthropic-version")).toBe("2023-06-01")
  expect(r.headers.get("anthropic-beta")).toBe("interleaved-thinking-2025-05-14")
})

test("chat.headers leaves other providers' requests alone", async () => {
  const hooks = await MiniMaxCodeAuthPlugin({ client: {} })
  const out = { headers: {} }
  await hooks["chat.headers"]({ sessionID: "ses_1", model: { providerID: "minimax-code-global" }, provider: { info: { id: "minimax-code-global" } } }, out)
  expect(out.headers).toEqual({})
})

test("a request with no session of its own gets one that stays the same", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", () => json({}))
  const hooks = await MiniMaxCodeGlobalAuthPlugin({ client: {} })
  const opts = await hooks.auth.loader(async () => auth)
  await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  const [a, b] = f.seen.map((r) => r.headers.get("x-mavis-session-id"))
  expect(a).toMatch(/^[0-9a-f-]{36}$/)
  expect(b).toBe(a)
})

test("credits run out is a 429, so another account takes over", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", () => json({ type: "error", error: { type: "permission_error", message: "积分余额不足" } }, 402))
  const opts = await (await MiniMaxCodeAuthPlugin({ client: {} })).auth.loader(async () => auth)
  const res = await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  expect(res.status).toBe(429)
  expect(res.headers.get("X-Magpie-Sign-In")).toBe("kept")
  expect((await res.json()).error).toEqual({ type: "rate_limit_error", message: "usage limit reached: 积分余额不足 · 每日签到可领积分、23:00–09:00 闲时订阅额度按 0.5× 扣除，或换用 M3.1-Flash；账号余额不足" })
})

test("a bare upstream 429 keeps its status but gains an actionable hint", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", () => json({ type: "error", error: { type: "permission_error", message: "insufficient balance (1008)" } }, 429))
  const opts = await (await MiniMaxCodeAuthPlugin({ client: {} })).auth.loader(async () => auth)
  const res = await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  expect(res.status).toBe(429)
  expect(res.headers.get("retry-after")).toBe("60")
  const e = (await res.json()).error
  expect(e.type).toBe("rate_limit_error")
  expect(e.message).toContain("insufficient balance (1008)")
  expect(e.message).toContain("签到")
  expect(e.message).toContain("闲时")
})

test("a 429 that is not about credits keeps its body and Retry-After", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", () => new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "too many requests" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "7" } }))
  const opts = await (await MiniMaxCodeAuthPlugin({ client: {} })).auth.loader(async () => auth)
  const res = await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  expect(res.status).toBe(429)
  expect(res.headers.get("retry-after")).toBe("7")
  expect((await res.json()).error.message).toBe("too many requests")
})

test("a 429 with no readable message is not read as credits from error.type", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", () => json({ type: "error", error: { type: "rate_limit_error" } }, 429))
  const opts = await (await MiniMaxCodeAuthPlugin({ client: {} })).auth.loader(async () => auth)
  const res = await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  expect(res.status).toBe(429)
  const raw = await res.text()
  expect(raw).not.toContain("签到")
  expect(raw).not.toContain("账号余额不足")
})

test("rate and permission refusals stay as they came, not a credit warning", async () => {
  for (const message of ["rate limit exceeded", "per-minute rate limit", "insufficient permissions", "token limit reached"]) {
    f = fakeMiniMax()
    f.route("POST /mavis/api/v1/llm/v1/messages", () => json({ type: "error", error: { type: "rate_limit_error", message } }, 429))
    const opts = await (await MiniMaxCodeAuthPlugin({ client: {} })).auth.loader(async () => auth)
    const res = await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
    expect(res.status).toBe(429)
    const e = (await res.json()).error
    expect(e.message).toBe(message)
    expect(e.message).not.toContain("签到")
  }
})

test("the credit wording is found beyond a generic error.message", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", () => json({ error: { message: "request failed" }, base_resp: { status_msg: "积分余额不足" } }, 402))
  const opts = await (await MiniMaxCodeAuthPlugin({ client: {} })).auth.loader(async () => auth)
  const res = await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  expect(res.status).toBe(429)
  const e = (await res.json()).error
  expect(e.message).toContain("签到")
  expect(e.message).toContain("账号余额不足")
})

test("only streamed chat asks for identity; a plain answer may be compressed", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", () => json({ type: "message", content: [] }))
  const opts = await (await MiniMaxCodeAuthPlugin({ client: {} })).auth.loader(async () => auth)
  await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  expect(f.seen.at(-1).headers.get("accept-encoding")).not.toBe("identity")
  await opts.fetch(opts.baseURL + "/messages", { method: "POST", body: JSON.stringify({ ...JSON.parse(body), stream: true }) })
  expect(f.seen.at(-1).headers.get("accept-encoding")).toBe("identity")
  await opts.fetch(opts.baseURL + "/messages", { method: "POST", headers: { accept: "text/event-stream" }, body })
  expect(f.seen.at(-1).headers.get("accept-encoding")).toBe("identity")
})

test("a JSON business refusal hidden behind HTTP 200 is not mistaken for an answer", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", () => json({ base_resp: { status_code: 1008, status_msg: "insufficient balance" }, error: { message: "request failed" } }))
  const opts = await (await MiniMaxCodeAuthPlugin({ client: {} })).auth.loader(async () => auth)
  const res = await opts.fetch(opts.baseURL + "/messages", { method: "POST", body: JSON.stringify({ ...JSON.parse(body), stream: true }) })
  expect(res.status).toBe(429)
  expect(res.headers.get("retry-after")).toBe("60")
  expect((await res.json()).error.message).toContain("账号余额不足")
  expect(res.headers.get("X-Magpie-Sign-In")).toBe("kept")
})

test("a non-credit JSON refusal behind HTTP 200 becomes a 400", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", () => json({ base_resp: { status_code: 1004, status_msg: "bad model" } }))
  const opts = await (await MiniMaxCodeAuthPlugin({ client: {} })).auth.loader(async () => auth)
  const res = await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  expect(res.status).toBe(400)
  expect((await res.json()).error.message).toBe("bad model")
})

test("an HTTP 200 with a business success code is still a success", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", () => json({ base_resp: { status_code: 0 }, type: "message", content: [] }))
  const opts = await (await MiniMaxCodeAuthPlugin({ client: {} })).auth.loader(async () => auth)
  const res = await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  expect(res.status).toBe(200)
  expect((await res.json()).type).toBe("message")
})

test("other refusals go on as they came, the account kept", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", () => json({ type: "error", error: { type: "invalid_request_error", message: "bad model" } }, 400))
  const opts = await (await MiniMaxCodeAuthPlugin({ client: {} })).auth.loader(async () => auth)
  const res = await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  expect(res.status).toBe(400)
  expect(res.headers.get("X-Magpie-Sign-In")).toBe("kept")
  expect((await res.json()).error.message).toBe("bad model")
})
