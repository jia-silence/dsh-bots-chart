/**
 * dsh-bots-chart — 多机器人聊天桥（当前支持 QQ；从 dsh-pet-link 拆出来的独立插件）。
 *
 * 职责只有一件：让一个 QQ 机器人替桌宠收发消息，并处理多 bot 群聊的规矩。
 * - 自己的 QQ 桥：qq-bridge.js（WebSocket 收私聊/群 @，回复走 dsh-pet HTTP /chat）。
 * - 工具 pet_qq_send：agent 让桌宠用自己的 QQ 号主动私聊已认领的主人。
 * - 工具 qq_bots_status：看桥是否在线、计数、最近错误、伙伴 bot 白名单、小鲸侧 dsh-im 兼容层状态。
 * - compat/patch-dsh-im.mjs：小鲸侧 dsh-im 的多 bot 兼容补丁（独立脚本，不随 apply 自动改第三方包）。
 *
 * 不 import dsh-pet-link、也不 import dsh-pet：只走它们在 DSH 网页端口上的 HTTP 契约，
 * 所以 pet-link 重载或出错不会把 QQ 通道一起带走。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { formatPeerInput, formatPeerReply, installQqBridge, profileDir } from './qq-bridge.js';
import { createProactiveHandler, registerProactiveRoute, LEGACY_PROACTIVE_ROUTE } from './proactive-api.js';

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
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    const c = raw?.counts || {};
    const keys = ['received', 'replied', 'ignored', 'failed', 'proactive', 'proactiveGroup', 'groupProactiveSelfAt', 'groupProactiveOwnerAt', 'groupProactiveBothAt', 'groupProactiveFallbackAt', 'peerReceived', 'peerReplied', 'peerSelfAt', 'peerFallbackAt'];
    return {
      connected: raw?.connected === true,
      lastReadyAt: typeof raw?.lastReadyAt === 'string' ? raw.lastReadyAt : '',
      lastError: typeof raw?.lastError === 'string' ? raw.lastError : '',
      counts: keys.map((key) => `${key}=${Number.isFinite(c[key]) ? c[key] : 0}`).join(' '),
      lastReplyAt: typeof raw?.lastReplyAt === 'string' ? raw.lastReplyAt : '',
    };
  } catch {
    return { connected: false, lastReadyAt: '', lastError: '', counts: '', lastReplyAt: '' };
  }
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

export function apply(ctx) {
  const qqBridge = installQqBridge(ctx, { callPet });
  installProactiveApi(ctx, qqBridge);

  // ── pet_qq_send：让桌宠用自己的 QQ 机器人主动找主人或三人小群（沿用原工具名） ─────
  ctx.tools.register({
    name: 'pet_qq_send',
    description:
      '让桌宠「大肥鱼」用它自己的 QQ 机器人主动发一条消息，不占小鲸会话。默认 target=owner：给主人发主动私聊；target=group：发到已认领的三人小群，句首的 @小鲸 / @主人 会各自转成真的 QQ 提醒（只写一个就只 @ 一个，两个都写就两个都 @；一个都没写时兜底 @小鲸并计数）。text 和 prompt 二选一：text=直接发这段话（不经过它的模型）；prompt=先把这句话交给大肥鱼本体作答（走它的人设和记忆，回复也会写进它的 memory.json），再把它的回答发出去。需要大肥鱼的 QQ 桥在线且目标已认领；QQ 官方主动消息每人每天最多 1000 条、群主动也有配额，别刷屏。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '直接以 QQ 发出的文字，1–2000 字；发群聊时句首写 @小鲸、@主人（可只写一个或两个都写）让她自己 @，漏写由桥兜底。与 prompt 二选一。' },
        prompt: { type: 'string', description: '交给大肥鱼回答的提示，1–2000 字；它的回答会发到 QQ。与 text 二选一。' },
        pet: { type: 'string', description: '桌宠 id，默认 main（大肥鱼），仅 prompt 模式用。' },
        target: { type: 'string', enum: ['owner', 'group'], description: '发到哪：owner=主人私聊（默认）；group=已认领的三人小群，句首可 @小鲸 / @主人。' },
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
          selfAt: { type: 'boolean' },
          mentioned: {
            type: 'object',
            additionalProperties: false,
            properties: { peer: { type: 'boolean' }, owner: { type: 'boolean' } },
          },
          fallback: { type: 'boolean' },
        },
        required: ['ok', 'mode', 'sent', 'reply', 'messageId', 'target', 'selfAt'],
      },
      render: textRenderer((v) =>
        [
          `大肥鱼 QQ 主动${v.target === 'group' ? '群聊' : '私聊'}已发出（${v.mode === 'prompt' ? '它自己回答的' : '指定内容'}${v.target === 'group' ? (v.fallback ? '；正文没写 @，桥按目标兜底补的' : `；真 @ 了${v.mentioned?.peer ? '小鲸' : ''}${v.mentioned?.peer && v.mentioned?.owner ? '和' : ''}${v.mentioned?.owner ? '主人' : ''}`) : ''}）：${v.sent}`,
          v.messageId ? `messageId：${v.messageId}` : '平台没回 messageId',
        ].join('\n'),
      ),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const text = String(args.text ?? '').trim();
      const prompt = String(args.prompt ?? '').trim();
      const target = args.target ?? 'owner';
      if (target !== 'owner' && target !== 'group') throw new Error('pet_qq_send: target 只能是 owner 或 group');
      if (text && prompt) throw new Error('pet_qq_send: text 和 prompt 只能给一个');
      if (!text && !prompt) throw new Error('pet_qq_send: 要给 text（直接发）或 prompt（让大肥鱼回答）');
      let outgoing = text;
      let reply = '';
      if (prompt) {
        if (Array.from(prompt).length > 2000) throw new Error('pet_qq_send: prompt 最多 2000 字');
        const data = await callPet(ctx, {
          method: 'POST',
          path: '/chat',
          query: { pet: petIdOf(args.pet), surface: 'any' },
          body: { text: prompt },
          timeoutMs: REPLY_TIMEOUT_MS,
        });
        reply = typeof data?.text === 'string' ? data.text.trim() : '';
        if (!reply) throw new Error('pet_qq_send: 大肥鱼没答上来（空回复），没发 QQ');
        outgoing = reply;
      }
      if (Array.from(outgoing).length > 2000) throw new Error('pet_qq_send: 要发的内容超过 2000 字');
      if (!qqBridge || typeof qqBridge.sendProactive !== 'function') {
        throw new Error('pet_qq_send: QQ 桥未启用（dsh-pet-qq.config.json 缺失或 enabled=false）');
      }
      if (target === 'group' && typeof qqBridge.sendGroupProactive !== 'function') {
        throw new Error('pet_qq_send: 当前 QQ 桥没有群主动消息能力');
      }
      const res = target === 'group' ? await qqBridge.sendGroupProactive(outgoing) : await qqBridge.sendProactive(outgoing);
      return {
        ok: true,
        mode: prompt ? 'prompt' : 'text',
        sent: outgoing,
        reply,
        messageId: typeof res?.messageId === 'string' ? res.messageId : '',
        target,
        selfAt: res?.selfAt === true,
        mentioned: res?.mentioned && typeof res.mentioned === 'object' ? res.mentioned : { peer: res?.selfAt === true, owner: false },
        fallback: res?.fallback === true,
      };
    },
  });

  // ── qq_bots_status：排障 + 检查小鲸侧兼容层 ────────────────────────────────
  ctx.tools.register({
    name: 'qq_bots_status',
    description:
      '查看 dsh-bots-chart（多机器人聊天桥，当前支持 QQ）的状态：配置是否就绪、大肥鱼 QQ 桥是否在线、伙伴 bot 白名单、收发计数、最近错误，以及小鲸侧 dsh-im 多 bot 兼容层（放行群内被 @ 的 bot 消息、把 @昵称 转真 mention）是否在位。不返回任何 secret。',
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
          compat: { type: 'string' },
          profileDir: { type: 'string' },
        },
        required: ['ok', 'version', 'configured', 'connected', 'petId', 'allowedPeers', 'counts', 'lastReadyAt', 'lastReplyAt', 'lastError', 'compat', 'profileDir'],
      },
      render: (_a, v) => {
        const lines = [
          `dsh-bots-chart ${v.version}｜配置：${v.configured ? '就绪' : '缺失或未启用'}｜桥：${v.connected ? '在线' : '离线'}｜桌宠：${v.petId}`,
          `伙伴 bot 白名单：${v.allowedPeers.length ? v.allowedPeers.join('、') : '（无）'}`,
        ];
        if (v.counts) lines.push(`计数：${v.counts}`);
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
        compat: compatStatus(),
        profileDir: profileDir(),
      };
    },
  });
}
