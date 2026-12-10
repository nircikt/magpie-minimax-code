// A chat asks for its answer uncompressed. MiniMax answers a chat it is
// asked to compress as one gzip member, flushed when the answer is done:
// the events of a streamed answer all arrive at once, and the first token
// waits for the last. Asked uncompressed, it sends the events as they come.
import "./nonet.mjs"
import { afterEach, expect, test } from "bun:test"
import { MiniMaxCodeGlobalAuthPlugin, _internal } from "./index.mjs"
import { fakeMiniMax } from "./fake.mjs"

let f
afterEach(() => f?.close())

const auth = { type: "oauth", access: "tok", refresh: "r", expires: Date.now() + 3600_000 }
const body = '{"model":"MiniMax-M3.1-Flash","max_tokens":10,"stream":true,"messages":[{"role":"user","content":"hi"}]}'

// the fake of MiniMax's chat endpoint: asked to compress, it answers as one
// gzip member, flushed when the answer is done; asked not to, it sends the
// events as they come
const events = ["message_start", "content_block_delta", "content_block_stop"]
const sse = (r) => {
  const enc = new TextEncoder()
  if ((r.headers.get("accept-encoding") ?? "").includes("gzip")) {
    const text = events.map((e) => "event: " + e + "\n\n").join("")
    return new Response(Bun.gzipSync(Buffer.from(text)), { headers: { "content-encoding": "gzip", "content-type": "text/event-stream" } })
  }
  let i = 0
  return new Response(
    new ReadableStream({
      async pull(c) {
        if (i >= events.length) return c.close()
        c.enqueue(enc.encode("event: " + events[i++] + "\n\n"))
        await Bun.sleep(200)
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )
}

const loader = async () => (await MiniMaxCodeGlobalAuthPlugin({ client: {} })).auth.loader(async () => auth)

test("a chat asks for no compression", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", sse)
  const opts = await loader()
  await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  expect(f.seen.at(-1).headers.get("accept-encoding")).toBe("identity")
})

test("a caller asking for the compression itself doesn't get it", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", sse)
  const opts = await loader()
  await opts.fetch(opts.baseURL + "/messages", { method: "POST", headers: { "accept-encoding": "gzip, deflate, br, zstd" }, body })
  expect(f.seen.at(-1).headers.get("accept-encoding")).toBe("identity")
})

test("the answer comes uncompressed, as the events come", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", sse)
  const opts = await loader()
  const res = await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  expect(res.headers.get("content-encoding")).toBe(null)
  const reader = res.body.getReader()
  const at = []
  for (;;) {
    const r = await reader.read()
    if (r.done) break
    at.push(Date.now())
  }
  // the events arrive while the answer is still being made, not at its end
  expect(at.length).toBe(events.length)
  expect(at[at.length - 1] - at[0]).toBeGreaterThan(150)
})

test("a non-JSON 200 drops the encoding fetch already decoded", async () => {
  f = fakeMiniMax()
  const packed = Bun.gzipSync(Buffer.from("plain answer"))
  f.route("POST /mavis/api/v1/llm/v1/messages", () => new Response(packed, {
    headers: { "content-type": "text/plain", "content-encoding": "gzip", "content-length": String(packed.length) },
  }))
  const opts = await loader()
  const res = await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  expect(res.headers.get("content-encoding")).toBeNull()
  expect(res.headers.get("content-length")).toBeNull()
  expect(await res.text()).toBe("plain answer")
})

// ---- body idle watchdog ------------------------------------------------------
// A 200 + text/event-stream can go quiet after its headers (only keepalive
// comments arrive). The watchdog must end it with an error event instead of
// leaving the caller's reader hanging forever.

const evStream = (chunks, gap = 20) => new Response(
  new ReadableStream({
    async pull(c) {
      if (!chunks.length) return c.close()
      c.enqueue(new TextEncoder().encode(chunks.shift()))
      await Bun.sleep(gap)
    },
  }),
  { status: 200, headers: { "content-type": "text/event-stream" } },
)
const drain = async (res) => {
  const r = res.body.getReader(), parts = []
  for (;;) { const { done, value } = await r.read(); if (done) break; parts.push(new TextDecoder().decode(value)) }
  return parts.join("")
}

// a stream that emits one chunk then hangs — what a rate-limited model does
const hangStream = (first) => new Response(
  new ReadableStream({
    async pull(c) {
      if (first) { c.enqueue(new TextEncoder().encode(first)); first = null; return }
      await new Promise(() => {}) // never answers until the watchdog cancels it
    },
  }),
  { status: 200, headers: { "content-type": "text/event-stream" } },
)

test("keepalive-only stream is ended with an error event on body idle", async () => {
  // a heartbeat then silence: the heartbeat must not renew the timer
  const res = _internal.withStreamWatchdog(hangStream(": keepalive\n\n"), 60)
  const text = await drain(res)
  expect(text).toContain("body_idle_timeout")
  expect(text).toContain("event: error")
})

// The stream below runs 5 × 70ms = 350ms with an idle of 100ms: it lives
// only if every data line actually rearms the timer. A test whose chunks
// all arrive inside the idle window would pass even with renewal disabled.
test("a live data stream outliving its idle timeout is not killed", async () => {
  const chunks = Array.from({ length: 5 }, (_, i) => `event: e${i}\ndata: ${i}\n\n`)
  const text = await drain(_internal.withStreamWatchdog(evStream(chunks, 70), 100))
  expect(text).not.toContain("body_idle_timeout")
  expect(text).toContain("data: 4")
})

// TCP/proxy chunk boundaries are arbitrary: a data line can arrive split
// ('data: {"a":' then '1}\n\n'). Renewal must notice the line before the
// event is closed, or a still-arriving answer is cut off mid-token.
test("a data line split across chunks renews the watchdog", async () => {
  const chunks = ['event: x\ndata: {"a":', '1}\n\n', ': ka\n\n', 'event: y\ndata: 2\n\n']
  const text = await drain(_internal.withStreamWatchdog(evStream(chunks, 60), 150))
  expect(text).not.toContain("body_idle_timeout")
  expect(text).toContain('data: {"a":1}')
  expect(text).toContain("data: 2")
})

test("a CRLF data line split across chunks renews the watchdog", async () => {
  const chunks = ['event: x\r\ndata: {"a":', '1}\r\n\r\n', ': ka\r\n\r\n', 'event: y\r\ndata: 2\r\n\r\n']
  const text = await drain(_internal.withStreamWatchdog(evStream(chunks, 60), 150))
  expect(text).not.toContain("body_idle_timeout")
  expect(text).toContain('data: {"a":1}')
  expect(text).toContain("data: 2")
})

test("a non-SSE response passes through untouched", async () => {
  const plain = new Response('{"ok":true}', { headers: { "content-type": "application/json" } })
  expect(_internal.withStreamWatchdog(plain, 10)).toBe(plain)
})

test("a business refusal hidden in an SSE data frame comes back as an error event", async () => {
  f = fakeMiniMax()
  f.route("POST /mavis/api/v1/llm/v1/messages", () => new Response(
    'data: {"base_resp":{"status_code":1008,"status_msg":"账号余额不足"}}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ))
  const opts = await loader()
  const res = await opts.fetch(opts.baseURL + "/messages", { method: "POST", body })
  expect(res.status).toBe(200)
  const text = await res.text()
  expect(text).toContain("event: error")
  expect(text).toContain("upstream_business_error")
  expect(text).toContain("账号余额不足")
})
