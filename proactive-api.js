/**
 * dsh-bots-chart · 内部主动群聊接口（只挂在本机 DSH webServer 的认证路由后）。
 *
 *   POST /dsh-bots-chart/api/group-proactive   body: { "text": "…", "targets": ["peer" | "owner", …] }
 *   旧前缀 /dsh-qq-bots/api/group-proactive 继续作为兼容别名，只给还没升级的老调用方。
 *
 * 给同进程的 dsh-pet-harness（原 dsh-pet-link）主动敲门用：大肥鱼想找小鲸时，从「投进 DSH 会话」
 * 改成「用她自己的 QQ 机器人发到三人小群」。targets 是必填的唯一收件人真相：peer=小鲸、
 * owner=主人，可单选或全选；正文只当内容，手写 @ 不参与路由，真 @ 由桥统一生成。
 * 缺 targets 或值不合法直接 400，不再默认 @小鲸。路由本身不做鉴权，
 * 依赖宿主 webServer 的登录 cookie；不返回也不接收任何凭据。
 */
import { normalizeGroupTargets } from './qq-bridge.js';

export const PROACTIVE_ROUTE = '/dsh-bots-chart';
export const LEGACY_PROACTIVE_ROUTE = '/dsh-qq-bots';
const MAX_BODY_BYTES = 16 * 1024;

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

/**
 * @param {{ sendToGroup: (text: string, options?: { targets?: string[] }) => Promise<object> }} deps
 * @returns {(req: any, res: any) => Promise<void>}
 */
export function createProactiveHandler({ sendToGroup }) {
  return async function handle(req, res) {
    try {
      const url = new URL(String(req.url ?? '/'), 'http://127.0.0.1');
      // 前缀路由有的宿主会剥掉前缀、有的不会：两种形态都认。
      let pathname = url.pathname;
      for (const prefix of [PROACTIVE_ROUTE, LEGACY_PROACTIVE_ROUTE]) {
        if (pathname === prefix) {
          pathname = '/';
          break;
        }
        if (pathname.startsWith(prefix + '/')) {
          pathname = pathname.slice(prefix.length);
          break;
        }
      }

      const method = String(req.method ?? 'GET').toUpperCase();
      if (pathname !== '/api/group-proactive') return sendJson(res, 404, { ok: false, error: 'not found' });
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST' });

      let payload;
      try {
        const raw = await readBody(req);
        payload = raw ? JSON.parse(raw) : {};
      } catch (err) {
        const status = err?.status === 413 ? 413 : 400;
        return sendJson(res, status, { ok: false, error: status === 413 ? '请求体过大' : '请求不是合法的 JSON' });
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' });
      }
      const text = typeof payload.text === 'string' ? payload.text.trim() : '';
      if (!text) return sendJson(res, 400, { ok: false, error: '缺少 text' });
      // targets 必填且只认 peer/owner：缺了或写错一律 400，绝不从正文 @ 猜收件人。
      let targets;
      try {
        targets = normalizeGroupTargets(payload.targets);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
      }
      if (typeof sendToGroup !== 'function') return sendJson(res, 503, { ok: false, error: '大肥鱼 QQ 桥未启用' });
      try {
        const result = await sendToGroup(text, { targets });
        return sendJson(res, 200, { ok: true, ...(result && typeof result === 'object' ? result : {}) });
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: String(err?.message ?? err).slice(0, 400) });
      }
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: String(err?.message ?? err).slice(0, 400) });
    }
  };
}

/** 给宿主用：把 handler 登记到 webServer 前缀下，返回 disposer。 */
export function registerProactiveRoute(webServer, handler, path = PROACTIVE_ROUTE) {
  if (!webServer || typeof webServer.register !== 'function') return null;
  return webServer.register({ kind: 'prefix', path, handler });
}
