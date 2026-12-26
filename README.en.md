# dsh-qq-bots

[中文](README.md) · Version 1.1.0

## Features

A standalone QQ bot channel split out of `dsh-pet-link`: the desktop pet "Da Fei Yu" talks through its own official QQ bot account, separate from the pet-link bridge.

- **Private and group chat**: connects to the official QQ bot gateway via `@tencent-connect/qqbot-nodejs`. Direct messages are accepted only from the first person who claims the bot; in groups only messages that @ the bot are handled.
- **To and from the pet**: forwards incoming text to dsh-pet's `/chat` and sends the pet's reply back to QQ. The `pet_qq_send` tool either sends literal text or asks the pet's own model and delivers its answer to the owner's private chat; `target: "group"` sends a proactive message to the claimed group instead.
- **Real @ mentions in proactive group messages**: group sends use `msg_type=2` Markdown, so leading `@小鲸` and/or `@主人` become real QQ mentions that notify each chosen recipient (one or both may be written). Only when neither is written does the bridge fall back to the request's `targets` (default: 小鲸). `selfAt` still means the pet wrote `@小鲸` herself; `groupProactiveOwnerAt`, `groupProactiveBothAt`, and `groupProactiveFallbackAt` are tracked separately. The plugin exposes `POST /dsh-qq-bots/api/group-proactive` (`{text, targets?}`) behind the host's authenticated local route for `dsh-pet-link` check-ins.
- **Multi-bot @**: allowlisted peer bots may @ this bot in a group. A leading `@nickname` in the reply becomes a real QQ mention; if a peer forgets it, the mention is added as a fallback. Ordinary replies and code blocks are left alone, which keeps two bots from looping.
- **Optional compatibility patch**: `compat/patch-dsh-im.mjs` patches `@xmanrui/dsh-im` 5.14.1 to allow group messages from bots that @ this bot and to render `@nickname` in replies as a real mention. Package upgrades overwrite it; re-run the patcher after upgrading.

## Install and uninstall

**Install**

1. Prepare DSH Desktop (this release targets 0.3.x), the dsh-pet pet plugin, and `dsh-pet-link` 2.2.0 or newer (it delivers messages to the pet).
2. Clone and install dependencies:

   ```powershell
   git clone https://github.com/jia-silence/dsh-qq-bots.git
   cd dsh-qq-bots
   npm install
   ```

3. In DSH plugin management, install this local folder as a bundle and enable it. Manually, add `"dsh-qq-bots": "file:D:/your/path/dsh-qq-bots"` to `dependencies` in the profile's `package.json` and enable the bundle.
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

5. Restart DSH. The `pet_qq_send` tool should appear and runtime state is written to `<profile>/dsh-pet-qq.state.json`.
6. Optional, only when using `@xmanrui/dsh-im` 5.14.1 and bidirectional bot @ in a group: copy `compat/dsh-im-compat.example.json` to `<profile>/dsh-qq-bots.compat.json`, fill in the member id for each `@nickname`, then run:

   ```powershell
   $env:DSH_PROFILE_DIR = "$env:USERPROFILE\.dsh\profiles\desktop"
   node compat/patch-dsh-im.mjs
   ```

   Reload `@xmanrui/dsh-im` in DSH or restart DSH. The patch targets 5.14.1 only; re-run it after upgrading dsh-im.

**Uninstall**

1. Disable and remove `dsh-qq-bots` in DSH plugin management (or remove it from the profile dependencies and bundle list), then restart DSH.
2. Delete the cloned plugin folder.
3. Optionally delete `<profile>/dsh-pet-qq.state.json`, `dsh-pet-qq.config.json` (contains secrets; remove it if unused), and `dsh-qq-bots.compat*.json`.
4. If you applied the dsh-im compatibility patch, reinstalling the same `@xmanrui/dsh-im` version restores the original files.
