/**
 * DSH plugin mount for guest bots. Sits beside the live 大肥鱼 QQ bridge:
 * when no guest has credentials/config, this is a complete no-op.
 */
import { defaultProfileDir, loadConfig, loadState, GuestBridge } from './core.mjs';
import { createCodexAdapter } from './codex-adapter.mjs';
import { createQqTransport } from './qq-transport.mjs';

export function installGuestBots(ctx, overrides = {}) {
  const dir = overrides.dir || defaultProfileDir();
  const config = overrides.config || loadConfig(dir);
  if (!config?.guests || Object.keys(config.guests).length === 0) return null;
  const entries = Object.entries(config.guests).filter(([, cfg]) => cfg.appId && cfg.appSecret && cfg.adapter?.type === 'codex-exec');
  if (entries.length === 0) return null;
  if (entries.length > 1) ctx.logger?.warn?.('[guest-bots] multiple configured guests; this iteration launches only the first one');
  const [guestId, cfg] = entries[0];
  const adapter = overrides.adapter || createCodexAdapter({ logger: ctx.logger });
  let bridge = null;
  let stopped = false;

  void (async () => {
    try {
      const transport = overrides.transport || await createQqTransport({ appId: cfg.appId, appSecret: cfg.appSecret, logger: ctx.logger });
      if (stopped) { transport.stop?.(); return; }
      bridge = new GuestBridge({
        dir,
        config,
        state: loadState(dir),
        adapter,
        transport,
        logger: ctx.logger,
      });
      await bridge.start();
      ctx.logger?.info?.(`[guest-bots] ${guestId} QQ bridge started`);
    } catch (error) {
      ctx.logger?.warn?.(`[guest-bots] ${guestId} start failed: ${String(error?.message || error).replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  })();

  ctx.effect(() => () => {
    stopped = true;
    void bridge?.stop();
  });
  return { guestId, get bridge() { return bridge; } };
}
