/**
 * Guest bots core (isolated branch).
 *
 * Pure state machine + single-flight scheduler for guest bots (currently 小舟).
 * No live QQ / DSH imports here so it can be tested with fake transport + fake adapter.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { recallGuestMemory, appendGuestDiary } from './memory.mjs';

export const PASSIVE_TTL_MS = 15 * 60_000;
export const CLAIM_TTL_MS = 5 * 60_000;
export const MAX_CLAIM_ATTEMPTS = 5;
export const MAX_INPUT_CHARS = 2000;
export const MAX_REPLY_CHARS = 2000;
export const MAX_SEEN = 1000;
export const MAX_TASKS = 500;
export const MAX_RECENT_MESSAGES = 20;
export const MAX_CONTEXT_MESSAGES = 10;
export const MAX_CONTEXT_ENTRY_CHARS = 300;
export const KNOCK_INTERVAL_MS = 8 * 60 * 60_000;
export const KNOCK_TTL_MS = 15 * 60_000;
export const MAX_KNOCK_CHARS = 300;
// A QQ send that never settles must not leave the task stuck in "sending" forever.
export const SEND_TIMEOUT_MS = 30_000;

export function defaultProfileDir(env = process.env) {
  return env.DSH_GUEST_DIR
    || path.join(os.homedir(), '.dsh', 'profiles', 'desktop');
}

export function configPath(dir) {
  return path.join(dir, 'dsh-guest-bots.config.json');
}

export function statePath(dir) {
  return path.join(dir, 'dsh-guest-bots.state.json');
}

export function defaultConfig() {
  return {
    version: 1,
    guests: {
      xiaozhou: {
        displayName: '小舟',
        enabledByDefault: false,
        appId: '',
        appSecret: '',
        adapter: {
          type: 'codex-exec',
          command: 'codex',
          args: [],
          timeoutMs: 90_000,
          cwd: '',
        },
      },
    },
  };
}

export function defaultState() {
  return {
    version: 1,
    masterEnabled: false,
    queue: [],
    tasks: {},
    guests: {},
  };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

export function loadConfig(dir) {
  const file = configPath(dir);
  if (!fs.existsSync(file)) return null;
  return readJson(file);
}

export function ensureConfig(dir) {
  const file = configPath(dir);
  if (!fs.existsSync(file)) {
    const cfg = defaultConfig();
    writeJsonAtomic(file, cfg);
    return cfg;
  }
  return readJson(file);
}

export function saveConfig(dir, config) {
  writeJsonAtomic(configPath(dir), config);
}

export function loadState(dir) {
  const file = statePath(dir);
  if (!fs.existsSync(file)) return defaultState();
  const state = readJson(file);
  if (!state || typeof state !== 'object') return defaultState();
  state.queue = Array.isArray(state.queue) ? state.queue : [];
  state.tasks = state.tasks && typeof state.tasks === 'object' ? state.tasks : {};
  state.guests = state.guests && typeof state.guests === 'object' ? state.guests : {};
  return state;
}

export function saveState(dir, state) {
  writeJsonAtomic(statePath(dir), state);
}

function guestConfig(config, guestId) {
  const cfg = config?.guests?.[guestId];
  if (!cfg) throw new Error(`unknown guest: ${guestId}`);
  return cfg;
}

/**
 * Partner bots configured for a guest, in the guest's OWN member_openid view:
 * [{ name: '小鲸', openid: '...' }, ...]. A map { 小鲸: '...' } is accepted too.
 * This is an identity table for rendering real @ mentions (and naming who spoke),
 * NOT an access-control whitelist: see acceptIncoming.
 */
export function guestPeers(cfg) {
  const raw = cfg?.peers;
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' ? Object.entries(raw).map(([name, openid]) => ({ name, openid })) : [];
  const out = [];
  for (const item of list) {
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    const openid = typeof item?.openid === 'string' ? item.openid.trim() : '';
    if (!name || !/^[A-Za-z0-9_-]{8,64}$/.test(openid)) continue;
    if (out.some((p) => p.name === name || p.openid === openid)) continue;
    out.push({ name, openid });
  }
  return out;
}

export function ensureGuestState(state, config, guestId) {
  const cfg = guestConfig(config, guestId);
  if (!state.guests[guestId]) {
    state.guests[guestId] = {
      enabled: Boolean(cfg.enabledByDefault),
      binding: null,
      claim: null,
      claimCandidate: null,
      seen: {},
      stats: {
        accepted: 0,
        replied: 0,
        silent: 0,
        failed: 0,
        unknown: 0,
        ignored: 0,
        expired: 0,
        claimCandidates: 0,
      },
      lastError: null,
      lastErrorAt: null,
    };
  }
  if (!Array.isArray(state.guests[guestId].recent)) state.guests[guestId].recent = [];
  if (!state.guests[guestId].knownMentions || typeof state.guests[guestId].knownMentions !== 'object') state.guests[guestId].knownMentions = {};
  delete state.guests[guestId].peerReplies;
  if (!('heartbeat' in state.guests[guestId])) state.guests[guestId].heartbeat = null;
  const st = state.guests[guestId].stats;
  if (st) {
    if (!Number.isFinite(st.knockSent)) st.knockSent = 0;
    if (!Number.isFinite(st.knockSkipped)) st.knockSkipped = 0;
  }
  return state.guests[guestId];
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function claimHash(guestId, code) {
  return sha256Hex(`dsh-guest-claim:${guestId}:${String(code).trim().toUpperCase()}`);
}

function iso(now) {
  return new Date(now).toISOString();
}

/**
 * Parse @-addressing from the normalized QQ message. Bot senders are rejected unless
 * allowBotSender is set (guests that configured partner bots use the same @ signals:
 * GROUP_AT_MESSAGE_CREATE / is_you mention / addressed flag).
 */
export function isAddressedToSelf(msg, options = {}) {
  if (!msg || msg.kind !== 'group') return false;
  const botSender = msg.senderIsBot === true || msg.author?.bot === true || msg.author?.user_openid === 'bot';
  if (botSender && options.allowBotSender !== true) return false;
  if (msg.rawEventType === 'GROUP_AT_MESSAGE_CREATE') return true;
  if (msg.__dshPetQqAddressedToBot === true) return true;
  return Array.isArray(msg.mentions) && msg.mentions.some((m) => m && m.is_you === true);
}

const MENTION_MARKERS = [
  /<qqbot-at-user\b[^>]*>/gi,
  /<qqbot-at-everyone\b[^>]*>/gi,
  /<qq-at-user\b[^>]*>/gi,
  /<qq-at-everyone\b[^>]*>/gi,
  /<@!?[A-Za-z0-9_-]+>/g,
];

export function stripMentionMarkers(text) {
  let out = String(text ?? '');
  for (const re of MENTION_MARKERS) out = out.replace(re, ' ');
  return out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Read the same reply control markers 大肥鱼 uses, at the start of a guest reply:
 *   【不回】            -> stay silent (nothing is sent)
 *   【不@小鲸】/【不@】 -> send the body but strip QQ mention tags and literal @名字
 * Without a marker the reply is returned as-is. Inline mentions in the middle of a
 * sentence are not control markers; only a leading one is.
 */
export function prepareGuestReply(raw, { peers = [] } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) return { silent: true, text: '', noMention: false, suppressed: [] };
  if (/^(?:\*\*|__)?\s*【\s*不回\s*】(?:\*\*|__)?/u.test(text)) {
    return { silent: true, text: '', noMention: true, suppressed: [] };
  }
  const marker = text.match(/^(?:\*\*|__)?\s*【\s*不\s*[@＠]\s*([^】\n]{0,24}?)\s*】(?:\*\*|__)?/u);
  if (!marker) return { silent: false, text, noMention: false, suppressed: [] };
  const targetName = marker[1].trim();
  const names = targetName
    ? [targetName]
    : [
      ...(Array.isArray(peers) ? peers : []).map((p) => String(p?.name || '').trim()).filter(Boolean),
      '主人',
    ];
  let body = text.slice(marker[0].length).replace(/<qqbot-at-user\b[^>]*>(?:<\/qqbot-at-user>)?/giu, ' ');
  for (const name of names) {
    if (!name) continue;
    body = body.replace(new RegExp(`[@＠]\\s*${escapeRegExp(name)}`, 'gu'), ' ');
  }
  body = body.replace(/^[\s，,、：:；;！!]+/u, '').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (!body) return { silent: true, text: '', noMention: true, suppressed: [] };
  return targetName
    ? { silent: false, text: body, noMention: false, suppressed: [targetName] }
    : { silent: false, text: body, noMention: true, suppressed: [] };
}

/**
 * Turn literal "@小鲸" / "@大肥鱼" / "@主人" in a guest reply into QQ markdown mention
 * tags, using the guest's own member_openid view. Only configured names are converted;
 * "@小鲸鱼" stays text. Returns { text, mentions } where mentions lists converted names.
 */
export function renderGuestMentions(text, { peers = [], ownerOpenid = '', ownerName = '主人' } = {}) {
  const raw = String(text ?? '');
  const targets = [];
  for (const p of Array.isArray(peers) ? peers : []) {
    const name = typeof p?.name === 'string' ? p.name.trim() : '';
    const id = typeof p?.openid === 'string' ? p.openid.trim() : '';
    if (name && /^[A-Za-z0-9_-]{8,64}$/.test(id)) targets.push({ name, id });
  }
  const owner = String(ownerOpenid || '').trim();
  if (ownerName && /^[A-Za-z0-9_-]{8,64}$/.test(owner) && !targets.some((t) => t.name === ownerName)) {
    targets.push({ name: ownerName, id: owner });
  }
  if (!targets.length) return { text: raw, mentions: [] };
  targets.sort((a, b) => b.name.length - a.name.length);
  const ids = new Map(targets.map((t) => [t.name, t.id]));
  const mentions = [];
  const pattern = new RegExp(`[@＠](${targets.map((t) => escapeRegExp(t.name)).join('|')})(?![A-Za-z0-9_\\u4e00-\\u9fff])`, 'gu');
  const rendered = raw.replace(pattern, (match, name) => {
    const id = ids.get(name);
    if (!id) return match;
    if (!mentions.includes(name)) mentions.push(name);
    return `<qqbot-at-user id="${id}" />`;
  });
  return { text: rendered, mentions };
}

function clipCodePoints(text, max) {
  const chars = Array.from(String(text ?? ''));
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function recordMentions(gs, msg) {
  for (const m of Array.isArray(msg?.mentions) ? msg.mentions : []) {
    if (!m || m.is_you === true) continue;
    const id = String(m.member_openid || m.id || m.user_openid || m.openid || '').trim();
    const name = String(m.username || m.nickname || m.name || '').trim();
    if (id && name) gs.knownMentions[name] = id;
  }
}

function recordRecent(gs, msg, text, now, cfg = null) {
  const messageId = String(msg?.messageId || msg?.id || '').trim();
  if (!messageId) return false;
  if (gs.recent.some((e) => e.messageId === messageId)) return false;
  const senderId = String(msg?.senderId || msg?.author?.member_openid || msg?.author?.id || '').trim();
  const isBot = msg?.senderIsBot === true || msg?.author?.bot === true;
  let senderLabel = '群成员';
  if (senderId && senderId === gs.binding?.ownerOpenid) senderLabel = '主人';
  else if (isBot) {
    // Keep the speaker's own name when it is known: configured peers first
    // (openids in this guest's view), then the QQ nickname from the event.
    const peer = guestPeers(cfg).find((p) => p.openid === senderId);
    const name = String(peer?.name || msg?.senderName || msg?.author?.username || '').trim();
    senderLabel = (name || '伙伴机器人').slice(0, 40);
  }
  else if (msg?.senderName) senderLabel = String(msg.senderName).slice(0, 40);
  let body = String(text || '').trim();
  if (!body && Array.isArray(msg?.attachments) && msg.attachments.length) body = '[非文本消息]';
  if (!body) return false;
  gs.recent.push({
    messageId,
    senderId,
    senderLabel,
    senderIsBot: isBot,
    text: clipCodePoints(body, MAX_CONTEXT_ENTRY_CHARS),
    at: iso(now),
    rawEventType: msg?.rawEventType || null,
  });
  if (gs.recent.length > MAX_RECENT_MESSAGES) gs.recent.splice(0, gs.recent.length - MAX_RECENT_MESSAGES);
  return true;
}

/**
 * Heartbeat wake cursor. A "wake" is any time the guest's model is actually
 * invoked (a passive @ reply or a heartbeat knock). Every message present in the
 * recent buffer at that moment counts as seen; only messages that arrive after
 * the last wake are handed to the next heartbeat. This keeps old topics from
 * being re-read and lets an idle heartbeat skip the model entirely.
 */
export function ensureHeartbeatShape(gs, now, intervalMs = KNOCK_INTERVAL_MS) {
  const hb = gs.heartbeat && typeof gs.heartbeat === 'object' ? gs.heartbeat : (gs.heartbeat = {});
  if (typeof hb.enabled !== 'boolean') hb.enabled = true;
  if (!Number.isFinite(hb.nextDueAt)) hb.nextDueAt = now + intervalMs;
  // Keep the cadence in state so a change to the configured interval (e.g. 4h -> 8h)
  // takes effect on an existing binding without waiting for the old due time.
  if (hb.intervalMs !== intervalMs) {
    const lastBeat = Date.parse(hb.lastBeatAt || '');
    if (Number.isFinite(lastBeat)) hb.nextDueAt = lastBeat + intervalMs;
    else if (hb.nextDueAt > now + intervalMs) hb.nextDueAt = now + intervalMs;
    hb.intervalMs = intervalMs;
  }
  if (hb.lastBeatAt === undefined) hb.lastBeatAt = null;
  if (hb.lastDecisionAt === undefined) hb.lastDecisionAt = null;
  if (hb.lastResult === undefined) hb.lastResult = null;
  if (hb.lastKnockAt === undefined) hb.lastKnockAt = null;
  if (typeof hb.beats !== 'number') hb.beats = 0;
  if (!Array.isArray(hb.lastWakeIds)) hb.lastWakeIds = [];
  if (hb.lastWakeAt === undefined) hb.lastWakeAt = null;
  return hb;
}

export function newMessagesSinceWake(gs) {
  const seen = new Set(Array.isArray(gs?.heartbeat?.lastWakeIds) ? gs.heartbeat.lastWakeIds : []);
  return (gs?.recent || []).filter((e) => !seen.has(e.messageId)).map((e) => ({ ...e }));
}

export function markGuestAwake(gs, now, intervalMs = KNOCK_INTERVAL_MS) {
  const hb = ensureHeartbeatShape(gs, now, intervalMs);
  hb.lastWakeAt = iso(now);
  hb.lastWakeIds = (gs.recent || []).map((e) => e.messageId).slice(-MAX_RECENT_MESSAGES);
  return hb;
}

/**
 * Parse a guest heartbeat answer. The model chooses one of four fixed
 * decisions; the bridge (not the model) maps it to fixed mention targets.
 */
export function parseKnockReply(raw) {
  const cleaned = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) return { action: 'skip', decision: 'none', body: '' };
  const lines = cleaned.split('\n');
  const first = lines[0].trim();
  const m = first.match(/^[【\[]?\s*(提醒小鲸|提醒主人|提醒两位|不敲门)\s*[】\]]?(.*)$/u);
  if (!m) return { action: 'invalid', decision: 'none', reason: 'format' };
  const label = m[1];
  if (label === '不敲门') return { action: 'skip', decision: 'none', body: '' };
  const decision = label === '提醒小鲸' ? 'peer' : label === '提醒主人' ? 'owner' : 'both';
  const body = stripMentionMarkers([m[2] || '', ...lines.slice(1)].join('\n')).trim();
  if (!body) return { action: 'invalid', decision, reason: 'empty_body' };
  if (Array.from(body).length > MAX_KNOCK_CHARS) return { action: 'invalid', decision, reason: 'too_long' };
  const targets = decision === 'peer' ? ['peer'] : decision === 'owner' ? ['owner'] : ['peer', 'owner'];
  return { action: 'knock', decision, targets, body };
}

export function beginClaim(state, config, guestId, now = Date.now()) {
  const gs = ensureGuestState(state, config, guestId);
  if (gs.binding) throw new Error('guest_already_bound: unbind first');
  const code = crypto.randomBytes(4).toString('hex').toUpperCase();
  gs.claim = { hash: claimHash(guestId, code), expiresAt: now + CLAIM_TTL_MS, attempts: 0, createdAt: now };
  gs.claimCandidate = null;
  return { code, expiresAt: gs.claim.expiresAt };
}

export function confirmClaim(state, config, guestId, candidate = {}, now = Date.now()) {
  const gs = ensureGuestState(state, config, guestId);
  const c = gs.claimCandidate;
  if (!c) throw new Error('no_claim_candidate');
  if (now > c.expiresAt) throw new Error('claim_candidate_expired');
  if (candidate.groupOpenid && candidate.groupOpenid !== c.groupOpenid) throw new Error('claim_candidate_group_mismatch');
  if (candidate.senderOpenid && candidate.senderOpenid !== c.senderOpenid) throw new Error('claim_candidate_sender_mismatch');
  const epoch = (gs.binding?.epoch || 0) + 1;
  gs.binding = {
    groupOpenid: c.groupOpenid,
    ownerOpenid: c.senderOpenid,
    epoch,
    boundAt: iso(now),
  };
  gs.claimCandidate = null;
  gs.claim = null;
  // A new binding epoch invalidates any old queued/sending work before it can send.
  for (const task of Object.values(state.tasks)) {
    if (task.guestId === guestId && (task.status === 'queued' || task.status === 'running')) {
      task.status = 'cancelled';
      task.lastError = 'binding_epoch_changed';
      task.finishedAt = iso(now);
    }
  }
  return gs.binding;
}

export function unbind(state, config, guestId) {
  const gs = ensureGuestState(state, config, guestId);
  gs.binding = null;
  gs.claim = null;
  gs.claimCandidate = null;
  for (const task of Object.values(state.tasks)) {
    if (task.guestId === guestId && (task.status === 'queued' || task.status === 'running')) {
      task.status = 'cancelled';
      task.lastError = 'unbound';
    }
  }
}

function pruneSeen(seen) {
  const keys = Object.keys(seen);
  if (keys.length <= MAX_SEEN) return;
  keys.sort((a, b) => seen[a] - seen[b]);
  for (const key of keys.slice(0, keys.length - MAX_SEEN)) delete seen[key];
}

function pruneTasks(state) {
  const entries = Object.entries(state.tasks);
  if (entries.length <= MAX_TASKS) return;
  const terminal = entries
    .filter(([, t]) => ['replied', 'silent', 'failed', 'unknown', 'expired', 'cancelled'].includes(t.status))
    .sort((a, b) => (a[1].finishedAt || a[1].createdAt) - (b[1].finishedAt || b[1].createdAt));
  let remove = entries.length - MAX_TASKS;
  for (const [id] of terminal) {
    if (remove <= 0) break;
    delete state.tasks[id];
    remove -= 1;
  }
}

/**
 * Feed one QQ message into the bridge state. Mutates state; caller persists.
 * Returns a small descriptor without any message body (safe for logging).
 */
export function acceptIncoming(state, config, guestId, msg, now = Date.now()) {
  const gs = ensureGuestState(state, config, guestId);
  const cfg = guestConfig(config, guestId);
  const groupOpenid = String(msg.groupOpenid || (msg.replyTarget?.scope === 'group' ? msg.replyTarget.targetId : '') || '').trim();
  const senderId = String(msg.senderId || msg.author?.member_openid || msg.author?.id || '').trim();
  const messageId = String(msg.messageId || msg.id || '').trim();
  const text = stripMentionMarkers(msg.content || msg.raw?.content || '');

  // Keep the latest group messages as context even when they are not addressed to us.
  // This only applies to the already-bound group; no context is stored before binding.
  let contextCaptured = false;
  if (msg?.kind === 'group' && groupOpenid && messageId && gs.binding && gs.binding.groupOpenid === groupOpenid) {
    recordMentions(gs, msg);
    contextCaptured = recordRecent(gs, msg, text, now, cfg);
  }

  if (!isAddressedToSelf(msg, { allowBotSender: true })) {
    return contextCaptured ? { kind: 'ignored', reason: 'not_addressed', contextCaptured: true } : { kind: 'ignored', reason: 'not_addressed' };
  }
  if (!groupOpenid || !senderId || !messageId) return { kind: 'ignored', reason: 'missing_fields' };

  // Claim is allowed before any binding exists and even while scheduling is off.
  const claimMatch = text.match(/^\/claim\s+([A-Za-z0-9_-]{4,32})$/i);
  if (claimMatch) {
    const claim = gs.claim;
    if (!claim || now > claim.expiresAt || claim.attempts >= MAX_CLAIM_ATTEMPTS) {
      gs.claim = null;
      gs.stats.ignored += 1;
      return { kind: 'ignored', reason: 'claim_unavailable' };
    }
    if (claimHash(guestId, claimMatch[1]) !== claim.hash) {
      claim.attempts += 1;
      if (claim.attempts >= MAX_CLAIM_ATTEMPTS) gs.claim = null;
      gs.stats.ignored += 1;
      return { kind: 'ignored', reason: 'claim_mismatch' };
    }
    gs.claim = null;
    gs.claimCandidate = {
      groupOpenid,
      senderOpenid: senderId,
      messageId,
      at: iso(now),
      expiresAt: now + CLAIM_TTL_MS,
    };
    gs.stats.claimCandidates += 1;
    return { kind: 'claim_candidate', groupOpenid, senderOpenid: senderId };
  }

  if (!gs.binding) return { kind: 'ignored', reason: 'not_bound' };
  if (gs.binding.groupOpenid !== groupOpenid) return { kind: 'ignored', reason: 'group_not_allowed' };
  const isOwner = gs.binding.ownerOpenid === senderId;
  // No sender whitelist: anyone who really @s the guest inside its bound group is heard
  // (the owner and the partner bots live in this group). The identity table only supplies
  // a stable partner name; unknown senders fall back to their QQ nickname.
  const knownPeer = isOwner ? null : guestPeers(cfg).find((p) => p.openid === senderId) || null;
  const peer = isOwner ? null : {
    name: knownPeer?.name
      || String(msg.senderName || msg.author?.username || '').trim().slice(0, 40)
      || '伙伴',
  };
  if (!state.masterEnabled || !gs.enabled) {
    gs.stats.ignored += 1;
    return { kind: 'ignored', reason: 'disabled' };
  }

  const dedupeKey = `${guestId}:${cfg.appId || 'app'}:${groupOpenid}:${messageId}`;
  if (gs.seen[dedupeKey]) return { kind: 'duplicate' };
  gs.seen[dedupeKey] = now;
  pruneSeen(gs.seen);

  if (!text) {
    gs.stats.ignored += 1;
    return { kind: 'ignored', reason: 'empty' };
  }
  if (Array.from(text).length > MAX_INPUT_CHARS) {
    gs.stats.ignored += 1;
    return { kind: 'ignored', reason: 'too_long' };
  }

  const taskId = `t_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const task = {
    id: taskId,
    guestId,
    kind: 'passive',
    status: 'queued',
    createdAt: now,
    expiresAt: now + PASSIVE_TTL_MS,
    bindingEpoch: gs.binding.epoch,
    groupOpenid,
    senderOpenid: senderId,
    peerName: peer?.name || null,
    replyTarget: {
      scope: 'group',
      targetId: groupOpenid,
      msgId: messageId,
    },
    text,
    context: gs.recent.filter((e) => e.messageId !== messageId).slice(-MAX_CONTEXT_MESSAGES).map((e) => ({ ...e })),
  };
  state.tasks[taskId] = task;
  state.queue.push(taskId);
  gs.stats.accepted += 1;
  pruneTasks(state);
  return { kind: 'queued', taskId };
}

function canRunTask(state, config, task, now) {
  const gs = state.guests?.[task.guestId];
  if (!gs || !gs.binding) return 'not_bound';
  if (!state.masterEnabled) return 'master_off';
  if (!gs.enabled) return 'guest_off';
  if (task.bindingEpoch !== gs.binding.epoch) return 'binding_epoch_changed';
  if (task.groupOpenid !== gs.binding.groupOpenid) return 'binding_group_changed';
  if (now > task.expiresAt) return 'expired';
  return '';
}

function finishTask(state, task, status, now, patch = {}) {
  task.status = status;
  task.finishedAt = iso(now);
  Object.assign(task, patch);
}

function withSendTimeout(promise, label, timeoutMs = SEND_TIMEOUT_MS) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`send_timeout:${label}`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * In-process bridge. Single pump guarantees one adapter run at a time across all guests.
 * `transport` contract: optional start(signal)/stop()/onMessage(fn), sendText(target,text)->Promise<{id?}>.
 * `adapter` contract: generate({ task, guest, config, signal })->Promise<string>.
 */
export class GuestBridge {
  constructor({
    dir, config, state, adapter, transport, logger = console, now = Date.now, autoPump = true,
    heartbeatCheckMs = 0, knockIntervalMs = KNOCK_INTERVAL_MS, knockTtlMs = KNOCK_TTL_MS,
  }) {
    this.dir = dir;
    this.config = config;
    this.state = state;
    this.adapter = adapter;
    this.transport = transport;
    this.logger = logger;
    this.now = now;
    this.autoPump = autoPump;
    this.heartbeatCheckMs = heartbeatCheckMs;
    this.knockIntervalMs = knockIntervalMs;
    this.knockTtlMs = knockTtlMs;
    this.pumping = false;
    this.stopped = false;
    this.unsubscribe = null;
    this.abort = null;
    this.heartbeatTimer = null;
  }

  persist() {
    if (this.dir) saveState(this.dir, this.state);
  }

  reload() {
    if (this.dir && fs.existsSync(statePath(this.dir))) this.state = loadState(this.dir);
    return this.state;
  }

  async start() {
    // A task persisted as "sending" from a previous process/hung call can never be confirmed;
    // after the send timeout it is marked unknown (never retried, the platform may have delivered it).
    const startedNow = this.now();
    let recovered = false;
    for (const task of Object.values(this.state.tasks || {})) {
      if (task?.status !== 'sending') continue;
      const startedMs = Date.parse(task.outbox?.startedAt || '');
      if (Number.isFinite(startedMs) && startedNow - startedMs < SEND_TIMEOUT_MS) continue;
      const gs = ensureGuestState(this.state, this.config, task.guestId);
      gs.stats.unknown += 1;
      gs.lastError = 'unknown:send_timeout';
      gs.lastErrorAt = iso(startedNow);
      finishTask(this.state, task, 'unknown', startedNow, {
        outbox: { ...(task.outbox || {}), status: 'unknown', failedAt: iso(startedNow) },
      });
      recovered = true;
    }
    if (recovered) this.persist();
    if (this.transport?.onMessage) this.unsubscribe = this.transport.onMessage((msg) => this.handleMessage(msg));
    if (this.transport?.start) {
      this.abort = new AbortController();
      Promise.resolve(this.transport.start(this.abort.signal)).catch((error) => this.logger?.warn?.(`guest transport stopped: ${safeMessage(error)}`));
    }
    if (this.autoPump) void this.pump();
    if (this.heartbeatCheckMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        this.heartbeatTick().catch((error) => this.logger?.warn?.(`guest heartbeat error: ${safeMessage(error)}`));
      }, this.heartbeatCheckMs);
      this.heartbeatTimer.unref?.();
      void this.heartbeatTick().catch((error) => this.logger?.warn?.(`guest heartbeat error: ${safeMessage(error)}`));
    }
    return this;
  }

  async stop() {
    this.stopped = true;
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    try { this.unsubscribe?.(); } catch { /* ignore */ }
    this.abort?.abort();
    try { await this.transport?.stop?.(); } catch { /* ignore */ }
  }

  handleMessage(msg) {
    if (this.stopped) return [];
    this.reload();
    const events = [];
    let changed = false;
    for (const guestId of Object.keys(this.config.guests || {})) {
      try {
        const event = acceptIncoming(this.state, this.config, guestId, msg, this.now());
        if (event.kind !== 'ignored' || event.contextCaptured === true || event.reason === 'disabled' || event.reason === 'claim_mismatch' || event.reason === 'claim_unavailable') changed = true;
        events.push({ guestId, ...event });
      } catch (error) {
        this.logger?.warn?.(`guest intake error (${guestId}): ${safeMessage(error)}`);
        events.push({ guestId, kind: 'error' });
      }
    }
    if (changed) this.persist();
    if (this.autoPump && events.some((e) => e.kind === 'queued')) void this.pump();
    return events;
  }

  nextQueued(now = this.now()) {
    const q = this.state.queue;
    let knockIdx = -1;
    for (let i = 0; i < q.length; i += 1) {
      const task = this.state.tasks[q[i]];
      if (!task || task.status !== 'queued') { q.splice(i, 1); i -= 1; continue; }
      // Passive replies always run before a heartbeat knock.
      if (task.kind !== 'knock') {
        q.splice(i, 1);
        return task;
      }
      if (knockIdx < 0) knockIdx = i;
    }
    if (knockIdx >= 0) {
      const [id] = q.splice(knockIdx, 1);
      return this.state.tasks[id] || null;
    }
    return null;
  }

  /**
   * 8-hour heartbeat scheduler. First beat is one full interval after the guest
   * is enabled/bound; missed beats are not accumulated. Only one knock task per
   * guest may wait/run at a time. The persisted nextDueAt keeps cadence across restarts.
   */
  async heartbeatTick() {
    if (this.stopped) return;
    const now = this.now();
    this.reload();
    let changed = false;
    let enqueued = false;
    for (const guestId of Object.keys(this.config.guests || {})) {
      const cfg = this.config.guests[guestId];
      if (!cfg?.appId || !cfg?.appSecret) continue;
      const gs = ensureGuestState(this.state, this.config, guestId);
      const hadHeartbeat = Boolean(gs.heartbeat && typeof gs.heartbeat === 'object' && Number.isFinite(gs.heartbeat.nextDueAt));
      const hb = ensureHeartbeatShape(gs, now, this.knockIntervalMs);
      if (!hadHeartbeat) changed = true;
      if (!this.state.masterEnabled || !gs.enabled || !gs.binding) continue;
      if (this.transport && this.transport.connected === false) continue;
      if (now < hb.nextDueAt) continue;
      hb.nextDueAt = now + this.knockIntervalMs;
      hb.lastBeatAt = iso(now);
      hb.beats = (hb.beats || 0) + 1;
      changed = true;
      const activeKnock = Object.values(this.state.tasks).some((t) => t.guestId === guestId && t.kind === 'knock' && ['queued', 'running', 'sending'].includes(t.status));
      if (activeKnock) {
        hb.lastResult = 'skipped_previous_active';
        continue;
      }
      // Incremental heartbeat: only messages after the last wake are new. With
      // nothing new, stay silent without spending a model call (no sign-in).
      const delta = newMessagesSinceWake(gs);
      if (!delta.length) {
        hb.lastDecisionAt = iso(now);
        hb.lastResult = 'skip:no_new_messages';
        gs.stats.silent += 1;
        gs.stats.knockSkipped = (gs.stats.knockSkipped || 0) + 1;
        continue;
      }
      const taskId = `k_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const task = {
        id: taskId,
        guestId,
        kind: 'knock',
        status: 'queued',
        createdAt: now,
        expiresAt: now + this.knockTtlMs,
        bindingEpoch: gs.binding.epoch,
        groupOpenid: gs.binding.groupOpenid,
        senderOpenid: gs.binding.ownerOpenid,
        text: '',
        incremental: true,
        sinceAt: hb.lastWakeAt || null,
        context: delta.slice(-MAX_CONTEXT_MESSAGES).map((e) => ({ ...e })),
      };
      this.state.tasks[taskId] = task;
      this.state.queue.push(taskId);
      pruneTasks(this.state);
      enqueued = true;
    }
    if (changed) this.persist();
    if (enqueued && this.autoPump) void this.pump();
  }

  async pump() {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    try {
      while (!this.stopped) {
        this.reload();
        const task = this.nextQueued();
        if (!task) break;
        await this.runTask(task);
        this.persist();
      }
    } finally {
      this.pumping = false;
      if (!this.stopped && this.state.queue.some((id) => this.state.tasks[id]?.status === 'queued')) {
        queueMicrotask(() => { void this.pump(); });
      }
    }
  }

  async runTask(task) {
    const now = this.now();
    let gs = ensureGuestState(this.state, this.config, task.guestId);
    const cfg = guestConfig(this.config, task.guestId);
    const block = canRunTask(this.state, this.config, task, now);
    if (block) {
      if (block === 'expired') {
        gs.stats.expired += 1;
        if (task.kind === 'knock' && gs.heartbeat) gs.heartbeat.lastResult = 'expired:queued';
      }
      finishTask(this.state, task, block === 'expired' ? 'expired' : 'cancelled', now, { lastError: block });
      return;
    }

    task.status = 'running';
    task.startedAt = iso(now);
    if (task.kind === 'knock') {
      // Recompute the delta right before the model runs: a passive reply may have
      // just woken the guest and consumed the messages this knock was queued for.
      const hb = ensureHeartbeatShape(gs, now, this.knockIntervalMs);
      const delta = newMessagesSinceWake(gs);
      if (!delta.length) {
        gs.stats.silent += 1;
        gs.stats.knockSkipped = (gs.stats.knockSkipped || 0) + 1;
        hb.lastDecisionAt = iso(now);
        hb.lastResult = 'skip:no_new_messages';
        finishTask(this.state, task, 'silent', now, { knockDecision: 'none', reason: 'no_new_messages' });
        this.persist();
        return;
      }
      task.context = delta.slice(-MAX_CONTEXT_MESSAGES).map((e) => ({ ...e }));
      task.incremental = true;
      task.sinceAt = hb.lastWakeAt || null;
      task.deltaCount = task.context.length;
      markGuestAwake(gs, now, this.knockIntervalMs);
    } else {
      // Refresh the context snapshot right before the model runs. Never include the
      // message currently being answered in its own background context.
      task.context = (gs.recent || [])
        .filter((e) => !task.replyTarget || e.messageId !== task.replyTarget.msgId)
        .slice(-MAX_CONTEXT_MESSAGES)
        .map((e) => ({ ...e }));
      markGuestAwake(gs, now, this.knockIntervalMs);
    }
    // Load the guest's own memory (core.md + public diary recall) BEFORE the model
    // runs. Fail-soft: a missing/broken memory directory must not block QQ replies.
    let memory = null;
    try {
      memory = await recallGuestMemory(cfg);
      if (memory?.ok) {
        gs.lastMemoryError = null;
        task.memory = { core: Boolean(memory.core), entries: memory.entries.length };
      } else if (memory?.skipped) {
        task.memory = 'skipped';
      } else {
        gs.lastMemoryError = memory?.error || 'memory_error';
        task.memory = 'error';
        this.logger?.warn?.(`guest memory recall failed (${task.id}): ${gs.lastMemoryError}`);
      }
    } catch (error) {
      memory = { ok: false, core: '', entries: [], error: safeMessage(error) };
      gs.lastMemoryError = safeMessage(error);
      task.memory = 'error';
      this.logger?.warn?.(`guest memory recall failed (${task.id}): ${gs.lastMemoryError}`);
    }
    this.persist();

    let replyRaw;
    try {
      if (!this.adapter?.generate) throw new Error('no_adapter');
      replyRaw = await this.adapter.generate({
        task,
        guest: gs,
        guestConfig: cfg,
        state: this.state,
        config: this.config,
        memory,
      });
    } catch (error) {
      this.reload();
      task = this.state.tasks[task.id] || task;
      gs = ensureGuestState(this.state, this.config, task.guestId);
      const at = this.now();
      gs.stats.failed += 1;
      gs.lastError = `adapter_failed:${safeMessage(error)}`;
      gs.lastErrorAt = iso(at);
      if (task.kind === 'knock' && gs.heartbeat) gs.heartbeat.lastResult = 'adapter_failed';
      finishTask(this.state, task, 'failed', at, { lastError: safeMessage(error) });
      this.logger?.warn?.(`guest adapter failed (${task.id}): ${safeMessage(error)}`);
      return;
    }

    this.reload();
    task = this.state.tasks[task.id] || task;
    gs = ensureGuestState(this.state, this.config, task.guestId);
    const after = this.now();
    const blockAfter = canRunTask(this.state, this.config, task, after);
    if (blockAfter) {
      if (blockAfter === 'expired') {
        gs.stats.expired += 1;
        if (task.kind === 'knock' && gs.heartbeat) gs.heartbeat.lastResult = 'expired:running';
      }
      finishTask(this.state, task, blockAfter === 'expired' ? 'expired' : 'cancelled', after, { lastError: blockAfter });
      return;
    }

    if (task.kind === 'knock') {
      const parsed = parseKnockReply(replyRaw);
      const beat = gs.heartbeat || (gs.heartbeat = {});
      const skipKnock = (reason) => {
        gs.stats.silent += 1;
        gs.stats.knockSkipped = (gs.stats.knockSkipped || 0) + 1;
        beat.lastDecisionAt = iso(after);
        beat.lastResult = reason === 'none' ? 'skip:none' : `skip:${reason}`;
        if (['format', 'empty_body', 'too_long'].includes(reason)) {
          gs.lastError = `invalid_knock_reply:${reason}`;
          gs.lastErrorAt = iso(after);
        }
        pruneTasks(this.state);
        finishTask(this.state, task, 'silent', after, {
          knockDecision: parsed.decision || 'none',
          lastError: ['format', 'empty_body', 'too_long'].includes(reason) ? `invalid_knock_reply:${reason}` : undefined,
        });
      };
      if (parsed.action !== 'knock') {
        skipKnock(parsed.action === 'skip' ? 'none' : parsed.reason);
        return;
      }
      const ownerId = gs.binding.ownerOpenid;
      const known = gs.knownMentions || {};
      const peerId = guestPeers(cfg).find((p) => p.name === '小鲸')?.openid
        || known['小鲸'] || Object.entries(known).find(([name]) => name.includes('小鲸'))?.[1] || '';
      if (parsed.targets.includes('peer') && !peerId) {
        skipKnock('unknown_peer_mention_id');
        return;
      }
      if (!this.transport?.sendProactive) {
        gs.stats.failed += 1;
        gs.lastError = 'no_transport';
        gs.lastErrorAt = iso(after);
        beat.lastDecisionAt = iso(after);
        beat.lastResult = 'failed:no_transport';
        finishTask(this.state, task, 'failed', after, { lastError: 'no_transport' });
        return;
      }
      const tags = [];
      if (parsed.targets.includes('peer')) tags.push(`<qqbot-at-user id="${peerId}" />`);
      if (parsed.targets.includes('owner')) tags.push(`<qqbot-at-user id="${ownerId}" />`);
      const markdown = `${tags.join(' ')} ${parsed.body}`;
      const target = { scope: 'group', targetId: task.groupOpenid };

      // Persist the intent BEFORE sending. A heartbeat knock is never retried: a
      // failure after this point is `unknown` and waits for the next beat.
      task.status = 'sending';
      task.knock = { decision: parsed.decision, targets: parsed.targets, body: parsed.body };
      task.reply = markdown;
      task.outbox = {
        status: 'sending', startedAt: iso(after), target: task.groupOpenid,
        chars: Array.from(parsed.body).length, targets: parsed.targets, kind: 'knock',
      };
      this.persist();
      try {
        const result = await withSendTimeout(this.transport.sendProactive(target, markdown), 'proactive');
        this.reload();
        task = this.state.tasks[task.id] || task;
        gs = ensureGuestState(this.state, this.config, task.guestId);
        const sentAt = this.now();
        const hb = gs.heartbeat || (gs.heartbeat = {});
        gs.stats.knockSent = (gs.stats.knockSent || 0) + 1;
        gs.lastError = null;
        gs.lastErrorAt = null;
        hb.lastDecisionAt = iso(sentAt);
        hb.lastResult = `sent:${parsed.decision}`;
        hb.lastKnockAt = iso(sentAt);
        finishTask(this.state, task, 'replied', sentAt, {
          reply: markdown,
          outbox: { ...task.outbox, status: 'sent', sentAt: iso(sentAt), receiptId: String(result?.id || result?.messageId || '') },
        });
        const diary = await appendGuestDiary(cfg, {
          kind: 'event',
          text: `8小时心跳：${parsed.decision === 'peer' ? '提醒小鲸' : parsed.decision === 'owner' ? '提醒主人' : '提醒两位'}：${parsed.body}`,
          source: 'QQ客座桥·8小时心跳',
          visibility: 'public',
          tags: ['heartbeat', 'qq'],
        });
        if (diary?.ok) gs.lastMemoryError = null;
        else if (diary && !diary.skipped) {
          gs.lastMemoryError = diary.error || 'diary_append_failed';
          this.logger?.warn?.(`guest diary append failed (${task.id}): ${diary.error}`);
        }
      } catch (error) {
        this.reload();
        task = this.state.tasks[task.id] || task;
        gs = ensureGuestState(this.state, this.config, task.guestId);
        const at = this.now();
        const hb = gs.heartbeat || (gs.heartbeat = {});
        gs.stats.unknown += 1;
        gs.lastError = 'unknown:send_maybe_delivered';
        gs.lastErrorAt = iso(at);
        hb.lastDecisionAt = iso(at);
        hb.lastResult = 'unknown:send_maybe_delivered';
        finishTask(this.state, task, 'unknown', at, {
          reply: markdown,
          outbox: { ...task.outbox, status: 'unknown', failedAt: iso(at) },
        });
        this.logger?.warn?.(`guest knock send result unknown (${task.id}); not retrying`);
      }
      return;
    }

    // A guest may choose to stay quiet like 大肥鱼: a leading 【不回】 sends nothing.
    // A leading 【不@某人】 / 【不@】 keeps the body but suppresses every real @ mention.
    const prepared = prepareGuestReply(replyRaw, { peers: guestPeers(cfg) });
    const reply = prepared.silent ? '' : stripMentionMarkers(prepared.text);
    if (!reply) {
      gs.stats.silent += 1;
      finishTask(this.state, task, 'silent', after);
      return;
    }
    if (Array.from(reply).length > MAX_REPLY_CHARS) {
      gs.stats.failed += 1;
      gs.lastError = 'reply_too_long';
      gs.lastErrorAt = iso(after);
      finishTask(this.state, task, 'failed', after, { lastError: 'reply_too_long' });
      return;
    }
    const rendered = prepared.noMention
      ? { text: reply, mentions: [] }
      : renderGuestMentions(reply, {
        peers: guestPeers(cfg).filter((p) => !prepared.suppressed.includes(p.name)),
        ownerOpenid: prepared.suppressed.includes('主人') ? '' : gs.binding.ownerOpenid,
      });
    const useMarkdown = rendered.mentions.length > 0 && typeof this.transport?.sendMarkdownReply === 'function';
    const outgoing = useMarkdown ? rendered.text : reply;
    if (Array.from(outgoing).length > MAX_REPLY_CHARS) {
      gs.stats.failed += 1;
      gs.lastError = 'reply_too_long';
      gs.lastErrorAt = iso(after);
      finishTask(this.state, task, 'failed', after, { lastError: 'reply_too_long' });
      return;
    }
    if (useMarkdown ? !this.transport?.sendMarkdownReply : !this.transport?.sendText) {
      gs.stats.failed += 1;
      gs.lastError = 'no_transport';
      finishTask(this.state, task, 'failed', after, { lastError: 'no_transport' });
      return;
    }

    // Persist the intent BEFORE sending. Once send is attempted, never retry: an error after
    // this point is `unknown` (the platform may have delivered it).
    task.status = 'sending';
    task.outbox = {
      status: 'sending', startedAt: iso(after), target: task.groupOpenid, chars: Array.from(outgoing).length,
      mentions: rendered.mentions, via: useMarkdown ? 'markdown' : 'text',
    };
    this.persist();
    try {
      const result = useMarkdown
        ? await withSendTimeout(this.transport.sendMarkdownReply(task.replyTarget, outgoing), 'markdown')
        : await withSendTimeout(this.transport.sendText(task.replyTarget, reply), 'text');
      this.reload();
      task = this.state.tasks[task.id] || task;
      gs = ensureGuestState(this.state, this.config, task.guestId);
      const sentAt = this.now();
      gs.stats.replied += 1;
      gs.lastError = null;
      gs.lastErrorAt = null;
      finishTask(this.state, task, 'replied', sentAt, {
        reply: outgoing,
        outbox: { ...task.outbox, status: 'sent', sentAt: iso(sentAt), receiptId: String(result?.id || result?.messageId || '') },
      });
      const fromLabel = task.peerName || '主人';
      const diary = await appendGuestDiary(cfg, {
        kind: 'talk',
        text: `${fromLabel}：${task.text}｜小舟：${reply}`,
        source: 'QQ群聊自动摘录',
        visibility: 'public',
        tags: ['qq', 'group'],
      });
      if (diary?.ok) gs.lastMemoryError = null;
      else if (diary && !diary.skipped) {
        gs.lastMemoryError = diary.error || 'diary_append_failed';
        this.logger?.warn?.(`guest diary append failed (${task.id}): ${diary.error}`);
      }
    } catch (error) {
      this.reload();
      task = this.state.tasks[task.id] || task;
      gs = ensureGuestState(this.state, this.config, task.guestId);
      const at = this.now();
      gs.stats.unknown += 1;
      gs.lastError = 'unknown:send_maybe_delivered';
      gs.lastErrorAt = iso(at);
      finishTask(this.state, task, 'unknown', at, {
        reply: outgoing,
        outbox: { ...task.outbox, status: 'unknown', failedAt: iso(at) },
      });
      this.logger?.warn?.(`guest send result unknown (${task.id}); not retrying`);
    }
  }
}

export function safeMessage(error) {
  const s = String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim();
  return s.slice(0, 160);
}

export function summarizeState(config, state) {
  const guests = {};
  for (const guestId of Object.keys(config?.guests || {})) {
    const cfg = config.guests[guestId];
    const gs = state?.guests?.[guestId];
    guests[guestId] = {
      displayName: cfg.displayName || guestId,
      configured: Boolean(cfg.appId && cfg.appSecret),
      enabled: Boolean(gs?.enabled),
      binding: gs?.binding
        ? { groupOpenid: gs.binding.groupOpenid, ownerOpenid: gs.binding.ownerOpenid, epoch: gs.binding.epoch, boundAt: gs.binding.boundAt }
        : null,
      claimPending: Boolean(gs?.claim || gs?.claimCandidate),
      claimCandidate: gs?.claimCandidate || null,
      recentCount: Array.isArray(gs?.recent) ? gs.recent.length : 0,
      knownMentionNames: Object.keys(gs?.knownMentions || {}),
      peerNames: guestPeers(cfg).map((p) => p.name),
      heartbeat: gs?.heartbeat ? {
        enabled: gs.heartbeat.enabled !== false,
        nextDueAt: gs.heartbeat.nextDueAt ? iso(gs.heartbeat.nextDueAt) : null,
        lastBeatAt: gs.heartbeat.lastBeatAt || null,
        lastDecisionAt: gs.heartbeat.lastDecisionAt || null,
        lastResult: gs.heartbeat.lastResult || null,
        lastKnockAt: gs.heartbeat.lastKnockAt || null,
        lastWakeAt: gs.heartbeat.lastWakeAt || null,
        lastWakeCount: Array.isArray(gs.heartbeat.lastWakeIds) ? gs.heartbeat.lastWakeIds.length : 0,
        beats: gs.heartbeat.beats || 0,
      } : null,
      stats: gs?.stats || null,
      lastError: gs?.lastError || null,
      lastMemoryError: gs?.lastMemoryError || null,
    };
  }
  return { masterEnabled: Boolean(state?.masterEnabled), queued: (state?.queue || []).length, guests };
}
