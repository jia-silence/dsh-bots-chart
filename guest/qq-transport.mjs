/**
 * Thin QQ transport for a guest bot. Uses its own appId/appSecret; never shares the
 * live 大肥鱼 client or its state. One instance per guest.
 */
function safeLog(args) {
  return args.map((x) => {
    const s = typeof x === 'string' ? x : (x?.message ?? String(x));
    return String(s).replace(/\s+/g, ' ').slice(0, 180);
  }).join(' ');
}

export async function createQqTransport({ appId, appSecret, sdk, logger = console } = {}) {
  if (!appId || !appSecret) throw new Error('guest_qq_credentials_missing');
  const mod = sdk || await import('@tencent-connect/qqbot-nodejs');
  const { QQBot, contentSanitizer } = mod;
  if (typeof QQBot !== 'function') throw new Error('guest_qq_sdk_invalid');

  const handlers = new Set();
  let bot = null;
  let connected = false;
  let lastError = null;

  const sdkLogger = {
    error: (...a) => logger?.warn?.(`[guest-qq] ${safeLog(a)}`),
    warn: (...a) => logger?.warn?.(`[guest-qq] ${safeLog(a)}`),
    info: () => {},
    debug: () => {},
  };

  bot = new QQBot({
    appId,
    appSecret,
    accountId: `dsh-guest-qq-${appId}`,
    logger: sdkLogger,
    transport: 'websocket',
    tokenPrefetch: 'sync',
    markdownSupport: false,
  });
  bot.use(async (eventCtx, next) => {
    const msg = eventCtx?.message;
    if (msg && typeof msg === 'object') {
      if (!Array.isArray(msg.mentions)) msg.mentions = [];
    }
    await next();
  });
  if (typeof contentSanitizer === 'function') {
    bot.use(contentSanitizer({ parseFaceTags: true }));
  }
  bot.on('ready', () => { connected = true; lastError = null; });
  bot.on('resumed', () => { connected = true; lastError = null; });
  bot.on('disconnected', (info) => {
    connected = false;
    lastError = `disconnected:${info?.code ?? 'unknown'}`;
  });
  bot.on('error', (error) => {
    lastError = `error:${String(error?.message ?? error).slice(0, 120)}`;
    logger?.warn?.('[guest-qq] connection error');
  });
  bot.on('message', (_eventCtx, msg) => {
    try {
      for (const handler of handlers) handler(msg);
    } catch {
      logger?.warn?.('[guest-qq] message handler failed');
    }
  });

  return {
    onMessage(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    async start(signal) {
      return await bot.start(signal);
    },
    async sendText(target, text) {
      return await bot.sendText(target, text);
    },
    stop() {
      try { bot.stop?.(); } catch { /* ignore */ }
    },
    get connected() { return connected; },
    get lastError() { return lastError; },
  };
}
