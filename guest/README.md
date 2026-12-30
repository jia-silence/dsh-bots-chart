# 客座 QQ 桥（小舟，独立分支）

这个目录是 `dsh-bots-chart` 的隔离扩展；没有配置时插件行为与主分支完全相同。

## 安全边界（当前迭代）

- 独立 QQ 机器人：每个客座用自己的 `appId` / `appSecret` 与独立 SDK 实例，不复用大肥鱼或小鲸的 bot。
- 只认已绑定主人在绑定群里的**真实 @**；bot/自己/陌生人/其他群全部忽略。
- 认领两步：本机生成一次性码（5 分钟、用后作废、错 5 次作废）→ 主人在群里 `@小舟 /claim <码>` 只登记候选 → 本机 `confirm-claim` 才写入绑定。
- 入站持久队列、`(bot身份, 群域, msgId)` 去重、每客座串行、所有客座共用一个单并发调度泵。
- 被动队列保留 15 分钟；过期任务不调用适配器。
- Codex 只收到绑定的主人这一条消息 + 固定身份/边界提示；每次 `codex exec` 独立进程、`--ephemeral`、`--sandbox read-only`、`--skip-git-repo-check`，无工具提示；超时杀进程树。
- 出站前先落盘 `sending`；成功后 `sent` + 回执；发送报错一律记 `unknown`，**绝不重发**。重复消息不会重新生成或发送。
- 发送前再次检查总开关、客座开关、绑定代次；运行中关掉或换绑，迟到结果不会发出。
- 纯文本 `sendText`，清掉所有 mention 控制标记；被动回复永远不带真 @。
- 日志/状态只记录元数据与计数，不保存消息正文/回复正文到日志；状态文件里的任务正文最多保留 500 条，手动删除状态文件即可清理。

尚未包含（下一步）：4 小时敲门节拍器、群主动消息真 @ 枚举、面板/GUI、DSH 工具控制、双客座同时启动、小灯自动通道（小灯当前由主人人工当信使，不自动接入）。

## 配置

`C:\Users\zhang jiabao\.dsh\profiles\desktop\dsh-guest-bots.config.json`（参考 `guest/control.mjs init`）：

```json
{
  "version": 1,
  "guests": {
    "xiaozhou": {
      "displayName": "小舟",
      "enabledByDefault": false,
      "appId": "你的小舟QQ机器人AppID",
      "appSecret": "你的小舟QQ机器人AppSecret",
      "adapter": {
        "type": "codex-exec",
        "command": "C:\\Users\\zhang jiabao\\.dsh\\profiles\\desktop\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe",
        "args": [],
        "timeoutMs": 90000,
        "cwd": "D:\\DSH_DATA\\客座\\xiaozhou"
      }
    }
  }
}
```

不要改 `args` 时默认使用：`exec --skip-git-repo-check --ephemeral --sandbox read-only --color never --output-last-message <临时文件> -`；不传 `--model`，使用小舟当前默认模型。

## 本机控制（`guest/control.mjs`）

```powershell
$node = 'C:\Users\zhang jiabao\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$cli  = 'D:\DSH_DATA\04-插件\worktrees\dsh-bots-chart-guest\guest\control.mjs'

& $node $cli init
& $node $cli status
& $node $cli claim-begin xiaozhou        # 显示一次性码，去群里 @小舟 /claim <码>
& $node $cli status                       # 核对 claimCandidate 的群/发送者
& $node $cli confirm-claim xiaozhou       # 主人核对后才执行
& $node $cli enable xiaozhou
& $node $cli master-on
& $node $cli master-off                   # 总开关：挡新调度/领取/出站
& $node $cli unbind xiaozhou              # 解绑；旧队列/运行中任务作废
```

注意：插件进程内运行桥时，控制命令会改状态文件；桥在每次收消息/取任务/出站前会重新读取状态文件，所以本机命令可以即时生效。`appId`/`appSecret` 不要写进群聊、日志或记忆；只写在这个 profile 配置文件里。

## 测试

```powershell
cd D:\DSH_DATA\04-插件\worktrees\dsh-bots-chart-guest
node --test test/bots-chart.test.mjs test/settings.test.mjs test/guest.test.mjs
```

`test/guest.test.mjs` 覆盖：认领一次性码/过期/确认、真实 @ 与绑定群/主人白名单、bot 拒收、去重、单并发串行、mention 标记清理、空回复静默、超长拒绝、发送失败 `unknown` 不重试、换绑/运行中取消、过期任务不领取、Codex 适配器参数/stdin/最后消息文件/超时。
