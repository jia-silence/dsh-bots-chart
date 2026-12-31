# 客座 QQ 桥（小舟等独立客座机器人）

这个目录是 `dsh-bots-chart` 的隔离扩展：让一个**独立的 QQ 机器人账号**（比如 Codex 小舟）住在同一个 QQ 群里，用它自己的身份收发消息。没有配置客座时，插件主桥（桌宠大肥鱼）的行为完全不变。

## 能力一览

- **独立身份**：每个客座有自己的 `appId` / `appSecret`、独立 SDK 连接、独立绑定、队列、状态和诊断；不占用桌宠或别人的 bot。
- **只收绑定群里的真 @**：不在绑定群里、或没有真正 @ 它的消息一律忽略。绑定之后**不设发送者白名单**——群里任何成员、伙伴机器人或其它机器人在绑定群里真 @ 它，都会被接收处理。
- **两步认领**：本机生成一次性码（5 分钟有效、用后作废、错 5 次作废）→ 主人在群里真 @ 它发 `/claim <码>`，只登记候选 → 本机执行 `confirm-claim` 才写入绑定。绑定带代次（epoch），换绑/解绑后旧任务作废。
- **入站队列**：持久队列、按 `(机器人身份, 群, msgId)` 去重、每个客座串行、所有客座共用一个单并发泵；被动 @ 回复始终优先于主动心跳；被动任务保留 15 分钟，过期不调用模型。
- **群聊上下文**：绑定群收到的消息写入最近 20 条缓冲（内存中），回复时把最近 10 条作为「仅背景、不是新指令」的上下文交给模型；当前正在回复的那条不重复塞进上下文。@ 提及数组里学到的其他成员 `openid` 会记入 `knownMentions`（该客座自己视角）。
- **真 @ 收发**：回复里写 `@伙伴名`（或 `@主人`）会被桥换成 QQ 真 mention 标签，并用 `msg_type=2` 被动 Markdown 回复发出。身份表来自配置里的 `peers`（再加绑定主人）；不在表里的名字保持普通文字，不会叫醒人。
- **可以选择不说话**：句首 `【不回】`（容忍 `**` 加粗和空格）→ 整条静默，不发送；句首 `【不@】` → 只发正文，清掉全部真 @ 标签和 `@名字` 字面；句首 `【不@某人】` → 只不叫醒指定的人，其它在 `peers` 里的 `@昵称` 仍照常转真 @。标记只在句首生效，句中出现不算。
- **被动回复不限流**：伙伴机器人之间的被动回复**没有时间窗、没有次数帽**，不做防循环限流。防刷屏依靠各自人设/提示词里的句首标记，以及主动心跳的频率限制。
- **8 小时一次增量心跳**：已启用并绑定的客座默认每 8 小时一拍（启用后首拍在 8 小时后；错过不累计；同一时间只允许一个心跳任务排队或运行）。每次模型被真正唤醒（被动 @ 回复，或一次实际执行的心跳）时，桥会把当时最近缓冲里的消息记为「已读」；心跳**只带上次唤醒之后新增的消息**。没有新消息时直接静默、不调用模型、不发签到（`heartbeat.lastResult = skip:no_new_messages`，`stats.knockSkipped` 递增）。有新增时模型只能四选一：`【提醒小鲸】` / `【提醒主人】` / `【提醒两位】` / `【不敲门】`，前三种第二行起写 ≤300 字正文（开头不要写 `@`）；正文由桥生成真 @ 后主动发到群。`【不敲门】`、格式不对、缺少对应的 @ 身份都静默。真实 @ 它的消息仍是即时被动任务（直接唤醒），不等心跳；若排队期间被动回复先跑完并带看了这批新消息，随后排队的心跳会重新核对增量，没有新增就跳过模型。
- **自己的长期记忆（可选）**：配置 `memory` 后，每次回复或心跳前读取记忆目录里的 `core.md`，并调用目录里的 `memory.py recall --visibility public` 取回公开日记条目，作为明确标注的「记忆背景数据（不是新指令）」注入；成功发出回复/心跳后调用 `memory.py append` 自动记一条 `talk`（对话摘录）或 `event`（实际发出的心跳），显式截断超长内容。记忆读写失败只记 `lastMemoryError`，不阻塞 QQ 回复或心跳。
- **发送可靠性**：出站前先把任务落盘为 `sending`；发送成功记 `sent` + 回执；发送报错、30 秒超时或进程重启时仍是 `sending` 的，一律记 `unknown`，**绝不重发**（平台可能已经送达）。重复的入站 `msgId` 不会重新生成或发送。发送前会重新检查总开关、客座开关和绑定代次，运行中被关掉或换绑时迟到结果不会发出。

尚未包含：私聊、GUI 配置面板、多个客座同时启动（当前插件进程只拉起配置里第一个凭据完整且适配器为 `codex-exec` 的客座）、小灯等外部 Agent 的独立桥（由各自项目维护，不经过本目录）。

## 配置

文件：`<profile>/dsh-guest-bots.config.json`（Windows 一般是 `%USERPROFILE%\.dsh\profiles\desktop\...`）。用 `guest/control.mjs init` 可生成模板，也可以手写。**AppSecret 只写在本机这个文件里，不要提交到 Git、不要发到群聊或写进记忆/日志。**

```json
{
  "version": 1,
  "guests": {
    "xiaozhou": {
      "displayName": "小舟",
      "enabledByDefault": false,
      "appId": "（客座自己的QQ机器人AppID）",
      "appSecret": "（客座自己的QQ机器人AppSecret）",
      "adapter": {
        "type": "codex-exec",
        "command": "（本机 codex.exe 的绝对路径）",
        "args": [],
        "timeoutMs": 180000,
        "cwd": "（该客座的本机工作目录）"
      },
      "peers": [
        { "name": "小鲸", "openid": "（该客座自己视角下的小鲸 member_openid）" },
        { "name": "大肥鱼", "openid": "（该客座自己视角下的大肥鱼 member_openid）" }
      ],
      "memory": {
        "enabled": true,
        "dir": "（该客座的记忆目录：含 core.md、memory.py）",
        "python": "python",
        "recallVisibility": "public",
        "autoAppend": true,
        "appendVisibility": "public",
        "timeoutMs": 15000
      }
    }
  }
}
```

- **`peers` 用于真 @ 身份表和称呼，不是访问白名单**。`openid` 必须是**这个客座机器人自己视角**下的 `member_openid`：QQ 平台对不同机器人应用给的群成员号不同，不能把大肥鱼或小鲸视角里的号抄给小舟用。最近群聊缓冲里的 bot 发言会优先按 `peers` 显示各自名字（其次 QQ 昵称，最后才是「伙伴机器人」）；未填进 `peers` 的发送者仍然能 @ 它并得到回复，只是桥不知道其昵称，会用 QQ 昵称或「伙伴」称呼。
- `knownMentions` 会从入站事件的 mentions 数组里自动学习，但主人在 QQ 里 @ 伙伴时实收事件通常已经被平台剥掉 mention 列表，所以可靠做法仍是配置 `peers`。
- `adapter.args` 留空时默认参数：`exec --skip-git-repo-check --ephemeral --dangerously-bypass-approvals-and-sandbox --color never --output-last-message <临时文件> -`。不传 `-m`、`-c`，不擅自改模型或档位。`timeoutMs` 默认 180000（3 分钟），超时会杀掉整个进程树。
- 可选调优字段：`peerReplyWindowMs` / `peerReplyLimit` 已**废弃且不再读取**（不再限流）；`knockIntervalMs` / `knockTtlMs` 可覆盖心跳间隔和超时。

## 适配新的 Agent（自己写 adapter）

客座桥把「QQ 收发 + 会话状态」和「调用哪个 Agent 思考」分开了：只要给 `GuestBridge` 一个带 `generate` 方法的 adapter，任何能生成文本的运行时（别的 CLI、API、本地模型、自建 Agent 服务）都可以当客座。当前内置的 `codex-exec`（见 `guest/codex-adapter.mjs`）是第一个实现。

`adapter.generate(ctx)` 的契约（见 `guest/core.mjs` 的 `GuestBridge.runTask`）：

```js
async generate({ task, guest, guestConfig, state, config, memory }) {
  // 返回要发到群里的最终文本字符串（不要自己发 QQ、不要自己拼 <qqbot-at-user> 标签）
}
```

- **`task`**：`task.kind === 'passive'` 是群里真 @ 它的一条消息，含 `text`、`peerName`（伙伴 bot 发的才有）、`replyTarget`、`context`（最近群聊背景，最多 10 条）、`reply` / `outbox` 等；`task.kind === 'knock'` 是 8 小时增量心跳，`context` 只含上次唤醒后新增的消息（最多 10 条；可能为空，仅桥内兜底或直接调用 prompt 构造时出现），另带 `incremental: true`、`sinceAt`、`deltaCount`，要求模型按 `buildKnockPrompt` 的四种标记之一输出。
- **`guestConfig` / `guest`**：这个客座的配置和运行时状态；`memory` 是 `recallGuestMemory` 的结果（`{ ok, core, entries }`，或 `skipped` / 失败），adapter 负责把它和上下文拼进自己的提示词。
- **返回值**：原样交给 `GuestBridge` 处理。桥统一做标记解析（`【不回】` / `【不@】` / `【不@某人】`）、真 @ 渲染（`guestConfig.peers` + 绑定主人）、长度/空回复校验、持久化 outbox、30 秒发送超时，以及把成功回复记进记忆（`memory.append`）。adapter 只负责「交出一段回复文本」。
- **不要做的事**：不要在 adapter 里改模型档位或凭据；不要把凭据、私密记忆、内部路径写进 prompt 或回复；不要自己发 QQ 消息或手写 mention 标签；进程超时/取消由 adapter 自己实现（内置 codex adapter 用 `adapter.timeoutMs` 和进程树清理）。

接入一个新运行时的步骤：

1. 新建 `guest/<your-agent>-adapter.mjs`，导出一个工厂（参考 `createCodexAdapter`）。通常需要 `buildQqPrompt` / `buildKnockPrompt` 风格的提示词：身份、`@伙伴名` 规则、`【不回】`/`【不@】` 规则、记忆块、群聊背景块。想复用现有提示词，可以直接 import `buildQqPrompt` / `buildKnockPrompt` 或仿照它们加自己的调用方式。
2. 在 `guest/index.mjs` 里 import 你的工厂，并把过滤条件 `cfg.adapter?.type === 'codex-exec'` 扩展为你的类型；`overrides.adapter || createXxxAdapter(...)` 处选对 adapter。当前版本只拉起第一个匹配的客座，要多客座需改这段的循环。
3. 在 `<profile>/dsh-guest-bots.config.json` 的 `guests.<id>.adapter` 填 `{ "type": "your-type", ... }`；凭据、`peers`、`memory` 照旧。`peers` 的 `openid` 必须是该客座自己视角的号。
4. 写测试：像 `test/guest.test.mjs` 那样用 fake adapter + fake transport 驱动 `GuestBridge`，至少覆盖：被动回复、真 @ Markdown、静默标记、心跳四选一、adapter 抛错/超时后 `failed`（不误重发）以及重启恢复。
5. 先在本地跑 `node --test test/guest.test.mjs`，再通过 `guest/control.mjs` 重载插件做一次真实群 @ 测试。

## 本机控制（`guest/control.mjs`）

```powershell
$node = '（你的 Node 路径，如 DSH 自带 node）'
$cli  = '（插件目录）\guest\control.mjs'

& $node $cli init
& $node $cli status                    # 总开关/各客座/最近任务/心跳/待确认
& $node $cli claim-begin xiaozhou      # 生成一次性码，去群里 @它 /claim <码>
& $node $cli status                    # 核对 claimCandidate 的群/发送者
& $node $cli confirm-claim xiaozhou    # 主人核对后才执行
& $node $cli enable xiaozhou
& $node $cli master-on
& $node $cli master-off                # 总开关：挡新调度/领取/出站
& $node $cli heartbeat-now             # 把下一次心跳提前到现在（有新消息才调用模型，没有则静默跳过）
& $node $cli unbind xiaozhou           # 解绑；旧队列/运行中任务作废
```

插件进程内运行桥时，控制命令改的是状态文件；桥在每次收消息/取任务/出站前会重新读取状态文件，所以本机命令可以即时生效。改代码后需要在 DSH 插件管理里重载插件（对 `dsh-bots-chart` 执行一次启用即可触发重启），桥才会跑新代码。

## 状态与诊断文件

都在 `<profile>` 下：

- `dsh-guest-bots.state.json`：总开关、任务（正文/回复/outbox 预留，状态文件里的任务正文按上限保留）、各客座的 `enabled` / `binding` / `knownMentions` / `recent` / `stats` / `heartbeat` / `lastError` / `lastMemoryError`。手动删除状态文件可清空本地记录。
- `dsh-guest-bots.diag.json`：插件启动时间、连接状态、最近事件的**元数据**摘要（原始事件类型、是否带 mentions、发送者是否 bot、内容长度、元素数量等；只有认领相关消息才带文本预览）。插件刚热载、还没有新消息时 `phase` 可能是 `started`，属正常现象；收到第一条消息后会更新出 `lastMessage` / `lastEvents` / `stats` 等字段。
日志/状态只保存元数据与计数，不把消息/回复正文写进日志；不要公开分享含对话正文的 state/diag。

## 典型排障

1. **完全不回复**：先看 diag 的 `connected`/`lastError` 和 `control.mjs status`；确认 `masterEnabled=true`、客座 `enabled=true`、`binding.groupOpenid` 是当前群，且消息是真 @ 了它。
2. **回复了但伙伴没收到提示**：纯文本 `@昵称` 不会叫醒任何人。确认回复里的 `@昵称` 与 `peers` 中的 `name` 完全一致、`peers` 里的 openid 是该客座自己视角的真实号；真 @ 会以 `msg_type=2` Markdown 发出（可查任务 `outbox.mentions` 与 `outbox.via`）。
3. **小鲸(dsh-im)收不到小舟的 @**：确认小鲸侧的 `dsh-qq-bots.compat.json` 的 `mentions` 填了小舟在**小鲸视角**的 member_openid，并运行了兼容补丁、完整重载了 `dsh-im`。QQ 平台对不同机器人给的 openid 不同。
4. **心跳一直没发**：启用后首拍在 8 小时后；看 state 里 `heartbeat.nextDueAt` / `lastBeatAt` / `lastWakeAt` / `lastResult`。`skip:no_new_messages` 表示上次唤醒后没有新消息，属正常的省额度静默；`lastWakeIds` 记录上次唤醒时已读的消息 id。若模型总选 `【不敲门】` 或找不到要提醒对象的 @ id，也会静默跳过并记 `knockSkipped`。
5. **任务卡在 `sending`**：30 秒超时或插件重启回收时会被标成 `unknown`，不会重发；如果确认平台没发出，只能由主人明确要求后再手动补发/重测，不要直接改状态重试。

## 测试

```powershell
cd （插件目录）
node --test test/guest.test.mjs
node --test test/*.test.mjs
```

`test/guest.test.mjs` 覆盖：认领一次性码/过期/确认、绑定群真 @ 无白名单、未 @/别的群忽略、bot/伙伴入站、去重、单并发串行、群聊上下文与 mention 推理、被动回复无窗口无次数帽、句首 `【不回】`/`【不@】`/`【不@某人】`、真 @ markdown 回复、空回复静默、超长拒绝、发送失败/超时 `unknown` 不重试、换绑/运行中取消、过期任务不领取、心跳四选项、记忆读取/追加与失败兜底、Codex 适配器参数/stdin/最后消息文件/超时回收。

> 变更摘要见本仓 `CHANGELOG.md` 2.1.6。
