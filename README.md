# MiniMax Code

一个 magpie / OpenCode 供应商插件：用 MiniMax Code 自己的设备码登录，把账号的积分、M Plan 额度、每日签到和原生工具接入 magpie，让所有连接到 magpie 的 agent 都能使用。

## 供应商

| Provider id | 站点 | API |
|---|---|---|
| `minimax-code` | MiniMax Code 中国站 | `https://agent.minimax.cn/mavis/api/v1/llm/v1` |
| `minimax-code-global` | MiniMax Code 国际站 | `https://agent.minimax.io/mavis/api/v1/llm/v1` |

插件导出 `MiniMaxCodeAuthPlugin`（`minimax-code`）与 `MiniMaxCodeGlobalAuthPlugin`（`minimax-code-global`），两个站点各自独立登录、切换和管理。

## 功能

**设备码登录**
- 使用 MiniMax Code 自身的 OAuth 设备流程（PKCE S256，客户端 `mcode-public`）：magpie 打开授权页并显示验证码，登录自动完成。
- 不读写 MiniMax Code 本地登录目录（~/.minimax），两边登录互不干扰。
- 每个账号独立保存，可同时登录多个账号并在它们之间切换。

**Token 续期**
- 一次性 refresh token 永不重复发送；重复用会 `invalid_grant` 导致账号登出。
- 单飞锁 + 跨进程锁：同一时刻只续一次，并发请求等待同一个新 token。
- 提前续期（magpie 提前 10 分钟），401 时用较新 token 重试；只有 `invalid_grant`（HTTP 400）才判定为登出，其它失败保留登录。

**用量卡片**
- 积分余额、M Plan 套餐名与到期时间。
- 5 小时与 7 天额度窗口，含 boost 倍率、不限量（status=3）显示。
- 积分明细按批次汇总（含过期批次的正确处理）。
- 重置卡：显示可用张数与到期时间，卡片按钮一键使用最早到期的一张。

**每日签到（每日签到）**
- 读取一周签到面板并自动领取当天积分；`claim_result` 1（本次领取）与 2（今日已领）都按成功处理，幂等。
- magpie 每账号每天自动执行一次，结果和连续天数显示在用量卡片上。
- 401 时先续期再重试。

**闲时额度翻倍活动**
- 在用量卡片上显示当前是否处于闲时时段，以及下一次切换时间。
- 闲时时段为每日 23:00 至次日 09:00（UTC+8），订阅额度按正常消耗的 0.5 倍扣除，自动生效。
- 纯客户端时段计算，不发网络请求；只对订阅用户显示，免费用户不显示。

**模型**
- 内置 M3 / M3.1-Flash / M2.7 等模型，并读取账号的实时模型目录。
- 修正官方配置偏保守的上下文上限（例如 M3 系列实际接受 1,048,576 输入 token），避免过早压缩历史。
- 推理档位、多模态输入、变体按模型能力声明。

**原生工具**
- 网页搜索、图片生成与编辑、视频生成、语音合成、文字转音乐、图片/视频/音频理解、以图搜图、图片增强、去除背景、资源 URL 获取。
- 作为 magpie 内置图片/视频/联网搜索的后端提供，也可作为具名工具供 agent 调用。
- 图片刚生成时先返回带水印地址，插件等待后重取原图。
- `compactTools` 选项（默认关闭）：开启后工具列表只保留发现/调用类工具，减少体积。

**健壮性**
- 中国站账号 API 双主机：主站无 HTTP 应答（TLS 证书链失败、拒连、重置）时才回退到备用主机一次；401、其它状态、业务错误、重定向、超时都不重试。
- 跨站 307 检测：国际站从中国大陆访问被重定向到中国站时直接报错并提示设置代理，不跨站使用 token。
- 聊天强制 `accept-encoding: identity`，避免 gzip 单块尾部 flush 导致流式首 token 等到结束。
- 额度耗尽（402/403/429 且命中额度文案）归一化为 429，便于 magpie 切换到其它账号；提示里附带可操作的引导（每日签到、闲时时段、可换用的模型），并让网关按「余额不足」立即放行而不空转重试。
- 错误文案脱敏，不泄露 token。

## 关于「测试全部模型」的红叉

供应商页的「测试全部模型」逐个向每个模型发一条聊天探测消息。图片模型（MiniMax-Image）和视频模型（MiniMax-H3 / H3-Max / Hailuo-2.3）本来就只能生成图片/视频，走聊天探测会得到 400 或 503 并显示红叉——这是 magpie 的探测方式所致，不影响它们在「图像 / 视频」设置和生成工具里的正常使用。

若 M4 显示 429，是账号积分不足（上游 `insufficient balance`）：每日签到可领积分，23:00–09:00（UTC+8）订阅额度按 0.5× 扣除，或换用 M3.1-Flash。插件登录与 token 都正常。

## 安装

```sh
magpie plugin add github:nircikt/magpie-minimax-code
```

安装后在供应商页面用「设备码登录」登录中国站或国际站，即可使用。

## 选项

```sh
magpie plugin options magpie-minimax-code '{"compactTools": true}'
```

## 说明

积分由 MiniMax 提供，用于其自身服务；本插件让其它 agent 也使用这些积分。账号的使用限制由 MiniMax 决定。
