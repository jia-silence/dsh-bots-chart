# dsh-bots-chart

[English](README.en.md) · 当前版本 2.1.0 · [更新记录](CHANGELOG.md)

## 功能简介

多机器人聊天桥（原名 `dsh-qq-bots`，当前首发支持 QQ）：让桌宠「大肥鱼」用自己的 QQ 官方机器人账号收发消息，不和桌宠桥接混在一起。

- **私聊与群聊**：通过 `@tencent-connect/qqbot-nodejs` 连接 QQ 官方机器人网关；私聊只认领第一个给机器人发消息的人，群聊只处理 @ 了机器人的消息。
- **插件详情页里的配置与状态面板（2.1）**：不用再手写配置文件。DSH 插件管理里打开 `dsh-bots-chart` 的详情页，就能填 AppID、AppSecret、桌宠 id 和伙伴 bot 白名单，保存后桥自动重连；上半部分实时显示在线状态、收发/忽略/失败计数、今日主动消息、最近回执、最近错误和兼容补丁状态。AppSecret 只写不读：页面和接口都不会回显明文，留空表示保持原值；保存走 DSH 认证过的本地接口，不直接改 `cordis.patch.yml`。配置文件仍是原来的 `<profile>/dsh-pet-qq.config.json`，手工写的未知字段会原样保留。
- **转给桌宠**：把收到的文字转给 dsh-pet 的 `/chat`，再把桌宠的回复发回 QQ；`bots_chart_send` 工具（旧名 `pet_qq_send`）支持直接发一段话，或让桌宠本体作答后发到主人私聊，也可以用 `target: "group"` 加必填的 `targets` 主动发到已认领的小群。
- **主动群聊真 @：结构化收件人是唯一真相（2.0）**：发群主动消息必须给 `targets`——`["peer"]` 叫小鲸、`["owner"]` 叫主人、`["peer","owner"]` 两个都叫（重复项去重，真 @ 顺序固定先小鲸后主人）；缺省、空数组或含其他值直接报错，不再默认补 @小鲸。桥按 `targets` 用 `msg_type=2` Markdown 统一生成 QQ 真 mention；正文只当内容，直接写想说的话，不自己写 @。为兼容升级前留下的旧格式，句首的 `@小鲸` / `@主人` 称呼只作为装饰被剥掉，绝不参与路由；正文里自带 `<qqbot-at-user>` 标签会被拒绝，防止绕过收件人定向。插件在本机认证路由后提供 `POST /dsh-bots-chart/api/group-proactive`（`{"text":"晚上好","targets":["owner"]}`），供同进程的 `dsh-pet-harness` 3.1.0+ 敲门使用；旧前缀 `POST /dsh-qq-bots/api/group-proactive` 仍是兼容别名，但同样要求 `targets`。工具返回 `targets` 与桥实际生成的 `mentioned`，不再有旧版 `selfAt` / `fallback`。
- **主动投递回执与今日计数**：每次主动私聊或群聊发送成功后，在本地状态文件留一条回执：时间、请求的结构化 `targets`、实际 @ 了谁、来源（新群聊 `targets` 表示桥统一按收件人生成；私聊 `private`）、平台返回的 messageId。旧状态里 1.3.x 的历史回执仍能读，缺 `source` 的按 `fallback`（桥按目标兜底）或 `handwritten`（正文自己写的 @）标出来源，原始 `requested` 不改写。只保留最近 5 条（旧→新）；按本地日期单独统计今日私聊/群聊条数、群聊里含 @小鲸/@主人的条数，过了当地零点自动换新一天，历史累计计数不受影响。新群发累计记 `groupProactiveTargeted`，旧字段 `groupProactiveSelfAt` / `groupProactiveFallbackAt` 保留但不再增长。用 `bots_chart_status`（旧名 `qq_bots_status`）查看；回执不含凭据。
- **多 bot @（仅普通群回复）**：允许名单里的伙伴 bot 在群里 @ 本机器人；桌宠回复它们时，句首的 `@昵称` 转成真正的 QQ mention，伙伴漏写时兜底补上，普通回复和代码块不误转，避免两个 bot 互相刷屏。这条旧路径只用于被动回复伙伴 bot，与上面的主动群发收件人协议互不影响。
- **兼容补丁（可选）**：`compat/patch-dsh-im.mjs` 给 `@xmanrui/dsh-im` 打两处补丁——放行群里 @ 本机器人的 bot 消息，并把回复里的 `@昵称` 渲染成真 mention。已实测 5.14.1 与 5.16.1；补丁按目标版本里的精确代码匹配，匹配不到会报错而不是假装成功。版本升级会覆盖补丁，需要重新打。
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

   打完补丁后在 DSH 里重载 `@xmanrui/dsh-im` 或重启 DSH。已实测 `@xmanrui/dsh-im` 5.14.1 与 5.16.1；补丁不是版本无关的自动适配器，升级 dsh-im 后请重新运行，若上游代码结构变了会直接报错并保留原文件。

**卸载**

1. 在 DSH 插件管理里停用并移除 `dsh-bots-chart`（手工安装则从 profile 的依赖与 bundle 列表里去掉），重启 DSH。
2. 删除克隆下来的插件目录。
3. 按需删除 `<profile>` 下的 `dsh-pet-qq.state.json`、`dsh-pet-qq.config.json`（含密钥，不用时务必清掉）和 `dsh-qq-bots.compat*.json`。
4. 如果打过 dsh-im 兼容补丁，重新安装同版本 `@xmanrui/dsh-im` 可恢复原文件。
