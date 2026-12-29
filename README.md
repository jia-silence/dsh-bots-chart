# dsh-bots-chart

[English](README.en.md) · 当前版本 2.1.3 · [更新记录](CHANGELOG.md)

## 功能简介

多机器人聊天桥（原名 `dsh-qq-bots`，当前首发支持 QQ）：让桌宠「大肥鱼」用自己的 QQ 官方机器人账号收发消息，不和桌宠桥接混在一起。

- **私聊与群聊**：通过 `@tencent-connect/qqbot-nodejs` 连接 QQ 官方机器人网关；私聊只认领第一个给机器人发消息的人，群聊只处理 @ 了机器人的消息。
- **插件详情页里的配置与状态面板（2.1）**：不用再手写配置文件。DSH 插件管理里打开 `dsh-bots-chart` 的详情页，就能填 AppID、AppSecret、桌宠 id 和伙伴 bot 白名单，保存后桥自动重连；上半部分实时显示在线状态、收发/忽略/失败计数、今日主动消息、最近回执、最近错误和兼容补丁状态。AppSecret 只写不读：页面和接口都不会回显明文，留空表示保持原值；保存走 DSH 认证过的本地接口，不直接改 `cordis.patch.yml`。配置文件仍是原来的 `<profile>/dsh-pet-qq.config.json`，手工写的未知字段会原样保留。
- **转给桌宠**：把收到的文字转给 dsh-pet 的 `/chat`，再把桌宠的回复发回 QQ；`bots_chart_send` 工具（旧名 `pet_qq_send`）支持直接发一段话，或让桌宠本体作答后发到主人私聊，也可以用 `target: "group"` 加必填的 `targets` 主动发到已认领的小群。
- **主动群聊真 @：结构化收件人是唯一真相（2.0）**：发群主动消息必须给 `targets`——`["peer"]` 叫小鲸、`["owner"]` 叫主人、`["peer","owner"]` 两个都叫（重复项去重，真 @ 顺序固定先小鲸后主人）；缺省、空数组或含其他值直接报错，不再默认补 @小鲸。桥按 `targets` 用 `msg_type=2` Markdown 统一生成 QQ 真 mention；正文只当内容，直接写想说的话，不自己写 @。为兼容升级前留下的旧格式，句首的 `@小鲸` / `@主人` 称呼只作为装饰被剥掉，绝不参与路由；正文里自带 `<qqbot-at-user>` 标签会被拒绝，防止绕过收件人定向。插件在本机认证路由后提供 `POST /dsh-bots-chart/api/group-proactive`（`{"text":"晚上好","targets":["owner"]}`），供同进程的 `dsh-pet-harness` 3.1.0+ 敲门使用；旧前缀 `POST /dsh-qq-bots/api/group-proactive` 仍是兼容别名，但同样要求 `targets`。工具返回 `targets` 与桥实际生成的 `mentioned`，不再有旧版 `selfAt` / `fallback`。
- **主动投递回执与今日计数**：每次主动私聊或群聊发送成功后，在本地状态文件留一条回执：时间、请求的结构化 `targets`、实际 @ 了谁、来源（新群聊 `targets` 表示桥统一按收件人生成；私聊 `private`）、平台返回的 messageId。旧状态里 1.3.x 的历史回执仍能读，缺 `source` 的按 `fallback`（桥按目标兜底）或 `handwritten`（正文自己写的 @）标出来源，原始 `requested` 不改写。只保留最近 5 条（旧→新）；按本地日期单独统计今日私聊/群聊条数、群聊里含 @小鲸/@主人的条数，过了当地零点自动换新一天，历史累计计数不受影响。新群发累计记 `groupProactiveTargeted`，旧字段 `groupProactiveSelfAt` / `groupProactiveFallbackAt` 保留但不再增长。用 `bots_chart_status`（旧名 `qq_bots_status`）查看；回执不含凭据。
- **多 bot 自主收尾（仅普通群回复）**：允许名单里的伙伴 bot 在群里 @ 本机器人；桌宠回复它们时，每次由它自己决定怎么收尾——句首 `@昵称` 转成真正的 QQ mention 叫醒对方；句首 `【不@】` 照常发正文但不带任何 mention（不叫醒对方，正文里的 mention 标签和 `@昵称` 也会清掉）；只写 `【不回】`（或 `【不@】` 后没有正文）则整条静默、什么都不发。句首既没写 @ 也没写收尾标记时才兜底补 @（记 `peerFallbackAt`）；收尾标记只在句首生效。`bots_chart_status` 新增 `peerNoAt`、`peerSilent` 计数。普通回复和代码块不误转，避免两个 bot 互相刷屏。这条路径只用于被动回复伙伴 bot，与上面的主动群发收件人协议互不影响。
- **兼容补丁（可选）**：`compat/patch-dsh-im.mjs` 给 `@xmanrui/dsh-im` 打两处补丁——放行群里 @ 本机器人的 bot 消息，并把回复里的 `@昵称` 渲染成真 mention。已实测 5.14.1、5.16.1 与 5.16.2；补丁按代码结构定位（不再写死压缩后的变量名），匹配不到会报错并保留原文件，但它仍不是版本无关的适配器，升级 dsh-im 后请重新运行。
- **工具改名与沿用旧名的地方**：主工具名是 `bots_chart_send`、`bots_chart_status`；旧名 `pet_qq_send`、`qq_bots_status` 保留为已弃用的兼容别名，指向同一份实现。内部模块 `qq-bridge.js`、profile 里已带凭据/认领关系的 `dsh-pet-qq.config.json`、`dsh-pet-qq.state.json`、`dsh-qq-bots.compat*.json` 和 `DSH_QQ_BOTS_*` 环境变量都保持原样，老机器升级不用搬文件或改配置。

## 如何安装和卸载

**安装**

1. 准备 DSH 桌面端（本版要求 `dsh` 引擎 `^0.4.0-rc.1`）、可用的桌宠插件 dsh-pet，以及 `dsh-pet-harness` 3.1.1 或更新版本（原 `dsh-pet-link`，负责把消息交给桌宠；3.1.0 起主动敲门正文不再手写 @。搭配旧版 3.0 也能用，桥会剥掉旧称呼后仍按它传来的 `targets` 发，不会误路由）。
2. 克隆并安装依赖：

   ```powershell
   git clone https://github.com/jia-silence/dsh-bots-chart.git
   cd dsh-bots-chart
   npm install
   ```

3. 在 DSH 插件管理里把这个本地目录作为 bundle 安装并启用；手工方式是在 profile 的 `package.json` 的 `dependencies` 里加入 `"dsh-bots-chart": "file:D:/你的路径/dsh-bots-chart"`，并在 `dsh.profile.bundles` 里启用 `dsh-bots-chart`。
4. 在 DSH 插件管理里打开 `dsh-bots-chart` 的详情页，在「QQ 机器人桥」面板里填入 QQ 开放平台机器人的 AppID、AppSecret 和需要放行的伙伴 bot，点保存即可（保存后桥自动重连，不需要重启 DSH）。如果更习惯手写，也可以在 `<profile>` 目录（通常是 `%USERPROFILE%\.dsh\profiles\desktop`）新建 `dsh-pet-qq.config.json`，填入同样的内容。**这个文件含密钥，不要提交到 Git：**

   ```json
   {
     "enabled": true,
     "appId": "你的机器人 AppID",
     "appSecret": "你的机器人 AppSecret",
     "petId": "main",
     "allowedBotPeers": [
       { "name": "大肥鱼", "openid": "伙伴 bot 的 openid", "mentionId": "伙伴 bot 的成员号（缺省用 openid）" }
     ]
   }
   ```

5. 刷新页面或重启 DSH，工具列表里应出现主名 `bots_chart_send` 和 `bots_chart_status`（旧别名 `pet_qq_send`、`qq_bots_status` 也保留），状态写入 `<profile>/dsh-pet-qq.state.json`；面板顶部的徽标应显示已连接（未填写凭据时显示未配置）。
6. 可选（只在同时使用 `@xmanrui/dsh-im` 且需要群内 bot 双向 @ 时）：把 `compat/dsh-im-compat.example.json` 复制为 `<profile>/dsh-qq-bots.compat.json`，填入每个 `@昵称` 对应的成员号，然后运行：

   ```powershell
   $env:DSH_PROFILE_DIR = "$env:USERPROFILE\.dsh\profiles\desktop"
   node compat/patch-dsh-im.mjs
   ```

   打完补丁后在 DSH 里重载 `@xmanrui/dsh-im` 或重启 DSH。已实测 `@xmanrui/dsh-im` 5.14.1、5.16.1 与 5.16.2；补丁不是版本无关的自动适配器，升级 dsh-im 后请重新运行，若上游代码结构变了会直接报错并保留原文件。

**卸载**

1. 在 DSH 插件管理里停用并移除 `dsh-bots-chart`（手工安装则从 profile 的依赖与 bundle 列表里去掉），重启 DSH。
2. 删除克隆下来的插件目录。
3. 按需删除 `<profile>` 下的 `dsh-pet-qq.state.json`、`dsh-pet-qq.config.json`（含密钥，不用时务必清掉）和 `dsh-qq-bots.compat*.json`。
4. 如果打过 dsh-im 兼容补丁，重新安装同版本 `@xmanrui/dsh-im` 可恢复原文件。

## 让其他 AI 帮你安装和卸载

可以把下面这段直接发给别人的 AI 助手（它需要能读写本机文件与终端，并且能看到本 README）：

```text
请帮我安装 dsh-bots-chart（https://github.com/jia-silence/dsh-bots-chart）到本机的 DeepSeek Harness。先只读检查，把缺的前置条件列给我看，再动手；不确定的路径问我，不要猜。

前置条件：
1. DSH 桌面端，dsh 引擎 ^0.4.0-rc.1；Node.js >= 20.18。
2. 已安装并启用的桌宠插件 dsh-pet，以及 dsh-pet-harness 3.1.1 或更新版本（3.0 也能用，但推荐 3.1.1+；原 dsh-pet-link 已并入）。
3. 我自己的 QQ 开放平台机器人账号（AppID、AppSecret）。密钥由我自己在插件详情页或配置文件里填写，你不要替我编造、代填或把密钥打印/提交到 Git。
4. 确认我的 profile 目录（通常是 %USERPROFILE%\.dsh\profiles\desktop）以及现有 DSH 配置方式；不要覆盖已有的其他插件配置。

安装步骤：
- 克隆仓库后进入目录执行 npm install（安装 @tencent-connect/qqbot-nodejs）。
- 在 DSH 插件管理里把该本地目录作为 bundle 安装并启用；若手工配置，则把 "dsh-bots-chart" 加入 profile 的 dependencies（如 "file:D:/路径/dsh-bots-chart"）和 dsh.profile.bundles，保留原有条目。
- 刷新/重启 DSH，确认 bots_chart_send 和 bots_chart_status 工具出现（旧别名 pet_qq_send / qq_bots_status 也保留）。
- 打开 DSH 插件管理里 dsh-bots-chart 的详情页“QQ 机器人桥”面板，让我自己填 AppID、AppSecret（留空表示保持原值）、桌宠 id（默认 main）和需要放行的伙伴 bot 白名单，保存后桥会自动重连。若面板显示 Failed to fetch，请确认插件是 2.1.1+ 并刷新或重新打开页面；若提示“设置接口的会话已失效”，请完全退出并重新打开 DSH 桌面端（桌面版的页面注入只在应用启动时采集一次；2.1.2+ 的令牌在同一进程内跨插件重载复用，之后热更新不必再重启）。
- 用 bots_chart_status 或面板确认连接状态（未配置凭据时显示未配置属正常）。需要群内 bot 之间互相 @ 时，再按 README 可选步骤配置 dsh-qq-bots.compat.json 并运行 compat/patch-dsh-im.mjs（升级 dsh-im 后需重打）。

卸载步骤：
- 在 DSH 插件管理停用并移除 dsh-bots-chart（手工安装则从 profile 的依赖、bundles 和相关配置条目去掉），重启 DSH，确认工具不再出现。
- 删除 git clone 的插件目录前先跟我确认。
- 询问我是否删除 profile 下的 dsh-pet-qq.config.json（含密钥）、dsh-pet-qq.state.json 和 dsh-qq-bots.compat*.json；不要擅自删除。
- 若打过 dsh-im 兼容补丁，重新安装同版本的 @xmanrui/dsh-im 可恢复原文件（或按补丁备份恢复），完成后告诉我。
```
