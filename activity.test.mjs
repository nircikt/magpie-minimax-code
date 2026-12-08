import "./nonet.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { inOffPeak, offPeakWindow } from "./src/activity.mjs"

// 构造一个 UTC 时刻，其 UTC+8 墙上时间为给定 y-m-d h:mm。
function atUTC8(y, m, d, h, min = 0) {
  return Date.UTC(y, m - 1, d, h - 8, min)
}

test("闲时边界：23:00 起、09:00 止（UTC+8）", () => {
  assert.equal(inOffPeak(atUTC8(2026, 12, 8, 22, 59)), false)
  assert.equal(inOffPeak(atUTC8(2026, 12, 8, 23, 0)), true)
  assert.equal(inOffPeak(atUTC8(2026, 12, 9, 0, 0)), true)
  assert.equal(inOffPeak(atUTC8(2026, 12, 9, 8, 59)), true)
  assert.equal(inOffPeak(atUTC8(2026, 12, 9, 9, 0)), false)
  assert.equal(inOffPeak(atUTC8(2026, 12, 9, 12, 0)), false)
})

test("本机时区无关：同一时刻的判定固定按 UTC+8", () => {
  // 2026-12-08 23:30 UTC+8 = 15:30 UTC
  const t = Date.UTC(2026, 11, 8, 15, 30)
  assert.equal(inOffPeak(t), true)
})

test("非订阅用户不显示活动窗口", () => {
  assert.equal(offPeakWindow(false, atUTC8(2026, 12, 8, 23, 30)), undefined)
  assert.equal(offPeakWindow(undefined, atUTC8(2026, 12, 8, 23, 30)), undefined)
})

test("闲时中：显示 0.5× 文案，resetsAt 指向次日 09:00", () => {
  const now = atUTC8(2026, 12, 8, 23, 30)
  const w = offPeakWindow(true, now)
  assert.match(w.display, /0\.5×/)
  assert.equal(w.aside, true)
  assert.equal(w.resetsAt, new Date(atUTC8(2026, 12, 9, 9, 0)).toISOString())
  assert.equal(w.used, undefined)
})

test("非闲时的白天：显示倒计时，resetsAt 指向当天 23:00", () => {
  const now = atUTC8(2026, 12, 8, 10, 0)
  const w = offPeakWindow(true, now)
  assert.match(w.display, /距闲时/)
  assert.match(w.display, /13 小时/)
  assert.equal(w.resetsAt, new Date(atUTC8(2026, 12, 8, 23, 0)).toISOString())
})

test("非闲时但已过 23:00 之前的傍晚：倒计时指向当天 23:00", () => {
  const now = atUTC8(2026, 12, 8, 22, 0)
  const w = offPeakWindow(true, now)
  assert.equal(w.resetsAt, new Date(atUTC8(2026, 12, 8, 23, 0)).toISOString())
  assert.match(w.display, /1 小时/)
})

test("凌晨闲时：resetsAt 指向当天 09:00，不跨天", () => {
  const now = atUTC8(2026, 12, 9, 3, 0)
  const w = offPeakWindow(true, now)
  assert.equal(w.resetsAt, new Date(atUTC8(2026, 12, 9, 9, 0)).toISOString())
})

test("多语言文案：en 与 zh-TW", () => {
  const now = atUTC8(2026, 12, 8, 23, 30)
  assert.match(offPeakWindow(true, now, "en").display, /0\.5×/)
  assert.match(offPeakWindow(true, now, "zh-TW").name, /閒時/)
})
