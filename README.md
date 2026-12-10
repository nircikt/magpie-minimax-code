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
- `authorize()` 有 150ms 硬预算：设备码服务端慢或不可达时登录界面仍立即打开，等待放到 `callback()`，不会把 UI 挂住。
- 登录记录保持 `oauth` 形状（`access` + `refresh`），magpie 的定时续期因此照常工作；读取也兼容其它宿主写出的 `key` 形状。
- 登录成功后插件在自己名下的 `~/.cache/magpie/` 留一份 0600 备份（Unix 精确，Windows 尽力），token 续期会同步更新备份；magpie 侧凭据丢失时可用「从插件备份恢复」显式找回，按 `backedUpAt`/文件时间选最新一份，access 过期时先续期再校验身份。
- 不读写 MiniMax Code 本地登录目录（~/.minimax），两边登录互不干扰。
- 每个账号独立保存，可同时登录多个账号并在它们之间切换。

**Token 续期**
- 一次性 refresh token 永不重复发送；重复用会 `invalid_grant` 导致账号登出。
- 单飞锁 + 跨进程锁：同一时刻只续一次，并发请求等待同一个新 token。
- 提前续期（magpie 提前 10 分钟），401 时用较新 token 重试；只有 `invalid_grant`（HTTP 400）才判定为登出，其它失败保留登录。续期成功后同步更新 0600 备份，避免恢复时拿到已被花费的旧 refresh token。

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
- 内置 M4 / M3.1-Flash / M3 / M2.7 等模型，并读取账号的实时模型目录；上游明确给出白名单时按白名单展示，空目录显式标记为回退，读取失败则原样交回内置目录（宿主按回退处理），不伪装成实时结果。
- 修正官方配置偏保守的上下文上限（例如 M4 和 M3 系列实际接受 1,048,576 输入 token），避免过早压缩历史。
- 推理档位、多模态输入、变体按模型能力声明。

**原生工具**
- 网页搜索、图片生成与编辑、视频生成、语音合成、文字转音乐、图片/视频/音频理解、以图搜图、图片增强、去除背景、资源 URL 获取。
- 作为 magpie 内置图片/视频/联网搜索的后端提供，也可作为具名工具供 agent 调用。
- 图片刚生成时先返回带水印地址，插件等待后重取原图。
- 视频 `input_reference` 支持 HTTPS/data URL、OpenAI `image_url` 对象与 multipart 文件；`file_id` 明确返回 400，不会静默丢弃参考图。
- `compactTools` 选项（默认关闭）：开启后工具列表只保留发现/调用类工具，减少体积。

**健壮性**
- 中国站账号 API 双主机：主站无 HTTP 应答（TLS 证书链失败、拒连、重置）时才回退到备用主机一次；401、其它状态、业务错误、重定向、超时都不重试。
- 跨站 307 检测：国际站从中国大陆访问被重定向到中国站时直接报错并提示设置代理，不跨站使用 token。
- 流式聊天强制 `accept-encoding: identity`，避免 gzip 单块尾部 flush 导致首 token 等到结束；非流式请求允许 gzip，大 JSON 回复可少传约 800 倍字节。非 JSON 200 透传时移除 fetch 已解码的 `content-encoding`/`content-length`，避免宿主二次解压或按编码长度读取。
- HTTP 200 的 JSON 业务信封（`base_resp.status_code`、`message`、`type:"error"` 等）按真实业务结果归一化：余额不足转 429 并带引导，其它业务拒绝转 400，成功消息保持 200。
- 工具 `list_tools` 的 JSON Schema 显式声明 `required: []`，通过宿主和第三方校验器的严格模式。
- 额度耗尽（402/403/429 且命中额度文案）归一化为 429，便于 magpie 切换到其它账号；提示里附带可操作的引导（每日签到、闲时时段、可换用的模型），并让网关按「余额不足」立即放行而不空转重试。
- 严格区分额度耗尽与限流/权限拒绝：`rate limit`、`insufficient permissions` 等按原样透传并保留网关退避重试，只有真正的余额/额度文案才触发切账号与引导。
- 扫描响应里全部错误信息字段定位额度文案，避免被通用错误文案掩盖；无可读信息时不猜测成额度不足。
- 登录过期时媒体请求同样把「需重新登录」信号传给 magpie，账号卡片会正确提示，不吞成普通错误。
- 慢网保护：积分明细读取设整体预算并把剩余预算逐页分配，视频下载、上传失败与账号 API 失败响应的连接都有超时与释放，避免请求长期挂起。
- 用量卡片读取响应 magpie 的取消信号：卡片不再需要时可立即停止（进行中的令牌续期不受影响，照常完成并保存），重置卡分页每页独立超时，不会被一张慢页拖垮。
- 流式正文看门狗：聊天流只要看到数据行就续期（即使数据行被网络分块拆开），纯心跳保持连接不再让回复无限挂起；正文停滞会给出明确的重试提示并结束。
- 图片/视频工具的同一次操作只读取一次工具目录，避免多张图时重复请求；工具目录仍按账号实时更新。
- 被 MiniMax 拒绝且没有可续期凭据的 token 不再重发，直接提示重新登录；网页搜索超时与宿主预算对齐。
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

## 发布前自检

```sh
bun test
node scripts/check.mjs
```

`scripts/check.mjs` 检查 manifest、图标、工厂与钩子、静态模型、工具 JSON Schema，以及源码里是否混入本机路径或凭据字面量；发布包 `files` 已包含该脚本。

## 1.0.7 自检修复

- 登录备份：续期成功后同步更新 0600 备份；显式恢复按 `backedUpAt`/mtime 选最新备份，access 过期或临近过期时先续期再校验身份，恢复后也更新备份，避免二次恢复花费旧 refresh token。
- 视频参考图：`input_reference` 接受 OpenAI `image_url` 对象与 multipart 文件；`file_id` 明确 400，不再静默丢弃参考图。
- 上传：schema 已要求内联字节时不再向返回的 `upload_host` 二次 POST；上传失败与视频下载失败先释放响应体。
- 慢网：积分明细每页只拿整体预算的剩余时间，超时页返回空而不是拖垮整张卡；账号 API 401/403/非 2xx 先取消响应体再抛错。
- 流式/透传：非 JSON 200 移除 fetch 已解码的 `content-encoding`/`content-length`；`sleep` 定时器胜出后移除 abort 监听，避免长任务泄漏。
- 模型：媒体模型的 `cost` 不再共享同一个缓存对象；OpenCode 2.x 映射保留媒体模型 `limit.context/output = 0`，不再误填 128000/8192。

验证：`bun test` 254 pass / 0 fail，`node scripts/check.mjs` CHECK PASS，`git diff --check` 无输出。

## 1.0.6 自检修复

- `options.fetch`：magpie 注入的 fetch 现在贯穿聊天、账号 API、OAuth 和图片/视频/搜索工具；测试继续可以替换 `globalThis.fetch`。
- 动态模型目录：实时读取的模型条目同时写顶层 `toolcall`（兼容 0.1.5560 两种读取方式）。
- 一次性 refresh token：magpie 的 `auth.lock` 是空实现时，改用临时目录里的跨进程文件锁；同一账号两处并发 401 只花费一次 refresh token，并校验存储中的账号身份。
- 登录备份：显式新增「从插件备份恢复」登录方式；不会自动恢复用户主动退出的账号。
- 错误归一化：插件生成的 429 一律带 `Retry-After: 60`（上游有值则保留）；SSE `data:` 帧里的业务拒绝转成 Anthropic `error` 事件，不再伪装成空回复成功。
- 工具超时：`call_tool` 按工具档位区分 55 秒 / 10 分钟，普通工具不再一律等 10 分钟。
- 设备码登录：150ms 硬预算之外未完成的设备请求不再产生未处理 Promise 拒绝。

验证：`bun test` 244 pass / 0 fail，`node scripts/check.mjs` CHECK PASS。

## 说明

积分由 MiniMax 提供，用于其自身服务；本插件让其它 agent 也使用这些积分。账号的使用限制由 MiniMax 决定。
