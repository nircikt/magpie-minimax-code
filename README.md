# magpie-minimax-code

MiniMax Code 的 magpie / OpenCode provider 插件：设备码登录、多账号、积分与 M Plan 用量、每日自动签到、闲时活动及实时模型目录。中国站 `minimax-code` 与国际站 `minimax-code-global` 独立登录；provider id 不变，已有账号无需重新登录。只提供聊天模型，不注册 MCP 工具、网页搜索或媒体生成后端。

## 安装

```powershell
magpie plugin add github:nircikt/magpie-minimax-code
```

安装后在供应商页面选择中国站或国际站，通过设备码登录；也可运行 `magpie plugin login minimax-code`（国际站用 `minimax-code-global`）。登录后执行 `magpie provider on minimax-code` 启用对应供应商。更新前备份 magpie 数据目录中的 `plugin-auth.json`、`providers.json`、`plugins.json` 和 `limit-notices.json`，不要分享含凭据的备份。

验证：`magpie plugin list`、`magpie providers`、`magpie models`；已登录账号可运行 `magpie provider test minimax-code`。国际站从中国大陆访问遇到跨站重定向时需配置代理，插件不会跨站使用 token。

## 要点

- 用量卡片显示积分余额与批次、M Plan 套餐及到期时间、5 小时 / 7 天额度窗口、重置卡；可一键使用最早到期的重置卡。
- 每账号每天自动签到一次。闲时为 23:00–09:00（UTC+8），订阅额度按 0.5× 扣除；活动提示仅对订阅用户显示。
- 内置 M4 / M3.1-Flash / M3 / M2.7 等聊天模型，并读取账号实时目录；实际可用模型以账号权限和上游返回为准。
- 429 若包含 `insufficient balance`，表示积分不足，不是登录失效：可签到领取积分、利用闲时或换用 M3.1-Flash。普通限流不等同于余额不足。
- 登录凭据自动续期，并保留插件自己的恢复备份；不读写 MiniMax Code 本地登录目录。积分、活动和使用限制由 MiniMax 决定。

Development: `bun test` + `node scripts/check.mjs`。

更新记录见 [GitHub Releases](https://github.com/nircikt/magpie-minimax-code/releases)。
