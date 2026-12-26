/**
 * dsh-bots-chart · QQ 机器人桥（一个 QQ 机器人 → 一个 dsh-pet 桌宠，或只做主动消息）。
 *
 * 两件事：
 * 1) 收：把主人从 QQ 私聊发来的文字交给 dsh-pet 的 POST /chat（和桌面上手动聊天
 *    走同一个入口：同一份人设、memory.json、日记和气泡），再把它的回复发回 QQ。
 *    不经过 DSH 会话，不占小鲸的上下文，也不用等小鲸转发。
 * 2) 发：sendProactive(text) 给已认领的主人发主动私聊；sendGroupProactive(text) 给已认领的
 *    三人小群发主动消息，句首 @小鲸 / @主人 转成 QQ 真 mention（两个都写就两个都 @；
 *    一个都没写时按调用方给的目标兜底，默认仍是 @小鲸，并单独计数）。
 *    供 agent 在会话/定时任务里调用，让桌宠能主动找人。受 QQ 平台主动消息频控约束。
 *
 * 多 bot 群聊规则（这一层以前长在 dsh-pet-link 里，现在独立成家）：
 * - 只服务第一个被 @ 认领的群、该群里第一个 @ 它的主人；群里只认显式 @ 它的消息。
 * - allowedBotPeers 是白名单里的伙伴机器人：只放行「已认领群里且 @ 了它」的消息，
 *   给桌宠喂消息时加上【QQ群】<名字> @ 你：… 的来源标记；不允许伙伴 bot 认领。
 * - 桌宠回复时自己在句首写 @<伙伴名>，桥把它转成 QQ 真 mention；忘了才兜底补一个，
 *   并分别记 peerSelfAt / peerFallbackAt，方便发现它又忘了。
 * - 普通群友 @ 它仍然走主人→桌宠那条路；bot 的私聊消息一律忽略，防止两个 bot 互刷。
 *
 * 凭据在 <profile>/dsh-pet-qq.config.json（沿用旧文件名，不随插件源码分发）；
 * 状态在 <profile>/dsh-pet-qq.state.json（认领关系跨升级保留）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG = '[dsh-bots-chart]';
const CHAT_LIMIT = 2000;
const REPLY_TIMEOUT_MS = 180_000;
// QQ 群里小鲸的消息在喂给大肥鱼前加上来源标记；人设里的【QQ 群】规矩认这个前缀。
const PEER_INPUT_TAG = '【QQ群】';
const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 桌宠自己在句首写的「@<伙伴名>」：容忍半角/全角 @、前后空格、Markdown 加粗，
 * 以及后面紧跟标点。伙伴名来自配置的身份表，不再写死。
 */
function selfAtPeerPattern(name) {
  return new RegExp(`^\\s*(?:\\*\\*|__)?\\s*[@＠]\\s*${escapeRegExp(name)}\\s*(?:\\*\\*|__)?(?=\\s|[，,、：:！!？?。.~～\\-—]|$)`, 'u');
}

/** 群主动消息句首可连着写多枚 @，所以「和 / 及 / &」也算名字后的连接边界。 */
function groupMentionPattern(name) {
  return new RegExp(`^\\s*(?:\\*\\*|__)?\\s*[@＠]\\s*${escapeRegExp(name)}\\s*(?:\\*\\*|__)?(?=\\s|[，,、：:！!？?。.~～\\-—和及&]|$)`, 'u');
}

/** 伙伴机器人在群里的消息 → 桌宠看到的话（带来源和「@ 你」上下文，方便它自己决定回 @）。 */
export function formatPeerInput(peer, text) {
  const name = peer?.name || '另一个机器人';
  return `${PEER_INPUT_TAG}${name} @ 你：${String(text ?? '').trim()}`;
}

/**
 * 桌宠给伙伴机器人的回复 → QQ 群 markdown。
 * 它自己在句首写了 @<伙伴名>，就把它这一下转成 QQ 真正的 mention，并去掉重复的字面 @；
 * 万一它忘了写，仍然兜底补上真 mention，保证对方收得到（同时记 peerFallbackAt 便于发现又忘了）。
 * peer.mentionId 是伙伴在本机器人视角下的成员号；没单独配就用 openid。
 */
export function formatPeerReply(peer, reply) {
  const raw = String(reply ?? '').trim();
  const name = typeof peer?.name === 'string' ? peer.name.trim() : '';
  const mentionId = typeof peer?.mentionId === 'string' ? peer.mentionId.trim() : '';
  if (!name || !mentionId) throw new Error('bots-chart: formatPeerReply 需要 peer.name 和 peer.mentionId');
  const match = raw.match(selfAtPeerPattern(name));
  const mention = `<qqbot-at-user id="${mentionId}" />`;
  if (!match) return { text: `${mention} ${raw}`, selfAt: false };
  const body = raw.slice(match[0].length).trim();
  const gap = /^[，,、：:！!？?。.~～\-—]/u.test(body) ? '' : ' ';
  return { text: body ? `${mention}${gap}${body}` : mention, selfAt: true };
}

const OWNER_MENTION_NAME = '主人';

/**
 * 主动群消息的收件人：大肥鱼自己在正文开头写 @小鲸、@主人（可只写一个，也可两个都写），
 * 每个都转成 QQ 真 mention；字面 @ 被吃掉，不重复显示。支持全角 @、加粗、两枚 @ 之间用
 * 空格/顿号/逗号/「和」连接；只在句首生效，句中提到名字不会 ping 人。
 *
 * 她一个都没写时，才按 options.targets（由 dsh-pet-link 按她选的投递标记传来）兜底；
 * 老调用不传 targets 时仍默认补 @小鲸，保持 1.0.1 的行为。ownerMentionId 必须是主人在
 * 大肥鱼这个机器人视角下的群 member_openid（即 state.groupOwnerSenderId）。
 */
export function formatGroupProactiveReply(peer, reply, options = {}) {
  const raw = String(reply ?? '').trim();
  const name = typeof peer?.name === 'string' ? peer.name.trim() : '';
  const peerMentionId = typeof peer?.mentionId === 'string' ? peer.mentionId.trim() : '';
  if (!name || !peerMentionId) throw new Error('bots-chart: formatGroupProactiveReply 需要 peer.name 和 peer.mentionId');
  const ownerMentionId = typeof options?.ownerMentionId === 'string' ? options.ownerMentionId.trim() : '';
  if (groupMentionPattern(OWNER_MENTION_NAME).test(raw) && !ownerMentionId) {
    throw new Error('bots-chart: 还不知道主人在这个群里的 member_openid，不能把 @主人 转成真 mention');
  }
  const targets = [{ key: 'peer', name, id: peerMentionId }];
  if (ownerMentionId) targets.push({ key: 'owner', name: OWNER_MENTION_NAME, id: ownerMentionId });

  // 只吃句首连续的已知 @；顺序随她写。两枚 @ 之间的连接标点只有后面真跟着下一枚时才吞掉，
  // 所以「@小鲸，你好」仍保留逗号（与 formatPeerReply 一致）。
  const hits = [];
  let rest = raw;
  while (true) {
    const remaining = targets
      .filter((target) => !hits.some((hit) => hit.key === target.key))
      .sort((a, b) => b.name.length - a.name.length);
    let matched = null;
    for (const target of remaining) {
      const m = rest.match(groupMentionPattern(target.name));
      if (m) {
        matched = { target, length: m[0].length };
        break;
      }
    }
    if (!matched) break;
    hits.push({ key: matched.target.key, id: matched.target.id, name: matched.target.name });
    rest = rest.slice(matched.length);
    const sep = rest.match(/^\s*[、,，和及&]\s*/u);
    if (sep) {
      const after = rest.slice(sep[0].length);
      const nextIsKnownMention = targets.some(
        (target) => !hits.some((hit) => hit.key === target.key) && groupMentionPattern(target.name).test(after),
      );
      if (nextIsKnownMention) rest = after;
    }
  }

  let emitted = hits;
  let fallback = false;
  let tail = rest;
  if (hits.length === 0) {
    const requested = Array.isArray(options?.targets)
      ? [...new Set(options.targets.filter((key) => key === 'peer' || key === 'owner'))]
      : [];
    const keys = requested.length ? requested : ['peer'];
    if (keys.includes('owner') && !ownerMentionId) {
      throw new Error('bots-chart: 还不知道主人在这个群里的 member_openid，不能把 @主人 转成真 mention');
    }
    emitted = keys.map((key) => {
      const target = targets.find((candidate) => candidate.key === key);
      return { key: target.key, id: target.id, name: target.name };
    });
    fallback = true;
    tail = raw;
  }

  const tags = emitted.map((hit) => `<qqbot-at-user id="${hit.id}" />`).join(' ');
  const body = tail.replace(/^\s+/u, '');
  const gap = body && !/^[，,、：:！!？?。.~～\-—]/u.test(body) ? ' ' : '';
  const mentioned = { peer: emitted.some((hit) => hit.key === 'peer'), owner: emitted.some((hit) => hit.key === 'owner') };
  return {
    text: hits.length === 0 && !body ? `${tags} ` : `${tags}${gap}${body}`,
    // selfAt 沿用旧含义：@小鲸 是她自己写的（两个都写时也为 true）；有没有兜底另看 fallback。
    selfAt: hits.some((hit) => hit.key === 'peer'),
    fallback,
    mentioned,
  };
}

// ── 主动消息回执：最近成功的投递 + 今日计数（只写本地状态，不含 secret） ──────

export const PROACTIVE_RECEIPT_LIMIT = 5;
const RECEIPT_TARGETS = ['peer', 'owner'];
const orderedTargets = (raw) => RECEIPT_TARGETS.filter((key) => Array.isArray(raw) && raw.includes(key));
const emptyDaily = (day) => ({ day, owner: 0, group: 0, groupMentionedPeer: 0, groupMentionedOwner: 0, groupFallback: 0 });

/** 用机器本地时区取日期键；今日计数按本地零点换日，不依赖 UTC。 */
export function localDayKey(at = new Date()) {
  const d = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(d.getTime())) throw new Error('bots-chart: localDayKey 收到无效时间');
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 一条主动投递回执。requested 是调用方请求的收件人（空数组 = 没指定，由正文 @ 决定）；
 * mentioned 是实际送达时真 @ 了谁；fallback=true 表示正文没写 @、由桥按请求兜底补的。
 */
export function buildProactiveReceipt({ kind = 'group', requestedTargets, mentioned, fallback = false, messageId = '', at = new Date() } = {}) {
  const when = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(when.getTime())) throw new Error('bots-chart: buildProactiveReceipt 收到无效时间');
  if (kind !== 'group' && kind !== 'owner') throw new Error('bots-chart: 回执 kind 只能是 group 或 owner');
  const base = { at: when.toISOString(), day: localDayKey(when), messageId: String(messageId ?? '').slice(0, 256) };
  if (kind === 'owner') {
    return { ...base, kind, requested: ['owner'], mentioned: ['owner'], fallback: false };
  }
  const actual = Array.isArray(mentioned)
    ? orderedTargets(mentioned)
    : orderedTargets(RECEIPT_TARGETS.filter((key) => mentioned?.[key] === true));
  return { ...base, kind, requested: orderedTargets(requestedTargets), mentioned: actual, fallback: fallback === true };
}

/** 把回执写进 state：只留最近 5 条，累加当日计数；跨日时自动开新的一天。 */
export function appendProactiveReceipt(state, receipt) {
  if (!state || typeof state !== 'object') throw new Error('bots-chart: appendProactiveReceipt 需要 state');
  if (!receipt || typeof receipt !== 'object') throw new Error('bots-chart: appendProactiveReceipt 需要 receipt');
  const list = Array.isArray(state.proactiveReceipts) ? state.proactiveReceipts : [];
  state.proactiveReceipts = [...list, receipt].slice(-PROACTIVE_RECEIPT_LIMIT);
  const day = typeof receipt.day === 'string' && receipt.day ? receipt.day : localDayKey(new Date(receipt.at));
  if (!state.proactiveDaily || state.proactiveDaily.day !== day) state.proactiveDaily = emptyDaily(day);
  const daily = state.proactiveDaily;
  if (receipt.kind === 'owner') {
    daily.owner += 1;
  } else if (receipt.kind === 'group') {
    daily.group += 1;
    const actual = Array.isArray(receipt.mentioned) ? receipt.mentioned : [];
    if (actual.includes('peer')) daily.groupMentionedPeer += 1;
    if (actual.includes('owner')) daily.groupMentionedOwner += 1;
    if (receipt.fallback === true) daily.groupFallback += 1;
  }
  return state;
}

/** 给状态工具看的只读摘要：今日计数（按 now 的本地日期）+ 最近回执（旧→新）；旧状态文件缺字段也能读。 */
export function proactiveStatus(rawState, now = new Date()) {
  const receipts = (Array.isArray(rawState?.proactiveReceipts) ? rawState.proactiveReceipts : [])
    .slice(-PROACTIVE_RECEIPT_LIMIT)
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      at: typeof item.at === 'string' ? item.at : '',
      kind: item.kind === 'group' ? 'group' : 'owner',
      requested: orderedTargets(item.requested),
      mentioned: orderedTargets(item.mentioned),
      fallback: item.fallback === true,
      messageId: typeof item.messageId === 'string' ? item.messageId : '',
    }));
  const today = emptyDaily(localDayKey(now));
  const rawToday = rawState?.proactiveDaily;
  if (rawToday && rawToday.day === today.day) {
    for (const key of ['owner', 'group', 'groupMentionedPeer', 'groupMentionedOwner', 'groupFallback']) {
      const n = Number(rawToday[key]);
      today[key] = Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
    }
  }
  return { today, receipts };
}

/**
 * 主动群消息的请求体。必须是 msg_type=2 的 Markdown：QQ 只在 Markdown 消息里
 * 把 <qqbot-at-user id="…" /> 渲染成真 @；如果走 sendText（纯文本 msg_type=0），
 * 手机上只会看到这串标签原文，对方也不会被提醒/唤醒。
 * 不带 msgId，SDK 的 send() 会按主动消息发到已认领的群。
 */
export function buildGroupProactiveRequest(groupOpenid, markdown) {
  const targetId = typeof groupOpenid === 'string' ? groupOpenid.trim() : '';
  if (!targetId) throw new Error('bots-chart: buildGroupProactiveRequest 需要 groupOpenid');
  return {
    target: { scope: 'group', targetId },
    msgType: 2,
    markdown: { content: String(markdown ?? '') },
  };
}

/**
 * 状态文件放在 DSH profile 目录（默认 <home>/.dsh/profiles/desktop），
 * 这样升级/换 D 盘时认领关系还在，也不依赖宿主进程里有没有 DSH_PROFILE_DIR。
 * 来源优先级：DSH_BOTS_CHART_PROFILE_DIR / 旧名 DSH_QQ_BOTS_PROFILE_DIR（测试用）→ DSH_PROFILE_DIR →
 * 从安装位置 <profile>/node_modules/dsh-bots-chart/ 推 → $DSH_HOME/profiles/desktop → 临时目录。
 */
export function profileDir() {
  if (process.env.DSH_BOTS_CHART_PROFILE_DIR) return process.env.DSH_BOTS_CHART_PROFILE_DIR;
  if (process.env.DSH_QQ_BOTS_PROFILE_DIR) return process.env.DSH_QQ_BOTS_PROFILE_DIR;
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR;
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidate = path.resolve(here, '..', '..');
    const dirName = path.basename(here);
    if ((dirName === 'dsh-bots-chart' || dirName === 'dsh-qq-bots') && fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
  } catch {
    /* ignore */
  }
  try {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    const candidate = path.join(home, 'profiles', 'desktop');
    if (fs.existsSync(candidate)) return candidate;
  } catch {
    /* ignore */
  }
  return path.join(os.tmpdir(), 'dsh-bots-chart-state');
}

const configFile = () => path.join(profileDir(), 'dsh-pet-qq.config.json');
const stateFile = () => path.join(profileDir(), 'dsh-pet-qq.state.json');

function readConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    if (!raw || raw.enabled === false) return null;
    if (typeof raw.appId !== 'string' || !raw.appId.trim()) return null;
    if (typeof raw.appSecret !== 'string' || !raw.appSecret.trim()) return null;
// 群聊里只接受显式白名单里的伙伴机器人。openid 是对方在本机器人视角下的成员号。
    const allowedBotPeers = (Array.isArray(raw.allowedBotPeers) ? raw.allowedBotPeers : [])
      .map((peer) => ({
        name: typeof peer?.name === 'string' && peer.name.trim() ? peer.name.trim().slice(0, 40) : '另一个机器人',
        openid: typeof peer?.openid === 'string' ? peer.openid.trim() : '',
        mentionId: typeof peer?.mentionId === 'string' && peer.mentionId.trim() ? peer.mentionId.trim() : '',
      }))
      .filter((peer) => peer.openid)
      .map((peer) => ({ ...peer, mentionId: peer.mentionId || peer.openid }));
    return { appId: raw.appId.trim(), appSecret: raw.appSecret.trim(), petId: raw.petId || 'main', allowedBotPeers };
  } catch {
    return null;
  }
}

function freshState(appId) {
  return {
    version: 1,
    botAppId: appId,
    petId: 'main',
    ownerOpenid: null,
    groupOpenid: null,
    groupOwnerSenderId: null,
    connected: false,
    startedAt: new Date().toISOString(),
    lastReadyAt: null,
    lastMessageAt: null,
    lastReplyAt: null,
    lastProactiveAt: null,
    lastProactiveError: null,
    lastProactiveErrorAt: null,
    lastGroupProactiveAt: null,
    lastGroupProactiveError: null,
    lastGroupProactiveErrorAt: null,
    proactiveReceipts: [],
    proactiveDaily: null,
    lastError: null,
    lastErrorAt: null,
    counts: { received: 0, replied: 0, ignored: 0, failed: 0, proactive: 0, proactiveGroup: 0, groupProactiveSelfAt: 0, groupProactiveOwnerAt: 0, groupProactiveBothAt: 0, groupProactiveFallbackAt: 0, peerReceived: 0, peerReplied: 0, peerSelfAt: 0, peerFallbackAt: 0 },
  };
}

function loadState(appId) {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (raw && raw.version === 1 && raw.botAppId === appId) {
      raw.counts = { received: 0, replied: 0, ignored: 0, failed: 0, proactive: 0, proactiveGroup: 0, groupProactiveSelfAt: 0, groupProactiveOwnerAt: 0, groupProactiveBothAt: 0, groupProactiveFallbackAt: 0, peerReceived: 0, peerReplied: 0, peerSelfAt: 0, peerFallbackAt: 0, ...(raw.counts || {}) };
      return { ...freshState(appId), ...raw };
    }
  } catch {
    /* 首次运行 */
  }
  return freshState(appId);
}

export function installQqBridge(ctx, { callPet }) {
  let stopped = false;
  let bot = null;
  let abort = null;
  let restartTimer = null;
  let config = null;
  let state = null;
  const seen = new Set();
  const jobs = [];
  let pumping = false;
  // 与 dsh-im 的 qq-mention 同一口径：SDK 会把 @机器人 从正文里抹掉，先记下“是在叫它”。
  // 标记用普通属性，确保中间件打的标在 acceptMessage 里读得到。
  const addressedToBot = '__dshPetQqAddressedToBot';
  const selfMentions = (message) => (Array.isArray(message?.mentions)
    ? message.mentions.filter((mention) => mention?.is_you === true)
    : []);
  const isAddressed = (message) => Boolean(message) && (message.kind !== 'group'
    || message[addressedToBot] === true
    || message.rawEventType === 'GROUP_AT_MESSAGE_CREATE'
    || selfMentions(message).length > 0);

  const safe = (text) => {
    let out = String(text ?? '');
    if (config?.appSecret) out = out.split(config.appSecret).join('***');
    return out.replace(/\s+/g, ' ').trim().slice(0, 400);
  };
  const note = (text) => {
    try { ctx.logger?.info?.(`${TAG} ${text}`); } catch { /* ignore */ }
  };
  const warn = (text) => {
    try { ctx.logger?.warn?.(`${TAG} ${text}`); } catch { /* ignore */ }
  };
  const persist = () => {
    if (!state) return;
    try {
      const target = stateFile();
      const tmp = `${target}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch (error) {
      warn(`state write failed: ${safe(error?.message ?? error)}`);
    }
  };
  const fail = (where, error) => {
    const message = safe(error?.message ?? error);
    if (state) {
      state.lastError = `${where}: ${message}`;
      state.lastErrorAt = new Date().toISOString();
      persist();
    }
    warn(`${where}: ${message}`);
  };

  function scheduleRestart(delayMs) {
    if (stopped || restartTimer) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      void launch();
    }, delayMs);
    restartTimer.unref?.();
  }

  async function launch() {
    if (stopped) return;
    config = readConfig();
    if (!config) {
      note('no config; QQ bridge idle');
      return;
    }
    state = loadState(config.appId);
    state.petId = config.petId;
    state.connected = false;
    persist();

    let sdk;
    try {
      sdk = await import('@tencent-connect/qqbot-nodejs');
    } catch (error) {
      fail('加载 QQ SDK 失败', error);
      scheduleRestart(60_000);
      return;
    }
    if (stopped) return;
    const { QQBot, contentSanitizer } = sdk;
    const botMentionIds = new Set([config.appId]);
    const normalizeMentions = (message) => {
      if (message?.kind !== 'group') return;
      for (const mention of selfMentions(message)) {
        for (const id of [mention.id, mention.user_openid, mention.member_openid]) {
          if (typeof id === 'string' && id.trim()) botMentionIds.add(id.trim());
        }
      }
      const marker = /<@!?([^<>\s]+)>/gu;
      const content = typeof message.content === 'string' ? message.content : '';
      const rawContent = typeof message.raw?.content === 'string' ? message.raw.content : '';
      const mentioned = isAddressed(message)
        || [...`${content}\n${rawContent}`.matchAll(marker)].some((match) => botMentionIds.has(match[1]));
      message[addressedToBot] = mentioned;
      message.content = content.replace(marker, (match, id) => (botMentionIds.has(id) ? '' : match)).trim();
    };
    const sdkLogger = {
      error: (...a) => warn(a.map((x) => (typeof x === 'string' ? safe(x) : safe(x?.message ?? x))).join(' ')),
      warn: (...a) => warn(a.map((x) => (typeof x === 'string' ? safe(x) : safe(x?.message ?? x))).join(' ')),
      info: () => {},
      debug: () => {},
    };
    abort = new AbortController();
    let instance;
    try {
      instance = new QQBot({
        appId: config.appId,
        appSecret: config.appSecret,
        accountId: `dsh-pet-qq-${config.appId}`,
        logger: sdkLogger,
        transport: 'websocket',
        tokenPrefetch: 'sync',
        markdownSupport: false,
      });
      instance.use(async (eventCtx, next) => {
        if (eventCtx?.message) normalizeMentions(eventCtx.message);
        await next();
      });
      if (typeof contentSanitizer === 'function') instance.use(contentSanitizer({ parseFaceTags: true }));
    } catch (error) {
      fail('创建 QQ 客户端失败', error);
      scheduleRestart(30_000);
      return;
    }
    bot = instance;
    const markReady = (data) => {
      if (stopped || bot !== instance) return;
      if (typeof data?.user?.id === 'string' && data.user.id.trim()) botMentionIds.add(data.user.id.trim());
      state.connected = true;
      state.lastReadyAt = new Date().toISOString();
      state.lastError = null;
      persist();
      note(`connected as appId=${config.appId}`);
    };
    instance.on('ready', markReady);
    instance.on('resumed', markReady);
    instance.on('disconnected', (info) => {
      if (stopped || bot !== instance) return;
      state.connected = false;
      state.lastError = `disconnected: code=${info?.code} reason=${safe(info?.reason)}`;
      state.lastErrorAt = new Date().toISOString();
      persist();
      if (info?.willReconnect === false) scheduleRestart(5_000);
    });
    instance.on('error', (error) => {
      if (stopped || bot !== instance) return;
      fail('QQ 连接错误', error);
    });
    instance.on('message', (_eventCtx, msg) => {
      if (stopped || bot !== instance) return;
      try {
        acceptMessage(msg);
      } catch (error) {
        fail('收消息失败', error);
      }
    });
    const run = instance.start(abort.signal);
    void Promise.resolve(run).catch((error) => {
      if (stopped || bot !== instance) return;
      fail('QQ 连接停止', error);
      state.connected = false;
      persist();
      scheduleRestart(15_000);
    });
  }

  function acceptMessage(msg) {
    const messageId = typeof msg?.messageId === 'string' ? msg.messageId : '';
    if (!messageId || seen.has(messageId)) return;
    seen.add(messageId);
    if (seen.size > 500) {
      const first = seen.values().next().value;
      seen.delete(first);
    }
    state.counts.received += 1;
    state.lastMessageAt = new Date().toISOString();
    if (msg.kind !== 'c2c' && msg.kind !== 'group') {
      state.counts.ignored += 1;
      persist();
      return;
    }
    const senderId = typeof msg.senderId === 'string' ? msg.senderId.trim() : '';
    if (!senderId) {
      state.counts.ignored += 1;
      persist();
      return;
    }
    // 只放行白名单里的伙伴机器人，而且只放行它在已认领群里的消息；其他机器人一律不喂给大肥鱼的记忆。
    const peer = msg.senderIsBot === true
      ? (config?.allowedBotPeers || []).find((candidate) => candidate.openid === senderId) || null
      : null;
    if (msg.senderIsBot === true && (!peer || msg.kind !== 'group')) {
      state.counts.ignored += 1;
      persist();
      return;
    }
    let target;
    if (msg.kind === 'c2c') {
      const owner = state.ownerOpenid;
      if (owner && senderId !== owner) {
        state.counts.ignored += 1;
        persist();
        note('ignored a c2c message from a non-owner');
        return;
      }
      if (!owner) {
        state.ownerOpenid = senderId;
        note('owner claimed by first c2c sender');
      }
      target = msg.replyTarget && msg.replyTarget.scope === 'c2c' && msg.replyTarget.targetId === senderId
        ? msg.replyTarget
        : { scope: 'c2c', targetId: senderId, msgId: messageId };
    } else {
      // 群里只理会叫它的消息；别的成员/别的群一律不喂给它的记忆。
      if (!isAddressed(msg)) {
        state.counts.ignored += 1;
        persist();
        return;
      }
      const groupOpenid = typeof msg.groupOpenid === 'string' && msg.groupOpenid.trim()
        ? msg.groupOpenid.trim()
        : (msg.replyTarget?.scope === 'group' && typeof msg.replyTarget.targetId === 'string'
          ? msg.replyTarget.targetId.trim() : '');
      if (!groupOpenid) {
        state.counts.ignored += 1;
        persist();
        return;
      }
      if (peer) {
        // 伙伴机器人不参与群主认领；它只能在主人已经认领的这个群里跟大肥鱼说话。
        if (!state.groupOpenid || state.groupOpenid !== groupOpenid) {
          state.counts.ignored += 1;
          persist();
          note('ignored a peer bot group message outside the claimed group');
          return;
        }
        target = msg.replyTarget && msg.replyTarget.scope === 'group' && msg.replyTarget.targetId === groupOpenid
          ? msg.replyTarget
          : { scope: 'group', targetId: groupOpenid, msgId: messageId };
        state.counts.peerReceived += 1;
        persist();
      } else {
      if (!state.groupOpenid) {
        state.groupOpenid = groupOpenid;
        state.groupOwnerSenderId = senderId;
        note('group and its first @ sender claimed');
      }
      if (state.groupOpenid !== groupOpenid || state.groupOwnerSenderId !== senderId) {
        state.counts.ignored += 1;
        persist();
        note('ignored a group message from outside the claimed group/owner');
        return;
      }
      target = msg.replyTarget && msg.replyTarget.scope === 'group' && msg.replyTarget.targetId === groupOpenid
        ? msg.replyTarget
        : { scope: 'group', targetId: groupOpenid, msgId: messageId };
      }
    }
    const text = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (!text) {
      jobs.push({ kind: 'empty', target, peer });
    } else if (text.length > CHAT_LIMIT) {
      jobs.push({ kind: 'toolong', target, peer });
    } else {
      jobs.push({ kind: 'chat', target, text, peer });
    }
    persist();
    void pump();
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (!stopped && jobs.length > 0) {
        const job = jobs.shift();
        const instance = bot;
        if (!instance) {
          state.counts.failed += 1;
          fail('回复失败', new Error('QQ bot is not connected'));
          continue;
        }
        try {
          if (job.kind === 'empty') {
            await instance.sendText(job.target, '（大肥鱼现在只认得文字；图片、语音、文件这些还塞不进它的脑子。）');
            continue;
          }
          if (job.kind === 'toolong') {
            await instance.sendText(job.target, '（这条太长了，大肥鱼一次最多吃 2000 字，拆短点再发。）');
            continue;
          }
          let typingTimer = null;
          try {
            await instance.sendTyping(job.target, 30);
            typingTimer = setInterval(() => { instance.sendTyping(job.target, 30).catch(() => {}); }, 25_000);
            typingTimer.unref?.();
          } catch {
            /* 输入中提示失败不影响回复 */
          }
          let reply = '';
          try {
            const data = await callPet(ctx, {
              method: 'POST',
              path: '/chat',
              query: { pet: config.petId, surface: 'any' },
              // 伙伴的群消息标清来源；桌宠人设里的【QQ 群】规矩教它自己写 @<伙伴名>。
              body: { text: job.peer ? formatPeerInput(job.peer, job.text) : job.text },
              timeoutMs: REPLY_TIMEOUT_MS,
            });
            reply = typeof data?.text === 'string' ? data.text.trim() : '';
          } finally {
            if (typingTimer) clearInterval(typingTimer);
          }
          if (!reply) throw new Error('pet returned an empty reply');
          if (job.peer) {
            // 桌宠自己写 @<伙伴名> 就采用它的；忘了才兜底。标记里用本机器人视角下伙伴的成员号。
            const out = formatPeerReply(job.peer, reply);
            await instance.sendMarkdown(job.target, out.text);
            if (out.selfAt) state.counts.peerSelfAt += 1;
            else state.counts.peerFallbackAt += 1;
            state.counts.peerReplied += 1;
          } else {
            await instance.sendText(job.target, reply);
          }
          state.counts.replied += 1;
          state.lastReplyAt = new Date().toISOString();
          state.lastError = null;
          persist();
          note(`replied (${reply.length} chars)`);
        } catch (error) {
          state.counts.failed += 1;
          const message = safe(error?.message ?? error).slice(0, 180);
          state.lastError = `reply failed: ${message}`;
          state.lastErrorAt = new Date().toISOString();
          persist();
          warn(`reply failed: ${message}`);
          try {
            await instance.sendText(job.target, `（大肥鱼这边刚才卡了一下：${message}。稍后再发一句试试。）`);
          } catch {
            /* 投递也失败就只留在状态里 */
          }
        }
      }
    } finally {
      pumping = false;
      if (!stopped && jobs.length > 0) void pump();
    }
  }

  // ── 主动私聊：大肥鱼的 QQ 机器人 → 已认领的主人 ──────────────────────────
  async function sendProactive(text) {
    const content = String(text ?? '').trim();
    if (!content) throw new Error('大肥鱼 QQ 主动消息：内容不能为空');
    if (Array.from(content).length > 2000) throw new Error('大肥鱼 QQ 主动消息：一次最多 2000 字');
    if (stopped) throw new Error('大肥鱼 QQ 桥已停止');
    if (!config) config = readConfig();
    if (!bot) throw new Error('大肥鱼的 QQ 桥还没连上');
    if (!state) throw new Error('大肥鱼 QQ 桥状态未就绪');
    if (!state.connected) throw new Error('大肥鱼的 QQ 桥当前不在线');
    if (!state.ownerOpenid) throw new Error('主人还没在 QQ 里认领大肥鱼（先给它发一条私聊）');
    try {
      // 不带 msgId → SDK 走 sendProactiveMessage；目标只认已认领的 owner。
      const result = await bot.sendText({ scope: 'c2c', targetId: state.ownerOpenid }, content);
      state.counts.proactive += 1;
      const sentAt = new Date();
      const messageId = result?.id ?? result?.message?.id ?? result?.messageId ?? '';
      state.lastProactiveAt = sentAt.toISOString();
      state.lastProactiveError = null;
      appendProactiveReceipt(state, buildProactiveReceipt({ kind: 'owner', messageId, at: sentAt }));
      persist();
      note(`proactive sent (${content.length} chars)`);
      return {
        ok: true,
        messageId,
        chars: Array.from(content).length,
      };
    } catch (error) {
      const message = safe(error?.message ?? error);
      state.lastProactiveError = message;
      state.lastProactiveErrorAt = new Date().toISOString();
      persist();
      warn(`proactive failed: ${message}`);
      throw new Error(`大肥鱼 QQ 主动消息发送失败：${message}`);
    }
  }

  // ── 主动群聊：大肥鱼的 QQ 机器人 → 已认领的三人小群（句首 @小鲸 / @主人 / 两个都 @） ──
  // 大肥鱼自己写了几个就采用几个：@小鲸 单独计 groupProactiveSelfAt，带 @主人 计
  // groupProactiveOwnerAt，两个都写再计 groupProactiveBothAt；一个都没写才走兜底
  // （groupProactiveFallbackAt），兜底不是沉默的，状态里看得见。
  async function sendGroupProactive(text, options = {}) {
    const raw = String(text ?? '').trim();
    if (!raw) throw new Error('大肥鱼 QQ 群主动消息：内容不能为空');
    if (stopped) throw new Error('大肥鱼 QQ 桥已停止');
    if (!config) config = readConfig();
    if (!bot) throw new Error('大肥鱼的 QQ 桥还没连上');
    if (!state) throw new Error('大肥鱼 QQ 桥状态未就绪');
    if (!state.connected) throw new Error('大肥鱼的 QQ 桥当前不在线');
    if (!state.groupOpenid) throw new Error('三人小群还没认领（先让大肥鱼在群里被 @ 一次）');
    try {
      const peer = (config?.allowedBotPeers || []).find((candidate) => candidate.name === '小鲸')
        || (config?.allowedBotPeers || [])[0];
      if (!peer) throw new Error('没有配置白名单伙伴小鲸，群主动消息不知道要 @ 谁');
      const out = formatGroupProactiveReply(peer, raw, {
        ownerMentionId: typeof state.groupOwnerSenderId === 'string' ? state.groupOwnerSenderId : '',
        targets: options?.targets,
      });
      if (Array.from(out.text).length > 2000) throw new Error('加 @ 后的 Markdown 超过 2000 字');
      // 必须走 msg_type=2 Markdown：QQ 只在 Markdown 里把 mention 标签渲染成真 @。
      // 之前用 sendText（msg_type=0 纯文本）导致群里原样显示 <qqbot-at-user …/>，小鲸被叫不醒。
      // 不带 msgId → SDK 的 send() 走主动消息；目标是已认领群的 group_openid。
      const result = await bot.send(buildGroupProactiveRequest(state.groupOpenid, out.text));
      state.counts.proactiveGroup += 1;
      if (out.selfAt) state.counts.groupProactiveSelfAt += 1;
      if (out.mentioned.owner) state.counts.groupProactiveOwnerAt += 1;
      if (out.mentioned.peer && out.mentioned.owner) state.counts.groupProactiveBothAt += 1;
      if (out.fallback) state.counts.groupProactiveFallbackAt += 1;
      const sentAt = new Date();
      const messageId = result?.id ?? result?.message?.id ?? result?.messageId ?? '';
      state.lastGroupProactiveAt = sentAt.toISOString();
      state.lastGroupProactiveError = null;
      appendProactiveReceipt(state, buildProactiveReceipt({
        kind: 'group',
        requestedTargets: options?.targets,
        mentioned: out.mentioned,
        fallback: out.fallback,
        messageId,
        at: sentAt,
      }));
      persist();
      note(`group proactive sent (${Array.from(raw).length} chars, mentioned=${out.mentioned.peer ? 'peer' : ''}${out.mentioned.owner ? '+owner' : ''}${out.fallback ? ' fallback' : ''})`);
      return {
        ok: true,
        messageId,
        chars: Array.from(raw).length,
        selfAt: out.selfAt,
        mentioned: out.mentioned,
        fallback: out.fallback,
        sent: out.text,
      };
    } catch (error) {
      const message = safe(error?.message ?? error);
      state.lastGroupProactiveError = message;
      state.lastGroupProactiveErrorAt = new Date().toISOString();
      persist();
      warn(`group proactive failed: ${message}`);
      throw new Error(`大肥鱼 QQ 群主动消息发送失败：${message}`);
    }
  }

  ctx.effect(() => () => {
    stopped = true;
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = null;
    const current = bot;
    bot = null;
    try { abort?.abort(); } catch { /* ignore */ }
    try { current?.stop(); } catch { /* ignore */ }
    jobs.length = 0;
  });

  void launch();
  return { sendProactive, sendGroupProactive };
}
