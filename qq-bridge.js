/**
 * dsh-bots-chart · QQ 机器人桥（一个 QQ 机器人 → 一个 dsh-pet 桌宠，或只做主动消息）。
 *
 * 两件事：
 * 1) 收：把主人从 QQ 私聊发来的文字交给 dsh-pet 的 POST /chat（和桌面上手动聊天
 *    走同一个入口：同一份人设、memory.json、日记和气泡），再把它的回复发回 QQ。
 *    不经过 DSH 会话，不占小鲸的上下文，也不用等小鲸转发。
 * 2) 发：sendProactive(text) 给已认领的主人发主动私聊；sendGroupProactive(text, { targets }) 给已认领的
 *    三人小群发主动消息。群主动消息的收件人只由结构化 targets（peer=小鲸 / owner=主人）决定，
 *    桥按它统一生成 QQ 真 mention；正文只当内容，手写的 @ 不参与路由。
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
 * 每次由它自己决定这段群回复怎么收尾：
 * - 句首写 @<伙伴名>：转成 QQ 真正的 mention，并去掉重复的字面 @（对方会收到提醒）；
 * - 句首写【不@】：照常发正文，但清掉一切会提醒对方的 mention（noMention: true）；
 * - 只写【不回】（或【不@】后面没正文）：完全不发（silent: true）。
 * 句首既没写 @ 也没写收尾标记时，仍兜底补真 mention，保证对方收得到（记 peerFallbackAt 便于发现又忘了）。
 * peer.mentionId 是伙伴在本机器人视角下的成员号；没单独配就用 openid。
 */
export function formatPeerReply(peer, reply) {
  const raw = String(reply ?? '').trim();
  const name = typeof peer?.name === 'string' ? peer.name.trim() : '';
  const mentionId = typeof peer?.mentionId === 'string' ? peer.mentionId.trim() : '';
  if (!name || !mentionId) throw new Error('bots-chart: formatPeerReply 需要 peer.name 和 peer.mentionId');
  // 自主收尾：只有句首标记生效（容忍 Markdown 加粗和标记内空格）。
  if (/^(?:\*\*|__)?\s*【\s*不回\s*】/u.test(raw)) return { text: '', selfAt: false, silent: true };
  const noAt = raw.match(new RegExp(`^(?:\\*\\*|__)?\\s*【\\s*不\\s*[@＠]\\s*(?:${escapeRegExp(name)})?\\s*】(?:\\*\\*|__)?`, 'u'));
  if (noAt) {
    // 正文里不留任何真 mention 标签或可见的 @<伙伴名>，也清掉句首残留的称呼和标点。
    const body = raw
      .slice(noAt[0].length)
      .replace(/<qqbot-at-user\b[^>]*\/?>(?:<\/qqbot-at-user>)?/giu, '')
      .replace(new RegExp(`[@＠]\\s*${escapeRegExp(name)}`, 'gu'), '')
      .replace(/^[\s，,、：:！!]+/u, '')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
    if (!body) return { text: '', selfAt: false, silent: true };
    return { text: body, selfAt: false, noMention: true };
  }
  const match = raw.match(selfAtPeerPattern(name));
  const mention = `<qqbot-at-user id="${mentionId}" />`;
  if (!match) return { text: `${mention} ${raw}`, selfAt: false };
  const body = raw.slice(match[0].length).trim();
  const gap = /^[，,、：:！!？?。.~～\-—]/u.test(body) ? '' : ' ';
  return { text: body ? `${mention}${gap}${body}` : mention, selfAt: true };
}

const OWNER_MENTION_NAME = '主人';
const XIAOZHOU_NAME = '小舟';
const XIAODENG_NAME = '小灯';
export const GROUP_TARGET_KEYS = Object.freeze(['peer', 'xiaozhou', 'xiaodeng', 'owner']);

/**
 * 主动群消息唯一的结构化收件人。
 * peer = 小鲸（配置里的伙伴 bot），xiaozhou = 小舟、xiaodeng = 小灯（白名单里对应名字的伙伴 bot），owner = 主人；
 * 至少选一个，重复项去重，输出顺序固定为 peer、xiaozhou、xiaodeng、owner，让真 @ 标签和回执都稳定。
 * 不合法就报错，不再猜正文。
 */
export function normalizeGroupTargets(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('bots-chart: targets 必须是非空数组：["peer"] 叫小鲸、["xiaozhou"] 叫小舟、["xiaodeng"] 叫小灯、["owner"] 叫主人，可任意组合');
  }
  const invalid = [...new Set(raw.filter((key) => !GROUP_TARGET_KEYS.includes(key)).map((key) => JSON.stringify(key)))];
  if (invalid.length) {
    throw new Error(`bots-chart: targets 只能包含 peer（小鲸）、xiaozhou（小舟）、xiaodeng（小灯）或 owner（主人），不认识：${invalid.join('、')}`);
  }
  return GROUP_TARGET_KEYS.filter((key) => raw.includes(key));
}

/**
 * 清掉旧协议留在正文句首的称呼装饰：@小鲸、@主人（可连写、可用顿号/逗号和/及/&连接）。
 * 这只做展示层去重，绝不从这些字选收件人——收件人永远只看 targets。
 * 句中的 @ 当正文保留。
 */
function stripLeadingMentionSalutations(raw, names) {
  let rest = raw;
  while (true) {
    let matched = null;
    for (const name of [...names].sort((a, b) => b.length - a.length)) {
      const m = rest.match(groupMentionPattern(name));
      if (m) {
        matched = { length: m[0].length };
        break;
      }
    }
    if (!matched) break;
    rest = rest.slice(matched.length);
    const sep = rest.match(/^\s*[、,，和及&]\s*/u);
    if (sep) {
      const after = rest.slice(sep[0].length);
      const nextIsSalutation = names.some((name) => groupMentionPattern(name).test(after));
      if (nextIsSalutation) rest = after;
    }
  }
  return rest.replace(/^\s+/u, '');
}

/**
 * 主动群消息格式化（2.0 唯一真相协议）。
 * - 收件人只看 options.targets（peer/xiaozhou/xiaodeng/owner），缺省或非法直接报错，不再默认 @小鲸，也不看正文 @。
 * - 正文只当内容：旧协议写在开头的 @小鲸/@小舟/@小灯/@主人 称呼会被剥掉，再由桥按 targets 统一生成真 mention。
 * - 正文任何位置都不许自带 <qqbot-at-user> 标签，防止绕过 targets 偷偷 ping 别人。
 * ownerMentionId 必须是主人在大肥鱼这个机器人视角下的群 member_openid（即 state.groupOwnerSenderId）。
 * xiaozhou / xiaodeng 的 mentionId 取 options.xiaozhouPeer / options.xiaodengPeer
 * （白名单里名为「小舟」/「小灯」的条目，同样是大肥鱼视角的 member_openid）。
 */
export function formatGroupProactiveReply(peer, reply, options = {}) {
  const raw = String(reply ?? '').trim();
  const name = typeof peer?.name === 'string' ? peer.name.trim() : '';
  const peerMentionId = typeof peer?.mentionId === 'string' ? peer.mentionId.trim() : '';
  if (!name || !peerMentionId) throw new Error('bots-chart: formatGroupProactiveReply 需要 peer.name 和 peer.mentionId');
  const targetKeys = normalizeGroupTargets(options?.targets);
  const ownerMentionId = typeof options?.ownerMentionId === 'string' ? options.ownerMentionId.trim() : '';
  if (targetKeys.includes('owner') && !ownerMentionId) {
    throw new Error('bots-chart: 还不知道主人在这个群里的 member_openid，targets 里的 owner 不能转成真 mention');
  }
  const xiaozhou = options?.xiaozhouPeer;
  const xiaozhouName = typeof xiaozhou?.name === 'string' ? xiaozhou.name.trim() : '';
  const xiaozhouMentionId = typeof xiaozhou?.mentionId === 'string' ? xiaozhou.mentionId.trim() : '';
  if (targetKeys.includes('xiaozhou') && (!xiaozhouName || !xiaozhouMentionId)) {
    throw new Error('bots-chart: 还没有配置小舟在这个群里的 member_openid，targets 里的 xiaozhou 不能转成真 mention');
  }
  const xiaodeng = options?.xiaodengPeer;
  const xiaodengName = typeof xiaodeng?.name === 'string' ? xiaodeng.name.trim() : '';
  const xiaodengMentionId = typeof xiaodeng?.mentionId === 'string' ? xiaodeng.mentionId.trim() : '';
  if (targetKeys.includes('xiaodeng') && (!xiaodengName || !xiaodengMentionId)) {
    throw new Error('bots-chart: 还没有配置小灯在这个群里的 member_openid，targets 里的 xiaodeng 不能转成真 mention');
  }
  if (/<\s*\/?\s*qqbot-at-user\b/i.test(raw)) {
    throw new Error('bots-chart: 正文不能自带 <qqbot-at-user> 标记；真 @ 只能由桥按 targets 生成');
  }
  const mentions = { peer: `<qqbot-at-user id="${peerMentionId}" />` };
  if (xiaozhouMentionId) mentions.xiaozhou = `<qqbot-at-user id="${xiaozhouMentionId}" />`;
  if (xiaodengMentionId) mentions.xiaodeng = `<qqbot-at-user id="${xiaodengMentionId}" />`;
  if (ownerMentionId) mentions.owner = `<qqbot-at-user id="${ownerMentionId}" />`;
  const tags = targetKeys.map((key) => mentions[key]).join(' ');
  const body = stripLeadingMentionSalutations(raw, [name, xiaozhouName || XIAOZHOU_NAME, xiaodengName || XIAODENG_NAME, OWNER_MENTION_NAME]);
  const gap = body && !/^[，,、：:！!？?。.~～\-—]/u.test(body) ? ' ' : '';
  const mentioned = {
    peer: targetKeys.includes('peer'),
    xiaozhou: targetKeys.includes('xiaozhou'),
    xiaodeng: targetKeys.includes('xiaodeng'),
    owner: targetKeys.includes('owner'),
  };
  return {
    text: body ? `${tags}${gap}${body}` : `${tags} `,
    targets: targetKeys,
    mentioned,
  };
}

/**
 * 大肥鱼回复主人的群消息里，它可能顺手写上「@小舟」「@小灯」「@小鲸」。
 * 回复主人默认走纯文本（msg_type=0），QQ 不会把文字 @ 渲染成提醒，被叫的伙伴也收不到真 @ 事件；
 * 所以只把身份表里认识的名字（白名单伙伴 + 主人）换成 QQ 真 mention，再改用 Markdown 回复。
 * 不认识的 @（比如还没接入的成员）、代码块里的示例都原样保留；正文自带的 mention 标签一律清掉，
 * 真 @ 只能由桥按身份表生成。返回空 mentions 时调用方仍走原来的纯文本路径。
 */
export function formatGroupReplyMentions(reply, options = {}) {
  let text = String(reply ?? '');
  // 先清掉可能由模型手写的原始 mention 标签，避免走 Markdown 时变成绕过白名单的真 @。
  text = text.replace(/<\s*\/?\s*qqbot-at-user\b[^>]*\/?>(?:<\s*\/\s*qqbot-at-user\s*>)?/giu, '');
  const targets = [];
  for (const peer of Array.isArray(options?.peers) ? options.peers : []) {
    const name = typeof peer?.name === 'string' ? peer.name.trim() : '';
    const mentionId = typeof peer?.mentionId === 'string' ? peer.mentionId.trim() : '';
    if (name && mentionId) targets.push({ name, id: mentionId });
  }
  const ownerMentionId = typeof options?.ownerMentionId === 'string' ? options.ownerMentionId.trim() : '';
  if (ownerMentionId) targets.push({ name: OWNER_MENTION_NAME, id: ownerMentionId });
  if (targets.length === 0) return { text, mentions: [], changed: text !== String(reply ?? '') };
  const byName = new Map();
  for (const target of targets) if (!byName.has(target.name)) byName.set(target.name, target.id);
  const names = [...byName.keys()].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?<![A-Za-z0-9._%+\\-])(?<![@＠])(?:(?:\\*\\*|__)\\s*)?[@＠]\\s*(?:\\*\\*|__)?\\s*(${names.map(escapeRegExp).join('|')})\\s*(?:\\*\\*|__)?(?=\\s|[，,、：:！!？?。.~～\\-—和及&]|$)`,
    'gu',
  );
  const mentions = [];
  const convert = (segment) => segment.replace(pattern, (_match, name) => {
    if (!mentions.includes(name)) mentions.push(name);
    return `<qqbot-at-user id="${byName.get(name)}" />`;
  });
  // 代码块和行内代码只当示例，不转成真 @。
  const parts = text.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/u);
  text = parts.map((part, index) => {
    if (index % 2 === 1) return part;
    return part.split(/(`[^`\n]*`)/u).map((piece, inner) => (inner % 2 === 1 ? piece : convert(piece))).join('');
  }).join('');
  return { text, mentions, changed: text !== String(reply ?? '') };
}

// ── 主动消息回执：最近成功的投递 + 今日计数（只写本地状态，不含 secret） ──────

export const PROACTIVE_RECEIPT_LIMIT = 5;
const RECEIPT_TARGETS = GROUP_TARGET_KEYS;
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
 * 一条主动投递回执。2.0 起群聊的 requested 就是结构化 targets，source='targets' 表示真 @ 由桥统一生成。
 * 读旧状态时仍兼容 1.3.x 的两种历史来源：handwritten（正文自己写的 @）与 fallback（桥按目标兜底）。
 */
export function buildProactiveReceipt({ kind = 'group', requestedTargets, mentioned, messageId = '', at = new Date() } = {}) {
  const when = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(when.getTime())) throw new Error('bots-chart: buildProactiveReceipt 收到无效时间');
  if (kind !== 'group' && kind !== 'owner') throw new Error('bots-chart: 回执 kind 只能是 group 或 owner');
  const base = { at: when.toISOString(), day: localDayKey(when), messageId: String(messageId ?? '').slice(0, 256) };
  if (kind === 'owner') {
    return { ...base, kind, requested: ['owner'], mentioned: ['owner'], fallback: false, source: 'private' };
  }
  const actual = Array.isArray(mentioned)
    ? orderedTargets(mentioned)
    : orderedTargets(RECEIPT_TARGETS.filter((key) => mentioned?.[key] === true));
  return {
    ...base,
    kind,
    requested: normalizeGroupTargets(requestedTargets),
    mentioned: actual,
    fallback: false,
    source: 'targets',
  };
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
      source: item.kind === 'owner'
        ? 'private'
        : item.source === 'targets'
          ? 'targets'
          : item.fallback === true ? 'fallback' : 'handwritten',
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
    counts: { received: 0, replied: 0, ignored: 0, failed: 0, proactive: 0, proactiveGroup: 0, groupProactiveTargeted: 0, groupProactiveOwnerAt: 0, groupProactiveBothAt: 0, groupProactiveSelfAt: 0, groupProactiveFallbackAt: 0, peerReceived: 0, peerReplied: 0, peerSelfAt: 0, peerFallbackAt: 0, peerNoAt: 0, peerSilent: 0 },
  };
}

function loadState(appId) {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (raw && raw.version === 1 && raw.botAppId === appId) {
      raw.counts = { received: 0, replied: 0, ignored: 0, failed: 0, proactive: 0, proactiveGroup: 0, groupProactiveTargeted: 0, groupProactiveOwnerAt: 0, groupProactiveBothAt: 0, groupProactiveSelfAt: 0, groupProactiveFallbackAt: 0, peerReceived: 0, peerReplied: 0, peerSelfAt: 0, peerFallbackAt: 0, peerNoAt: 0, peerSilent: 0, ...(raw.counts || {}) };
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
  let launchSeq = 0;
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

  /** 停掉当前连接并让还在 await 的 launch() 作废；不碰 stopped，重载后可继续 launch。 */
  function stopCurrent() {
    launchSeq += 1;
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = null;
    const current = bot;
    const ctl = abort;
    bot = null;
    abort = null;
    if (state) {
      state.connected = false;
      persist();
    }
    try { ctl?.abort(); } catch { /* ignore */ }
    try { current?.stop(); } catch { /* ignore */ }
  }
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
      if (stopped) return;
      stopCurrent();
      void launch();
    }, delayMs);
    restartTimer.unref?.();
  }

  async function launch() {
    if (stopped) return;
    const seq = ++launchSeq;
    config = readConfig();
    if (!config) {
      if (state) {
        state.connected = false;
        persist();
      }
      state = null;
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
      if (stopped || seq !== launchSeq) return;
      fail('加载 QQ SDK 失败', error);
      scheduleRestart(60_000);
      return;
    }
    if (stopped || seq !== launchSeq) return;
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
      if (stopped || seq !== launchSeq) return;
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
      if (msg.kind === 'group') {
        // 诊断：记下群里出现但不在白名单里的机器人发送者（senderId 是本机器人视角下的成员号），
        // 方便主人核对身份表；不进入大肥鱼的记忆，也不回复。
        const groupOpenid = typeof msg.groupOpenid === 'string' ? msg.groupOpenid : '';
        if (!state.unlistedBotSenders || typeof state.unlistedBotSenders !== 'object') state.unlistedBotSenders = {};
        state.unlistedBotSenders[senderId] = {
          senderName: String(msg.senderName || msg.author?.username || '').slice(0, 40),
          groupOpenid,
          addressed: isAddressed(msg),
          count: (Number(state.unlistedBotSenders[senderId]?.count) || 0) + 1,
          lastAt: new Date().toISOString(),
        };
      }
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
            // 桌宠自己决定：@<伙伴名> 就叫醒对方，【不@】只发正文不提醒，【不回】完全不发；都没写才兜底。
            // 标记里用本机器人视角下伙伴的成员号。
            const out = formatPeerReply(job.peer, reply);
            if (out.silent) {
              state.counts.peerSilent += 1;
              persist();
              note('stayed silent (peer chose to close the round)');
              continue;
            }
            if (out.noMention) {
              await instance.sendText(job.target, out.text);
              state.counts.peerNoAt += 1;
            } else {
              await instance.sendMarkdown(job.target, out.text);
              if (out.selfAt) state.counts.peerSelfAt += 1;
              else state.counts.peerFallbackAt += 1;
              state.counts.peerReplied += 1;
            }
          } else if (job.target?.scope === 'group') {
            // 回复主人时它也可能顺手 @ 伙伴：认识的伙伴/主人转真 mention 并用 Markdown 被动回复，
            // 没有点名就仍走纯文本，保持原来的私聊与普通群回复行为不变。
            const rendered = formatGroupReplyMentions(reply, {
              peers: config?.allowedBotPeers || [],
              ownerMentionId: typeof state.groupOwnerSenderId === 'string' ? state.groupOwnerSenderId : '',
            });
            if (rendered.mentions.length > 0) {
              await instance.sendMarkdown(job.target, rendered.text);
              note(`replied with real mention (${rendered.mentions.join('+')})`);
            } else {
              await instance.sendText(job.target, rendered.text);
            }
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

  // ── 主动群聊：大肥鱼的 QQ 机器人 → 已认领的三人小群（收件人只看结构化 targets） ──
  // peer=小鲸，xiaozhou=小舟，xiaodeng=小灯，owner=主人，可单选或任意组合；真 @ 一律由 formatGroupProactiveReply 按 targets 生成，
  // 返回的 mentioned 是桥实际生成的结果，回执 source='targets' 留作可查凭证。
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
      const xiaozhouPeer = (config?.allowedBotPeers || []).find((candidate) => candidate.name === '小舟') || null;
      const xiaodengPeer = (config?.allowedBotPeers || []).find((candidate) => candidate.name === '小灯') || null;
      const out = formatGroupProactiveReply(peer, raw, {
        ownerMentionId: typeof state.groupOwnerSenderId === 'string' ? state.groupOwnerSenderId : '',
        xiaozhouPeer,
        xiaodengPeer,
        targets: options?.targets,
      });
      if (Array.from(out.text).length > 2000) throw new Error('加 @ 后的 Markdown 超过 2000 字');
      // 必须走 msg_type=2 Markdown：QQ 只在 Markdown 里把 mention 标签渲染成真 @。
      // 之前用 sendText（msg_type=0 纯文本）导致群里原样显示 <qqbot-at-user …/>，小鲸被叫不醒。
      // 不带 msgId → SDK 的 send() 走主动消息；目标是已认领群的 group_openid。
      const result = await bot.send(buildGroupProactiveRequest(state.groupOpenid, out.text));
      state.counts.proactiveGroup += 1;
      state.counts.groupProactiveTargeted += 1;
      if (out.mentioned.owner) state.counts.groupProactiveOwnerAt += 1;
      if (out.mentioned.peer && out.mentioned.owner) state.counts.groupProactiveBothAt += 1;
      if (out.mentioned.xiaozhou) state.counts.groupProactiveXiaozhouAt = (state.counts.groupProactiveXiaozhouAt || 0) + 1;
      if (out.mentioned.xiaodeng) state.counts.groupProactiveXiaodengAt = (state.counts.groupProactiveXiaodengAt || 0) + 1;
      const sentAt = new Date();
      const messageId = result?.id ?? result?.message?.id ?? result?.messageId ?? '';
      state.lastGroupProactiveAt = sentAt.toISOString();
      state.lastGroupProactiveError = null;
      appendProactiveReceipt(state, buildProactiveReceipt({
        kind: 'group',
        requestedTargets: out.targets,
        mentioned: out.mentioned,
        messageId,
        at: sentAt,
      }));
      persist();
      note(`group proactive sent (${Array.from(raw).length} chars, targets=${out.targets.join('+')}, mentioned=${RECEIPT_TARGETS.filter((key) => out.mentioned[key]).join('+')})`);
      return {
        ok: true,
        messageId,
        chars: Array.from(raw).length,
        targets: out.targets,
        mentioned: out.mentioned,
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

  /** 手动重载：重新读配置，停掉旧连接再用新配置拉起（设置页保存后调用）。 */
  function restart() {
    if (stopped) return false;
    stopCurrent();
    config = null;
    void launch();
    return true;
  }

  ctx.effect(() => () => {
    stopped = true;
    stopCurrent();
    jobs.length = 0;
  });

  void launch();
  return { sendProactive, sendGroupProactive, restart };
}
