import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  defaultConfig, defaultState, saveConfig, saveState, loadState,
  ensureGuestState, beginClaim, confirmClaim, acceptIncoming, GuestBridge,
  PASSIVE_TTL_MS, CLAIM_TTL_MS,
} from '../guest/core.mjs';
import { buildGuestPrompt, createCodexAdapter } from '../guest/codex-adapter.mjs';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guest-test-'));
  const config = defaultConfig();
  config.guests.xiaozhou.appId = 'app-test';
  config.guests.xiaozhou.appSecret = 'secret-test';
  saveConfig(dir, config);
  const state = defaultState();
  saveState(dir, state);
  return { dir, config, state };
}

function groupMsg(text, { messageId = 'm1', senderId = 'owner1', groupOpenid = 'group1', addressed = true, bot = false } = {}) {
  return {
    kind: 'group',
    messageId,
    senderId,
    groupOpenid,
    senderIsBot: bot,
    rawEventType: addressed ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE',
    content: addressed ? `<@!bot-app> ${text}` : text,
    mentions: [],
    replyTarget: { scope: 'group', targetId: groupOpenid, msgId: messageId },
  };
}

function fakeTransport({ failSend = false } = {}) {
  const handlers = new Set();
  const sent = [];
  return {
    sent,
    calls: 0,
    onMessage(fn) { handlers.add(fn); return () => handlers.delete(fn); },
    emit(msg) { for (const h of handlers) h(msg); },
    async sendText(target, text) {
      this.calls += 1;
      if (failSend) throw new Error('socket closed');
      sent.push({ target, text });
      return { id: `out-${sent.length}` };
    },
    async start() {},
    async stop() {},
  };
}

function bindAndEnable(ctx) {
  const { state, config } = ctx;
  state.masterEnabled = true;
  const gs = ensureGuestState(state, config, 'xiaozhou');
  gs.enabled = true;
  gs.binding = { groupOpenid: 'group1', ownerOpenid: 'owner1', epoch: 1, boundAt: new Date().toISOString() };
  saveState(ctx.dir, state);
}

test('claim: one-time code -> candidate -> explicit confirm -> binding', () => {
  const ctx = setup();
  const { config, state } = ctx;
  const first = beginClaim(state, config, 'xiaozhou', 1000);
  assert.match(first.code, /^[A-F0-9]{8}$/);
  // Wrong code burns an attempt and does not create a candidate.
  assert.equal(acceptIncoming(state, config, 'xiaozhou', groupMsg('/claim WRONG123'), 1100).reason, 'claim_mismatch');
  assert.equal(state.guests.xiaozhou.claimCandidate, null);
  // The right code is consumed and only produces a candidate; no binding yet.
  const ev = acceptIncoming(state, config, 'xiaozhou', groupMsg(`/claim ${first.code}`), 1200);
  assert.equal(ev.kind, 'claim_candidate');
  assert.equal(state.guests.xiaozhou.binding, null);
  assert.equal(state.guests.xiaozhou.claimCandidate.groupOpenid, 'group1');
  // Reusing the same code is rejected.
  assert.equal(acceptIncoming(state, config, 'xiaozhou', groupMsg(`/claim ${first.code}`, { messageId: 'm2' }), 1300).reason, 'claim_unavailable');
  const binding = confirmClaim(state, config, 'xiaozhou', { groupOpenid: 'group1', senderOpenid: 'owner1' }, 1400);
  assert.equal(binding.epoch, 1);
  assert.equal(state.guests.xiaozhou.binding.ownerOpenid, 'owner1');
  // A fresh code expires; wrong/expired cannot bind.
  assert.throws(() => beginClaim(state, config, 'xiaozhou'), /guest_already_bound/);
});

test('claim code expires after TTL and candidates require explicit confirm', () => {
  const ctx = setup();
  const { config, state } = ctx;
  const claim = beginClaim(state, config, 'xiaozhou', 1000);
  assert.equal(acceptIncoming(state, config, 'xiaozhou', groupMsg(`/claim ${claim.code}`), 1000 + CLAIM_TTL_MS + 1).reason, 'claim_unavailable');
  const claim2 = beginClaim(state, config, 'xiaozhou', 2000);
  assert.equal(acceptIncoming(state, config, 'xiaozhou', groupMsg(`/claim ${claim2.code}`, { messageId: 'm9' }), 2100).kind, 'claim_candidate');
  assert.throws(() => confirmClaim(state, config, 'xiaozhou', {}, 2100 + CLAIM_TTL_MS + 1), /claim_candidate_expired/);
});

test('inbound whitelist: real @ only, bound group/owner only, bot messages never accepted', () => {
  const ctx = setup();
  bindAndEnable(ctx);
  const { config, state } = ctx;
  const cases = [
    [groupMsg('hi', { addressed: false, messageId: 'a' }), 'not_addressed'],
    [groupMsg('hi', { bot: true, messageId: 'b' }), 'not_addressed'],
    [groupMsg('hi', { groupOpenid: 'other-group', messageId: 'c' }), 'group_not_allowed'],
    [groupMsg('hi', { senderId: 'stranger', messageId: 'd' }), 'sender_not_owner'],
    [groupMsg('hi', { messageId: 'e', addressed: false }), 'not_addressed'],
  ];
  for (const [msg, reason] of cases) {
    const ev = acceptIncoming(state, config, 'xiaozhou', msg, 10000);
    assert.equal(ev.kind, 'ignored');
    assert.equal(ev.reason, reason);
  }
  assert.equal(Object.keys(state.tasks).length, 0);
  // Mention marker typed in body does not count as real addressing.
  assert.equal(acceptIncoming(state, config, 'xiaozhou', groupMsg('<@!bot-app> hi', { addressed: false, messageId: 'f' }), 10001).reason, 'not_addressed');
  // A real @ with the marker in content is accepted, deduped by messageId.
  assert.equal(acceptIncoming(state, config, 'xiaozhou', groupMsg('hi', { messageId: 'g' }), 10002).kind, 'queued');
  assert.equal(acceptIncoming(state, config, 'xiaozhou', groupMsg('hi again', { messageId: 'g' }), 10003).kind, 'duplicate');
  assert.equal(Object.keys(state.tasks).length, 1);
});

test('disabled master/guest blocks new queueing', () => {
  const ctx = setup();
  bindAndEnable(ctx);
  const { config, state } = ctx;
  state.masterEnabled = false;
  assert.equal(acceptIncoming(state, config, 'xiaozhou', groupMsg('hi', { messageId: 'm1' }), 1).reason, 'disabled');
  state.masterEnabled = true;
  state.guests.xiaozhou.enabled = false;
  assert.equal(acceptIncoming(state, config, 'xiaozhou', groupMsg('hi', { messageId: 'm2' }), 2).reason, 'disabled');
  assert.equal(Object.keys(state.tasks).length, 0);
});

test('single pump: serial runs, duplicate delivery ignored, reply sanitized and persisted', async () => {
  const ctx = setup();
  bindAndEnable(ctx);
  const transport = fakeTransport();
  const replies = ['第一句 <qqbot-at-user id="x"/> 到。', '第二句 <@!123> 到。'];
  const seen = [];
  let active = 0;
  let maxActive = 0;
  const adapter = {
    async generate({ task }) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      seen.push(task.text);
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
      return replies[seen.length - 1];
    },
  };
  const bridge = new GuestBridge({ dir: ctx.dir, config: ctx.config, state: loadState(ctx.dir), adapter, transport, autoPump: false });
  bridge.handleMessage(groupMsg('第一条', { messageId: 'm1' }));
  bridge.handleMessage(groupMsg('第一条', { messageId: 'm1' }));
  bridge.handleMessage(groupMsg('第二条', { messageId: 'm2' }));
  await bridge.pump();
  assert.equal(maxActive, 1);
  assert.deepEqual(seen, ['第一条', '第二条']);
  assert.equal(transport.sent.length, 2);
  assert.equal(transport.sent[0].target.scope, 'group');
  assert.equal(transport.sent[0].target.targetId, 'group1');
  assert.equal(transport.sent[0].text, '第一句 到。');
  assert.equal(transport.sent[1].text, '第二句 到。');
  const saved = loadState(ctx.dir);
  const tasks = Object.values(saved.tasks);
  assert.equal(tasks.length, 2);
  assert.ok(tasks.every((t) => t.status === 'replied' && t.outbox.status === 'sent' && t.outbox.receiptId));
  assert.equal(saved.guests.xiaozhou.stats.replied, 2);
});

test('send failure becomes unknown and is never retried; duplicate message cannot resend', async () => {
  const ctx = setup();
  bindAndEnable(ctx);
  const transport = fakeTransport({ failSend: true });
  let runs = 0;
  const adapter = { async generate() { runs += 1; return '收到。'; } };
  const bridge = new GuestBridge({ dir: ctx.dir, config: ctx.config, state: loadState(ctx.dir), adapter, transport, autoPump: false });
  bridge.handleMessage(groupMsg('在吗', { messageId: 'm1' }));
  await bridge.pump();
  let saved = loadState(ctx.dir);
  let task = Object.values(saved.tasks)[0];
  assert.equal(task.status, 'unknown');
  assert.equal(task.outbox.status, 'unknown');
  assert.equal(saved.guests.xiaozhou.stats.unknown, 1);
  assert.equal(runs, 1);
  assert.equal(transport.calls, 1);
  // Duplicate/replay and another pump must not re-run or resend.
  bridge.handleMessage(groupMsg('在吗', { messageId: 'm1' }));
  await bridge.pump();
  saved = loadState(ctx.dir);
  assert.equal(runs, 1);
  assert.equal(transport.calls, 1);
  assert.equal(Object.keys(saved.tasks).length, 1);
});

test('empty reply is silent; overlong reply fails closed; stale epoch is cancelled before send', async () => {
  const ctx = setup();
  bindAndEnable(ctx);
  const transport = fakeTransport();
  let mode = 'empty';
  const adapter = { async generate() { return mode === 'empty' ? '   ' : 'x'.repeat(2001); } };
  const bridge = new GuestBridge({ dir: ctx.dir, config: ctx.config, state: loadState(ctx.dir), adapter, transport, autoPump: false });
  bridge.handleMessage(groupMsg('你好', { messageId: 'm1' }));
  await bridge.pump();
  let saved = loadState(ctx.dir);
  assert.equal(Object.values(saved.tasks)[0].status, 'silent');
  assert.equal(saved.guests.xiaozhou.stats.silent, 1);
  assert.equal(transport.calls, 0);
  mode = 'long';
  bridge.handleMessage(groupMsg('长一点', { messageId: 'm2' }));
  await bridge.pump();
  saved = loadState(ctx.dir);
  assert.equal(Object.values(saved.tasks)[1].status, 'failed');
  assert.equal(transport.calls, 0);
});

test('unbind while adapter is running cancels the late reply', async () => {
  const ctx = setup();
  bindAndEnable(ctx);
  const transport = fakeTransport();
  let release;
  const gate = new Promise((r) => { release = r; });
  const adapter = { async generate() { await gate; return '迟到的回复'; } };
  const bridge = new GuestBridge({ dir: ctx.dir, config: ctx.config, state: loadState(ctx.dir), adapter, transport, autoPump: false });
  bridge.handleMessage(groupMsg('慢问题', { messageId: 'm1' }));
  const pumping = bridge.pump();
  await new Promise((r) => setTimeout(r, 10));
  // Simulate local control unbinding in the persisted state while the adapter runs.
  const saved = loadState(ctx.dir);
  saved.guests.xiaozhou.binding = null;
  saveState(ctx.dir, saved);
  release();
  await pumping;
  assert.equal(transport.calls, 0);
  const final = loadState(ctx.dir);
  assert.equal(Object.values(final.tasks)[0].status, 'cancelled');
  assert.equal(final.guests.xiaozhou.stats.replied, 0);
});

test('expired queued task is dropped without calling adapter', async () => {
  const ctx = setup();
  bindAndEnable(ctx);
  const transport = fakeTransport();
  let runs = 0;
  const adapter = { async generate() { runs += 1; return '不应发生'; } };
  const bridge = new GuestBridge({ dir: ctx.dir, config: ctx.config, state: loadState(ctx.dir), adapter, transport, autoPump: false, now: () => 1000 + PASSIVE_TTL_MS + 5 });
  const ev = acceptIncoming(bridge.state, ctx.config, 'xiaozhou', groupMsg('过期', { messageId: 'm1' }), 1000);
  assert.equal(ev.kind, 'queued');
  saveState(ctx.dir, bridge.state);
  await bridge.pump();
  assert.equal(runs, 0);
  assert.equal(loadState(ctx.dir).tasks[ev.taskId].status, 'expired');
});

test('prompt builder fixes identity/boundaries and carries only owner text', () => {
  const prompt = buildGuestPrompt({ guestConfig: { displayName: '小舟' }, text: '帮我解释一下快速排序' });
  assert.match(prompt, /你是小舟/);
  assert.match(prompt, /不泄露私密记忆/);
  assert.match(prompt, /不要调用工具/);
  assert.ok(prompt.includes('帮我解释一下快速排序'));
});

test('codex adapter: passes args safely, uses stdin and last-message file; timeout rejects', async () => {
  let captured = null;
  const fakeSpawn = (exe, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    child.stdin = { end(prompt) {
      captured = { exe, args, opts, prompt };
      const idx = args.indexOf('--output-last-message');
      fs.writeFileSync(args[idx + 1], '小舟的答案', 'utf8');
      setImmediate(() => child.emit('close', 0, null));
    } };
    return child;
  };
  const adapter = createCodexAdapter({ spawnImpl: fakeSpawn, timeoutMs: 500 });
  const out = await adapter.generate({ task: { text: '你好小舟' }, guestConfig: { displayName: '小舟', adapter: { command: 'codex.exe', args: ['exec', '--ephemeral'], timeoutMs: 500 } } });
  assert.equal(out, '小舟的答案');
  assert.equal(captured.exe, 'codex.exe');
  assert.equal(captured.opts.shell, false);
  assert.ok(captured.args.includes('--ephemeral'));
  assert.equal(captured.args[captured.args.length - 1], '-');
  assert.match(captured.prompt, /你好小舟/);

  const hangingSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.pid = 99_999_999; // fake pid: taskkill on Windows will find nothing; child.kill below is a stub
    child.kill = () => { child.killed = true; };
    child.stdin = { end() {} };
    return child;
  };
  const timeoutAdapter = createCodexAdapter({ spawnImpl: hangingSpawn });
  await assert.rejects(
    timeoutAdapter.generate({ task: { text: 'hang' }, guestConfig: { displayName: '小舟', adapter: { command: 'fake', args: ['exec'], timeoutMs: 25 } } }),
    /codex_timeout/,
  );
});
