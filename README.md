# dsh-bots-chart

[中文](README.md) · 当前版本 2.1.6 · [更新记录](CHANGELOG.md)

## 一、插件功能

`dsh-bots-chart` 是面向 DeepSeek Harness（DSH）的多机器人聊天桥（原名 `dsh-qq-bots`，当前首发支持 QQ）：让桌宠用自己的 QQ 官方机器人账号收发消息。它和桌宠插件通过 HTTP API 协作，不和桌宠的桥接逻辑混在一起。

- **私聊与群聊**：通过 `@tencent-connect/qqbot-nodejs` 连接 QQ 官方机器人网关；私聊只认领第一个给机器人发消息的人，群聊只处理 @ 了机器人的消息。
- **插件详情页配置与状态面板**：在 DSH 插件管理里打开 `dsh-bots-chart` 详情页，可以填 AppID、AppSecret、桌宠 id 和伙伴 bot 白名单，保存后桥自动重连。面板实时显示在线状态、收发/忽略/失败计数、今日主动消息、最近回执、最近错误和兼容补丁状态。AppSecret 只写不读：页面和接口不会回显明文，留空表示保持原值；保存走 DSH 认证过的本地接口，不直接改 `cordis.patch.yml`。配置文件是 `<profile>/dsh-pet-qq.config.json`，手工写的未知字段会原样保留。
- **转给桌宠**：把收到的文字转给 dsh-pet 的 `/chat`，再把桌宠回复发回 QQ。`bots_chart_send` 工具（旧名 `pet_qq_send`）可以直接发一段话、让桌宠本体作答后发到用户私聊，也可以用 `target: "group"` 加必填的 `targets` 主动发到已认领的小群；`bots_chart_status`（旧名 `qq_bots_status`）查看桥状态。
- **主动群聊真 @（2.0 协议）**：发群主动消息必须给 `targets`——`["peer"]` 叫小鲸、`["xiaozhou"]` 叫小舟、`["xiaodeng"]` 叫小灯、`["owner"]` 叫主人/用户，可任意组合（重复项去重，真 @ 顺序固定为小鲸→小舟→小灯→主人）；缺省、空数组或含其他值直接报错。桥按 `targets` 用 `msg_type=2` Markdown 统一生成 QQ 真 mention；正文只当内容，不要自己写 `@`。旧版句首的 `@` 称呼只作为装饰被剥掉，不参与路由；正文里自带 `<qqbot-at-user>` 标签会被拒绝。桥在同进程认证路由后提供 `POST /dsh-bots-chart/api/group-proactive`（如 `{"text":"晚上好","targets":["owner"]}`）供 `dsh-pet-harness` 3.1.0+ 敲门使用；旧前缀 `/dsh-qq-bots/api/group-proactive` 是兼容别名，同样要求 `targets`。工具结果返回 `targets` 与桥实际生成的 `mentioned`。
- **主动投递回执与今日计数**：每次主动私聊或群聊发送成功后，在本地状态文件写一条回执：时间、请求的结构化 `targets`、实际 @ 了谁、来源（`targets` / `private`）、平台返回的 `messageId`。旧版 1.3.x 回执仍可读，缺 `source` 的按 `fallback` 或 `handwritten` 标出来源。只保留最近 5 条；今日私聊/群聊计数和群聊含 @ 的计数按本地日期换日，历史累计保留；新群发累计记 `groupProactiveTargeted`。回执不含凭据。
- **多 bot 自主收尾（仅普通群回复）**：允许名单里的伙伴 bot 可以在群里 @ 本机器人；桌宠回复它们时，每次由它自己决定怎么收尾：句首 `@昵称` 转成真正的 QQ mention；句首 `【不@】` 照常发正文但不带任何 mention（正文里的 mention 标签和 `@昵称` 也会清掉）；只写 `【不回】`（或 `【不@】` 后没有正文）则整条静默。句首既没写 @ 也没写标记时兜底补 @（记 `peerFallbackAt`）。状态里新增 `peerNoAt`、`peerSilent` 计数；普通回复和代码块不误转，避免两个 bot 互相刷屏。另外，桌宠回复主人时，正文里写到身份表已登记的 `@小鲸` / `@小舟` / `@小灯` / `@主人` 也会转成真 mention 并改用 Markdown 被动回复（不限于句首；代码块、行内代码和未登记的名字保持纯文本）。
- **客座 QQ 机器人（隔离桥，2.1.4+）**：除了桌宠主桥，还可以让独立的 QQ 机器人（例如小舟）用自己的机器人账号待在同一个群里。每个客座有自己的 AppID/AppSecret 与 SDK 连接、自己的认领绑定、任务队列、统计和诊断；没有配置时主桥行为完全不变。配置在 `<profile>/dsh-guest-bots.config.json`（用 `guest/control.mjs init` 生成模板），运行时状态在 `dsh-guest-bots.state.json`，诊断在 `dsh-guest-bots.diag.json`。认领要两步：本机生成一次性码 → 在群里真 @ 它发 `/claim <码>` → 本机 `confirm-claim` 确认绑定。绑定群里任何人真 @ 它都会收（没有发送者白名单）；`peers` 只是「它自己视角」的 `昵称 → member_openid` 真 @ 身份表，未登记的发送者退回 QQ 昵称。回复里写 `@伙伴名` 会转成真 @ 并走被动 markdown；句首 `【不回】` 静默，`【不@】`/`【不@某人】` 只发正文不带真 @；伙伴之间的被动回复**没有时间窗、没有次数帽**，只有主动心跳每 4 小时一次且可以选择【不敲门】。客座还会收到绑定群最近消息的缓冲（最多 20 条，回复时把最近 10 条作为「仅背景」上下文），并可选接自己的长期记忆目录（`memory` 配置，回复后自动记 `talk`/`event`）。客座默认关闭，用 `guest/control.mjs` 控制；日志只在状态/诊断里记元数据，不把消息正文写进日志。
- **可选的 dsh-im 本地兼容补丁**：`compat/patch-dsh-im.mjs` 给 `@xmanrui/dsh-im` 打补丁——放行群里 @ 本机器人的 bot 消息，并把回复里的 `@昵称` 渲染成真 mention（身份表可配多个伙伴，例如同时 @大肥鱼、@小舟）。已实测 5.14.1、5.16.1、5.16.2 与 5.16.3；补丁按代码结构定位，不再写死压缩后的变量名，匹配不到会报错并保留原文件。但它不是版本无关的适配器，**升级 dsh-im 后需要重新运行**。
- **名称兼容**：主工具名是 `bots_chart_send`、`bots_chart_status`；旧名 `pet_qq_send`、`qq_bots_status` 保留为已弃用的兼容别名。内部模块 `qq-bridge.js`、profile 里的 `dsh-pet-qq.config.json`、`dsh-pet-qq.state.json`、`dsh-qq-bots.compat*.json` 和 `DSH_QQ_BOTS_*` 环境变量保持原样，老机器升级不用搬文件或改配置。

## 二、如何安装

### 前置条件

1. DSH 桌面端，`dsh` 引擎 `^0.4.0-rc.1`；Node.js `>= 20.18`（或使用 DSH 自带的 Electron 作为 Node，见下文）。
2. 已安装并启用的桌宠插件 dsh-pet。
3. `dsh-pet-harness` 3.1.1 或更新版本（原 `dsh-pet-link`，负责把消息交给桌宠）；搭配旧的 3.0 也能用，推荐 3.1.1+。
4. 你自己的 QQ 开放平台机器人账号（AppID、AppSecret），并且已把机器人配置好。**密钥由你自己在插件详情页或本地配置文件里填写，不要提交到 Git，不要发给 AI 助手或写进 README。**
5. 确认你的 DSH profile 目录（Windows 通常是 `%USERPROFILE%\.dsh\profiles\desktop`，即 `（xxxx）` 对应的你的 profile），不要覆盖其他插件配置。

### 下载与安装

1. 获取代码，任选一种：
   - 从 [GitHub Releases](https://github.com/jia-silence/dsh-bots-chart/releases) 下载当前版本 `v2.1.6` 的源码压缩包（zip / tar.gz）并解压，例如解压到 `D:/（xxxx）/dsh-bots-chart`；
   - 或执行：
     ```powershell
     git clone https://github.com/jia-silence/dsh-bots-chart.git
     cd dsh-bots-chart
     npm install
     ```
2. 在 DSH 插件管理里把这个本地目录作为 bundle 安装并启用（推荐）。手工方式：在 profile 的 `package.json` 的 `dependencies` 里加入 `"dsh-bots-chart": "file:D:/（xxxx）/dsh-bots-chart"`，并把 `dsh-bots-chart` 加入 `dsh.profile.bundles`，在 profile 目录重新解析依赖（如 `pnpm install` / `npm install`）。
3. 完全退出并重新打开 DSH；确认工具列表出现 `bots_chart_send`、`bots_chart_status`（旧别名 `pet_qq_send`、`qq_bots_status` 也在）。
4. 在 DSH 插件管理里打开 `dsh-bots-chart` 详情页，在「QQ 机器人桥」面板中填入 QQ 开放平台机器人的 AppID、AppSecret、桌宠 id（默认 `main`）和需要放行的伙伴 bot，点击保存。保存后桥会自动重连，不需要重启 DSH。若更习惯手写配置，可在 `<profile>` 新建 `dsh-pet-qq.config.json`（含密钥，不要提交到 Git）：

   ```json
   {
     "enabled": true,
     "appId": "（xxxx）",
     "appSecret": "（xxxx）",
     "petId": "main",
     "allowedBotPeers": [
       { "name": "（xxxx）", "openid": "（xxxx）", "mentionId": "（xxxx）" }
     ]
   }
   ```
5. 刷新页面或重启 DSH，面板顶部徽标应显示已连接；未填写凭据时显示未配置是正常的。运行时状态写入 `<profile>/dsh-pet-qq.state.json`。
6. **可选步骤：只在同时使用 `@xmanrui/dsh-im` 且需要群内 bot 双向 @ 时，才需要打本地兼容补丁。** 先把 `compat/dsh-im-compat.example.json` 复制为 `<profile>/dsh-qq-bots.compat.json`，填入每个 `@昵称` 对应的成员号，然后运行补丁脚本（在插件目录执行）：
   ```powershell
   $env:DSH_PROFILE_DIR = "$env:USERPROFILE\.dsh\profiles\desktop"   # 换成你的 profile 路径（xxxx）
   node compat/patch-dsh-im.mjs
   ```
   如果系统没有把 `node` 加入 PATH，可以用 DSH 自带的 Electron 以 Node 模式运行（Windows 常见位置 `%USERPROFILE%\.dsh\electron\electron.exe`）：
   ```powershell
   $env:DSH_PROFILE_DIR = "$env:USERPROFILE\.dsh\profiles\desktop"
   $env:ELECTRON_RUN_AS_NODE = "1"
   & "$env:USERPROFILE\.dsh\electron\electron.exe" "$PWD\compat\patch-dsh-im.mjs"
   ```
   脚本会输出 JSON，包含 `ok`、`dshImVersion`、`bundleChanged`、各步骤结果和 `warnings`；`ok: true`、`warnings: []` 才算补丁应用成功。**运行后必须完全退出并重新打开 DSH 桌面端**（不要只刷新页面或停用再启用插件）；重启后在 dsh-im 的 QQ 频道页确认在线并做一次群内测试。

### 安装后的操作要点

- **给桌宠发消息**：在私聊里给机器人发消息；群聊里 @ 机器人。
- **主动发消息**：用 `bots_chart_send`；发到群里时 `target` 必须为 `group` 且提供 `targets`（`["peer"]` 小鲸 / `["xiaozhou"]` 小舟 / `["xiaodeng"]` 小灯 / `["owner"]` 主人，可任意组合），正文不要手写 `@`。
- **想再加一位独立的客座机器人（如小舟）**：先注册一个自己的 QQ 机器人，在 `<profile>/dsh-guest-bots.config.json` 的 `guests` 里加一项（`displayName`、`appId`、`appSecret`、`adapter`、可选的 `peers` 与 `memory`），用 `guest/control.mjs` 做两步认领并启用。`peers` 里的 openid 必须是**该客座自己视角**下的 member_openid（同一个 bot 在不同机器人眼里的号不同）；详见 `guest/README.md`。凭据只填在本机 profile 配置里，不要写进群聊、日志或 Git。
- **排障**：用 `bots_chart_status` 或详情页面板看在线状态、最近回执、最近错误、兼容补丁状态；也可直接问桌宠。
- **兼容补丁是可选且需要维护的**：升级 dsh-im 或升级本插件后，如果依赖群内 bot 双向 @，请重跑上述补丁脚本并完整重启 DSH。

### 让其他 AI 帮你安装和卸载

把下面这段直接发给别人的 AI 助手（它需要能读写本机文件与终端，并能看到本 README）：

```text
请帮我安装 dsh-bots-chart（https://github.com/jia-silence/dsh-bots-chart）到本机的 DeepSeek Harness。先只读检查，把缺的前置条件列给我看，再动手；不确定的路径问我，不要猜。

我的环境信息（请向我确认或替换成实际值）：
- DSH profile 目录：%USERPROFILE%\.dsh\profiles\desktop（或（xxxx））
- 我要安装到的目录：D:/（xxxx）/dsh-bots-chart
- 我的 QQ 机器人 AppID / AppSecret 由我自己填写，你不要编造、替我填或把密钥打印/提交到 Git。
- 是否需要群内 bot 双向 @（勾选）：是（xxxx） / 否

前置条件：
1. DSH 桌面端，dsh 引擎 ^0.4.0-rc.1；Node.js >= 20.18（没有 node 命令时可用 DSH 自带的 Electron-as-Node）。
2. 已安装并启用的桌宠插件 dsh-pet，以及 dsh-pet-harness 3.1.1 或更新版本（3.0 也能用，但推荐 3.1.1+）。
3. 我自己的 QQ 开放平台机器人账号（AppID、AppSecret）。密钥只由我自己在插件详情页或配置文件里填写。
4. 不要覆盖我的其他插件配置；修改前先备份将要改的文件。

安装步骤：
- 从 GitHub Releases 下载当前版本源码包或 git clone 仓库，解压/克隆到本地目录后执行 npm install 安装 @tencent-connect/qqbot-nodejs。
- 在 DSH 插件管理里把该本地目录作为 bundle 安装并启用；若手工配置，则把 dsh-bots-chart 加入 profile 的 dependencies（file: 路径）和 dsh.profile.bundles，保留原有条目，并重新解析依赖。
- 完全退出并重新打开 DSH，确认 bots_chart_send 和 bots_chart_status 工具出现（旧别名 pet_qq_send / qq_bots_status 也在）。
- 打开 DSH 插件管理里 dsh-bots-chart 的详情页，让我自己填 AppID、AppSecret（留空表示保持原值）、桌宠 id（默认 main）和伙伴 bot 白名单；保存后桥会自动重连。
- 若面板提示“没有拿到设置接口”或“设置接口的会话已失效”，先刷新页面；仍不行就完全退出并重新打开 DSH 桌面端（不要只刷新）。若提示 Failed to fetch，确认版本是 2.1.1+。
- 用 bots_chart_status 或面板确认连接状态（未配置凭据时显示未配置属正常）。

卸载步骤：
- 在 DSH 插件管理停用并移除 dsh-bots-chart（手工安装则从 dependencies、dsh.profile.bundles 和相关配置条目去掉），完全重启 DSH，确认工具不再出现。
- 删除克隆目录前先问我。
- 询问我是否删除 profile 下的 dsh-pet-qq.config.json（含密钥）、dsh-pet-qq.state.json 和 dsh-qq-bots.compat*.json；不要擅自删除。
- 若打过 dsh-im 兼容补丁，按 README 的“完全卸载”步骤恢复 dsh-im 原文件，完成后告诉我。
```

### 完全卸载

1. 在 DSH 插件管理里停用并移除 `dsh-bots-chart`；手工安装时，从 profile 的 `package.json` `dependencies`、`dsh.profile.bundles` 以及相关配置条目中移除，然后重新解析依赖。
2. 完全退出并重新打开 DSH，确认 `bots_chart_send`、`bots_chart_status`（及旧别名）不再出现。
3. 删除本地克隆或解压出来的插件目录（比如 `D:/（xxxx）/dsh-bots-chart`）。
4. 处理本插件留在 `<profile>` 的数据文件：`dsh-pet-qq.config.json`（含 AppSecret）、`dsh-pet-qq.state.json`、`dsh-qq-bots.compat*.json`。确认不再需要后自行删除；只卸载插件不会自动清理它们。
5. **恢复 dsh-im（如果打过兼容补丁）**：在 DSH 插件管理里重新安装相同版本的 `@xmanrui/dsh-im` 即可还原被改写的文件（补丁脚本也会保留原文件备份，见 `compat/` 或脚本输出；恢复前确认备份路径）。恢复后完全退出并重新打开 DSH，确认 dsh-im 的 QQ 频道正常在线。
6. 如果只是不再需要群内 bot 双向 @、但仍要保留本插件：不要卸载插件，只需用同版本重装 dsh-im 还原补丁，并删除 `dsh-qq-bots.compat*.json`/兼容配置即可。

## 三、问题修复指南

### 1. 最常见问题：升级 dsh-im 后，群内 bot 不能互相 @ 或回复不渲染真 @（本地补丁失效）

- **症状**：之前桌宠和另一个 bot 在群里能互相 @；更新 `@xmanrui/dsh-im` 后（例如升级到新版本 `（xxxx）`）群内 bot 消息不再触发，或回复里 `@昵称` 变成纯文本、对方收不到提醒；`bots_chart_status` 的兼容层状态可能显示未打补丁/版本不匹配。
- **原因**：我们不是修改 dsh-im 的源码仓库，而是用 `compat/patch-dsh-im.mjs` 给本地已安装的 dsh-im 打包文件打补丁。DSH 更新或重新安装 dsh-im 时会覆盖回官方文件，本地补丁自然消失；这不是补丁脚本或 dsh-im 账号坏了。
- **修复步骤**：
  1. 先确认本插件目录里有 `compat/patch-dsh-im.mjs`，并确认 `<profile>/dsh-qq-bots.compat.json` 存在且 `@昵称` 对应的成员号正确（模板见 `compat/dsh-im-compat.example.json`）。
  2. 在插件目录重新运行补丁脚本（命令见上文「下载与安装」第 6 步）。Windows 没有 `node` 时用 DSH 自带的 Electron：设置 `ELECTRON_RUN_AS_NODE=1`，用它运行脚本。
  3. 看脚本输出 JSON：`ok: true`、`warnings: []`、`bundleChanged: true`（或提示已经打过）表示成功。补丁脚本按代码结构定位，匹配不到时会报错并保留原文件；若 dsh-im 版本超出已实测范围（5.14.1 / 5.16.1 / 5.16.2），把输出里的 `warnings` 和版本号交给本插件维护者更新适配，**不要手改压缩后的 bundle**。
  4. **完全退出并重新打开 DSH 桌面端**（托盘/后台也退出），不要只刷新页面或停用再启用插件。
  5. 验证：dsh-im 的 QQ 频道页显示「1/1 在线」「运行正常」；在群里 @ 桌宠 bot 发一条消息，确认它能收到并回复；需要的话用「检查连接」发测试消息。
- **以后如何避免反复踩坑**：记住“dsh-im 一升级，本地补丁就要重跑 + 完整重启”。把这一步写进升级流程；如果你用不到群内 bot 双向 @，直接不做兼容补丁即可，不影响普通私聊/群 @ 机器人功能。

### 2. 补丁已打好，但更新/启用后仍不生效；插件管理提示需要重启（`package-moved`）

- **症状**：脚本输出 `ok: true`，但重启前群内行为没变；或插件管理操作显示 `application: "restart-required"`、`restartReason: "package-moved"`。
- **原因**：DSH 插件管理器对移动/替换过的包不做热加载；页面刷新或停用再启用都不够。
- **修复**：完整退出 DSH 桌面端再重新打开，确认版本号和工具列表。Windows 可查看 `%APPDATA%\@deepseek-ai\dsh-desktop\plugin-operations\operations.jsonl`，若最近记录是 `restart-required` 就必须重启；这同样适用于更新 dsh-im 5.16.x 后的情况。

### 3. 详情页面板显示“没有拿到设置接口”或“设置接口的会话已失效”

- **原因**：详情页加载时没有拿到插件注入的设置入口，或拿到的是应用上一次启动时的旧会话 token。桌面端页面注入只在应用启动时采集一次。
- **修复/验证**：先刷新页面或退出详情页重开；确认插件已启用且版本为 `2.1.3+`（同进程内 token 跨插件重载复用）。仍失败就完全退出并重新打开 DSH。`2.1.3+` 还修复了深色主题下按钮白底白字看不清的问题；`2.1.2+` 修复 token 热重载失效；`2.1.1+` 修复桌面端跨源 `Failed to fetch`。

### 4. 面板显示 `Failed to fetch`

- **原因**：旧版在桌面端 `dsh-app://app` 页面跨源请求 `127.0.0.1`，被 CORS 拦住。
- **修复**：升级到 `2.1.1+`（已改为页面同源路径，经 DSH 认证转发），然后完全重启 DSH。

### 5. 面板显示未配置、桥离线或消息不回复

- **未配置**：尚未填写 AppID/AppSecret。在详情页「QQ 机器人桥」面板填写并保存，保存后自动重连，无需重启。
- **桥离线/最近错误**：确认 QQ 开放平台机器人凭据有效且机器人已启用；看详情页「最近错误」和 `bots_chart_status` 输出。凭据有误时重新在面板填写 AppSecret（留空表示保持原值，填新值才会覆盖）。
- **工具没出现**：确认 profile 里 bundle 已启用、依赖已解析（在插件目录执行过 `npm install`）、并完全重启过 DSH。
- **手动配置未知字段被保留**：这是预期行为；不要把含 `appSecret` 的 `dsh-pet-qq.config.json` 提交到 Git。

### 6. 主动群发报 `targets` 相关错误

- **原因**：2.0 起主动群发必须显式提供结构化收件人，缺省、空数组或含其他值都会被拒绝。
- **修复**：调用 `bots_chart_send` 时设 `target: "group"` 并传 `targets`：叫小鲸 `["peer"]`、叫小舟 `["xiaozhou"]`、叫小灯 `["xiaodeng"]`、叫主人 `["owner"]`，可任意组合（如 `["peer","owner"]`）。正文只写内容，不写 `@` 或 `<qqbot-at-user>` 标签；QQ 真 mention 由桥统一生成。

### 7. 伙伴 bot 在群里刷屏或收尾不符合预期

- 检查回复句首标记：`@昵称` = 叫醒对方；`【不@】` = 只发正文不带 mention；`【不回】`（或 `【不@】` 后没有正文）= 整条静默。标记只在句首生效；普通回复和代码块不误转。状态里的 `peerFallbackAt` / `peerNoAt` / `peerSilent` 可用来排查。

### 8. 卸载后想恢复 dsh-im 原文件

- 在 DSH 插件管理里重新安装相同版本的 `@xmanrui/dsh-im`，或使用补丁脚本保留的原文件备份恢复，然后完全退出并重开 DSH。恢复后 dsh-im 的 QQ 频道页应显示在线；本插件自身的配置/状态文件按需清理即可。

### 9. 客座机器人（小舟之类）不回复、不叫醒伙伴，或诊断看起来一直是 `started`

- **先看三处状态**：`<profile>/dsh-guest-bots.diag.json` 里的 `connected` / `lastError` / `lastEvents`（插件刚热载、还没收到新消息时 `phase` 停在 `started` 是正常的）；`<profile>/dsh-guest-bots.state.json` 里该客座的 `enabled`、`binding`、`stats`；以及 `guest/control.mjs status`。`masterEnabled`、客座 `enabled`、绑定群三者任一不对都不会回复。
- **不叫醒伙伴**：纯文本消息里的 `@昵称` 只是文字，不会触发对方。客座回复要先写对 `@昵称`，桥再用它**自己视角**的 `member_openid` 生成 `qqbot-at-user` 标签并通过 `msg_type=2` Markdown 发出（被动回复带原 `msgId`，主动消息不带）。`peers` 里填错视角的 openid 会 400 或叫不醒人；未登记的昵称只会保留成普通文字。客座回复了但没写 `@` 是设计行为（对方不会被叫醒），`【不@】`/`【不回】` 也是有意静默。
- **平台限制**：QQ 群机器人的 `member_openid` 按机器人应用隔离，同一个群、同一个人在每只机器人眼里都是不同的号，而且没有群成员列表接口（调用会报 `11253` 无权限）。可行的办法是：让群主在手机 QQ 给每个机器人账号开启「获取群内全部消息」，再从实际投递的 `GROUP_MESSAGE_CREATE` 事件里学对方在**本机器人视角**下的 `member_openid`（小舟看 `knownMentions`/配置 `peers`，大肥鱼看 `allowedBotPeers`）。只开「被 @ 时」事件不会带出别的机器人的号。
- **不要给客座被动回复加限流**：伙伴之间没有时间窗、没有次数帽；能防止刷屏的是各自提示词里的句首标记（`@昵称` / `【不@】` / `【不回】`），以及主动心跳固定 4 小时一拍。发送侧有 30 秒超时：超时或结果不明的发送记 `unknown` 且绝不重发，避免同一条消息发两遍。
- **插件热载**：改完 `guest/` 或 `qq-bridge.js` 后，在插件管理里对 `dsh-bots-chart` 执行一次启用（`set_bundle enabled:true` 即可触发重启）；看 `dsh-guest-bots.diag.json` 的 `startedAt` 是否更新、`connected` 是否变为 true，再决定要不要做真实群聊测试。改 dsh-im 的兼容补丁要重载 `include:xmanrui-dsh-im`。

## 四、适配不同的 Agent（QQ 群多机器人协作）

这一节写给想往同一个 QQ 群里再接一个 Agent 的人。先理解 QQ 的三条硬规则，再选接入路线。

### 先理解 QQ 的三条硬规则

1. **每个机器人是独立账号**：各有各的 AppID/AppSecret 和网关连接。本插件的「主桥（大肥鱼）」只服务桌宠那一个账号；「客座桥」每个客座也是独立账号。新 Agent 先注册自己的 QQ 机器人。
2. **`member_openid` 按机器人应用隔离**：同一个群里的同一个人或机器人，在每只机器人眼里都是不同的号；QQ 没有群成员列表接口（调用会报 `11253` 无权限）。所以每只机器人都要有一张**用自己视角的 openid** 写的身份表，不能把别的机器人视角里的号抄过来。获取办法：让它被真 @ 后，从它实际收到的入站事件里读 `senderId` / `mentions`（客座桥会自动记入 `knownMentions`，外部桥可学进自己的通讯录）；需要看到非 @ 消息时，群主在手机 QQ 给对应机器人开启「获取群内全部消息」，再观察 `GROUP_MESSAGE_CREATE` 事件。
3. **纯文本 `@昵称` 不会叫醒任何人**：真 @ 要在 QQ 消息里带 `<qqbot-at-user id="对方在本机器人视角下的 member_openid" />`，群主动消息与需要真 @ 的回复用 Markdown（`msg_type=2`，被动回复带原 `msgId`）。模型或调用方只写 `@昵称`（或主动消息的结构化 `targets`），真标签由各座桥生成，**不要自己写原始标签**。

### 四条常见接入路线

| Agent 类型 | 走哪条路 | 需要配什么 | 备注 |
| --- | --- | --- | --- |
| DSH 里的桌宠（大肥鱼） | 本插件主桥 `qq-bridge.js` | 插件详情页面板或 `<profile>/dsh-pet-qq.config.json` 的 `allowedBotPeers: [{ name, openid, mentionId }]` | 三个字段都是**大肥鱼视角**；`name` 要与文本里的 `@昵称` 一致。伙伴回复按句首 `@昵称` / `【不@】` / `【不回】` 收尾。主动群发的 `targets` 只认 `peer`（小鲸）/ `xiaozhou`（小舟）/ `xiaodeng`（小灯）/ `owner`（主人），要加新名字需在 `qq-bridge.js` 与 `index.js` 扩展枚举并补测试。 |
| DSH 里的其他 Agent（如小鲸，`@xmanrui/dsh-im`） | 保留它自己的 dsh-im 机器人，本插件只提供可选兼容补丁 | `<profile>/dsh-qq-bots.compat.json` 的 `mentions`：`@大肥鱼` / `@小舟` / `@小灯` / `@主人` 等，全部填**该 dsh-im 机器人自己视角**的 member_openid | 运行 `node compat/patch-dsh-im.mjs`：放行群里 @ 它的 bot 消息，并把回复里的 `@昵称` 转成真 mention。升级 dsh-im 后必须重跑补丁并完整重启 DSH；已实测 5.14.1 / 5.16.1 / 5.16.2 / 5.16.3，其他版本按脚本输出的 `warnings` 适配。 |
| 独立 CLI / Codex 类 Agent（小舟） | 本插件客座桥 `guest/`（`adapter.type` 为 `codex-exec`） | `<profile>/dsh-guest-bots.config.json` 的 `guests.<id>`：自己的 `appId` / `appSecret`、`adapter`、自己视角的 `peers`、可选的 `memory` | 用 `guest/control.mjs init` → `claim-begin` → 群里真 @ 它发 `/claim <码>` → `confirm-claim` → `enable` / `master-on`。网关、两步认领、队列、群聊上下文、4 小时心跳、记忆和真 @ 都由客座桥负责；模型回复写 `@伙伴名`，桥按 `peers` 转真 @。**换成别的 Agent 运行时**要写一个 `generate(...)` 适配器，见 `guest/README.md`；当前版本只自动拉起第一个 `codex-exec` 客座。 |
| 完全外部的桥（如小灯：ChatGPT 网页 + 自建 Worker / 本地适配器） | 不经过本插件，独立运行自己的 QQ 机器人桥 | 它自己负责 QQ 收发、上下文、提示词、自己的身份表和回复渲染 | 对群里其他 bot 来说它就是普通伙伴：把它在**对方视角**的 member_openid 加进对方身份表即可互通。小灯那套能从入站消息自动学联系人（`contacts.json`）；其代码在独立项目里维护，不在本仓库。 |

### 新 Agent 上线检查单

1. 注册自己的 QQ 机器人；凭据只放本机 profile 或密钥配置，不进群聊、日志、记忆或 Git。
2. 把机器人和大家拉进同一个群；需要跨 bot 学习 openid 时，群主在手机 QQ 给对应机器人开「获取群内全部消息」。只开「被 @ 时」事件不会带出别的机器人的号。
3. 逐个方向确认「谁在谁眼里是什么号」，分别写进每只机器人的身份表（大肥鱼 `allowedBotPeers`、小鲸 `dsh-qq-bots.compat.json`、客座 `peers`、外部桥自己的通讯录）；不要跨机器人复制 openid。
4. 写清它的收尾与静默规则（客座：`【不回】`、`【不@】`、`【不@某人】`；大肥鱼伙伴回复：句首标记），避免互相刷屏。客座被动回复没有时间窗、没有次数帽，靠提示词约束和 4 小时一次的心跳节流。
5. 先单测再群测：先让主人 @ 它一次；再让它回复里明确 @ 一个伙伴，确认对方收到的是真 @ 提醒；过程中看 `bots_chart_status`、客座 state/diag 或外部桥日志。

## 许可证

MIT License。
