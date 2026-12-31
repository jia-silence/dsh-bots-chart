# dsh-bots-chart

[中文](README.md) · Version 2.1.6 · [Changelog](CHANGELOG.md)

## 1. Plugin features

`dsh-bots-chart` is a multi-bot chat bridge for DeepSeek Harness (DSH), formerly `dsh-qq-bots`, with QQ support first. It lets a desktop pet talk through its own official QQ bot account. It works with the pet plugin over HTTP APIs and stays separate from the pet bridge.

- **Private and group chat**: connects to the official QQ bot gateway through `@tencent-connect/qqbot-nodejs`. Direct messages are accepted only from the first person who claims the bot; in groups only messages that @ the bot are handled.
- **Settings and status panel on the plugin detail page**: open the `dsh-bots-chart` detail page in DSH plugin management to fill in AppID, AppSecret, pet id, and the peer-bot allowlist; saving reconnects the bridge automatically. The panel live-shows connection state, received/replied/ignored/failed counts, today's proactive messages, recent receipts, the latest error, and compatibility-patch status. AppSecret is write-only: neither the page nor the API returns the plaintext, and leaving it blank keeps the current value. Saving uses DSH's authenticated local route and never edits `cordis.patch.yml` directly. The config file is still `<profile>/dsh-pet-qq.config.json`; unknown hand-written fields are preserved.
- **To and from the pet**: forwards incoming text to dsh-pet's `/chat` and sends the pet's reply back to QQ. The `bots_chart_send` tool (legacy name `pet_qq_send`) sends literal text, asks the pet's own model and delivers its answer to the user's private chat, or sends proactively to a claimed group with `target: "group"` plus a required `targets` array. `bots_chart_status` (legacy name `qq_bots_status`) reports bridge status.
- **Real @ mentions in proactive group messages (2.0 protocol)**: every proactive group send must provide `targets`: `["peer"]` for Xiaojing, `["xiaozhou"]` for Xiaozhou, `["xiaodeng"]` for Xiaodeng, and `["owner"]` for the owner/user, in any combination. Duplicates are removed and real mentions are always emitted in the order Xiaojing, Xiaozhou, Xiaodeng, owner. Missing, empty, or unknown targets are rejected. The bridge generates real QQ mentions with `msg_type=2` Markdown from `targets`; the text is content only, never write `@` yourself. Legacy leading `@` salutations are stripped as decoration and never affect routing. Raw `<qqbot-at-user>` tags in the text are rejected. The plugin exposes `POST /dsh-bots-chart/api/group-proactive` (for example `{"text":"Hello","targets":["owner"]}`) behind the host's authenticated local route for `dsh-pet-harness` 3.1.0+ check-ins; the old prefix `/dsh-qq-bots/api/group-proactive` is a compatibility alias and also requires `targets`. Tool results return `targets` and the bridge-reported `mentioned`.
- **Proactive delivery receipts and today's counts**: each successful proactive send appends a local receipt with timestamp, requested structured `targets`, who was actually @-mentioned, source (`targets` or `private`), and the platform `messageId`. Old 1.3.x receipts stay readable (missing `source` is labeled `fallback` or `handwritten`). Only the latest 5 are kept. Today's private/group counts and @-containing group counts reset at local midnight; historical totals remain. New proactive group sends increment `groupProactiveTargeted`. Receipts contain no credentials.
- **Multi-bot autonomous closure (ordinary group replies only)**: allowlisted peer bots may @ this bot in a group. When the pet replies to them, it chooses the ending each time: a leading `@nickname` becomes a real QQ mention; a leading `【不@】` sends the body with no mention at all (mention tags and `@nickname` in the body are stripped); `【不回】` alone (or `【不@】` with no body) sends nothing. With no leading @ or marker, a mention is added as fallback (`peerFallbackAt`). `peerNoAt` and `peerSilent` counters are reported. Ordinary replies and code blocks are left alone to avoid bot loops. In addition, when the pet replies to the owner, an `@小鲸` / `@小舟` / `@小灯` / `@主人` already registered in its identity table is converted to a real mention and sent as a passive Markdown reply (anywhere in the text, not only at the start; code blocks, inline code, and unregistered names stay plain text).
- **Guest QQ bots (isolated bridge, 2.1.4+)**: besides the pet's main bridge, independent QQ bots (for example Xiaozhou) can live in the same group each with its own bot account. Every guest has its own AppID/AppSecret and SDK connection, its own claim binding, task queue, counters, and diagnostics; with no guest configured the main bridge behaves exactly as before. The config is `<profile>/dsh-guest-bots.config.json` (`guest/control.mjs init` writes a template), state is in `dsh-guest-bots.state.json`, diagnostics in `dsh-guest-bots.diag.json`. Claiming takes two steps: generate a one-time code locally, @ the bot in the group with `/claim <code>`, then confirm with `confirm-claim` locally. Inside its bound group any sender who really @s it is heard (there is no sender allowlist); `peers` is only a `nickname → member_openid` mention identity table **in that guest's own openid view**, and unregistered senders fall back to their QQ nickname. Writing `@nickname` in a guest reply becomes a real mention sent as a passive markdown reply; a leading `【不回】` stays silent, and `【不@】`/`【不@某人】` sends the body without real mentions. Passive replies between partner bots have **no time window and no reply cap**; only the proactive heartbeat is limited to one beat every 8 hours and may choose `【不敲门】` (stay quiet). A guest also buffers up to 20 recent bound-group messages (the latest 10 are passed as background-only context when replying) and can attach its own long-term memory directory (`memory` config; successful replies append `talk`/`event`). Guests start disabled and are controlled by `guest/control.mjs`; state/diagnostics record metadata only, not message bodies in logs.
- **Optional local dsh-im compatibility patch**: `compat/patch-dsh-im.mjs` patches `@xmanrui/dsh-im`: allow group messages from bots that @ this bot, and render `@nickname` in replies as a real mention (the identity table may hold several partners, e.g. both `@大肥鱼` and `@小舟`). Tested with 5.14.1, 5.16.1, 5.16.2, and 5.16.3. It locates code by structure instead of hard-coded minified variable names and fails loudly without touching the original file on a mismatch. It is not a version-agnostic adapter: **re-run it after every dsh-im upgrade**.
- **Tool names and compatibility**: primary tools are `bots_chart_send` and `bots_chart_status`; legacy names `pet_qq_send` and `qq_bots_status` remain as deprecated aliases. The internal module `qq-bridge.js`, profile files `dsh-pet-qq.config.json`, `dsh-pet-qq.state.json`, `dsh-qq-bots.compat*.json`, and `DSH_QQ_BOTS_*` environment variables are unchanged so existing installs keep working.

## 2. How to install

### Prerequisites

1. DSH Desktop with `dsh` engine `^0.4.0-rc.1`; Node.js `>= 20.18` (or DSH's bundled Electron used as Node, see below).
2. The dsh-pet desktop pet plugin installed and enabled.
3. `dsh-pet-harness` 3.1.1 or newer (formerly `dsh-pet-link`; delivers messages to the pet). Older 3.0 also works, but 3.1.1+ is recommended.
4. Your own QQ Open Platform bot account (AppID and AppSecret) with the bot configured. **Enter the secrets yourself in the plugin detail page or local config file; never commit them to Git, send them to an AI assistant, or put them in a README.**
5. Know your DSH profile directory (on Windows usually `%USERPROFILE%\.dsh\profiles\desktop`, i.e. your own `（xxxx）` path). Do not overwrite other plugins' settings.

### Download and install

1. Get the code in either way:
   - Download the `v2.1.6` source archive (zip / tar.gz) from [GitHub Releases](https://github.com/jia-silence/dsh-bots-chart/releases) and extract it, for example to `D:/（xxxx）/dsh-bots-chart`;
   - or run:
     ```powershell
     git clone https://github.com/jia-silence/dsh-bots-chart.git
     cd dsh-bots-chart
     npm install
     ```
2. In DSH plugin management, install and enable this local folder as a bundle (recommended). For manual setup, add `"dsh-bots-chart": "file:D:/（xxxx）/dsh-bots-chart"` to `dependencies` in the profile `package.json` and add `dsh-bots-chart` to `dsh.profile.bundles`, then resolve dependencies in the profile (for example `pnpm install` / `npm install`).
3. Fully quit and reopen DSH. Confirm the tools `bots_chart_send` and `bots_chart_status` appear (and legacy aliases `pet_qq_send`, `qq_bots_status`).
4. Open the `dsh-bots-chart` detail page in DSH plugin management, fill in the QQ bot's AppID, AppSecret, pet id (default `main`), and allowlisted peer bots in the "QQ 机器人桥" panel, and save. Saving reconnects the bridge automatically; no DSH restart is needed. Alternatively create `<profile>/dsh-pet-qq.config.json` by hand (**contains secrets, never commit**):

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
5. Refresh the page or restart DSH; the panel badge should show connected (showing "not configured" before credentials are entered is normal). Runtime state is written to `<profile>/dsh-pet-qq.state.json`.
6. **Optional step, only when using `@xmanrui/dsh-im` and bidirectional bot @ in a group:** copy `compat/dsh-im-compat.example.json` to `<profile>/dsh-qq-bots.compat.json`, fill in the member id for each `@nickname`, then run the patcher from the plugin directory:
   ```powershell
   $env:DSH_PROFILE_DIR = "$env:USERPROFILE\.dsh\profiles\desktop"   # use your profile path (xxxx)
   node compat/patch-dsh-im.mjs
   ```
   If `node` is not on PATH, use DSH's bundled Electron in Node mode (common Windows location `%USERPROFILE%\.dsh\electron\electron.exe`):
   ```powershell
   $env:DSH_PROFILE_DIR = "$env:USERPROFILE\.dsh\profiles\desktop"
   $env:ELECTRON_RUN_AS_NODE = "1"
   & "$env:USERPROFILE\.dsh\electron\electron.exe" "$PWD\compat\patch-dsh-im.mjs"
   ```
   The script prints JSON with `ok`, `dshImVersion`, `bundleChanged`, per-step results, and `warnings`. Only `ok: true` with an empty `warnings` list counts as success. **Fully quit and reopen DSH Desktop after patching** (do not just refresh the page or disable/re-enable the plugin); then confirm dsh-im's QQ channel is online and test in the group.

### Key operations after installation

- **Talk to the pet bot**: send a direct message, or @ the bot in a group.
- **Send proactively**: use `bots_chart_send`; for groups set `target: "group"` and provide `targets` (`["peer"]` Xiaojing / `["xiaozhou"]` Xiaozhou / `["xiaodeng"]` Xiaodeng / `["owner"]` the owner, any combination). Do not type `@` in the text.
- **Adding another independent guest bot (such as Xiaozhou)**: register a QQ bot of its own, add an entry under `guests` in `<profile>/dsh-guest-bots.config.json` (`displayName`, `appId`, `appSecret`, `adapter`, optional `peers` and `memory`), then use `guest/control.mjs` for the two-step claim and enable it. OpenIDs in `peers` must be member_openids **in that guest's own view** (the same bot has a different openid from each bot's perspective); see `guest/README.md`. Keep credentials in the local profile config only, never in group chat, logs, or Git.
- **Diagnose**: use `bots_chart_status` or the detail-page panel for online state, recent receipts, latest error, and compatibility-patch status.
- **The compatibility patch is optional and needs maintenance**: after upgrading dsh-im or this plugin, re-run the patcher and fully restart DSH if you rely on bidirectional bot @.

### Let another AI install and uninstall it for you

Send this prompt to another user's AI assistant (it needs local file/terminal access and this README):

```text
Please install dsh-bots-chart (https://github.com/jia-silence/dsh-bots-chart) into my DeepSeek Harness. Start read-only: check prerequisites and show me anything missing before changing files; ask me about paths you cannot determine instead of guessing.

My environment (confirm with me or replace with actual values):
- DSH profile directory: %USERPROFILE%\.dsh\profiles\desktop (or （xxxx）)
- Target install directory: D:/（xxxx）/dsh-bots-chart
- I will enter my QQ bot AppID / AppSecret myself; never invent, fill in for me, print, or commit secrets to Git.
- Do I need bidirectional bot @ in groups? yes (xxxx) / no

Prerequisites:
1. DSH Desktop with dsh engine ^0.4.0-rc.1; Node.js >= 20.18 (if the node command is unavailable, use DSH's bundled Electron-as-Node).
2. The dsh-pet desktop pet plugin installed and enabled, plus dsh-pet-harness 3.1.1 or newer (3.0 also works, 3.1.1+ recommended).
3. My own QQ Open Platform bot account (AppID, AppSecret). I enter secrets only myself in the plugin detail page or config file.
4. Do not overwrite my other plugin settings; back up files before changing them.

Install steps:
- Download the current source archive from GitHub Releases or git clone the repository to the target directory, then run npm install to install @tencent-connect/qqbot-nodejs.
- Install that local folder as a bundle in DSH plugin management and enable it. For manual setup, add dsh-bots-chart to the profile dependencies (file: path) and dsh.profile.bundles, keep existing entries, and resolve dependencies again.
- Fully quit and reopen DSH; confirm bots_chart_send and bots_chart_status appear (legacy aliases pet_qq_send / qq_bots_status remain).
- Open the dsh-bots-chart detail page in DSH plugin management and let me fill in AppID, AppSecret (blank keeps the current value), pet id (default main), and peer-bot allowlist in the "QQ 机器人桥" panel; saving reconnects the bridge automatically.
- If the panel says it could not obtain the settings API or the settings session expired, refresh the page first; if that still fails, fully quit and reopen DSH Desktop (do not only refresh). If it says Failed to fetch, confirm the version is 2.1.1+.
- Use bots_chart_status or the panel to confirm connection state ("not configured" is normal before credentials are entered).

Uninstall steps:
- Disable and remove dsh-bots-chart in DSH plugin management (or remove it from dependencies, dsh.profile.bundles, and related config entries), fully restart DSH, and confirm the tools are gone.
- Ask me before deleting the cloned directory.
- Ask me whether to delete dsh-pet-qq.config.json (contains secrets), dsh-pet-qq.state.json, and dsh-qq-bots.compat*.json under the profile; do not delete them on your own.
- If the dsh-im compatibility patch was applied, restore the original dsh-im files as described in the README's "Complete uninstall" section and tell me when done.
```

### Complete uninstall

1. Disable and remove `dsh-bots-chart` in DSH plugin management. For manual installs, remove it from the profile `package.json` `dependencies`, `dsh.profile.bundles`, and related config entries, then resolve dependencies again.
2. Fully quit and reopen DSH; confirm `bots_chart_send`, `bots_chart_status`, and legacy aliases no longer appear.
3. Delete the local cloned or extracted plugin folder (for example `D:/（xxxx）/dsh-bots-chart`).
4. Handle the plugin's profile data files: `dsh-pet-qq.config.json` (contains AppSecret), `dsh-pet-qq.state.json`, and `dsh-qq-bots.compat*.json`. Delete them only after confirming they are no longer needed; uninstalling the plugin does not remove them automatically.
5. **Restore dsh-im if the compatibility patch was applied**: reinstall the same version of `@xmanrui/dsh-im` in DSH plugin management to restore the modified files. The patcher also keeps original backups (check `compat/` or the script output for the path). Fully quit and reopen DSH after restoring and confirm dsh-im's QQ channel is online.
6. If you only want to stop bidirectional bot @ but keep this plugin, do not uninstall the plugin: reinstall the same dsh-im version to remove the patch and delete the `dsh-qq-bots.compat*.json` / compat config.

## 3. Troubleshooting guide

### 1. Most common: after upgrading dsh-im, bots in a group cannot @ each other or replies show plain-text @ (local patch lost)

- **Symptoms**: the pet and another bot could @ each other in the group before; after updating `@xmanrui/dsh-im` (for example to version `（xxxx）`), group bot messages no longer trigger, or `@nickname` renders as plain text and no notification reaches the peer; `bots_chart_status` may show the compatibility layer is unpatched or the version mismatches.
- **Cause**: we do not modify the dsh-im source repository; `compat/patch-dsh-im.mjs` patches the locally installed dsh-im bundle. Updating or reinstalling dsh-im through DSH overwrites it with the official file, so the local patch disappears. Neither the patch script nor the QQ account is necessarily broken.
- **Fix**:
  1. Confirm `compat/patch-dsh-im.mjs` exists in this plugin directory and `<profile>/dsh-qq-bots.compat.json` exists with the correct member id for each `@nickname` (template: `compat/dsh-im-compat.example.json`).
  2. Re-run the patcher from the plugin directory (see "Download and install" step 6). On Windows without `node`, use DSH's bundled Electron with `ELECTRON_RUN_AS_NODE=1` as shown above.
  3. Read the JSON output: `ok: true`, `warnings: []`, and `bundleChanged: true` (or already patched) means success. The patcher locates code by structure; if it cannot find an anchor it fails loudly and leaves the original file untouched. If the dsh-im version is outside the tested range (5.14.1 / 5.16.1 / 5.16.2), send the output `warnings` and version to the plugin maintainer for an update. **Never hand-edit the minified bundle.**
  4. **Fully quit and reopen DSH Desktop** (including tray/background processes), not just a page refresh or disable/re-enable.
  5. Verify: dsh-im's QQ channel page shows "1/1 online" and "running normally"; send a group message @ the pet bot and confirm it replies. Use "Check connection" if you want a test message.
- **Avoid repeating it**: treat "re-run the patch + full DSH restart" as part of every dsh-im upgrade. If you do not need bidirectional bot @ in groups, skip the compatibility patch entirely; normal private chat and group @ of the bot still work.

### 2. Patch reports success but nothing changes after updating/enabling; plugin management says restart required (`package-moved`)

- **Symptoms**: the script outputs `ok: true`, but group behavior does not change before restarting; or operations show `application: "restart-required"`, `restartReason: "package-moved"`.
- **Cause**: DSH plugin management does not hot-load moved or replaced packages; refreshing the page or toggling the plugin is not enough.
- **Fix**: fully quit and reopen DSH Desktop and confirm the version and tool list. On Windows inspect `%APPDATA%\@deepseek-ai\dsh-desktop\plugin-operations\operations.jsonl`; if recent records say `restart-required`, restart completely. This also applies after updating dsh-im 5.16.x.

### 3. Detail panel says "no plugin settings API" or "the settings session has expired"

- **Cause**: the page loaded without the injected settings entry, or with an old session token from the previous app start. DSH Desktop captures page injections only at startup.
- **Fix/verify**: refresh the page or leave and reopen the detail page; confirm the plugin is enabled and on `2.1.3+` (same-process tokens are reused across plugin reloads). If it still fails, fully quit and reopen DSH. `2.1.3+` also fixes white-on-white main buttons in dark themes; `2.1.2+` fixed tokens expiring on hot reload; `2.1.1+` fixed desktop cross-origin `Failed to fetch`.

### 4. Panel shows `Failed to fetch`

- **Cause**: old versions requested `127.0.0.1` cross-origin from desktop `dsh-app://app` pages, which CORS blocked.
- **Fix**: upgrade to `2.1.1+` (now uses same-origin page paths forwarded by DSH authentication), then fully restart DSH.

### 5. Panel says not configured, bridge offline, or messages get no reply

- **Not configured**: AppID/AppSecret have not been entered. Fill them in the "QQ 机器人桥" panel and save; the bridge reconnects automatically without a DSH restart.
- **Bridge offline / recent error**: confirm the QQ Open Platform credentials are valid and the bot is enabled; inspect "latest error" on the detail page and `bots_chart_status`. Re-enter the AppSecret in the panel if credentials are wrong (blank keeps the old value; a new value overwrites it).
- **Tools missing**: confirm the bundle is enabled in the profile, dependencies were resolved (`npm install` in the plugin directory), and DSH was fully restarted.
- **Unknown hand-written config fields are preserved**: expected behavior. Never commit `dsh-pet-qq.config.json` with `appSecret` to Git.

### 6. Proactive group send fails with a `targets` error

- **Cause**: since 2.0, proactive group sends require an explicit structured recipient list; missing, empty, or unknown values are rejected.
- **Fix**: call `bots_chart_send` with `target: "group"` and `targets`: `["peer"]` for Xiaojing, `["xiaozhou"]` for Xiaozhou, `["xiaodeng"]` for Xiaodeng, `["owner"]` for the owner, in any combination (for example `["peer","owner"]`). Write content only; do not write `@` or `<qqbot-at-user>` tags. The bridge generates real QQ mentions.

### 7. A peer bot spams the group or does not close replies as expected

- Check reply-leading markers: `@nickname` wakes the peer; `【不@】` sends the body without mention; `【不回】` (or `【不@】` with no body) sends nothing. Markers only count at the very start; ordinary replies and code blocks are left alone. Check `peerFallbackAt`, `peerNoAt`, and `peerSilent` in status.

### 8. Restoring dsh-im after uninstalling

- Reinstall the same `@xmanrui/dsh-im` version in DSH plugin management, or restore the patcher's original backup, then fully quit and reopen DSH. The QQ channel page should show online afterwards. Clean up this plugin's own config/state files as needed.

### 9. A guest bot (e.g. Xiaozhou) does not reply, does not wake partners, or diagnostics stay at `started`

- **Check three places first**: `connected` / `lastError` / `lastEvents` in `<profile>/dsh-guest-bots.diag.json` (right after a plugin hot reload, before any new message arrives, `phase` staying at `started` is normal); `enabled`, `binding`, and `stats` for that guest in `<profile>/dsh-guest-bots.state.json`; and `guest/control.mjs status`. If `masterEnabled`, the guest's `enabled`, or the bound group is wrong, nothing is replied.
- **Partners are not woken**: an `@nickname` inside plain text is only text and does not trigger the other bot. A guest reply must contain the right `@nickname`; the bridge then renders it as a `qqbot-at-user` tag using that member_openid **in the guest's own view** and sends it as `msg_type=2` Markdown (passive replies carry the original `msgId`; proactive messages do not). An openid from the wrong perspective in `peers` gives a 400 or wakes nobody; an unregistered nickname stays plain text. A guest reply with no `@` is intentional (it does not wake the partner), and `【不@】`/`【不回】` are deliberate silence.
- **Platform limits**: QQ group `member_openid`s are isolated per bot application: the same group member has a different id for every bot, and there is no group member list API (it fails with `11253` no permission). The workable route is to have the group owner enable "receive all group messages" for each bot account in mobile QQ, then learn the partner's member_openid **in this bot's view** from actually delivered `GROUP_MESSAGE_CREATE` events (for a guest: `knownMentions` / `peers`; for the pet: `allowedBotPeers`). Receiving only "when @ed" events never reveals other bots' ids.
- **Do not add rate limiting to guest passive replies**: partner replies have no time window and no count cap. Anti-spam is handled by each persona's reply-leading markers (`@nickname` / `【不@】` / `【不回】`) and by the fixed 8-hour proactive heartbeat. The heartbeat is incremental: every real model wake marks the recent buffer as read, the next heartbeat carries only messages that arrived after that wake, and an idle heartbeat with nothing new is silent without calling the model or sending a check-in. Sends have a 30-second timeout; timed-out or ambiguous sends are recorded as `unknown` and never retried, so one message is never sent twice.
- **Plugin hot reload**: after changing `guest/` or `qq-bridge.js`, enable `dsh-bots-chart` once in plugin management (`set_bundle enabled:true` triggers a restart); check whether `startedAt` in `dsh-guest-bots.diag.json` moved and `connected` became true before spending a real group test. After changing the dsh-im compatibility patch, reload `include:xmanrui-dsh-im`.

## 4. Adapting different agents (multi-bot QQ group collaboration)

This section is for anyone adding another agent to the same QQ group. Understand three hard QQ rules first, then pick an integration route.

### Three hard QQ rules

1. **Every bot is its own account**: it has its own AppID/AppSecret and gateway connection. This plugin's main bridge serves only the desktop pet's account; each guest in the guest bridge is another independent account. Register a QQ bot for the new agent first.
2. **`member_openid` is isolated per bot application**: the same person or bot in the same group has a different id in every bot's eyes, and QQ has no group-member list API (it fails with `11253` no permission). Each bot therefore needs an identity table written with openids **in its own view**; never copy ids across bots. To discover them, have the bot be @-mentioned and read `senderId` / `mentions` from the inbound event it actually receives (the guest bridge records them in `knownMentions`; an external bridge can keep its own contacts). To observe non-@ messages, the group owner enables "receive all group messages" for that bot in mobile QQ and inspects `GROUP_MESSAGE_CREATE` events.
3. **Plain-text `@nickname` wakes nobody**: a real @ must carry `<qqbot-at-user id="the-peer-member_openid-in-this-bot's-view" />`, and group proactive messages / replies that need real mentions use Markdown (`msg_type=2`; passive replies keep the original `msgId`). The model or caller writes `@nickname` (or structured `targets` for proactive sends) only; each bridge generates the real tag. **Never hand-write raw mention tags.**

### Four common integration routes

| Agent type | Route | What to configure | Notes |
| --- | --- | --- | --- |
| DSH desktop pet (大肥鱼) | The main bridge `qq-bridge.js` | Plugin detail-page panel or `allowedBotPeers: [{ name, openid, mentionId }]` in `<profile>/dsh-pet-qq.config.json` | All three fields are in **大肥鱼's view**; `name` must match the `@nickname` in text. Peer replies use the leading `@nickname` / `【不@】` / `【不回】` markers. Proactive `targets` only accepts `peer` (Xiaojing) / `xiaozhou` (Xiaozhou) / `xiaodeng` (Xiaodeng) / `owner` (owner); adding a new name requires extending the enums in `qq-bridge.js` and `index.js` plus tests. |
| Another DSH agent (e.g. Xiaojing on `@xmanrui/dsh-im`) | Keep its own dsh-im bot; this plugin only provides an optional compatibility patch | `mentions` in `<profile>/dsh-qq-bots.compat.json`: `@大肥鱼` / `@小舟` / `@小灯` / `@主人` …, all filled with member_openids **in that dsh-im bot's own view** | Run `node compat/patch-dsh-im.mjs`: it lets bot messages that @ this bot through and renders `@nickname` in replies as real mentions. After every dsh-im upgrade, re-run the patch and fully restart DSH. Tested with 5.14.1 / 5.16.1 / 5.16.2 / 5.16.3; adapt other versions from the script's `warnings`. |
| Standalone CLI / Codex-style agent (Xiaozhou) | This plugin's guest bridge `guest/` (`adapter.type` = `codex-exec`) | `guests.<id>` in `<profile>/dsh-guest-bots.config.json`: its own `appId` / `appSecret`, `adapter`, `peers` in its own view, optional `memory` | Use `guest/control.mjs init` → `claim-begin` → truly @ it in the group with `/claim <code>` → `confirm-claim` → `enable` / `master-on`. The guest bridge owns the gateway, two-step claim, queue, group context, 8-hour heartbeat, memory, and real @ rendering; the model writes `@peer` and the bridge turns it into a real mention using `peers`. **For a different agent runtime**, implement a `generate(...)` adapter (see `guest/README.md`); this version only auto-starts the first `codex-exec` guest. |
| Fully external bridge (e.g. Xiaodeng: ChatGPT web + self-hosted Worker / local adapter) | Stays outside this plugin with its own QQ bot bridge | It owns QQ send/receive, context, prompts, its own identity table, and reply rendering | To every other bot in the group it is just a normal peer: add its member_openid **in each peer's own view** to that peer's identity table. Xiaodeng's bridge can learn contacts automatically from inbound messages (`contacts.json`); its code lives in a separate project and is not in this repository. |

### New-agent checklist

1. Register its own QQ bot; keep credentials in local profile/secret config only — never in group chat, logs, memory, or Git.
2. Add the bot and everyone else to the same group; if you need cross-bot openid discovery, have the group owner enable "receive all group messages" for the relevant bot in mobile QQ. Receiving only "when @ed" events never reveals other bots' ids.
3. Confirm "who is what id in whose view" direction by direction and write it into each bot's own identity table (大肥鱼 `allowedBotPeers`, Xiaojing `dsh-qq-bots.compat.json`, guest `peers`, external bridge contacts). Never copy openids across bots.
4. Define how the agent closes or stays silent (guest: `【不回】`, `【不@】`, `【不@某人】`; 大肥鱼 peer replies: leading markers) to avoid bot loops. Guest passive replies have no time window and no count cap; rely on prompt rules and the one-beat-per-8-hours heartbeat.
5. Test in small steps: first have the owner @ it once; then have it explicitly `@peer` in a reply and confirm the peer receives a real @ notification; watch `bots_chart_status`, guest state/diag, or the external bridge's logs along the way.

## License

MIT License.
