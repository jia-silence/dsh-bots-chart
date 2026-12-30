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

export const PASSIVE_TTL_MS = 15 * 60_000;
export const CLAIM_TTL_MS = 5 * 60_000;
export const MAX_CLAIM_ATTEMPTS = 5;
export const MAX_INPUT_CHARS = 2000;
export const MAX_REPLY_CHARS = 2000;
export const MAX_SEEN = 1000;
export const MAX_TASKS = 500;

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

/** Parse @-addressing from the normalized QQ message. Bot/self senders are never accepted. */
export function isAddressedToSelf(msg) {
  if (!msg || msg.kind !== 'group') return false;
  if (msg.senderIsBot === true || msg.author?.bot === true || msg.author?.user_openid === 'bot') return false;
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
  if (!isAddressedToSelf(msg)) return { kind: 'ignored', reason: 'not_addressed' };

  const groupOpenid = String(msg.groupOpenid || (msg.replyTarget?.scope === 'group' ? msg.replyTarget.targetId : '') || '').trim();
  const senderId = String(msg.senderId || msg.author?.member_openid || msg.author?.id || '').trim();
  const messageId = String(msg.messageId || msg.id || '').trim();
  const text = stripMentionMarkers(msg.content || msg.raw?.content || '');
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
  if (gs.binding.ownerOpenid !== senderId) return { kind: 'ignored', reason: 'sender_not_owner' };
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
    replyTarget: {
      scope: 'group',
      targetId: groupOpenid,
      msgId: messageId,
    },
    text,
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

/**
 * In-process bridge. Single pump guarantees one adapter run at a time across all guests.
 * `transport` contract: optional start(signal)/stop()/onMessage(fn), sendText(target,text)->Promise<{id?}>.
 * `adapter` contract: generate({ task, guest, config, signal })->Promise<string>.
 */
export class GuestBridge {
  constructor({ dir, config, state, adapter, transport, logger = console, now = Date.now, autoPump = true }) {
    this.dir = dir;
    this.config = config;
    this.state = state;
    this.adapter = adapter;
    this.transport = transport;
    this.logger = logger;
    this.now = now;
    this.autoPump = autoPump;
    this.pumping = false;
    this.stopped = false;
    this.unsubscribe = null;
    this.abort = null;
  }

  persist() {
    if (this.dir) saveState(this.dir, this.state);
  }

  reload() {
    if (this.dir && fs.existsSync(statePath(this.dir))) this.state = loadState(this.dir);
    return this.state;
  }

  async start() {
    if (this.transport?.onMessage) this.unsubscribe = this.transport.onMessage((msg) => this.handleMessage(msg));
    if (this.transport?.start) {
      this.abort = new AbortController();
      Promise.resolve(this.transport.start(this.abort.signal)).catch((error) => this.logger?.warn?.(`guest transport stopped: ${safeMessage(error)}`));
    }
    if (this.autoPump) void this.pump();
    return this;
  }

  async stop() {
    this.stopped = true;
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
        if (event.kind !== 'ignored' || event.reason === 'disabled' || event.reason === 'claim_mismatch' || event.reason === 'claim_unavailable') changed = true;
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
    while (q.length) {
      const id = q.shift();
      const task = this.state.tasks[id];
      if (!task || task.status !== 'queued') continue;
      return task;
    }
    return null;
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
      if (block === 'expired') gs.stats.expired += 1;
      finishTask(this.state, task, block === 'expired' ? 'expired' : 'cancelled', now, { lastError: block });
      return;
    }

    task.status = 'running';
    task.startedAt = iso(now);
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
      });
    } catch (error) {
      this.reload();
      task = this.state.tasks[task.id] || task;
      gs = ensureGuestState(this.state, this.config, task.guestId);
      const at = this.now();
      gs.stats.failed += 1;
      gs.lastError = `adapter_failed:${safeMessage(error)}`;
      gs.lastErrorAt = iso(at);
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
      if (blockAfter === 'expired') gs.stats.expired += 1;
      finishTask(this.state, task, blockAfter === 'expired' ? 'expired' : 'cancelled', after, { lastError: blockAfter });
      return;
    }

    const reply = stripMentionMarkers(replyRaw);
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
    if (!this.transport?.sendText) {
      gs.stats.failed += 1;
      gs.lastError = 'no_transport';
      finishTask(this.state, task, 'failed', after, { lastError: 'no_transport' });
      return;
    }

    // Persist the intent BEFORE sending. Once send is attempted, never retry: an error after
    // this point is `unknown` (the platform may have delivered it).
    task.status = 'sending';
    task.outbox = { status: 'sending', startedAt: iso(after), target: task.groupOpenid, chars: Array.from(reply).length };
    this.persist();
    try {
      const result = await this.transport.sendText(task.replyTarget, reply);
      this.reload();
      task = this.state.tasks[task.id] || task;
      gs = ensureGuestState(this.state, this.config, task.guestId);
      const sentAt = this.now();
      gs.stats.replied += 1;
      gs.lastError = null;
      gs.lastErrorAt = null;
      finishTask(this.state, task, 'replied', sentAt, {
        reply,
        outbox: { ...task.outbox, status: 'sent', sentAt: iso(sentAt), receiptId: String(result?.id || result?.messageId || '') },
      });
    } catch (error) {
      this.reload();
      task = this.state.tasks[task.id] || task;
      gs = ensureGuestState(this.state, this.config, task.guestId);
      const at = this.now();
      gs.stats.unknown += 1;
      gs.lastError = 'unknown:send_maybe_delivered';
      gs.lastErrorAt = iso(at);
      finishTask(this.state, task, 'unknown', at, {
        reply,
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
      stats: gs?.stats || null,
      lastError: gs?.lastError || null,
    };
  }
  return { masterEnabled: Boolean(state?.masterEnabled), queued: (state?.queue || []).length, guests };
}
