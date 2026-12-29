/**
 * dsh-bots-chart · 设置页的宿主侧接口（只挂在本机 DSH webServer 的认证路由后）。
 *
 * 配置仍写在 profile 目录的 dsh-pet-qq.config.json（和 QQ 桥读的是同一份文件，老用户零迁移）。
 * 页面地址带本进程内稳定的随机 token，API 还要校验请求头；任何响应都不回传 appSecret 原文，
 * 只回 appSecretSet 表示「是否已设置」。保存后由 QQ 桥重新读配置并重连。
 *
 * token 在同一 DSH 进程内跨插件重载复用（Symbol.for 挂到 globalThis，不写磁盘、不对外暴露）：
 * DSH Desktop 的页面注入只在应用启动时采集一次，如果热重载就换 token，已打开的页面会一直 401，
 * 只能靠重启整个应用恢复。进程重启后重新随机生成，页面重新加载时拿到新的 token。
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { profileDir } from './qq-bridge.js';

export const SETTINGS_PATH = '/dsh-bots-chart/settings';
export const SETTINGS_GLOBAL = '__DSH_BOTS_CHART_SETTINGS__';
export const SETTINGS_TOKEN_HEADER = 'x-bots-chart-token';
const TOKEN_SLOT = Symbol.for('dsh-bots-chart.settings-token.v1');

function processToken() {
  const existing = globalThis[TOKEN_SLOT];
  if (typeof existing === 'string' && existing.length === 64) return existing;
  const token = randomBytes(32).toString('hex');
  try {
    Object.defineProperty(globalThis, TOKEN_SLOT, { value: token, configurable: true, enumerable: false, writable: false });
  } catch { globalThis[TOKEN_SLOT] = token; }
  return token;
}

const MAX_BODY = 32 * 1024;
const PET_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_PEERS = 20;
const DEFAULT_PET = 'main';
const PEER_NAME_FALLBACK = '另一个机器人';

export const configFile = () => path.join(profileDir(), 'dsh-pet-qq.config.json');

function json(res, status, data) {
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

function sameToken(actual, expected) {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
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
      if (size > MAX_BODY) {
        done = true;
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('请求体不是合法的 JSON'));
      }
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

/** 读原始配置文件；不合法时不猜内容，也不覆盖。 */
export function readRawConfig() {
  let text;
  try {
    text = fs.readFileSync(configFile(), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, valid: true, raw: null, error: '' };
    return { exists: true, valid: false, raw: null, error: `读取配置文件失败（${error?.code || 'unknown'}）` };
  }
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { exists: true, valid: false, raw: null, error: '配置文件不是 JSON 对象' };
    }
    return { exists: true, valid: true, raw, error: '' };
  } catch {
    return { exists: true, valid: false, raw: null, error: '配置文件不是合法的 JSON' };
  }
}

/** 给页面看的配置：appSecret 只暴露「是否已设置」。 */
export function publicConfig() {
  const file = readRawConfig();
  const raw = file.raw || {};
  const appId = typeof raw.appId === 'string' ? raw.appId.trim() : '';
  const appSecret = typeof raw.appSecret === 'string' ? raw.appSecret.trim() : '';
  const peers = (Array.isArray(raw.allowedBotPeers) ? raw.allowedBotPeers : [])
    .map((peer) => ({
      name: typeof peer?.name === 'string' && peer.name.trim() ? peer.name.trim().slice(0, 40) : PEER_NAME_FALLBACK,
      openid: typeof peer?.openid === 'string' ? peer.openid.trim() : '',
      mentionId: typeof peer?.mentionId === 'string' ? peer.mentionId.trim() : '',
    }))
    .filter((peer) => peer.openid || peer.mentionId || peer.name !== PEER_NAME_FALLBACK);
  return {
    exists: file.exists,
    valid: file.valid,
    fileError: file.error,
    path: configFile(),
    enabled: raw.enabled !== false,
    appId,
    appSecretSet: appSecret.length > 0,
    petId: typeof raw.petId === 'string' && raw.petId.trim() ? raw.petId.trim() : DEFAULT_PET,
    allowedBotPeers: peers,
    configured: raw.enabled !== false && Boolean(appId && appSecret),
  };
}

function cleanToken(value, label, maxLength, { allowEmpty = true } = {}) {
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed) {
    if (allowEmpty) return '';
    throw new Error(`${label} 不能为空`);
  }
  if (trimmed.length > maxLength) throw new Error(`${label} 最多 ${maxLength} 个字符`);
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) throw new Error(`${label} 不能包含空白或控制字符`);
  return trimmed;
}

/**
 * 校验并保存设置片段（只改白名单字段，保留文件里其它未知字段）。
 * appSecret 留空/不传 = 保持原值；传了新值才替换。
 * @returns {{ raw: object, changed: boolean }}
 */
export function saveConfigPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('请求体必须是 JSON 对象');
  const file = readRawConfig();
  if (file.exists && !file.valid) {
    throw new Error(`现有配置文件无法解析（${file.error}），为避免覆盖请先手工修复或移走：${configFile()}`);
  }
  const before = JSON.parse(JSON.stringify(file.raw || {}));
  const raw = { ...before };

  if (Object.prototype.hasOwnProperty.call(patch, 'enabled')) {
    if (typeof patch.enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
    raw.enabled = patch.enabled;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'appId')) {
    raw.appId = cleanToken(patch.appId, 'AppID', 128);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'appSecret') && patch.appSecret !== undefined && patch.appSecret !== null && patch.appSecret !== '') {
    if (typeof patch.appSecret !== 'string') throw new Error('AppSecret 必须是字符串');
    const secret = patch.appSecret.trim();
    if (!secret) throw new Error('AppSecret 不能只有空白');
    if (secret.length > 512) throw new Error('AppSecret 最多 512 个字符');
    if (/[\s\u0000-\u001f\u007f]/.test(secret)) throw new Error('AppSecret 不能包含空白或控制字符');
    raw.appSecret = secret;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'petId')) {
    if (typeof patch.petId !== 'string') throw new Error('桌宠 id 必须是字符串');
    const petId = patch.petId.trim() || DEFAULT_PET;
    if (!PET_ID_RE.test(petId)) throw new Error('桌宠 id 只能包含字母、数字、下划线和短横线，1–64 个字符');
    raw.petId = petId;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'allowedBotPeers')) {
    if (!Array.isArray(patch.allowedBotPeers)) throw new Error('allowedBotPeers 必须是数组');
    if (patch.allowedBotPeers.length > MAX_PEERS) throw new Error(`伙伴 bot 最多 ${MAX_PEERS} 个`);
    const seen = new Set();
    raw.allowedBotPeers = patch.allowedBotPeers.map((peer, index) => {
      const at = `第 ${index + 1} 个伙伴 bot`;
      if (!peer || typeof peer !== 'object' || Array.isArray(peer)) throw new Error(`${at} 必须是对象`);
      const name = typeof peer.name === 'string' && peer.name.trim()
        ? peer.name.trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 40) || PEER_NAME_FALLBACK
        : PEER_NAME_FALLBACK;
      const openid = cleanToken(peer.openid, `${at} 的 openid`, 128, { allowEmpty: false });
      if (seen.has(openid)) throw new Error(`${at} 的 openid 和前面重复了`);
      seen.add(openid);
      const mentionId = cleanToken(peer.mentionId ?? '', `${at} 的 mentionId`, 128);
      return { name, openid, ...(mentionId ? { mentionId } : {}) };
    });
  }

  const changed = JSON.stringify(before) !== JSON.stringify(raw);
  if (!changed) return { raw, changed: false };

  const target = configFile();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw new Error(`写入配置文件失败（${error?.code || 'unknown'}）`);
  }
  return { raw, changed: true };
}

function safeError(error) {
  let message = String(error?.message ?? error).slice(0, 300);
  const raw = readRawConfig().raw;
  const secret = typeof raw?.appSecret === 'string' ? raw.appSecret.trim() : '';
  if (secret) message = message.split(secret).join('***');
  return message;
}

/**
 * @param {object} options
 * @param {object} options.ctx       带 webServer 的宿主上下文
 * @param {() => object} options.getStatus  只读状态（不含 secret）
 * @param {() => boolean} [options.restart] 保存后让 QQ 桥重读配置并重连
 * @param {(message: string) => void} [options.log]
 * @returns {null | { url: string, dispose: () => void }}
 */
export function createSettingsServer({ ctx, getStatus, restart, log = () => {} }) {
  const webServer = ctx?.get?.('webServer');
  if (!webServer || typeof webServer.register !== 'function') return null;
  const token = processToken();
  const apiPrefix = SETTINGS_PATH + '/api';

  const handle = async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      // 前缀路由有的宿主会剥掉前缀、有的不会：两种形态都认。
      let pathname = url.pathname;
      if (pathname === SETTINGS_PATH) pathname = '/';
      else if (pathname.startsWith(SETTINGS_PATH + '/')) pathname = pathname.slice(SETTINGS_PATH.length);
      if (!pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });
      if (!sameToken(req.headers[SETTINGS_TOKEN_HEADER], token)) return json(res, 401, { error: '设置接口的会话已失效，请刷新页面再试' });

      const method = String(req.method ?? 'GET').toUpperCase();
      if (method === 'GET' && pathname === '/api/state') {
        return json(res, 200, { config: publicConfig(), status: getStatus() });
      }
      if (method === 'POST' && pathname === '/api/config') {
        const body = await readBody(req);
        const saved = saveConfigPatch(body);
        let restarted = false;
        if (saved.changed && typeof restart === 'function') {
          try { restarted = restart() === true; } catch (error) { log(`[dsh-bots-chart] restart failed: ${safeError(error)}`); }
        }
        return json(res, 200, { config: publicConfig(), status: getStatus(), changed: saved.changed, restarted });
      }
      if (method === 'POST' && pathname === '/api/restart') {
        let restarted = false;
        if (typeof restart === 'function') {
          try { restarted = restart() === true; } catch (error) { log(`[dsh-bots-chart] restart failed: ${safeError(error)}`); }
        }
        return json(res, 200, { config: publicConfig(), status: getStatus(), changed: false, restarted });
      }
      return json(res, 404, { error: 'not found' });
    } catch (error) {
      const status = error?.status === 413 ? 413 : 400;
      if (!res.headersSent) json(res, status, { error: status === 413 ? '请求体过大' : safeError(error) });
      else res.end();
    }
  };

  let routeDispose = null;
  try {
    routeDispose = webServer.register({ kind: 'prefix', path: SETTINGS_PATH, handler: handle });
  } catch (error) {
    log(`[dsh-bots-chart] settings page unavailable: ${safeError(error)}`);
    return null;
  }

  const origin = webServer.getOrigin?.() || ('http://127.0.0.1:' + webServer.port);
  const url = origin + SETTINGS_PATH + '?token=' + token;
  let offIndex = null;
  try {
    offIndex = ctx.on('webserver/index-inject', (table) => {
      if (!Array.isArray(table)) return;
      table.push({ kind: 'global', name: SETTINGS_GLOBAL, value: { url } });
    });
  } catch { /* 没有注入表时页面会提示刷新 */ }

  return {
    url,
    dispose() {
      try { offIndex?.(); } catch { /* ignore */ }
      try { if (typeof routeDispose === 'function') routeDispose(); } catch { /* ignore */ }
    },
  };
}
