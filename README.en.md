# dsh-bots-chart

[中文](README.md) · Version 1.3.0

## Features

A multi-bot chat bridge (formerly `dsh-qq-bots`; QQ is supported first): the desktop pet "Da Fei Yu" talks through its own official QQ bot account, separate from the pet bridge.

- **Private and group chat**: connects to the official QQ bot gateway via `@tencent-connect/qqbot-nodejs`. Direct messages are accepted only from the first person who claims the bot; in groups only messages that @ the bot are handled.
- **To and from the pet**: forwards incoming text to dsh-pet's `/chat` and sends the pet's reply back to QQ. The `bots_chart_send` tool (legacy name `pet_qq_send`) either sends literal text or asks the pet's own model and delivers its answer to the owner's private chat; `target: "group"` sends a proactive message to the claimed group instead.
- **Real @ mentions in proactive group messages**: group sends use `msg_type=2` Markdown, so leading `@小鲸` and/or `@主人` become real QQ mentions that notify each chosen recipient (one or both may be written). Only when neither is written does the bridge fall back to the request's `targets` (default: 小鲸). `selfAt` still means the pet wrote `@小鲸` herself; `groupProactiveOwnerAt`, `groupProactiveBothAt`, and `groupProactiveFallbackAt` are tracked separately. The plugin exposes `POST /dsh-bots-chart/api/group-proactive` (`{text, targets?}`) behind the host's authenticated local route for `dsh-pet-harness` (formerly `dsh-pet-link`) check-ins; the old prefix `POST /dsh-qq-bots/api/group-proactive` remains as a compatibility alias.
- **Proactive delivery receipts and today's counts**: each successful proactive private or group send appends a local receipt: timestamp, requested recipients, who was actually @-mentioned, whether the @ came from the message text or bridge fallback, and the platform's messageId. Only the latest 5 are kept (oldest to newest). Counts for today's private/group sends, group messages mentioning 小鲸/主人, and fallback sends reset at local midnight; cumulative counters are unchanged. Inspect them with `bots_chart_status` (legacy name `qq_bots_status`). No extra network requests or send-path changes; receipts contain no credentials.
- **Multi-bot @**: allowlisted peer bots may @ this bot in a group. A leading `@nickname` in the reply becomes a real QQ mention; if a peer forgets it, the mention is added as a fallback. Ordinary replies and code blocks are left alone, which keeps two bots from looping.
- **Optional compatibility patch**: `compat/patch-dsh-im.mjs` patches `@xmanrui/dsh-im` 5.14.1 to allow group messages from bots that @ this bot and to render `@nickname` in replies as a real mention. Package upgrades overwrite it; re-run the patcher after upgrading.
- **Tool rename and legacy names**: the primary tools are `bots_chart_send` and `bots_chart_status`; `pet_qq_send` and `qq_bots_status` remain as deprecated compatibility aliases backed by the same implementation. The internal module `qq-bridge.js`, the profile files `dsh-pet-qq.config.json`, `dsh-pet-qq.state.json`, `dsh-qq-bots.compat*.json`, and `DSH_QQ_BOTS_*` environment variables are unchanged so existing installs keep their credentials, claimed chats, and settings without migration.

## Install and uninstall

**Install**

1. Prepare DSH Desktop (this release targets 0.3.x), the dsh-pet pet plugin, and `dsh-pet-harness` 3.0.0 or newer (formerly `dsh-pet-link`; it delivers messages to the pet).
2. Clone and install dependencies:

   ```powershell
   git clone https://github.com/jia-silence/dsh-bots-chart.git
   cd dsh-bots-chart
   npm install
   ```

3. In DSH plugin management, install this local folder as a bundle and enable it. Manually, add `"dsh-bots-chart": "file:D:/your/path/dsh-bots-chart"` to `dependencies` in the profile's `package.json` and enable `dsh-bots-chart` in `dsh.profile.bundles`.
4. Create `<profile>/dsh-pet-qq.config.json` (usually under `%USERPROFILE%\.dsh\profiles\desktop`) with the QQ Open Platform bot credentials and allowlisted peers. **This file contains secrets; never commit it:**

   ```json
   {
     "enabled": true,
     "appId": "your bot AppID",
     "appSecret": "your bot AppSecret",
     "petId": "main",
     "allowedBotPeers": [
       { "name": "Da Fei Yu", "openid": "peer bot openid", "mentionId": "peer member id (defaults to openid)" }
     ]
   }
   ```

5. Restart DSH. The primary `bots_chart_send` and `bots_chart_status` tools should appear (legacy aliases `pet_qq_send` and `qq_bots_status` are also kept), and runtime state is written to `<profile>/dsh-pet-qq.state.json`.
6. Optional, only when using `@xmanrui/dsh-im` 5.14.1 and bidirectional bot @ in a group: copy `compat/dsh-im-compat.example.json` to `<profile>/dsh-qq-bots.compat.json`, fill in the member id for each `@nickname`, then run:

   ```powershell
   $env:DSH_PROFILE_DIR = "$env:USERPROFILE\.dsh\profiles\desktop"
   node compat/patch-dsh-im.mjs
   ```

   Reload `@xmanrui/dsh-im` in DSH or restart DSH. The patch targets 5.14.1 only; re-run it after upgrading dsh-im.

**Uninstall**

1. Disable and remove `dsh-bots-chart` in DSH plugin management (or remove it from the profile dependencies and bundle list), then restart DSH.
2. Delete the cloned plugin folder.
3. Optionally delete `<profile>/dsh-pet-qq.state.json`, `dsh-pet-qq.config.json` (contains secrets; remove it if unused), and `dsh-qq-bots.compat*.json`.
4. If you applied the dsh-im compatibility patch, reinstalling the same `@xmanrui/dsh-im` version restores the original files.
