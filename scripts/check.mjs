// Delivery self-check: import the real shipped entry points and assert the
// contract facts, then scan the shipped sources for local paths and
// credential-looking literals. Run with: node scripts/check.mjs
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import path from "node:path"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))

assert.equal(pkg.type, "module")
assert.equal(pkg.main, "./opencode.mjs")
assert.equal(pkg.exports["./server"], "./magpie.mjs")
assert.equal(pkg.magpie.name, "MiniMax Code")
assert.ok(pkg.magpie.icon.startsWith("data:image/svg+xml;base64,"), "icon must be an inline SVG")
const svg = Buffer.from(pkg.magpie.icon.split(",")[1], "base64").toString("utf8")
assert.match(svg, /^<svg\b/)
assert.match(svg, /<\/svg>$/)
assert.ok(svg.length < 1 << 20)
assert.equal(pkg.engines.node, ">=20")
assert.ok(pkg.magpie.maxConcurrency >= 1)
assert.equal(pkg.scripts.test, "bun test")
assert.equal(pkg.scripts.check, "node scripts/check.mjs")

const { MiniMaxCodeAuthPlugin, MiniMaxCodeGlobalAuthPlugin, MiniMaxCodeToolsPlugin, _internal } = await import(pathToFileURL(path.join(root, "index.mjs")).href)
for (const [factory, id] of [[MiniMaxCodeAuthPlugin, "minimax-code"], [MiniMaxCodeGlobalAuthPlugin, "minimax-code-global"]]) {
  const hooks = await factory({ client: {} })
  assert.equal(hooks.auth.provider, id)
  assert.equal(hooks.provider.id, id)
  assert.ok(hooks.auth.methods[0].type === "oauth")
  assert.equal(typeof hooks.auth.methods[0].authorize, "function")
  assert.equal(typeof hooks.auth.loader, "function")
  assert.equal(typeof hooks.auth.usage, "function")
  assert.equal(typeof hooks.auth.refresh, "function")
  const cfg = {}
  await hooks.config(cfg)
  const models = cfg.provider[id]?.models
  assert.ok(models && Object.keys(models).length > 0, "static models must exist without a sign-in")
  for (const [, m] of Object.entries(models)) {
    assert.ok(m.name, "static model name")
    assert.ok(m.modalities?.input?.includes("text"), "static text input")
    assert.ok(Array.isArray(m.modalities?.output), "static declared output")
    assert.equal(typeof m.limit?.context, "number", "static context limit")
  }
}
const tools = await MiniMaxCodeToolsPlugin({ client: {} })
assert.ok(Object.keys(tools.tool).length >= 15)
for (const [name, t] of Object.entries(tools.tool)) {
  assert.match(name, /^[A-Za-z0-9_-]{1,48}$/)
  assert.equal(typeof t.description, "string")
  assert.equal(typeof t.execute, "function")
  assert.equal(t.args?.type, "object", `${name}: JSON Schema`)
  assert.ok(t.args.properties && typeof t.args.properties === "object", `${name}: properties`)
  assert.ok(Array.isArray(t.args.required), `${name}: required`)
  assert.equal(t.args.additionalProperties, false, `${name}: closed schema`)
}
assert.equal(typeof _internal.withStreamWatchdog, "function")

const scan = ["index.mjs", "native.mjs", "connector-tools.mjs", "web-tools.mjs", "opencode.mjs", "opencode2.mjs", "magpie.mjs"]
const bad = []
for (const name of scan) {
  const text = readFileSync(path.join(root, name), "utf8")
  if (/[A-Za-z]:\\Users\\|D:\\DSH|\/home\/[a-z]+\//i.test(text)) bad.push(`${name}: local path`)
  if (/sk-[A-Za-z0-9]{20,}/.test(text)) bad.push(`${name}: credential literal`)
}
assert.deepEqual(bad, [], bad.join("; "))

console.log(`CHECK PASS · ${Object.keys(tools.tool).length} tools · ${Object.keys(_internal.MODELS).length} models · icon ${svg.length}B`)
