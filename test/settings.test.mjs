import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-chart-settings-'));
process.env.DSH_BOTS_CHART_PROFILE_DIR = profile;

const {
  SETTINGS_PATH,
  SETTINGS_GLOBAL,
  SETTINGS_TOKEN_HEADER,
  configFile,
  readRawConfig,
  publicConfig,
  saveConfigPatch,
  createSettingsServer,
} = await import('../settings.js');
const { installQqBridge } = await import('../qq-bridge.js');

const SECRET = 'S3CRET-app-secret-value';

function resetConfig(raw) {
  const target = configFile();
  try { fs.rmSync(target, { force: true }); } catch { /* ignore */ }
  if (raw !== undefined) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2), 'utf8');
  }
}

test('不存在配置时：publicConfig 给出安全默认值，不暴露任何密钥字段', () => {
  resetConfig();
  const cfg = publicConfig();
  assert.equal(cfg.exists, false);
  assert.equal(cfg.valid, true);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.appId, '');
  assert.equal(cfg.appSecretSet, false);
  assert.equal(cfg.petId, 'main');
  assert.deepEqual(cfg.allowedBotPeers, []);
  assert.equal(cfg.configured, false);
  assert.equal(cfg.path, configFile());
  assert.equal('appSecret' in cfg, false);
});

test('保存设置：写入 profile 配置文件、保留未知字段、不回传 appSecret、未改动不重写', () => {
  resetConfig({ appSecret: SECRET, enabled: false, customField: { keep: true } });
  const before = readRawConfig();
  assert.equal(before.valid, true);
  assert.equal(publicConfig().appSecretSet, true);
  assert.equal(JSON.stringify(publicConfig()).includes(SECRET), false);

  const first = saveConfigPatch({
    enabled: true,
    appId: ' APP_12345 ',
    petId: 'main',
    allowedBotPeers: [
      { name: ' 小鲸 ', openid: ' OPENID_XIAOJING ', mentionId: ' MENTION_1 ' },
      { name: '', openid: 'OPENID_Q', mentionId: '' },
    ],
  });
  assert.equal(first.changed, true);
  assert.equal(first.raw.appSecret, SECRET, '不传 appSecret 时保持原值');
  assert.deepEqual(first.raw.customField, { keep: true }, '未知字段原样保留');
  assert.deepEqual(first.raw.allowedBotPeers, [
    { name: '小鲸', openid: 'OPENID_XIAOJING', mentionId: 'MENTION_1' },
    { name: '另一个机器人', openid: 'OPENID_Q' },
  ]);

  const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
  assert.equal(onDisk.appId, 'APP_12345');
  assert.equal(onDisk.appSecret, SECRET);
  const pub = publicConfig();
  assert.equal(pub.configured, true);
  assert.equal(pub.appSecretSet, true);
  assert.equal(JSON.stringify(pub).includes(SECRET), false);
  assert.equal(pub.allowedBotPeers.length, 2);

  const again = saveConfigPatch({ enabled: true, appId: 'APP_12345', petId: 'main', allowedBotPeers: onDisk.allowedBotPeers });
  assert.equal(again.changed, false, '同样内容再保存不算改动');

  const withSecret = saveConfigPatch({ appSecret: ' NEW_SECRET ' });
  assert.equal(withSecret.changed, true);
  assert.equal(withSecret.raw.appSecret, 'NEW_SECRET');
  assert.equal(JSON.stringify(publicConfig()).includes('NEW_SECRET'), false);

  const emptySecret = saveConfigPatch({ appSecret: '' });
  assert.equal(emptySecret.changed, false, '留空 appSecret 表示保持不变');
  assert.equal(readRawConfig().raw.appSecret, 'NEW_SECRET');
});

test('校验：非法 petId / 重复或缺失 openid / 非对象 / 越界长度都被拒绝且不写盘', () => {
  resetConfig({ enabled: true, appId: 'A', appSecret: SECRET });
  const snapshot = fs.readFileSync(configFile(), 'utf8');
  assert.throws(() => saveConfigPatch({ petId: 'bad id!' }), /桌宠 id/);
  assert.throws(() => saveConfigPatch({ petId: 'x'.repeat(65) }), /桌宠 id/);
  assert.throws(() => saveConfigPatch({ allowedBotPeers: [{ name: 'a', openid: '' }] }), /openid/);
  assert.throws(() => saveConfigPatch({ allowedBotPeers: [{ openid: 'DUP' }, { openid: 'DUP' }] }), /重复/);
  assert.throws(() => saveConfigPatch({ allowedBotPeers: 'not-array' }), /数组/);
  assert.throws(() => saveConfigPatch({ appId: 'has space' }), /AppID/);
  assert.throws(() => saveConfigPatch({ appSecret: 'has space' }), /AppSecret/);
  assert.throws(() => saveConfigPatch({ enabled: 'yes' }), /布尔/);
  assert.throws(() => saveConfigPatch([]), /JSON 对象/);
  assert.equal(fs.readFileSync(configFile(), 'utf8'), snapshot, '校验失败不改磁盘文件');
  assert.equal(publicConfig().appSecretSet, true);
});

test('现有配置不是合法 JSON 时不覆盖，保存给出明确错误', () => {
  resetConfig('{ not json');
  const cfg = publicConfig();
  assert.equal(cfg.exists, true);
  assert.equal(cfg.valid, false);
  assert.match(cfg.fileError, /JSON/);
  assert.throws(() => saveConfigPatch({ enabled: false }), /无法解析/);
  assert.equal(fs.readFileSync(configFile(), 'utf8'), '{ not json');
  resetConfig(['array']);
  assert.equal(publicConfig().valid, false);
});

function makeHost() {
  let route = null;
  const listeners = [];
  const webServer = {
    port: 23456,
    register(opts) {
      route = opts;
      return () => { if (route === opts) route = null; };
    },
  };
  const ctx = {
    get(name) { return name === 'webServer' ? webServer : undefined; },
    on(event, callback) {
      if (event === 'webserver/index-inject') listeners.push(callback);
      return () => { const i = listeners.indexOf(callback); if (i >= 0) listeners.splice(i, 1); };
    },
  };
  return {
    ctx,
    route: () => route,
    injectTable: () => { const table = []; for (const cb of listeners) cb(table); return table; },
  };
}

function callRoute(handler, { method = 'GET', url, headers = {}, body }) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]);
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.destroy = () => {};
  return new Promise((resolve) => {
    let status = 200;
    const chunks = [];
    const res = {
      headersSent: false,
      writableEnded: false,
      writeHead(code) { status = code; this.headersSent = true; },
      end(data) {
        if (data) chunks.push(Buffer.from(data));
        this.writableEnded = true;
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status, body: text ? JSON.parse(text) : null });
      },
    };
    handler(req, res);
  });
}

test('设置接口：带 token 校验、注入页面全局、状态不含密钥、保存后才重连且仅在改动时', async () => {
  resetConfig({ enabled: true, appId: 'APP_1', appSecret: SECRET, petId: 'main', allowedBotPeers: [] });
  const host = makeHost();
  let restarts = 0;
  const server = createSettingsServer({
    ctx: host.ctx,
    getStatus: () => ({ connected: true, version: 'test' }),
    restart: () => { restarts += 1; return true; },
  });
  assert.ok(server);
  assert.equal(host.route().kind, 'prefix');
  assert.equal(host.route().path, SETTINGS_PATH);
  const url = new URL(server.url);
  const token = url.searchParams.get('token');
  assert.ok(token && token.length === 64);
  const table = host.injectTable();
  assert.deepEqual(table, [{ kind: 'global', name: SETTINGS_GLOBAL, value: { url: server.url } }]);

  const handler = host.route().handler;
  const noToken = await callRoute(handler, { url: '/api/state' });
  assert.equal(noToken.status, 401);
  const badToken = await callRoute(handler, { url: '/api/state', headers: { [SETTINGS_TOKEN_HEADER]: 'wrong' } });
  assert.equal(badToken.status, 401);

  const state = await callRoute(handler, { url: '/api/state', headers: { [SETTINGS_TOKEN_HEADER]: token } });
  assert.equal(state.status, 200);
  assert.equal(state.body.config.appSecretSet, true);
  assert.equal(state.body.config.configured, true);
  assert.deepEqual(state.body.status, { connected: true, version: 'test' });
  assert.equal(JSON.stringify(state.body).includes(SECRET), false, '状态响应里不能出现 appSecret');
  assert.equal(server.url.includes(SECRET), false);

  // 前缀被宿主剥掉也能用
  const stripped = await callRoute(handler, { url: SETTINGS_PATH + '/api/state', headers: { [SETTINGS_TOKEN_HEADER]: token } });
  assert.equal(stripped.status, 200);

  const same = await callRoute(handler, {
    method: 'POST', url: '/api/config', headers: { [SETTINGS_TOKEN_HEADER]: token },
    body: { enabled: true, appId: 'APP_1', petId: 'main', allowedBotPeers: [] },
  });
  assert.equal(same.status, 200);
  assert.equal(same.body.changed, false);
  assert.equal(same.body.restarted, false);
  assert.equal(restarts, 0, '没有改动不重连');

  const changed = await callRoute(handler, {
    method: 'POST', url: '/api/config', headers: { [SETTINGS_TOKEN_HEADER]: token },
    body: { enabled: true, appId: 'APP_2', appSecret: ' NEW_SECRET ', petId: 'main', allowedBotPeers: [{ name: '小鲸', openid: 'OPENID_X' }] },
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.changed, true);
  assert.equal(changed.body.restarted, true);
  assert.equal(restarts, 1);
  assert.equal(changed.body.config.appId, 'APP_2');
  assert.equal(changed.body.config.appSecretSet, true);
  assert.equal(JSON.stringify(changed.body).includes('NEW_SECRET'), false);
  assert.equal(JSON.stringify(changed.body).includes(SECRET), false);

  const invalid = await callRoute(handler, {
    method: 'POST', url: '/api/config', headers: { [SETTINGS_TOKEN_HEADER]: token },
    body: { petId: 'bad id' },
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /桌宠 id/);
  assert.equal(restarts, 1);

  const notJson = await callRoute(handler, {
    method: 'POST', url: '/api/config', headers: { [SETTINGS_TOKEN_HEADER]: token }, body: '{oops',
  });
  assert.equal(notJson.status, 400);
  assert.match(notJson.body.error, /JSON/);

  const restart = await callRoute(handler, { method: 'POST', url: '/api/restart', headers: { [SETTINGS_TOKEN_HEADER]: token }, body: {} });
  assert.equal(restart.status, 200);
  assert.equal(restart.body.restarted, true);
  assert.equal(restarts, 2);

  const missing = await callRoute(handler, { url: '/api/nope', headers: { [SETTINGS_TOKEN_HEADER]: token } });
  assert.equal(missing.status, 404);

  server.dispose();
  assert.equal(host.route(), null, 'dispose 后卸载路由');
  assert.deepEqual(host.injectTable(), [], 'dispose 后不再注入全局');
});

test('token 在同一进程内跨插件重载复用：热重载后旧页面手里的 token 仍然有效', async () => {
  resetConfig({ enabled: true, appId: 'APP_1', appSecret: SECRET, petId: 'main', allowedBotPeers: [] });
  const first = makeHost();
  const serverA = createSettingsServer({ ctx: first.ctx, getStatus: () => ({}) });
  const tokenA = new URL(serverA.url).searchParams.get('token');
  serverA.dispose();

  const second = makeHost();
  const serverB = createSettingsServer({ ctx: second.ctx, getStatus: () => ({}) });
  const tokenB = new URL(serverB.url).searchParams.get('token');
  assert.equal(tokenB, tokenA, '重载后沿用同一进程 token');

  // 模拟 DSH Desktop 只在启动时采集过一次页面注入：客户端手里是旧 token，请求打到新实例。
  const state = await callRoute(second.route().handler, {
    url: '/api/state',
    headers: { [SETTINGS_TOKEN_HEADER]: tokenA },
  });
  assert.equal(state.status, 200);
  serverB.dispose();
});

test('QQ 桥 restart：无配置/已停用时也能安全重载，卸载后返回 false', async () => {
  resetConfig({ enabled: false, appId: 'A', appSecret: SECRET });
  const cleanups = [];
  const ctx = {
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); },
    logger: { info() {}, warn() {} },
  };
  const bridge = installQqBridge(ctx, { callPet: async () => '' });
  assert.equal(typeof bridge.restart, 'function');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bridge.restart(), true);
  await assert.rejects(() => bridge.sendProactive('hi'), /还没连上/);
  assert.equal(cleanups.length, 1);
  cleanups[0]();
  assert.equal(bridge.restart(), false, '已停止的桥不能再重连');
  resetConfig();
});

test('桌面 dsh-app://app 页面：配置客户端走页面同源相对地址，不跨源直连宿主端口', async () => {
  const vm = await import('node:vm');
  const file = new URL('../client.js', import.meta.url);
  const marker = '    return module.exports;';
  const source = fs.readFileSync(file, 'utf8');
  assert.ok(source.includes(marker), 'client factory return marker changed');
  const instrumented = source.replace(marker, `    globalThis.__probeApiConfig = apiConfig;\n${marker}`);
  let definition = null;
  const sandbox = {
    URL,
    window: { __ModuleLoader__: { load(d) { definition = d; } } },
    __DSH_BOTS_CHART_SETTINGS__: { url: 'http://127.0.0.1:49403/dsh-bots-chart/settings?token=test-token' },
  };
  vm.runInNewContext(instrumented, sandbox, { filename: file.pathname });
  const fakeReact = {
    createElement() {}, useState(value) { return [value, () => {}]; }, useEffect() {},
    useRef(value) { return { current: value }; }, useCallback(fn) { return fn; },
  };
  const exports_ = definition.factory((name) => {
    if (name === 'react') return fakeReact;
    throw new Error(`unexpected require: ${name}`);
  });
  assert.equal(typeof exports_.apply, 'function');
  const api = sandbox.__probeApiConfig();
  assert.equal(api.token, 'test-token');
  assert.equal(api.base, '/dsh-bots-chart/settings/api');
  assert.equal(
    new URL(`${api.base}/state`, 'dsh-app://app').href,
    'dsh-app://app/dsh-bots-chart/settings/api/state',
  );
  assert.equal(
    new URL(`${api.base}/config`, 'dsh-app://app').href,
    'dsh-app://app/dsh-bots-chart/settings/api/config',
  );
});
