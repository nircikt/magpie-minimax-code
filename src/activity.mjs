// MiniMax Code 的「闲时 Token 额度翻倍」活动：每日 23:00 至次日 09:00
// (UTC+8)，订阅额度按正常消耗的 0.5 倍扣除；优惠自动生效，无需领取。
// 官方：https://platform.minimax.cn/docs/m-plan/off-peak-offer
//
// 这是一段纯客户端计算：活动没有领取/开关 API，时段由官方规则固定，
// 所以插件能在用量卡片上如实告诉用户「现在是不是闲时、什么时候切换」，
// 而不用发任何网络请求，也不会碰账号凭据。
//
// 时段边界按 UTC+8 墙上时间判断，与本机时区无关。

export const OFFPEAK_START_HOUR = 23 // UTC+8 的开场小时
export const OFFPEAK_END_HOUR = 9 // UTC+8 的收场小时（次日）
export const OFFPEAK_FACTOR = 0.5 // 订阅额度按 0.5× 扣除

const DAY_MS = 24 * 3600 * 1000
const HOUR_MS = 3600 * 1000
const CN_OFFSET_MS = 8 * HOUR_MS

// 把某个时刻换算成 UTC+8 当日已过去的毫秒数（0 表示 00:00:00）。
function minuteOfDayUTC8(ms) {
  return ((ms + CN_OFFSET_MS) % DAY_MS + DAY_MS) % DAY_MS
}

// 该时刻是否处于闲时：23:00–24:00 或 00:00–09:00（UTC+8）。
export function inOffPeak(now = Date.now()) {
  const h = minuteOfDayUTC8(now) / HOUR_MS
  return h >= OFFPEAK_START_HOUR || h < OFFPEAK_END_HOUR
}

// 距下一次状态切换还有多少毫秒（进入闲时，或离开闲时）。
function nextSwitch(now) {
  const t = minuteOfDayUTC8(now)
  const start = OFFPEAK_START_HOUR * HOUR_MS
  const end = OFFPEAK_END_HOUR * HOUR_MS
  const off = inOffPeak(now)
  // 闲时中：下界是今天的 09:00（若现在 <09:00）或明天的 09:00。
  // 非闲时：下界是今天的 23:00。
  const candidate = off ? (t < end ? end : end + DAY_MS) : start
  let delta = candidate - t
  if (delta <= 0) delta += DAY_MS
  return now + delta
}

// offPeakWindow 产出一条 magpie 用量卡片可直接显示的 aside 窗口。
// 只用于订阅用户：免费用户没有订阅额度可翻倍，这条提示会误导。
//
// 返回 undefined 表示不该显示（非订阅用户）。
//
// 窗口刻意不带 used / limit：官方文档写明省略 used 时不画进度条，
// 这是一条活动说明，不是一条会耗尽的额度，不应显示成进度。
export function offPeakWindow(subscribed, now = Date.now(), lang = "zh") {
  if (!subscribed) return undefined
  const off = inOffPeak(now)
  const at = nextSwitch(now)
  const hours = Math.max(1, Math.round((at - now) / HOUR_MS))
  const texts = {
    zh: {
      name: "闲时额度翻倍",
      on: "闲时中 · 订阅额度按 0.5× 扣除",
      off: `距闲时还有约 ${hours} 小时 · 23:00–09:00 额度翻倍`,
    },
    "zh-TW": {
      name: "閒時額度翻倍",
      on: "閒時中 · 訂閱額度以 0.5× 扣除",
      off: `距閒時還有約 ${hours} 小時 · 23:00–09:00 額度翻倍`,
    },
    en: {
      name: "Off-peak 2×",
      on: "Off-peak now · subscription quota charged at 0.5×",
      off: `About ${hours}h until off-peak · 23:00–09:00 double quota`,
    },
  }
  const t = texts[lang] ?? texts.zh
  return {
    name: t.name,
    display: off ? t.on : t.off,
    // 卡片把它显示为「重置于」；这里如实是下一次时段切换的时刻。
    resetsAt: new Date(at).toISOString(),
    span: 14 * HOUR_MS, // 23:00→09:00 共 14 小时
    aside: true,
    unit: "activity",
  }
}
