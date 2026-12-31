/**
 * dsh-bots-chart — 多机器人聊天桥（当前支持 QQ；从 dsh-pet-link 拆出来的独立插件）。
 *
 * 职责只有一件：让一个 QQ 机器人替桌宠收发消息，并处理多 bot 群聊的规矩。
 * - 自己的 QQ 桥：qq-bridge.js（WebSocket 收私聊/群 @，回复走 dsh-pet HTTP /chat）。
 * - 工具 bots_chart_send：agent 让桌宠用自己的 QQ 号主动私聊已认领的主人，或主动发到小群。
 * - 工具 bots_chart_status：看桥是否在线、收发/今日主动计数、最近主动回执、最近错误与兼容层状态。
 *   旧名 pet_qq_send、qq_bots_status 保留为已弃用的兼容别名。
 * - compat/patch-dsh-im.mjs：小鲸侧 dsh-im 的多 bot 兼容补丁（独立脚本，不随 apply 自动改第三方包）。
 *
 * 不 import dsh-pet-link、也不 import dsh-pet：只走它们在 DSH 网页端口上的 HTTP 契约，
 * 所以 pet-link 重载或出错不会把 QQ 通道一起带走。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { formatPeerInput, formatPeerReply, installQqBridge, normalizeGroupTargets, proactiveStatus, profileDir } from './qq-bridge.js';
import { createProactiveHandler, registerProactiveRoute, LEGACY_PROACTIVE_ROUTE } from './proactive-api.js';
import { createSettingsServer } from './settings.js';
import { installGuestBots } from './guest/index.mjs';

export { formatPeerInput, formatPeerReply };

const ROUTE_PREFIX = '/dsh-pet-7340';
const DEFAULT_PET = 'main';
const PET_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const REPLY_TIMEOUT_MS = 180_000;

export const name = 'bots-chart';
export const inject = ['tools'];

const pluginVersion = () => {
  try {
    return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
};

const textRenderer = (format) => (_args, value) => [{ type: 'text', text: format(value) }];

// ── 调 dsh-pet 的 HTTP 接口（和 pet-link 同一套契约，独立的一份最小实现） ────

function localOriginOf(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:') return null;
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
    if (!url.port) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** 端口每次启动都变，运行时从 webServer 服务取。 */
function resolveOrigin(ctx) {
  let ws;
  try {
    ws = ctx.get('webServer');
  } catch {
    return null;
  }
  if (!ws) return null;
  try {
    const local = localOriginOf(ws.origin);
    if (local) return local;
  } catch {
    /* 尚未 listen */
  }
  try {
    if (typeof ws.port === 'number' && ws.port > 0) return `http://127.0.0.1:${ws.port}`;
  } catch {
    /* ignore */
  }
  return null;
}

function resolveEntryUrl(ctx, origin) {
  try {
    const connection = ctx.get('connection');
    if (connection && typeof connection.authenticatedUrl === 'function') {
      const url = connection.authenticatedUrl(origin);
      if (typeof url === 'string' && url) return url;
    }
  } catch {
    /* 旧版没有这个服务，退回事件 */
  }
  try {
    const ws = ctx.get('webServer');
    if (ws && typeof ctx.emit === 'function') {
      const entries = [];
      ctx.emit(ws, 'webserver/entry-url', origin, entries);
      const open = Array.isArray(entries)
        ? entries.find((entry) => entry && entry.open && typeof entry.url === 'string' && entry.url)
        : undefined;
      if (open) return open.url;
    }
  } catch {
    /* ignore */
  }
  return null;
}

const authCookies = new Map();
const authCookiePending = new Map();

/** 用 launch token 换一张 dsh-auth-* cookie；换不到就匿名请求，让 401 显式暴露。 */
async function getAuthCookie(ctx, origin) {
  const cached = authCookies.get(origin);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.cookie;
  const pending = authCookiePending.get(origin);
  if (pending) return pending;
  const task = (async () => {
    const entry = resolveEntryUrl(ctx, origin);
    if (!entry) return null;
    let token = null;
    try {
      token = new URL(entry).searchParams.get('token');
    } catch {
      return null;
    }
    if (!token) return null;
    const res = await fetch(`${origin}/?token=${encodeURIComponent(token)}`, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'text/html' },
    });
    try {
      await res.arrayBuffer();
    } catch {
      /* 只关心响应头 */
    }
    const list = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')];
    for (const raw of list) {
      if (typeof raw !== 'string') continue;
      const pair = raw.split(';', 1)[0].trim();
      if (pair.startsWith('dsh-auth-') && pair.includes('=')) {
        authCookies.set(origin, { cookie: pair, expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
        return pair;
      }
    }
    return null;
  })().finally(() => {
    authCookiePending.delete(origin);
  });
  authCookiePending.set(origin, task);
  return task;
}

function petIdOf(raw) {
  const id = raw === undefined || raw === null || raw === '' ? DEFAULT_PET : String(raw).trim();
  if (!PET_ID_RE.test(id)) throw new Error(`bots-chart: 桌宠 id 不合法：${JSON.stringify(raw)}`);
  return id;
}

function combineSignals(timeoutMs, extra) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!extra) return timeout;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([timeout, extra]) : timeout;
}

/** 调一次桌宠的 HTTP 接口；业务失败（ok:false）与协议失败（非 2xx）都抛错。 */
async function callPet(ctx, { method, path: apiPath, query, body, timeoutMs = 15_000, signal }) {
  const origin = resolveOrigin(ctx);
  if (!origin) throw new Error('bots-chart: webServer 服务不可用，拿不到本机端口（当前 profile 没有网页端？）');
  const search = query && Object.keys(query).length > 0 ? `?${new URLSearchParams(query)}` : '';
  const url = `${origin}${ROUTE_PREFIX}${apiPath}${search}`;
  const init = { method, signal: combineSignals(timeoutMs, signal), redirect: 'error' };
  const headers = {};
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let cookie = null;
  try {
    cookie = await getAuthCookie(ctx, origin);
  } catch {
    /* 换不到就匿名请求，401 会由下面的协议错误带出来 */
  }
  if (cookie) headers.cookie = cookie;
  if (Object.keys(headers).length > 0) init.headers = headers;
  const res = await fetch(url, init);
  const raw = await res.text();
  let data = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error(`bots-chart: 应答不是 JSON（HTTP ${res.status}）：${raw.slice(0, 200)}`);
    }
  }
  if (data && data.ok === false) {
    const reason = typeof data.reason === 'string' ? data.reason : 'error';
    const message = typeof data.message === 'string' ? data.message : '';
    throw new Error(`bots-chart: ${reason}${message ? `：${message}` : ''}`);
  }
  if (!res.ok) throw new Error(`bots-chart: HTTP ${res.status}：${raw.slice(0, 200)}`);
  if (data === null || typeof data !== 'object') {
    throw new Error(`bots-chart: 应答结构异常（HTTP ${res.status}）：${raw.slice(0, 120)}`);
  }
  return data;
}

// ── 状态文件（只读，不含 secret） ────────────────────────────────────────────

const configFile = () => path.join(profileDir(), 'dsh-pet-qq.config.json');
const stateFile = () => path.join(profileDir(), 'dsh-pet-qq.state.json');
const compatStateFile = () => path.join(profileDir(), 'dsh-qq-bots.compat-state.json');

function readConfigSummary() {
  try {
    const raw = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    const configured = Boolean(raw && raw.enabled !== false && typeof raw.appId === 'string' && raw.appId.trim()
      && typeof raw.appSecret === 'string' && raw.appSecret.trim());
    const peers = (Array.isArray(raw?.allowedBotPeers) ? raw.allowedBotPeers : [])
      .map((peer) => (typeof peer?.name === 'string' && peer.name.trim() ? peer.name.trim() : '另一个机器人'));
    return { configured, enabled: raw?.enabled !== false, petId: typeof raw?.petId === 'string' && raw.petId ? raw.petId : DEFAULT_PET, peers };
  } catch {
    return { configured: false, enabled: false, petId: DEFAULT_PET, peers: [] };
  }
}

function readStateSummary() {
  const emptyProactive = proactiveStatus(null);
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    const c = raw?.counts || {};
    const keys = ['received', 'replied', 'ignored', 'failed', 'proactive', 'proactiveGroup', 'groupProactiveTargeted', 'groupProactiveOwnerAt', 'groupProactiveBothAt', 'groupProactiveSelfAt', 'groupProactiveFallbackAt', 'peerReceived', 'peerReplied', 'peerSelfAt', 'peerFallbackAt', 'peerNoAt', 'peerSilent'];
    const proactive = proactiveStatus(raw);
    return {
      connected: raw?.connected === true,
      lastReadyAt: typeof raw?.lastReadyAt === 'string' ? raw.lastReadyAt : '',
      lastError: typeof raw?.lastError === 'string' ? raw.lastError : '',
      counts: keys.map((key) => `${key}=${Number.isFinite(c[key]) ? c[key] : 0}`).join(' '),
      lastReplyAt: typeof raw?.lastReplyAt === 'string' ? raw.lastReplyAt : '',
      proactiveToday: proactive.today,
      proactiveReceipts: proactive.receipts,
      lastProactiveError: typeof raw?.lastProactiveError === 'string' ? raw.lastProactiveError : '',
      lastGroupProactiveError: typeof raw?.lastGroupProactiveError === 'string' ? raw.lastGroupProactiveError : '',
    };
  } catch {
    return {
      connected: false, lastReadyAt: '', lastError: '', counts: '', lastReplyAt: '',
      proactiveToday: emptyProactive.today, proactiveReceipts: [], lastProactiveError: '', lastGroupProactiveError: '',
    };
  }
}

/** 设置页用的只读状态：不含 appSecret，计数给对象而不是拼好的字符串。 */
function readGuiStatus() {
  const cfg = readConfigSummary();
  const st = readStateSummary();
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { /* 尚未运行或文件不可读 */ }
  const counts = {};
  for (const key of ['received', 'replied', 'ignored', 'failed', 'proactive', 'proactiveGroup', 'groupProactiveTargeted', 'groupProactiveOwnerAt', 'groupProactiveBothAt', 'groupProactiveSelfAt', 'groupProactiveFallbackAt', 'peerReceived', 'peerReplied', 'peerSelfAt', 'peerFallbackAt', 'peerNoAt', 'peerSilent']) {
    const n = raw?.counts?.[key];
    counts[key] = Number.isFinite(n) ? n : 0;
  }
  return {
    version: pluginVersion(),
    configured: cfg.configured,
    enabled: cfg.enabled,
    connected: cfg.enabled && cfg.configured && st.connected,
    petId: cfg.petId,
    allowedPeers: cfg.peers,
    counts,
    lastReadyAt: st.lastReadyAt,
    lastReplyAt: st.lastReplyAt,
    lastError: st.lastError,
    lastErrorAt: typeof raw?.lastErrorAt === 'string' ? raw.lastErrorAt : '',
    claimed: { owner: Boolean(raw?.ownerOpenid), group: Boolean(raw?.groupOpenid) },
    proactiveToday: st.proactiveToday,
    proactiveReceipts: st.proactiveReceipts,
    lastProactiveError: st.lastProactiveError,
    lastGroupProactiveError: st.lastGroupProactiveError,
    compat: compatStatus(),
    profileDir: profileDir(),
    stateExists: raw !== null,
  };
}

/**
 * 小鲸侧 dsh-im 兼容层状态。优先信补丁器落的 marker（比对当前 bundle 的 sha256），
 * 否则按 5.14.1 的特征推断（老补丁没写过 marker）：
 *   patched / unpatched / partial / not-installed。
 */
function compatStatus() {
  const bundle = path.join(profileDir(), 'node_modules', '@xmanrui', 'dsh-im', 'lib', 'index.js');
  let bytes;
  try {
    bytes = fs.readFileSync(bundle);
  } catch {
    return 'not-installed';
  }
  try {
    const marker = JSON.parse(fs.readFileSync(compatStateFile(), 'utf8'));
    if (marker && typeof marker.bundleSha256 === 'string') {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (marker.bundleSha256 === sha256 && marker.patched === true) return 'patched';
    }
  } catch {
    /* 没有 marker 就看特征 */
  }
  const text = bytes.toString('utf8');
  const mention = text.includes('function renderQqMentionMarkdown(')
    && text.includes('markdown:renderQqMentionMarkdown(m.markdown,t)');
  const oldInbound = text.includes('senderIsBot===!0||!["c2c","group"].includes');
  const inbound = !oldInbound && text.includes('senderIsBot===!0&&!(t');
  if (mention && inbound) return 'patched';
  if (!mention && !inbound) return 'unpatched';
  return 'partial';
}

/** 把主动群聊接口挂到宿主 webServer（认证由宿主统一做）；webServer 晚就绪时等 inject。 */
function installProactiveApi(ctx, qqBridge) {
  ctx.inject(['webServer'], (sub) => {
    sub.effect(() => {
      const webServer = sub.get('webServer');
      if (!webServer || typeof webServer.register !== 'function') return undefined;
      const handler = createProactiveHandler({
        sendToGroup: (text, options) => qqBridge.sendGroupProactive(text, options),
      });
      const disposers = [
        registerProactiveRoute(webServer, handler),
        registerProactiveRoute(webServer, handler, LEGACY_PROACTIVE_ROUTE),
      ].filter(Boolean);
      if (!disposers.length) return undefined;
      return () => {
        for (const dispose of disposers) {
          try {
            if (typeof dispose === 'function') dispose();
          } catch {
            /* 一条路由已失效不挡另一条的清理 */
          }
        }
      };
    }, 'bots-chart: 主动群聊接口');
  });
}

/** 设置/状态页的宿主接口；页面本身是 client.js 里的 plugins.bundle.config 组件。 */
function installSettingsUi(ctx, { restart }) {
  ctx.inject(['webServer'], (sub) => {
    sub.effect(() => {
      const server = createSettingsServer({
        ctx: sub,
        getStatus: readGuiStatus,
        restart,
        log: (message) => { try { sub.logger?.info?.(message); } catch { /* ignore */ } },
      });
      if (!server) return undefined;
      return () => server.dispose();
    }, 'bots-chart: 设置页');
  });
}

export const SEND_TOOL = 'bots_chart_send';
export const STATUS_TOOL = 'bots_chart_status';
export const LEGACY_SEND_TOOL = 'pet_qq_send';
export const LEGACY_STATUS_TOOL = 'qq_bots_status';

/**
 * 只注册工具、不启动 QQ 桥；单独导出方便测试工具名、弃用别名和入参校验。
 * 新名是主名；旧名保留为已弃用的兼容别名，共享同一份实现。
 */
export function registerBotTools(ctx, { callPet: askPet, qqBridge }) {
  // ── bots_chart_send：让桌宠用自己的 QQ 机器人主动找主人或三人小群 ───────────
  for (const [toolName, legacy] of [[SEND_TOOL, false], [LEGACY_SEND_TOOL, true]]) {
    ctx.tools.register({
      name: toolName,
      description:
        (legacy ? `【旧名兼容，已弃用】请优先改用 ${SEND_TOOL}；参数和行为相同。` : '') +
        '让桌宠「大肥鱼」用它自己的 QQ 机器人主动发一条消息，不占小鲸会话。默认 target=owner：给主人发主动私聊；target=group：发到已认领的三人小群，此时 targets 必填且是收件人的唯一依据：["peer"] 叫小鲸、["xiaozhou"] 叫小舟、["xiaodeng"] 叫小灯、["owner"] 叫主人，可任意组合（如 ["peer","xiaodeng"] 或四个都给）；桥按 targets 统一生成真 @，正文只写内容，不用也不该自己写 @（句首旧式 @ 称呼会被清掉，不参与路由）。text 和 prompt 二选一：text=直接发这段话（不经过它的模型）；prompt=先把这句话交给大肥鱼本体作答（走它的人设和记忆，回复也会写进它的 memory.json），再把它的回答发出去。需要大肥鱼的 QQ 桥在线且目标已认领；QQ 官方主动消息每人每天最多 1000 条、群主动也有配额，别刷屏。每次成功发送会写一条回执，可用 bots_chart_status 查看。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', description: '直接以 QQ 发出的文字，1–2000 字。与 prompt 二选一。' },
          prompt: { type: 'string', description: '交给大肥鱼回答的提示，1–2000 字；它的回答会发到 QQ。与 text 二选一。' },
          pet: { type: 'string', description: '桌宠 id，默认 main（大肥鱼），仅 prompt 模式用。' },
          target: { type: 'string', enum: ['owner', 'group'], description: '发到哪：owner=主人私聊（默认，不需要 targets）；group=已认领的三人小群，必须同时给 targets。' },
          targets: {
            type: 'array',
            items: { type: 'string', enum: ['peer', 'xiaozhou', 'xiaodeng', 'owner'] },
            minItems: 1,
            uniqueItems: true,
            description: '仅 target=group 时必填：要 @ 谁，peer=小鲸、xiaozhou=小舟、xiaodeng=小灯、owner=主人，可单选或任意组合。这是收件人唯一真相；正文不用写 @。',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            mode: { type: 'string' },
            sent: { type: 'string' },
            reply: { type: 'string' },
            messageId: { type: 'string' },
            target: { type: 'string' },
            targets: { type: 'array', items: { type: 'string', enum: ['peer', 'xiaozhou', 'xiaodeng', 'owner'] } },
            mentioned: {
              type: 'object',
              additionalProperties: false,
              properties: { peer: { type: 'boolean' }, xiaozhou: { type: 'boolean' }, xiaodeng: { type: 'boolean' }, owner: { type: 'boolean' } },
            },
          },
          required: ['ok', 'mode', 'sent', 'reply', 'messageId', 'target', 'targets', 'mentioned'],
        },
        render: textRenderer((v) =>
          [
            `大肥鱼 QQ 主动${v.target === 'group' ? '群聊' : '私聊'}已发出（${v.mode === 'prompt' ? '它自己回答的' : '指定内容'}${v.target === 'group' ? `；按 targets 真 @ 了${['peer', 'xiaozhou', 'xiaodeng', 'owner'].filter((key) => v.mentioned?.[key]).map((key) => (key === 'peer' ? '小鲸' : key === 'xiaozhou' ? '小舟' : key === 'xiaodeng' ? '小灯' : '主人')).join('、')}` : ''}）：${v.sent}`,
            v.messageId ? `messageId：${v.messageId}` : '平台没回 messageId',
          ].join('\n'),
        ),
      },
      isConcurrencySafe: () => true,
      async execute(args) {
        const text = String(args.text ?? '').trim();
        const prompt = String(args.prompt ?? '').trim();
        const target = args.target ?? 'owner';
        if (target !== 'owner' && target !== 'group') throw new Error(`${toolName}: target 只能是 owner 或 group`);
        if (text && prompt) throw new Error(`${toolName}: text 和 prompt 只能给一个`);
        if (!text && !prompt) throw new Error(`${toolName}: 要给 text（直接发）或 prompt（让大肥鱼回答）`);
        let outgoing = text;
        let reply = '';
        if (prompt) {
          if (Array.from(prompt).length > 2000) throw new Error(`${toolName}: prompt 最多 2000 字`);
          const data = await askPet(ctx, {
            method: 'POST',
            path: '/chat',
            query: { pet: petIdOf(args.pet), surface: 'any' },
            body: { text: prompt },
            timeoutMs: REPLY_TIMEOUT_MS,
          });
          reply = typeof data?.text === 'string' ? data.text.trim() : '';
          if (!reply) throw new Error(`${toolName}: 大肥鱼没答上来（空回复），没发 QQ`);
          outgoing = reply;
        }
        if (Array.from(outgoing).length > 2000) throw new Error(`${toolName}: 要发的内容超过 2000 字`);
        if (!qqBridge || typeof qqBridge.sendProactive !== 'function') {
          throw new Error(`${toolName}: QQ 桥未启用（dsh-pet-qq.config.json 缺失或 enabled=false）`);
        }
        if (target === 'group' && typeof qqBridge.sendGroupProactive !== 'function') {
          throw new Error(`${toolName}: 当前 QQ 桥没有群主动消息能力`);
        }
        if (target === 'group' && args.targets === undefined) {
          throw new Error(`${toolName}: target=group 必须给 targets（["peer"] 小鲸、["xiaozhou"] 小舟、["xiaodeng"] 小灯、["owner"] 主人，可任意组合）；不再从正文 @ 猜收件人`);
        }
        if (target !== 'group' && args.targets !== undefined) {
          throw new Error(`${toolName}: targets 只用于 target=group；私聊主人不需要它`);
        }
        const groupTargets = target === 'group' ? normalizeGroupTargets(args.targets) : null;
        const res = target === 'group'
          ? await qqBridge.sendGroupProactive(outgoing, { targets: groupTargets })
          : await qqBridge.sendProactive(outgoing);
        const mentioned = target === 'group' && res?.mentioned && typeof res.mentioned === 'object'
          ? { peer: res.mentioned.peer === true, xiaozhou: res.mentioned.xiaozhou === true, xiaodeng: res.mentioned.xiaodeng === true, owner: res.mentioned.owner === true }
          : { peer: false, xiaozhou: false, xiaodeng: false, owner: true };
        return {
          ok: true,
          mode: prompt ? 'prompt' : 'text',
          sent: outgoing,
          reply,
          messageId: typeof res?.messageId === 'string' ? res.messageId : '',
          target,
          targets: target === 'group' ? (Array.isArray(res?.targets) ? res.targets : groupTargets) : ['owner'],
          mentioned,
        };
      },
    });
  }

  // ── bots_chart_status：排障 + 今日主动计数/最近回执 + 检查小鲸侧兼容层 ──────
  for (const [toolName, legacy] of [[STATUS_TOOL, false], [LEGACY_STATUS_TOOL, true]]) {
    ctx.tools.register({
      name: toolName,
      description:
        (legacy ? `【旧名兼容，已弃用】请优先改用 ${STATUS_TOOL}；行为和返回相同。` : '') +
        '查看 dsh-bots-chart（多机器人聊天桥，当前支持 QQ）的状态：配置是否就绪、大肥鱼 QQ 桥是否在线、伙伴 bot 白名单、收发计数、今日主动消息计数、最近 5 条主动投递回执（结构化 targets、实际 @ 了谁、来源与 messageId；旧协议回执仍可读）、最近错误，以及小鲸侧 dsh-im 多 bot 兼容层（放行群内被 @ 的 bot 消息、把 @昵称 转真 mention）是否在位。不返回任何 secret。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            version: { type: 'string' },
            configured: { type: 'boolean' },
            connected: { type: 'boolean' },
            petId: { type: 'string' },
            allowedPeers: { type: 'array', items: { type: 'string' } },
            counts: { type: 'string' },
            lastReadyAt: { type: 'string' },
            lastReplyAt: { type: 'string' },
            lastError: { type: 'string' },
            proactiveToday: {
              type: 'object',
              additionalProperties: false,
              properties: {
                day: { type: 'string' },
                owner: { type: 'number' },
                group: { type: 'number' },
                groupMentionedPeer: { type: 'number' },
                groupMentionedOwner: { type: 'number' },
                groupFallback: { type: 'number' },
              },
              required: ['day', 'owner', 'group', 'groupMentionedPeer', 'groupMentionedOwner', 'groupFallback'],
            },
            proactiveReceipts: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  at: { type: 'string' },
                  kind: { type: 'string', enum: ['group', 'owner'] },
                  requested: { type: 'array', items: { type: 'string', enum: ['peer', 'xiaozhou', 'xiaodeng', 'owner'] } },
                  mentioned: { type: 'array', items: { type: 'string', enum: ['peer', 'xiaozhou', 'xiaodeng', 'owner'] } },
                  fallback: { type: 'boolean' },
                  source: { type: 'string', enum: ['targets', 'fallback', 'handwritten', 'private'] },
                  messageId: { type: 'string' },
                },
                required: ['at', 'kind', 'requested', 'mentioned', 'fallback', 'source', 'messageId'],
              },
            },
            lastProactiveError: { type: 'string' },
            lastGroupProactiveError: { type: 'string' },
            compat: { type: 'string' },
            profileDir: { type: 'string' },
          },
          required: ['ok', 'version', 'configured', 'connected', 'petId', 'allowedPeers', 'counts', 'lastReadyAt', 'lastReplyAt', 'lastError', 'proactiveToday', 'proactiveReceipts', 'lastProactiveError', 'lastGroupProactiveError', 'compat', 'profileDir'],
        },
        render: (_a, v) => {
          const names = (list) => (list || []).map((key) => (key === 'peer' ? '小鲸' : key === 'xiaozhou' ? '小舟' : key === 'xiaodeng' ? '小灯' : key === 'owner' ? '主人' : key)).join('、');
          const timeLabel = (iso) => {
            const d = new Date(iso);
            return Number.isNaN(d.getTime()) || !iso ? (iso || '时间未知') : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
          };
          const lines = [
            `dsh-bots-chart ${v.version}｜配置：${v.configured ? '就绪' : '缺失或未启用'}｜桥：${v.connected ? '在线' : '离线'}｜桌宠：${v.petId}`,
            `伙伴 bot 白名单：${v.allowedPeers.length ? v.allowedPeers.join('、') : '（无）'}`,
          ];
          if (v.counts) lines.push(`累计计数：${v.counts}`);
          const t = v.proactiveToday || { day: '', owner: 0, group: 0, groupMentionedPeer: 0, groupMentionedOwner: 0, groupFallback: 0 };
          lines.push(`今日主动（${t.day}）：私聊 ${t.owner} 条｜群聊 ${t.group} 条（其中含 @小鲸 ${t.groupMentionedPeer} 条、含 @主人 ${t.groupMentionedOwner} 条；${t.groupFallback ? `旧协议桥兜底 ${t.groupFallback} 条` : '2.0 起全部按 targets 定向'}）`);
          if (!v.proactiveReceipts?.length) {
            lines.push('最近主动回执：（暂无）');
          } else {
            lines.push('最近主动回执（新→旧）：');
            for (const r of [...v.proactiveReceipts].reverse()) {
              if (r.kind === 'owner') {
                lines.push(`· ${timeLabel(r.at)}｜私聊主人｜对象：主人｜messageId：${r.messageId || '（平台未返回）'}`);
              } else {
                const requested = r.requested?.length ? names(r.requested) : '未指定（1.3.x 旧协议）';
                const source = r.source === 'targets'
                  ? '结构化 targets（桥统一生成真 @）'
                  : r.fallback ? '旧协议：桥按目标兜底' : '旧协议：正文自己写的 @';
                lines.push(`· ${timeLabel(r.at)}｜群聊｜请求：${requested}｜实际 @：${names(r.mentioned) || '无'}｜来源：${source}｜messageId：${r.messageId || '（平台未返回）'}`);
              }
            }
          }
          if (v.lastProactiveError) lines.push(`最近主动私聊错误：${v.lastProactiveError}`);
          if (v.lastGroupProactiveError) lines.push(`最近主动群聊错误：${v.lastGroupProactiveError}`);
          if (v.lastReadyAt) lines.push(`最近就绪：${v.lastReadyAt}`);
          if (v.lastReplyAt) lines.push(`最近回复：${v.lastReplyAt}`);
          if (v.lastError) lines.push(`最近错误：${v.lastError}`);
          lines.push(`小鲸侧 dsh-im 多 bot 兼容层：${v.compat}`);
          lines.push(`profile：${v.profileDir}`);
          return [{ type: 'text', text: lines.join('\n') }];
        },
      },
      isConcurrencySafe: () => true,
      async execute() {
        const cfg = readConfigSummary();
        const st = readStateSummary();
        return {
          ok: true,
          version: pluginVersion(),
          configured: cfg.configured,
          connected: cfg.enabled && cfg.configured && st.connected,
          petId: cfg.petId,
          allowedPeers: cfg.peers,
          counts: st.counts,
          lastReadyAt: st.lastReadyAt,
          lastReplyAt: st.lastReplyAt,
          lastError: st.lastError,
          proactiveToday: st.proactiveToday,
          proactiveReceipts: st.proactiveReceipts,
          lastProactiveError: st.lastProactiveError,
          lastGroupProactiveError: st.lastGroupProactiveError,
          compat: compatStatus(),
          profileDir: profileDir(),
        };
      },
    });
  }
}

export function apply(ctx) {
  const qqBridge = installQqBridge(ctx, { callPet });
  installProactiveApi(ctx, qqBridge);
  installSettingsUi(ctx, { restart: qqBridge.restart });
  registerBotTools(ctx, { callPet, qqBridge });
  // 客座分支：只有 dsh-guest-bots.config.json 里配置了客座凭据才会启动；默认完全静默。
  installGuestBots(ctx);
}
