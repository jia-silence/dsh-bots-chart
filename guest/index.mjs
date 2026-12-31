/**
 * DSH plugin mount for guest bots. Sits beside the live 大肥鱼 QQ bridge:
 * when no guest has credentials/config, this is a complete no-op.
 */
import fs from 'node:fs';
import path from 'node:path';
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
  const adapter = overrides.adapter || createCodexAdapter({ logger: ctx.logger, dir });
  let bridge = null;
  let stopped = false;
  const diagPath = path.join(dir, 'dsh-guest-bots.diag.json');
  const diag = { guestId, startedAt: new Date().toISOString(), phase: 'init' };
  const writeDiag = (patch) => {
    Object.assign(diag, patch, { updatedAt: new Date().toISOString() });
    try { fs.writeFileSync(diagPath, JSON.stringify(diag, null, 2)); } catch { /* best-effort diagnostics only */ }
  };
  let poll = null;
  const stopPoll = () => { if (poll) { clearInterval(poll); poll = null; } };

  void (async () => {
    try {
      writeDiag({ phase: 'starting', configDir: dir });
      const transport = overrides.transport || await createQqTransport({ appId: cfg.appId, appSecret: cfg.appSecret, logger: ctx.logger });
      if (stopped) { transport.stop?.(); return; }
      writeDiag({ phase: 'transport_created', connected: transport.connected === true, lastError: transport.lastError || null });
      poll = setInterval(() => {
        writeDiag({ connected: transport.connected === true, lastError: transport.lastError || null });
      }, 1000);
      bridge = new GuestBridge({
        dir,
        config,
        state: loadState(dir),
        adapter,
        transport,
        logger: ctx.logger,
        heartbeatCheckMs: 15_000,
      });
      const originalHandle = bridge.handleMessage.bind(bridge);
      bridge.handleMessage = (msg) => {
        let events = [];
        try {
          events = originalHandle(msg);
        } catch (error) {
          writeDiag({ lastMessageAt: new Date().toISOString(), lastMessage: { error: String(error?.message || error).slice(0, 120) } });
          throw error;
        }
        const content = String(msg?.content || '');
        const gs = bridge.state?.guests?.[guestId] || {};
        const rawKeys = msg?.raw && typeof msg.raw === 'object' ? Object.keys(msg.raw).slice(0, 40) : [];
        // Local-only diagnostics to learn which member ids QQ exposes in inbound group events:
        // inline <@!id> markers in text and any id-ish fields inside msg_elements.
        const contentMentionIds = Array.from(content.matchAll(/<@!?([A-Za-z0-9_-]{8,64})>/g)).slice(0, 10).map((m) => m[1]);
        const rawElements = Array.isArray(msg?.raw?.msg_elements) ? msg.raw.msg_elements : (Array.isArray(msg?.msgElements) ? msg.msgElements : []);
        const elementSummary = rawElements.slice(0, 10).map((el) => ({
          type: el?.type ?? el?.msg_type ?? null,
          keys: el && typeof el === 'object' ? Object.keys(el).slice(0, 12) : [],
          idKeys: el && typeof el === 'object' ? Object.keys(el).filter((k) => /(^|_)(id|openid|uin)$/i.test(k)).slice(0, 8) : [],
          markerIds: el && typeof el === 'object'
            ? [...new Set(Object.values(el).filter((v) => typeof v === 'string').flatMap((v) => Array.from(v.matchAll(/<@!?([A-Za-z0-9_-]{8,64})>/g)).map((m) => m[1])))].slice(0, 5)
            : [],
        }));
        const mentionSummary = Array.isArray(msg?.mentions)
          ? msg.mentions.slice(0, 10).map((m) => ({
            isYou: m?.is_you === true,
            keys: m && typeof m === 'object' ? Object.keys(m).slice(0, 12) : [],
            hasId: Boolean(m?.member_openid || m?.id || m?.user_openid || m?.openid),
            idValue: String(m?.member_openid || m?.id || m?.user_openid || m?.openid || '').slice(0, 64) || undefined,
            name: String(m?.username || m?.nickname || m?.name || '').slice(0, 30),
          }))
          : [];
        writeDiag({
          phase: 'running',
          connected: transport.connected === true,
          lastError: transport.lastError || null,
          lastMessageAt: new Date().toISOString(),
          lastMessage: {
            kind: msg?.kind || null,
            rawEventType: msg?.rawEventType || null,
            hasMessageId: Boolean(msg?.messageId),
            hasMentions: Array.isArray(msg?.mentions),
            selfMention: Array.isArray(msg?.mentions) && msg.mentions.some((m) => m?.is_you === true),
            addressedFlag: msg?.__dshPetQqAddressedToBot === true,
            senderIsBot: msg?.senderIsBot === true,
            hasSenderId: Boolean(msg?.senderId),
            senderId: String(msg?.senderId || '').slice(0, 64) || undefined,
            senderName: String(msg?.senderName || msg?.author?.username || '').slice(0, 40) || undefined,
            contentLen: content.length,
            rawKeys,
            mentions: mentionSummary,
            contentMentionIds,
            elements: elementSummary,
            messageScene: msg?.raw?.message_scene ?? msg?.messageScene ?? null,
            msgElementsCount: Array.isArray(msg?.raw?.msg_elements) ? msg.raw.msg_elements.length : (Array.isArray(msg?.msgElements) ? msg.msgElements.length : 0),
            ...(/claim/i.test(content) ? { textPreview: content.replace(/\s+/g, ' ').slice(0, 80) } : {}),
          },
          lastEvents: (events || []).map((e) => ({ guestId: e.guestId, kind: e.kind, reason: e.reason, ...(e.contextCaptured ? { contextCaptured: true } : {}) })),
          stats: gs.stats || null,
          claimPending: Boolean(gs.claim),
          hasCandidate: Boolean(gs.claimCandidate),
          binding: Boolean(gs.binding),
          recentCount: Array.isArray(gs.recent) ? gs.recent.length : 0,
          knownMentionNames: Object.keys(gs.knownMentions || {}),
          heartbeat: gs.heartbeat || null,
        });
        return events;
      };
      await bridge.start();
      writeDiag({ phase: 'started', connected: transport.connected === true, lastError: transport.lastError || null });
      ctx.logger?.info?.(`[guest-bots] ${guestId} QQ bridge started`);
    } catch (error) {
      stopPoll();
      writeDiag({ phase: 'start_failed', error: String(error?.message || error).replace(/\s+/g, ' ').slice(0, 200) });
      ctx.logger?.warn?.(`[guest-bots] ${guestId} start failed: ${String(error?.message || error).replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  })();

  ctx.effect(() => () => {
    stopped = true;
    stopPoll();
    void bridge?.stop();
  });
  return { guestId, get bridge() { return bridge; } };
}
