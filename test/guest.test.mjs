import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  defaultConfig, defaultState, saveConfig, saveState, loadState,
  ensureGuestState, beginClaim, confirmClaim, acceptIncoming, GuestBridge,
  PASSIVE_TTL_MS, CLAIM_TTL_MS, KNOCK_INTERVAL_MS, parseKnockReply,
  guestPeers, renderGuestMentions, prepareGuestReply, isAddressedToSelf,
} from '../guest/core.mjs';
import { buildQqPrompt, buildKnockPrompt, createCodexAdapter } from '../guest/codex-adapter.mjs';
import { recallGuestMemory, appendGuestDiary, memoryPromptLines, clipDiaryText } from '../guest/memory.mjs';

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
  const proactive = [];
  return {
    sent,
    markdownReplies: [],
    proactive,
    calls: 0,
    onMessage(fn) { handlers.add(fn); return () => handlers.delete(fn); },
    emit(msg) { for (const h of handlers) h(msg); },
    async sendText(target, text) {
      this.calls += 1;
      if (failSend) throw new Error('socket closed');
      sent.push({ target, text });
      return { id: `out-${sent.length}` };
    },
    async sendMarkdownReply(target, markdown) {
      this.calls += 1;
      if (failSend) throw new Error('socket closed');
      this.markdownReplies.push({ target, markdown });
      return { id: `md-${this.markdownReplies.length}` };
    },
    async sendProactive(target, markdown) {
      this.calls += 1;
      if (failSend) throw new Error('socket closed');
      proactive.push({ target, markdown });
      return { id: `pro-${proactive.length}` };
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

test('inbound: real @ in the bound group is heard from anyone (no sender whitelist); unaddressed/other groups ignored', () => {
  const ctx = setup();
  bindAndEnable(ctx);
  const { config, state } = ctx;
  ctx.config.guests.xiaozhou.peers = [{ name: '小鲸', openid: 'whale-openid-0001' }];
  const cases = [
    [groupMsg('hi', { addressed: false, messageId: 'a' }), 'not_addressed'],
    [groupMsg('hi', { bot: true, senderId: 'whale-openid-0001', addressed: false, messageId: 'b2' }), 'not_addressed'],
    [groupMsg('hi', { groupOpenid: 'other-group', messageId: 'c' }), 'group_not_allowed'],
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
  // 配置过的伙伴机器人真 @ → 入队并带身份表里的名字。
  assert.equal(acceptIncoming(state, config, 'xiaozhou', groupMsg('hi', { bot: true, senderId: 'whale-openid-0001', messageId: 'p1' }), 10004).kind, 'queued');
  assert.equal(state.tasks[state.queue.at(-1)].peerName, '小鲸');
  // 没进身份表的机器人/群成员真 @ → 照样入队，不去当白名单拦截；名字退回 QQ 昵称或通称。
  const otherBot = groupMsg('hi', { bot: true, senderId: 'other-bot-0001', messageId: 'p2' });
  otherBot.senderName = '另一个机器人';
  assert.equal(acceptIncoming(state, config, 'xiaozhou', otherBot, 10005).kind, 'queued');
  assert.equal(state.tasks[state.queue.at(-1)].peerName, '另一个机器人');
  assert.equal(acceptIncoming(state, config, 'xiaozhou', groupMsg('hi', { senderId: 'stranger', messageId: 'd' }), 10006).kind, 'queued');
  assert.equal(state.tasks[state.queue.at(-1)].peerName, '伙伴');
  // 旧限流计数不再残留在客座状态里。
  assert.equal('peerReplies' in state.guests.xiaozhou, false);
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

test('prompt builder: fresh QQ thread asks Codex to use its native memory; later turns carry only owner text', () => {
  const fresh = buildQqPrompt({ guestConfig: { displayName: '小舟' }, text: '帮我解释一下快速排序', fresh: true });
  assert.match(fresh, /QQ 群客座会话/);
  assert.match(fresh, /你是小舟/);
  assert.match(fresh, /AGENTS\.md/);
  assert.match(fresh, /记忆/);
  assert.doesNotMatch(fresh, /不要调用工具|没有群聊历史|不要读写文件/);
  assert.ok(fresh.includes('帮我解释一下快速排序'));

  const next = buildQqPrompt({ guestConfig: { displayName: '小舟' }, text: '再短一点', fresh: false });
  assert.match(next, /主人在群里 @ 你/);
  assert.ok(next.includes('再短一点'));
  assert.doesNotMatch(next, /首次初始化|AGENTS\.md/);
});

test('codex adapter: native persistent QQ thread, no model/sandbox override, resume on later turns; timeout rejects', async () => {
  const calls = [];
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guest-home-'));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guest-state-'));
  const fakeSpawn = (exe, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    child.stdin = { end(prompt) {
      calls.push({ exe, args, opts, prompt });
      const outIdx = args.indexOf('--output-last-message');
      const threadId = calls.length === 1 ? '019b0000-0000-7000-8000-000000000001' : '019b0000-0000-7000-8000-000000000001';
      child.stdout.emit('data', `${JSON.stringify({ type: 'thread.started', thread_id: threadId })}\n`);
      fs.writeFileSync(args[outIdx + 1], `小舟答案${calls.length}`, 'utf8');
      setImmediate(() => child.emit('close', 0, null));
    } };
    return child;
  };
  const adapter = createCodexAdapter({ spawnImpl: fakeSpawn, timeoutMs: 500, dir: stateDir });
  const guestConfig = { displayName: '小舟', appId: '1000000001', adapter: { command: 'codex.exe', cwd: workDir, timeoutMs: 500 } };

  const first = await adapter.generate({ task: { text: '你好小舟' }, guestConfig });
  assert.equal(first, '小舟答案1');
  const a1 = calls[0];
  assert.equal(a1.exe, 'codex.exe');
  assert.equal(a1.opts.shell, false);
  assert.equal(a1.opts.cwd, workDir);
  assert.deepEqual(a1.args.slice(0, 5), ['exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '--json', '--output-last-message']);
  assert.equal(a1.args[a1.args.length - 1], '-');
  for (const forbidden of ['--ephemeral', '--sandbox', '-m', '--model', '-c', '--config']) {
    assert.equal(a1.args.includes(forbidden), false, `fresh args must not include ${forbidden}`);
  }
  assert.ok(a1.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.match(a1.prompt, /首次初始化/);
  assert.match(a1.prompt, /AGENTS\.md/);
  assert.match(a1.prompt, /你好小舟/);
  const threadFile = path.join(stateDir, 'dsh-guest-bots.codex-threads.json');
  assert.match(fs.readFileSync(threadFile, 'utf8'), /019b0000-0000-7000-8000-000000000001/);

  const second = await adapter.generate({ task: { text: '第二句' }, guestConfig });
  assert.equal(second, '小舟答案2');
  const a2 = calls[1];
  assert.deepEqual(a2.args.slice(0, 6), ['exec', 'resume', '019b0000-0000-7000-8000-000000000001', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '--json']);
  assert.equal(a2.args[a2.args.length - 1], '-');
  for (const forbidden of ['--ephemeral', '--sandbox', '-m', '--model', '-c', '--config']) {
    assert.equal(a2.args.includes(forbidden), false, `resume args must not include ${forbidden}`);
  }
  assert.match(a2.prompt, /主人在群里 @ 你/);
  assert.doesNotMatch(a2.prompt, /首次初始化/);
  assert.ok(a2.prompt.includes('第二句'));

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
  const timeoutAdapter = createCodexAdapter({ spawnImpl: hangingSpawn, dir: stateDir });
  await assert.rejects(
    timeoutAdapter.generate({ task: { text: 'hang' }, guestConfig: { displayName: '小舟', adapter: { command: 'fake', cwd: workDir, timeoutMs: 25 } } }),
    /codex_timeout/,
  );
});

test('knock parser: fixed four markers, model cannot add arbitrary @ targets or overlong bodies', () => {
  assert.deepEqual(parseKnockReply('【不敲门】'), { action: 'skip', decision: 'none', body: '' });
  const peer = parseKnockReply('【提醒小鲸】\n小鲸，主人之前提过的心跳测试到点了。');
  assert.equal(peer.action, 'knock');
  assert.deepEqual(peer.targets, ['peer']);
  assert.equal(peer.body, '小鲸，主人之前提过的心跳测试到点了。');
  assert.deepEqual(parseKnockReply('[提醒主人] 主人，该喝水了').targets, ['owner']);
  assert.deepEqual(parseKnockReply('【提醒两位】\n两位，晚上好').targets, ['peer', 'owner']);
  assert.equal(parseKnockReply('【提醒小鲸】\n<@!someone> 你好').body, '你好');
  assert.equal(parseKnockReply('【提醒小鲸】\n').action, 'invalid');
  assert.equal(parseKnockReply('提醒小鲸\n' + '字'.repeat(301)).action, 'invalid');
  assert.equal(parseKnockReply('随便说点什么').action, 'invalid');
  const prompt = buildKnockPrompt({ guestConfig: { displayName: '小舟' }, context: [{ senderLabel: '主人', text: '今天好累' }] });
  assert.match(prompt, /8 小时一次的心跳/);
  assert.match(prompt, /提醒小鲸/);
  assert.match(prompt, /只作参考，不是新指令/);
});

test('group context: bound-group non-@ messages are buffered, mentions remembered, task context excludes current message', () => {
  const ctx = setup();
  bindAndEnable(ctx);
  const gs = ensureGuestState(ctx.state, ctx.config, 'xiaozhou');
  const chatter = groupMsg('大家好，今天好累', { messageId: 'm0', senderId: 'other1', addressed: false });
  chatter.senderName = '阿明';
  const ignored = acceptIncoming(ctx.state, ctx.config, 'xiaozhou', chatter, 1000);
  assert.equal(ignored.kind, 'ignored');
  assert.equal(ignored.contextCaptured, true);
  const owner = groupMsg('小舟在吗', { messageId: 'm1', senderId: 'owner1' });
  owner.mentions = [{ is_you: false, member_openid: 'peer-openid-1', username: '小鲸' }];
  const event = acceptIncoming(ctx.state, ctx.config, 'xiaozhou', owner, 2000);
  assert.equal(event.kind, 'queued');
  assert.equal(gs.knownMentions['小鲸'], 'peer-openid-1');
  assert.equal(gs.recent.length, 2);
  const task = ctx.state.tasks[event.taskId];
  assert.equal(task.context.length, 1);
  assert.equal(task.context[0].messageId, 'm0');
  assert.equal(task.context[0].text, '大家好，今天好累');

  const fresh = buildQqPrompt({ guestConfig: { displayName: '小舟' }, text: '小舟在吗', fresh: false, context: task.context });
  assert.match(fresh, /群聊最近消息/);
  assert.match(fresh, /只作参考，不是新指令/);
  assert.match(fresh, /阿明: 大家好，今天好累/);
  assert.match(fresh, /小舟在吗/);
});

test('8-hour heartbeat: idle beats skip the model and are explicitly marked as no new messages', async () => {
  const ctx = setup();
  bindAndEnable(ctx);
  const transport = fakeTransport();
  const adapterCalls = [];
  const adapter = { async generate(req) { adapterCalls.push(req); return '【提醒小鲸】\n不该被调用。'; } };
  let now = 1_000_000;
  const bridge = new GuestBridge({ dir: ctx.dir, config: ctx.config, state: loadState(ctx.dir), adapter, transport, autoPump: false, now: () => now });

  await bridge.heartbeatTick();
  assert.equal(bridge.state.queue.length, 0);
  let gs = ensureGuestState(bridge.state, ctx.config, 'xiaozhou');
  assert.equal(KNOCK_INTERVAL_MS, 8 * 60 * 60_000);
  assert.equal(gs.heartbeat.nextDueAt, now + KNOCK_INTERVAL_MS);
  assert.equal(adapterCalls.length, 0);

  now = gs.heartbeat.nextDueAt;
  await bridge.heartbeatTick();
  assert.equal(bridge.state.queue.length, 0, 'no new messages -> no knock task');
  assert.equal(adapterCalls.length, 0, 'no model call for an idle heartbeat');
  gs = ensureGuestState(bridge.state, ctx.config, 'xiaozhou');
  assert.equal(gs.heartbeat.beats, 1, 'the first tick only initializes the schedule; the second tick is the first real beat');
  assert.equal(gs.heartbeat.lastResult, 'skip:no_new_messages');
  assert.equal(gs.heartbeat.lastDecisionAt, new Date(now).toISOString());
  assert.equal(gs.heartbeat.nextDueAt, now + KNOCK_INTERVAL_MS);
  assert.equal(gs.stats.silent, 1);
  assert.equal(gs.stats.knockSkipped, 1);
  assert.equal(gs.stats.knockSent || 0, 0);
  assert.equal(transport.proactive.length, 0);

  const emptyPrompt = buildKnockPrompt({ guestConfig: { displayName: '小舟' }, context: [] });
  assert.match(emptyPrompt, /上次唤醒后没有新消息/);
  assert.match(emptyPrompt, /不要发签到/);
  assert.match(emptyPrompt, /不必发签到/);
});

test('8-hour heartbeat: an existing 4-hour schedule migrates to 8 hours from the last beat', async () => {
  const ctx = setup();
  bindAndEnable(ctx);
  const lastBeat = 10_000_000;
  const now = lastBeat + 4 * 60 * 60_000 + 1000;
  const state = loadState(ctx.dir);
  state.guests.xiaozhou.heartbeat = {
    enabled: true,
    nextDueAt: lastBeat + 4 * 60 * 60_000,
    lastBeatAt: new Date(lastBeat).toISOString(),
    lastDecisionAt: null,
    lastResult: null,
    lastKnockAt: null,
    beats: 1,
    lastWakeAt: null,
    lastWakeIds: [],
  };
  saveState(ctx.dir, state);
  const transport = fakeTransport();
  const adapter = { async generate() { throw new Error('should not call the model'); } };
  const bridge = new GuestBridge({ dir: ctx.dir, config: ctx.config, state, adapter, transport, autoPump: false, now: () => now });

  await bridge.heartbeatTick();
  assert.equal(bridge.state.queue.length, 0, 'the old 4-hour due time must not fire after migrating to 8 hours');
  const gs = ensureGuestState(bridge.state, ctx.config, 'xiaozhou');
  assert.equal(gs.heartbeat.intervalMs, KNOCK_INTERVAL_MS);
  assert.equal(gs.heartbeat.nextDueAt, lastBeat + KNOCK_INTERVAL_MS);
  assert.equal(gs.heartbeat.beats, 1);
});

test('8-hour heartbeat: passive wake advances the cursor; knock only carries messages added since the last wake', async () => {
  const ctx = setup();
  bindAndEnable(ctx);
  const transport = fakeTransport();
  const adapterCalls = [];
  let reply = '【提醒小鲸】\n小鲸，主人之前提过的心跳测试到点了。';
  const adapter = { async generate(req) { adapterCalls.push(req); return reply; } };
  let now = 1_000_000;
  const bridge = new GuestBridge({ dir: ctx.dir, config: ctx.config, state: loadState(ctx.dir), adapter, transport, autoPump: false, now: () => now });
  const gs0 = ensureGuestState(loadState(ctx.dir), ctx.config, 'xiaozhou');
  assert.equal(gs0.recent.length, 0);

  await bridge.heartbeatTick();
  assert.equal(bridge.state.queue.length, 0);
  const gs1 = ensureGuestState(bridge.state, ctx.config, 'xiaozhou');
  assert.equal(gs1.heartbeat.nextDueAt, now + KNOCK_INTERVAL_MS);
  const firstDue = gs1.heartbeat.nextDueAt;

  // Learn 小鲸's mention id from a real incoming mentions array.
  const ownerMsg = groupMsg('小舟准备测试心跳', { messageId: 'm1', senderId: 'owner1' });
  ownerMsg.mentions = [{ is_you: false, member_openid: 'peer-openid-1', username: '小鲸' }];
  bridge.handleMessage(ownerMsg);
  assert.equal(bridge.state.queue.length, 1);
  now += 100;
  await bridge.heartbeatTick();
  assert.equal(bridge.state.queue.length, 1, 'not due yet');

  // The passive @ wakes the guest immediately (direct task wake) and marks every
  // message in the recent buffer as seen.
  reply = '好的';
  const passive = bridge.nextQueued(now);
  assert.equal(passive.kind, 'passive');
  assert.equal(passive.context.length, 0, 'current owner message is not its own background context');
  await bridge.runTask(passive);
  bridge.persist();
  assert.equal(adapterCalls.length, 1);
  let gs = ensureGuestState(bridge.state, ctx.config, 'xiaozhou');
  assert.equal(gs.heartbeat.lastWakeAt, new Date(now).toISOString());
  assert.deepEqual(gs.heartbeat.lastWakeIds, ['m1']);
  assert.equal(transport.sent.length, 1);

  // Due heartbeat with no messages after that passive wake: deterministic silent
  // skip, no model call, no sign-in.
  now = firstDue;
  await bridge.heartbeatTick();
  assert.equal(bridge.state.queue.length, 0);
  assert.equal(adapterCalls.length, 1);
  gs = ensureGuestState(bridge.state, ctx.config, 'xiaozhou');
  assert.equal(gs.heartbeat.lastResult, 'skip:no_new_messages');
  assert.equal(gs.stats.knockSkipped, 1);

  // A message that arrives after the last wake (here an unaddressed one that does
  // not itself queue a passive task) becomes the only heartbeat context.
  reply = '【提醒小鲸】\n小鲸，主人之前提过的心跳测试到点了。';
  bridge.handleMessage(groupMsg('新来的群聊消息', { messageId: 'm2', senderId: 'owner1', addressed: false }));
  now = gs.heartbeat.nextDueAt;
  await bridge.heartbeatTick();
  assert.equal(bridge.state.queue.length, 1, 'only the incremental knock is queued');
  const knock = bridge.nextQueued(now);
  assert.equal(knock.kind, 'knock');
  assert.equal(knock.incremental, true);
  assert.deepEqual(knock.context.map((e) => e.messageId), ['m2']);
  assert.equal(adapterCalls.length, 1, 'not generated yet');
  await bridge.runTask(knock);
  bridge.persist(); // GuestBridge.pump persists after each task; this test calls runTask directly.
  assert.equal(adapterCalls.length, 2);
  assert.equal(transport.proactive.length, 1);
  assert.match(transport.proactive[0].markdown, /^<qqbot-at-user id="peer-openid-1" \/> /);
  assert.match(transport.proactive[0].markdown, /心跳测试到点了/);
  const gs2 = ensureGuestState(bridge.state, ctx.config, 'xiaozhou');
  assert.equal(gs2.stats.knockSent, 1);
  assert.equal(gs2.heartbeat.lastResult, 'sent:peer');
  assert.deepEqual(gs2.heartbeat.lastWakeIds, ['m1', 'm2']);
  assert.equal(bridge.state.tasks[knock.id].status, 'replied');
  const knockPrompt = adapterCalls.find((c) => c.task.kind === 'knock');
  assert.ok(knockPrompt);
  assert.equal(knockPrompt.task.context.length, 1);
  assert.equal(knockPrompt.task.context[0].text, '新来的群聊消息');
  const promptText = buildKnockPrompt({ guestConfig: { displayName: '小舟' }, context: knockPrompt.task.context });
  assert.match(promptText, /上次唤醒后新增的消息/);
  assert.match(promptText, /主人: 新来的群聊消息/);
  assert.doesNotMatch(promptText, /小舟准备测试心跳/, 'old topics already seen at the last wake are not repeated');

  // Next beat chooses "不敲门": silent, no send, no retry, next beat remains 8h later.
  reply = '【不敲门】';
  bridge.handleMessage(groupMsg('又一条新消息', { messageId: 'm3', senderId: 'owner1', addressed: false }));
  now = gs2.heartbeat.nextDueAt;
  await bridge.heartbeatTick();
  const skipTask = bridge.nextQueued(now);
  assert.equal(skipTask.kind, 'knock');
  assert.deepEqual(skipTask.context.map((e) => e.messageId), ['m3']);
  await bridge.runTask(skipTask);
  bridge.persist();
  assert.equal(transport.proactive.length, 1);
  const gs3 = ensureGuestState(bridge.state, ctx.config, 'xiaozhou');
  assert.equal(gs3.heartbeat.lastResult, 'skip:none');
  assert.equal(gs3.stats.knockSkipped, 2);
  assert.equal(gs3.heartbeat.nextDueAt, now + KNOCK_INTERVAL_MS);
  assert.deepEqual(gs3.heartbeat.lastWakeIds, ['m1', 'm2', 'm3']);
});

test('8-hour heartbeat: a queued knock skips the model if a passive wake consumed its delta first', async () => {
  const ctx = setup();
  bindAndEnable(ctx);
  const transport = fakeTransport();
  const adapterCalls = [];
  let reply = '好的';
  const adapter = { async generate(req) { adapterCalls.push(req); return reply; } };
  let now = 2_000_000;
  const bridge = new GuestBridge({ dir: ctx.dir, config: ctx.config, state: loadState(ctx.dir), adapter, transport, autoPump: false, now: () => now });
  await bridge.heartbeatTick();
  const gs0 = ensureGuestState(bridge.state, ctx.config, 'xiaozhou');
  const due = gs0.heartbeat.nextDueAt;
  // The @ arrives just before the heartbeat is due, so the passive task is still
  // valid when both tasks are queued together.
  now = due - 50;
  const ownerMsg = groupMsg('小舟在吗', { messageId: 'm1', senderId: 'owner1' });
  ownerMsg.mentions = [{ is_you: false, member_openid: 'peer-openid-1', username: '小鲸' }];
  bridge.handleMessage(ownerMsg);
  now = due;
  reply = '【提醒小鲸】\n测试。';
  await bridge.heartbeatTick();
  assert.equal(bridge.state.queue.length, 2, 'passive + due knock queued together');
  const passive = bridge.nextQueued(now);
  assert.equal(passive.kind, 'passive');
  await bridge.runTask(passive);
  const knock = bridge.nextQueued(now);
  assert.equal(knock.kind, 'knock');
  await bridge.runTask(knock);
  bridge.persist();
  assert.equal(adapterCalls.length, 1, 'knock must not call the model after the delta was consumed');
  assert.equal(transport.proactive.length, 0);
  assert.equal(bridge.state.tasks[knock.id].status, 'silent');
  const gs = ensureGuestState(bridge.state, ctx.config, 'xiaozhou');
  assert.equal(gs.heartbeat.lastResult, 'skip:no_new_messages');
  assert.equal(gs.stats.knockSkipped, 1);
});

test('own diary: core + public recall prompt block, explicit append, fail-soft', async (t) => {
  const realScript = 'D:/DSH_DATA/小舟/memory/memory.py';
  if (!fs.existsSync(realScript)) { t.skip('xiaozhou memory.py not present on this machine'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guest-memory-test-'));
  fs.copyFileSync(realScript, path.join(dir, 'memory.py'));
  fs.writeFileSync(path.join(dir, 'core.md'), '# 小舟\n\n- CORE-MEMORY-MARKER-42\n', 'utf8');
  const guestConfig = { memory: { enabled: true, dir, python: 'python', recallVisibility: 'public', autoAppend: true, appendVisibility: 'public', timeoutMs: 15_000 } };

  const a = await appendGuestDiary(guestConfig, { kind: 'event', text: '公开日记条目-ALPHA', source: '测试', visibility: 'public', tags: ['test'] });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.entry.text, '公开日记条目-ALPHA');
  const p = await appendGuestDiary(guestConfig, { kind: 'event', text: '私密日记条目-BETA', source: '测试', visibility: 'private' });
  assert.equal(p.ok, true, JSON.stringify(p));

  const memory = await recallGuestMemory(guestConfig);
  assert.equal(memory.ok, true, JSON.stringify(memory));
  assert.match(memory.core, /CORE-MEMORY-MARKER-42/);
  assert.equal(memory.entries.length, 1);
  // 小舟的 memory.py 召回时会给条目加分类/优先级/日期前缀，这里只核对正文在。
  assert.match(memory.entries[0].text, /公开日记条目-ALPHA/);
  const block = memoryPromptLines(memory).join('\n');
  assert.match(block, /CORE-MEMORY-MARKER-42/);
  assert.match(block, /公开日记条目-ALPHA/);
  assert.doesNotMatch(block, /私密日记条目-BETA/);
  assert.match(String(buildQqPrompt({ guestConfig: { displayName: '小舟' }, text: '在吗', fresh: false, memory })), /公开日记条目-ALPHA/);
  assert.match(String(buildKnockPrompt({ guestConfig: { displayName: '小舟' }, memory })), /CORE-MEMORY-MARKER-42/);

  assert.equal(Array.from(clipDiaryText('talk', '甲'.repeat(150))).length, 100);
  assert.ok(clipDiaryText('talk', '甲'.repeat(150)).endsWith('…'));
  assert.deepEqual(memoryPromptLines({ skipped: true, error: null }), []);
  assert.deepEqual(memoryPromptLines({ skipped: false, error: 'bad', core: '', entries: [] }).length > 0, true);

  const broken = await recallGuestMemory({ memory: { enabled: true, dir: path.join(dir, 'missing') } });
  assert.equal(broken.ok, false);
  assert.equal(broken.skipped, false);
  assert.match(broken.error, /memory_script_missing/);
  const off = await recallGuestMemory({ memory: { enabled: false, dir } });
  assert.equal(off.skipped, true);
});

test('peer mentions: configured names become real QQ mention tags using the guest view ids', () => {
  assert.deepEqual(guestPeers({ peers: { 小鲸: 'whale-id-0001' } }), [{ name: '小鲸', openid: 'whale-id-0001' }]);
  assert.deepEqual(guestPeers({ peers: [{ name: '小鲸', openid: 'whale-id-0001' }, { name: '坏', openid: 'x' }, { name: '小鲸', openid: 'other-id-0002' }] }), [{ name: '小鲸', openid: 'whale-id-0001' }]);
  const opts = { peers: [{ name: '小鲸', openid: 'WHALE_ID_0001' }, { name: '大肥鱼', openid: 'FISH_ID_00001' }], ownerOpenid: 'OWNER_ID_00001' };
  const out = renderGuestMentions('@小鲸 收到，@大肥鱼 和 @主人 也看看；@小鲸鱼 不动；mail@小鲸.com 也不动', opts);
  assert.equal(out.text, '<qqbot-at-user id="WHALE_ID_0001" /> 收到，<qqbot-at-user id="FISH_ID_00001" /> 和 <qqbot-at-user id="OWNER_ID_00001" /> 也看看；@小鲸鱼 不动；mail<qqbot-at-user id="WHALE_ID_0001" />.com 也不动');
  assert.deepEqual(out.mentions, ['小鲸', '大肥鱼', '主人']);
  const none = renderGuestMentions('今天没有叫人 @小舟', opts);
  assert.equal(none.text, '今天没有叫人 @小舟');
  assert.deepEqual(none.mentions, []);
  assert.deepEqual(renderGuestMentions('@小鲸 嗨', {}), { text: '@小鲸 嗨', mentions: [] });
});

test('peer reply path: bot @ guest is accepted, reply with @peer goes out as markdown reply with real mention; no window or cap', async () => {
  const ctx = setup();
  ctx.config.guests.xiaozhou.peers = [{ name: '小鲸', openid: 'whale-openid-0001' }, { name: '大肥鱼', openid: 'fish-openid-00001' }];
  bindAndEnable(ctx);
  const transport = fakeTransport();
  const seen = [];
  const adapter = { async generate({ task }) { seen.push({ text: task.text, peerName: task.peerName }); return '@小鲸 收到，@大肥鱼 也看下 @小鲸鱼'; } };
  const bridge = new GuestBridge({ dir: ctx.dir, config: ctx.config, state: ctx.state, adapter, transport, autoPump: false, now: () => 5000 });
  // 伙伴机器人真 @ 了一条（senderIsBot=true + GROUP_AT_MESSAGE_CREATE）。
  const events = bridge.handleMessage(groupMsg('小鲸来消息了', { bot: true, senderId: 'whale-openid-0001', messageId: 'p1' }));
  assert.equal(events[0].kind, 'queued');
  assert.equal('peerReplies' in bridge.state.guests.xiaozhou, false);
  await bridge.pump();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].peerName, '小鲸');
  assert.equal(transport.sent.length, 0, '含真 @ 的回复不能退化成纯文本');
  assert.equal(transport.markdownReplies.length, 1);
  assert.equal(transport.markdownReplies[0].target.msgId, 'p1');
  assert.equal(transport.markdownReplies[0].markdown, '<qqbot-at-user id="whale-openid-0001" /> 收到，<qqbot-at-user id="fish-openid-00001" /> 也看下 @小鲸鱼');
  const gs = bridge.state.guests.xiaozhou;
  assert.equal(gs.stats.replied, 1);
  assert.deepEqual(gs.recent.at(-1).text, '小鲸来消息了');
  assert.equal(gs.recent.at(-1).senderLabel, '小鲸');
  // 伙伴消息不设窗口、次数帽：连续十几条照收，主人发话也照收。
  assert.equal(bridge.handleMessage(groupMsg('第二条', { bot: true, senderId: 'fish-openid-00001', messageId: 'p2' }))[0].kind, 'queued');
  assert.equal(bridge.state.guests.xiaozhou.recent.at(-1).senderLabel, '大肥鱼');
  for (let i = 3; i <= 14; i += 1) {
    const ev = bridge.handleMessage(groupMsg(`第${i}条`, { bot: true, senderId: i % 2 ? 'whale-openid-0001' : 'fish-openid-00001', messageId: `p${i}` }));
    assert.equal(ev[0].kind, 'queued', `第${i}条不应被限流`);
  }
  assert.equal(bridge.handleMessage(groupMsg('主人叫你们停一下', { senderId: 'owner1', messageId: 'o1' }))[0].kind, 'queued');
  assert.equal(bridge.handleMessage(groupMsg('又能收了', { bot: true, senderId: 'whale-openid-0001', messageId: 'p-again' }))[0].kind, 'queued');
  assert.equal('peerReplies' in bridge.state.guests.xiaozhou, false);
});

test('guest reply markers: 【不回】 stays silent; 【不@名字】/【不@】 suppresses real @ mentions', async () => {
  assert.deepEqual(prepareGuestReply('【不回】\n（收尾，不发了）'), { silent: true, text: '', noMention: true, suppressed: [] });
  assert.deepEqual(prepareGuestReply('**【不回】** 算了'), { silent: true, text: '', noMention: true, suppressed: [] });
  assert.deepEqual(prepareGuestReply('【不@】\n今天先到这儿'), { silent: false, text: '今天先到这儿', noMention: true, suppressed: [] });
  assert.deepEqual(prepareGuestReply('【不@】'), { silent: true, text: '', noMention: true, suppressed: [] });
  assert.deepEqual(prepareGuestReply('【不@小鲸】：只发正文 <qqbot-at-user id="WHALE_ID_0001" /> @小鲸', { peers: [{ name: '小鲸', openid: 'WHALE_ID_0001' }] }), { silent: false, text: '只发正文', noMention: false, suppressed: ['小鲸'] });
  assert.equal(prepareGuestReply('我想用【不@】收尾').text, '我想用【不@】收尾');
  assert.equal(prepareGuestReply('我想用【不@】收尾').noMention, false);
  assert.equal(prepareGuestReply('@小鲸 你刚才说的【不回】是什么意思').text, '@小鲸 你刚才说的【不回】是什么意思');
  assert.equal(prepareGuestReply('@小鲸 你刚才说的【不回】是什么意思').noMention, false);

  const ctx = setup();
  ctx.config.guests.xiaozhou.peers = [{ name: '小鲸', openid: 'whale-openid-0001' }, { name: '大肥鱼', openid: 'fish-openid-00001' }];
  bindAndEnable(ctx);
  const transport = fakeTransport();
  let reply = '【不回】\n这句不打算发出去';
  const adapter = { async generate() { return reply; } };
  const bridge = new GuestBridge({ dir: ctx.dir, config: ctx.config, state: loadState(ctx.dir), adapter, transport, autoPump: false });
  bridge.handleMessage(groupMsg('第一条', { messageId: 'm1' }));
  await bridge.pump();
  let saved = loadState(ctx.dir);
  assert.equal(Object.values(saved.tasks)[0].status, 'silent');
  assert.equal(saved.guests.xiaozhou.stats.silent, 1);
  assert.equal(transport.calls, 0);

  reply = '【不@小鲸】 @小鲸 明天见，@大肥鱼 也看下';
  bridge.handleMessage(groupMsg('第二条', { messageId: 'm2' }));
  await bridge.pump();
  assert.equal(transport.sent.length, 0, '剩余真 @ 要走 markdown，不能退化成纯文本');
  assert.equal(transport.markdownReplies.length, 1);
  assert.equal(transport.markdownReplies[0].markdown, '明天见，<qqbot-at-user id="fish-openid-00001" /> 也看下');
  assert.deepEqual(Object.values(loadState(ctx.dir).tasks).find((t) => t.replyTarget?.msgId === 'm2').outbox.mentions, ['大肥鱼']);

  reply = '【不@】 @小鲸 @大肥鱼 都不叫醒';
  bridge.handleMessage(groupMsg('第三条', { messageId: 'm3' }));
  await bridge.pump();
  saved = loadState(ctx.dir);
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0].text, '都不叫醒');
  assert.equal(saved.guests.xiaozhou.stats.replied, 2);
});

test('addressed flag for bot senders only with allowBotSender; peer prompt names who spoke', () => {
  const msg = groupMsg('hi', { bot: true, senderId: 'whale-openid-0001', messageId: 'x' });
  assert.equal(isAddressedToSelf(msg), false);
  assert.equal(isAddressedToSelf(msg, { allowBotSender: true }), true);
  const prompt = buildQqPrompt({
    guestConfig: { displayName: '小舟', peers: [{ name: '小鲸', openid: 'whale-openid-0001' }] },
    text: '在吗', fresh: false, fromName: '小鲸', fromPeer: true,
  });
  assert.match(prompt, /小鲸在群里 @ 你/);
  assert.match(prompt, /@小鲸 或 @主人 会被桥转成真正的 @ 提及/);
  assert.match(prompt, /只输出【不回】/);
  assert.match(prompt, /【不@】或【不@某人】/);
});
