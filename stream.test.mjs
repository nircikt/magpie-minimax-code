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

// ---- body idle watchdog ------------------------------------------------------
// A 200 + text/event-stream can go quiet after its headers (only keepalive
// comments arrive). The watchdog must end it with an error event instead of
// leaving the caller's reader hanging forever.

const evStream = (chunks) => new Response(
  new ReadableStream({
    async pull(c) {
      if (!chunks.length) return c.close()
      c.enqueue(new TextEncoder().encode(chunks.shift()))
      await Bun.sleep(20)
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

test("a real data line renews the watchdog and passes through untouched", async () => {
  const chunks = ["event: x\ndata: {\"a\":1}\n\n"]
  for (let i = 0; i < 4; i++) chunks.push(": keepalive\n\n")
  chunks.push("event: y\ndata: {\"b\":2}\n\n")
  const res = _internal.withStreamWatchdog(evStream(chunks), 200)
  const text = await drain(res)
  expect(text).not.toContain("body_idle_timeout")
  expect(text).toContain('data: {"a":1}')
  expect(text).toContain('data: {"b":2}')
})

test("CRLF data lines renew the watchdog", async () => {
  const res = _internal.withStreamWatchdog(evStream(["event: x\r\ndata: 1\r\n\r\n", ": keepalive\r\n\r\n"]), 80)
  const text = await drain(res)
  expect(text).not.toContain("body_idle_timeout")
  expect(text).toContain("data: 1")
})

test("a non-SSE response passes through untouched", async () => {
  const plain = new Response('{"ok":true}', { headers: { "content-type": "application/json" } })
  expect(_internal.withStreamWatchdog(plain, 10)).toBe(plain)
})
