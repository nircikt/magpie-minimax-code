// Regressions for the three defects found when this integration was audited.
import "./nonet.mjs"
import { expect, test } from "bun:test"
import { _internal } from "./index.mjs"

const day = 86400 * 1000
const batch = (type, granted, remaining, expires) =>
  ({ credit_type: type, granted_amount: granted, consumed_amount: "0", remaining_amount: remaining, granted_at_ms: Date.now() - day, expire_at_ms: expires })

// Defect 1: the ledger is read with include_expired=true. An old batch
// whose amount/expiry is missing or oddly shaped must be skipped, not make
// the whole Credits window disappear while a healthy live batch exists.
test("a malformed expired batch does not hide the live credits", () => {
  const now = Date.now()
  const healthy = batch(1, "100", "80", now + 5 * day)
  const w = _internal.creditsWindow([
    { credit_type: 2, granted_amount: "garbage", remaining_amount: null, expire_at_ms: now - day },
    { credit_type: 1, granted_amount: "1", remaining_amount: "1", expire_at_ms: null },
    { credit_type: 2, expire_at_ms: now - 2 * day }, // no amounts at all
    healthy,
  ], now)
  expect(w).toBeDefined()
  expect(w.limit).toBe(100)
  expect(w.display).toBe("20 / 100")
})

test("a malformed LIVE batch still fails the window (a wrong share is never shown)", () => {
  const now = Date.now()
  expect(_internal.creditsWindow([
    { credit_type: 1, granted_amount: "garbage", remaining_amount: "1", expire_at_ms: now + day },
  ], now)).toBeUndefined()
})

// Defect 3: only "no HTTP answer" errors may trigger the fallback host.
// A TypeError/ReferenceError from broken code would fail the same way on
// the other host and hide the real cause.
test("unreached: network codes and TLS messages are reachable for fallback", () => {
  for (const e of [
    Object.assign(new Error("x"), { code: "ECONNREFUSED" }),
    Object.assign(new Error("x"), { cause: { code: "ENOTFOUND" } }),
    new Error("unable to get issuer certificate"),
    Object.assign(new Error("fetch failed"), { cause: { code: "ERR_TLS_CERT_ALTNAME_INVALID" } }),
    new Error("socket hang up"),
  ]) expect(_internal.unreached(e)).toBe(true)
})

test("unreached: timeouts, aborts and logic errors are not fallback-worthy", () => {
  for (const e of [
    Object.assign(new Error("x"), { name: "TimeoutError" }),
    Object.assign(new Error("x"), { name: "AbortError" }),
    new TypeError("cannot read property of undefined"),
    new ReferenceError("P_CHAT is not defined"),
    new Error("invalid JSON response"),
    new Error("check-in: malformed panel"),
  ]) expect(_internal.unreached(e)).toBe(false)
})
