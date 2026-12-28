# dsh-bots-chart 更新记录

## 2.1.0（2026-12-28）

**插件详情页里的配置与状态面板**：不再必须手写 `dsh-pet-qq.config.json`；协议、工具和配置文件格式都不变。

- **新面板**：`client.js` 通过 `plugins.bundle.config` 插槽挂在 `dsh-bots-chart` 的插件详情页（`package.json` 增加 `./client` 导出与 `dsh.client.platform: "web"`）。上半部分是只读状态：在线/配置徽标、重新连接按钮、收到/回复/忽略/失败/主动私聊/主动群聊计数、认领关系、今日主动消息、最近回执、最近错误、兼容层状态、配置文件路径。下半部分可改：启用开关、AppID、AppSecret、桌宠 id、伙伴 bot 白名单（增删行，名字/openid/mentionId），保存与重新读取。
- **安全**：`settings.js` 注册 DSH 认证的本地设置接口（`/dsh-bots-chart/settings`，每会话随机 token 校验；宿主剥不剥前缀都认）。AppSecret 只写不读，状态和保存响应都不含明文；留空保持原值。错误信息会把当前 AppSecret 替换成 `***`。写入保留原有未知字段，保存前校验并写临时文件再原子替换；现有配置损坏时拒绝覆盖并提示先修复。
- **只改桌面配置不再另开副本**：仍然读写 `<profile>/dsh-pet-qq.config.json`；内容没变化时保存不写盘、不重连。`qq-bridge.js` 的 `installQqBridge` 新增 `restart()`，会先消掉旧连接、作废旧 `launch` 代次再重连，避免并发重连重复注册/双重回复；未配置或已停用时重连也安全。
- **工具不变**：`bots_chart_send` / `bots_chart_status` 参数和返回未改；面板数据与 `bots_chart_status` 同源，复用状态文件和兼容层探针。
- **测试**：新增 `test/settings.test.mjs` 6 项，覆盖默认值、密钥不回显与留空保持、字段校验与不写盘、损坏文件不覆盖、接口 token 校验与路由卸载、桥在停用配置下安全重连。`node --test test/bots-chart.test.mjs test/settings.test.mjs` 共 27 项全过。

## 2.0.0（2026-12-26）

**主动群聊的收件人改为「结构化 targets 是唯一真相」**，和 `dsh-pet-harness` 3.1.0 配套；被动收发消息、普通群回复的 `formatPeerReply`、私聊主动消息都不变。

- **桥按 targets 定点 @**：删掉从正文句首 `@小鲸` / `@主人` 推导收件人的旧路由。`formatGroupProactiveReply(peer, reply, { targets, ownerMentionId })` 现在必须收到非空 `targets`（`peer`=小鲸、`owner`=主人），去重并按 peer、owner 固定顺序统一生成 QQ 真 mention；缺省、空数组、非法值或要叫主人却缺主人 member_openid 都直接报错，不再默认 @小鲸，也没有 `fallback`。
- **正文只当内容**：为兼容升级前的旧格式，句首连续的 `@小鲸` / `@主人` 称呼（含全角 @、加粗、「和/及/&」连接）只作为展示装饰被剥掉，绝不参与选收件人；句中、别的名字或 `@小鲸鱼` 保留。正文任何位置出现 `<qqbot-at-user …>` 标签直接拒绝。成功返回 `{ text, targets, mentioned }`，不再返回 `selfAt` / `fallback`。
- **内部 HTTP 接口更严格**：`POST /dsh-bots-chart/api/group-proactive`（及旧前缀）的 `targets` 从可选变必填，严格只认 `peer` / `owner`，缺省或夹带未知值回 400，不再静默过滤或猜正文；桥报错仍回 502。
- **工具**：`bots_chart_send`（及弃用别名 `pet_qq_send`）新增 `targets` 参数，`target: "group"` 时必填，私聊传 targets 会报错。返回改为 `targets` + 桥实际生成的 `mentioned`，文案不再说兜底。`bots_chart_status` 回执新增 `source`（新群发 `targets`、私聊 `private`），显示「结构化 targets（桥统一生成真 @）」。
- **回执、计数与旧数据**：新回执 `requested` 写规范化 targets、`source: "targets"`、`fallback: false`；1.3.x 落在状态文件里的旧回执照常显示，缺 `source` 的按 `handwritten`（正文自己写的 @）或 `fallback`（桥兜底）标出，原始 `requested` 不改写。累计计数新增 `groupProactiveTargeted`；旧 `groupProactiveSelfAt` / `groupProactiveFallbackAt` 字段保留但新发送不再累加；今日计数表结构不变。
- **文档与测试**：中英 README 更新为 2.0 协议；新增本更新记录并打进 npm 包；`test/bots-chart.test.mjs` 扩到 21 项全过，覆盖 targets 必填与严格校验、正文手写 @ 不改路由、旧称呼装饰剥离、伪造 mention 标签拒绝、旧回执兼容、工具参数与状态渲染。`node --check` 对三个改动模块通过。
- **升级**：直接覆盖插件目录并重载即可，profile 里的 `dsh-pet-qq.config.json` / `dsh-pet-qq.state.json` 不用迁移、不用改名。它和 `dsh-pet-harness` 3.1.0 同一天上线；2.0 桥遇旧版 harness 传来的带 @ 正文也能正确按 targets 发。

## 1.3.0（2026-12-26）

- 工具主名改为 `bots_chart_send`、`bots_chart_status`，旧名 `pet_qq_send`、`qq_bots_status` 保留为弃用别名。
- 主动消息新增本地投递回执（最近 5 条）与今日私聊/群聊计数，`bots_chart_status` 可查。

## 1.2.0（2026-12-26）

- 包名从 `dsh-qq-bots` 改为 `dsh-bots-chart`；旧路由前缀、旧状态/兼容文件和旧环境变量继续沿用。

## 1.1.0（2026-12-26）

- 主动群聊支持多真人 @：桥把正文句首的 `@小鲸` / `@主人` 转成 QQ 真 mention，并记录谁被 @。
