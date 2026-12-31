import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import {
  appendProactiveReceipt,
  buildGroupProactiveRequest,
  buildProactiveReceipt,
  formatGroupProactiveReply,
  formatGroupReplyMentions,
  formatPeerInput,
  formatPeerReply,
  localDayKey,
  normalizeGroupTargets,
  proactiveStatus,
} from '../qq-bridge.js';
import {
  LEGACY_SEND_TOOL,
  LEGACY_STATUS_TOOL,
  registerBotTools,
  SEND_TOOL,
  STATUS_TOOL,
} from '../index.js';
import { createProactiveHandler, LEGACY_PROACTIVE_ROUTE, PROACTIVE_ROUTE, registerProactiveRoute } from '../proactive-api.js';

const PEER = { name: '小鲸', openid: 'OPENID_XIAOJING', mentionId: 'AAAA1111BBBB2222CCCC3333DDDD4444' };
const MENTION = '<qqbot-at-user id="AAAA1111BBBB2222CCCC3333DDDD4444" />';
const OWNER_ID = 'OWNER_MEMBER_OPENID';
const OWNER_TAG = `<qqbot-at-user id="${OWNER_ID}" />`;

test('formatPeerInput：给桌宠看的群消息带来源标记和 @ 你', () => {
  assert.equal(formatPeerInput(PEER, '  在吗  '), '【QQ群】小鲸 @ 你：在吗');
  assert.equal(formatPeerInput({ name: '阿鲸' }, '嗨'), '【QQ群】阿鲸 @ 你：嗨');
  assert.equal(formatPeerInput({}, null), '【QQ群】另一个机器人 @ 你：');
});

test('formatPeerReply：自己写了 @小鲸 → 转真 mention 且不重复字面 @', () => {
  assert.deepEqual(formatPeerReply(PEER, '@小鲸 嗨呀'), { text: `${MENTION} 嗨呀`, selfAt: true });
  assert.deepEqual(formatPeerReply(PEER, '  ＠小鲸，收到'), { text: `${MENTION}，收到`, selfAt: true });
  assert.deepEqual(formatPeerReply(PEER, '**@小鲸**：在的'), { text: `${MENTION}：在的`, selfAt: true });
  assert.deepEqual(formatPeerReply(PEER, '@小鲸'), { text: MENTION, selfAt: true });
});

test('formatPeerReply：漏写 @ → 兜底补真 mention，并标 selfAt=false', () => {
  assert.deepEqual(formatPeerReply(PEER, '听得到'), { text: `${MENTION} 听得到`, selfAt: false });
  assert.deepEqual(formatPeerReply(PEER, ''), { text: `${MENTION} `, selfAt: false });
});

test('formatPeerReply：@ 只在句首生效，句中或别的名字不算', () => {
  assert.deepEqual(formatPeerReply(PEER, '回你 @小鲸 一下'), { text: `${MENTION} 回你 @小鲸 一下`, selfAt: false });
  assert.deepEqual(formatPeerReply(PEER, '@大肥鱼 你好'), { text: `${MENTION} @大肥鱼 你好`, selfAt: false });
  assert.deepEqual(formatPeerReply(PEER, '@小鲸鱼 你好'), { text: `${MENTION} @小鲸鱼 你好`, selfAt: false });
});

test('formatPeerReply：昵称来自身份表，不是写死的；缺 name/mentionId 报错', () => {
  const other = { name: '小Q', mentionId: 'QQ_ID_0001' };
  assert.deepEqual(formatPeerReply(other, '@小Q 你好'), { text: '<qqbot-at-user id="QQ_ID_0001" /> 你好', selfAt: true });
  assert.throws(() => formatPeerReply({ name: '小鲸' }, 'hi'), /mentionId/);
  assert.throws(() => formatPeerReply({ mentionId: 'x' }, 'hi'), /peer\.name/);
});

test('formatPeerReply：句首【不@】→ 只发正文，不带任何 mention，也不兜底补 @', () => {
  assert.deepEqual(
    formatPeerReply(PEER, '【不@】\n今天先到这儿，我不叫你啦。'),
    { text: '今天先到这儿，我不叫你啦。', selfAt: false, noMention: true },
  );
  assert.deepEqual(
    formatPeerReply(PEER, '**【不@】** 明天再聊。'),
    { text: '明天再聊。', selfAt: false, noMention: true },
  );
  assert.deepEqual(
    formatPeerReply(PEER, '【不@】 @小鲸 明天见 <qqbot-at-user id="OPENID_XIAOJING" />'),
    { text: '明天见', selfAt: false, noMention: true },
  );
  assert.deepEqual(
    formatPeerReply(PEER, '【不@小鲸】：只发正文'),
    { text: '只发正文', selfAt: false, noMention: true },
  );
  assert.deepEqual(
    formatPeerReply(PEER, '【不＠】 收到'),
    { text: '收到', selfAt: false, noMention: true },
  );
  const out = formatPeerReply(PEER, '【不@】\n晚安');
  assert.equal(out.text.includes('qqbot-at-user'), false);
  assert.equal(out.text.includes('@'), false);
});

test('formatPeerReply：句首【不回】或【不@】后没正文 → 静默，什么都不发', () => {
  assert.deepEqual(formatPeerReply(PEER, '【不回】'), { text: '', selfAt: false, silent: true });
  assert.deepEqual(formatPeerReply(PEER, '【不回】\n（收尾，不发了）'), { text: '', selfAt: false, silent: true });
  assert.deepEqual(formatPeerReply(PEER, '【不@】'), { text: '', selfAt: false, silent: true });
  assert.deepEqual(
    formatPeerReply(PEER, '【不@】  <qqbot-at-user id="OPENID_XIAOJING" />'),
    { text: '', selfAt: false, silent: true },
  );
});

test('formatPeerReply：收尾标记只在句首生效，句中出现仍按旧规矩处理', () => {
  assert.deepEqual(
    formatPeerReply(PEER, '我想用【不@】收尾'),
    { text: `${MENTION} 我想用【不@】收尾`, selfAt: false },
  );
  assert.deepEqual(
    formatPeerReply(PEER, '@小鲸 你刚才说的【不回】是什么意思'),
    { text: `${MENTION} 你刚才说的【不回】是什么意思`, selfAt: true },
  );
});

test('主动群消息请求：走 msg_type=2 Markdown，mention 不写成纯文本 content', () => {
  const out = formatPeerReply(PEER, '@小鲸 上午好');
  const req = buildGroupProactiveRequest(' GROUP_OPENID ', out.text);
  assert.deepEqual(req, {
    target: { scope: 'group', targetId: 'GROUP_OPENID' },
    msgType: 2,
    markdown: { content: `${MENTION} 上午好` },
  });
  assert.equal('content' in req, false);
  assert.equal('msgId' in req.target, false);
  assert.throws(() => buildGroupProactiveRequest('', 'x'), /groupOpenid/);
});

test('主动群回复 2.0：targets 是唯一真相，正文直接写，桥按 targets 生成真 @', () => {
  const XIAODENG = { name: '小灯', mentionId: 'DDDD1111CCCC2222BBBB3333AAAA4444' };
  const XIAODENG_TAG = `<qqbot-at-user id="${XIAODENG.mentionId}" />`;
  const opts = { ownerMentionId: OWNER_ID, xiaodengPeer: XIAODENG };
  assert.deepEqual(formatGroupProactiveReply(PEER, '上午好', { ...opts, targets: ['peer'] }), {
    text: `${MENTION} 上午好`, targets: ['peer'], mentioned: { peer: true, xiaozhou: false, xiaodeng: false, owner: false },
  });
  assert.deepEqual(formatGroupProactiveReply(PEER, '报表我看了', { ...opts, targets: ['owner'] }), {
    text: `${OWNER_TAG} 报表我看了`, targets: ['owner'], mentioned: { peer: false, xiaozhou: false, xiaodeng: false, owner: true },
  });
  assert.deepEqual(formatGroupProactiveReply(PEER, '晚上好', { ...opts, targets: ['peer', 'owner'] }), {
    text: `${MENTION} ${OWNER_TAG} 晚上好`, targets: ['peer', 'owner'], mentioned: { peer: true, xiaozhou: false, xiaodeng: false, owner: true },
  });
  // 顺序、重复项都规范化：真 @ 永远是先小鲸再主人；不给正文也不硬塞内容。
  assert.deepEqual(formatGroupProactiveReply(PEER, '晚上好', { ...opts, targets: ['owner', 'peer', 'owner'] }), {
    text: `${MENTION} ${OWNER_TAG} 晚上好`, targets: ['peer', 'owner'], mentioned: { peer: true, xiaozhou: false, xiaodeng: false, owner: true },
  });
  assert.deepEqual(formatGroupProactiveReply(PEER, '！', { ...opts, targets: ['owner'] }), {
    text: `${OWNER_TAG}！`, targets: ['owner'], mentioned: { peer: false, xiaozhou: false, xiaodeng: false, owner: true },
  });
  assert.deepEqual(formatGroupProactiveReply(PEER, '灯亮了吗', { ...opts, targets: ['xiaodeng', 'peer', 'owner'] }), {
    text: `${MENTION} ${XIAODENG_TAG} ${OWNER_TAG} 灯亮了吗`, targets: ['peer', 'xiaodeng', 'owner'], mentioned: { peer: true, xiaozhou: false, xiaodeng: true, owner: true },
  });
  assert.throws(() => formatGroupProactiveReply(PEER, '灯亮了吗', { ownerMentionId: OWNER_ID, targets: ['xiaodeng'] }), /小灯.*member_openid/);
  assert.deepEqual(normalizeGroupTargets(['owner', 'peer', 'owner']), ['peer', 'owner']);
  assert.deepEqual(normalizeGroupTargets(['owner', 'xiaodeng', 'xiaozhou', 'peer']), ['peer', 'xiaozhou', 'xiaodeng', 'owner']);
});

test('主动群回复 2.0：正文里的 @ 不参与路由；旧式句首称呼只被剥掉装饰', () => {
  const opts = { ownerMentionId: OWNER_ID };
  // targets 说只叫小鲸：就算正文开头写着 @主人，也只生成小鲸的真 @，@主人 字样被剥掉。
  assert.deepEqual(formatGroupProactiveReply(PEER, '@主人 听得到', { ...opts, targets: ['peer'] }), {
    text: `${MENTION} 听得到`, targets: ['peer'], mentioned: { peer: true, xiaozhou: false, xiaodeng: false, owner: false },
  });
  // 没给主人 member_openid 也不影响只叫小鲸——因为根本不会路由到主人。
  assert.deepEqual(formatGroupProactiveReply(PEER, '@主人 听得到', { targets: ['peer'] }), {
    text: `${MENTION} 听得到`, targets: ['peer'], mentioned: { peer: true, xiaozhou: false, xiaodeng: false, owner: false },
  });
  // targets 说只叫主人：正文开头的 @小鲸 不生成真 @，也不把正文清空。
  assert.deepEqual(formatGroupProactiveReply(PEER, '@小鲸 报表我看了', { ...opts, targets: ['owner'] }), {
    text: `${OWNER_TAG} 报表我看了`, targets: ['owner'], mentioned: { peer: false, xiaozhou: false, xiaodeng: false, owner: true },
  });
  // 旧协议遗留的多种句首写法都只当装饰；就算两个称呼都写了，也只按 targets 叫小鲸。
  for (const old of ['@小鲸 @主人 晚上好', '@主人、＠小鲸，晚上好', '**@主人**：喝茶吗', '@小鲸和@主人 一起晚上好']) {
    const out = formatGroupProactiveReply(PEER, old, { ...opts, targets: ['peer'] });
    assert.deepEqual(out.targets, ['peer']);
    assert.equal(out.text.includes(OWNER_TAG), false);
    assert.equal(out.text.includes('<qqbot-at-user id="' + OWNER_ID), false);
    assert.equal(out.text.startsWith(MENTION), true);
    assert.equal(out.text.includes('@小鲸'), false);
    assert.equal(out.text.includes('@主人'), false);
  }
  // 句中、别的名字不是句首称呼，当正文保留且不改变收件人。
  assert.deepEqual(formatGroupProactiveReply(PEER, '回 @主人 一下', { ...opts, targets: ['owner'] }), {
    text: `${OWNER_TAG} 回 @主人 一下`, targets: ['owner'], mentioned: { peer: false, xiaozhou: false, xiaodeng: false, owner: true },
  });
  assert.deepEqual(formatGroupProactiveReply(PEER, '@小鲸鱼 你好', { ...opts, targets: ['owner'] }), {
    text: `${OWNER_TAG} @小鲸鱼 你好`, targets: ['owner'], mentioned: { peer: false, xiaozhou: false, xiaodeng: false, owner: true },
  });
});

test('主动群回复 2.0：targets 缺失/非法、要 @主人却缺 member_openid、私塞 mention 标签都拒绝', () => {
  const opts = { ownerMentionId: OWNER_ID };
  assert.throws(() => formatGroupProactiveReply(PEER, '听得到'), /targets 必须/);
  assert.throws(() => formatGroupProactiveReply(PEER, '听得到', { ...opts }), /targets 必须/);
  for (const targets of [[], ['admin'], ['peer', 'admin'], 'peer', null, [1]]) {
    assert.throws(() => formatGroupProactiveReply(PEER, '听得到', { ...opts, targets }), /targets/);
  }
  assert.throws(() => formatGroupProactiveReply(PEER, '你好', { targets: ['owner'] }), /member_openid/);
  assert.throws(() => formatGroupProactiveReply(PEER, '你好', { targets: ['peer', 'owner'] }), /member_openid/);
  for (const forged of [
    '你好 <qqbot-at-user id="INTRUDER" />',
    '<QQBOT-AT-USER id="INTRUDER" />',
    '正文< /qqbot-at-user >',
  ]) {
    assert.throws(() => formatGroupProactiveReply(PEER, forged, { ...opts, targets: ['peer'] }), /不能自带/);
  }
  // 普通被 @ 的群回复仍是旧规则，不受主动广播协议影响。
  assert.deepEqual(formatPeerReply(PEER, '@小鲸 嗨'), { text: `${MENTION} 嗨`, selfAt: true });
});

test('回复主人的群消息里点名伙伴：认识的转真 @，正文其余原样保留', () => {
  const XIAOZHOU = { name: '小舟', mentionId: 'ZZZZ1111YYYY2222XXXX3333WWWW4444' };
  const XIAODENG = { name: '小灯', mentionId: 'DDDD1111CCCC2222BBBB3333AAAA4444' };
  const Z_TAG = '<qqbot-at-user id="ZZZZ1111YYYY2222XXXX3333WWWW4444" />';
  const D_TAG = '<qqbot-at-user id="DDDD1111CCCC2222BBBB3333AAAA4444" />';
  const opts = { peers: [PEER, XIAOZHOU], ownerMentionId: OWNER_ID };
  const greeting = '嗨呀主人——小舟这边适配好了？\n@小舟 小舟你好呀，我是大肥鱼。\n小灯那边还得再等等。';
  assert.deepEqual(formatGroupReplyMentions(greeting, opts), {
    text: `嗨呀主人——小舟这边适配好了？\n${Z_TAG} 小舟你好呀，我是大肥鱼。\n小灯那边还得再等等。`,
    mentions: ['小舟'],
    changed: true,
  });
  assert.deepEqual(formatGroupReplyMentions('＠小舟，**@小鲸**：都到齐啦', opts), {
    text: `${Z_TAG}，${MENTION}：都到齐啦`,
    mentions: ['小舟', '小鲸'],
    changed: true,
  });
  assert.equal(formatGroupReplyMentions('@主人 报表在桌上', opts).text, `${OWNER_TAG} 报表在桌上`);
  // 只认身份表里的名字：白名单里没有小灯时不动，小鲸鱼是另一个名字也不动。
  assert.deepEqual(formatGroupReplyMentions('@小灯 和 @小鲸鱼 先不叫，@小舟 在吗', opts), {
    text: `@小灯 和 @小鲸鱼 先不叫，${Z_TAG} 在吗`,
    mentions: ['小舟'],
    changed: true,
  });
  assert.deepEqual(formatGroupReplyMentions('@小灯 灯亮了吗？@小鲸 也来看看', { ...opts, peers: [PEER, XIAOZHOU, XIAODENG] }), {
    text: `${D_TAG} 灯亮了吗？${MENTION} 也来看看`,
    mentions: ['小灯', '小鲸'],
    changed: true,
  });
});

test('回复主人的群消息：没点名不带真 @；代码里的示例与手写标签不生效', () => {
  const XIAOZHOU = { name: '小舟', mentionId: 'ZZZZ1111YYYY2222XXXX3333WWWW4444' };
  const opts = { peers: [PEER, XIAOZHOU], ownerMentionId: OWNER_ID };
  assert.deepEqual(formatGroupReplyMentions('收到，我这就去说。', opts), {
    text: '收到，我这就去说。', mentions: [], changed: false,
  });
  assert.deepEqual(formatGroupReplyMentions('@小舟 TODO', { peers: [XIAOZHOU] }).mentions, ['小舟']);
  // 代码块、行内代码里的 @ 只是示例，不转真 mention。
  const sample = '写法示例：`@小舟`\n```\n@小舟 你好\n```\n正文 @小舟 收到';
  assert.deepEqual(formatGroupReplyMentions(sample, opts), {
    text: `写法示例：\`@小舟\`\n\`\`\`\n@小舟 你好\n\`\`\`\n正文 <qqbot-at-user id="${XIAOZHOU.mentionId}" /> 收到`,
    mentions: ['小舟'],
    changed: true,
  });
  // 手写原始标签不能借 Markdown 混成真 @；只有文字点名的才由桥生成。
  assert.deepEqual(formatGroupReplyMentions('hi <qqbot-at-user id="INTRUDER" /> @小舟', opts), {
    text: `hi  <qqbot-at-user id="${XIAOZHOU.mentionId}" />`,
    mentions: ['小舟'],
    changed: true,
  });
  assert.deepEqual(formatGroupReplyMentions('hi <qqbot-at-user id="INTRUDER" />', opts), {
    text: 'hi ', mentions: [], changed: true,
  });
  const none = formatGroupReplyMentions('@小舟 你好', { peers: [], ownerMentionId: '' });
  assert.deepEqual(none, { text: '@小舟 你好', mentions: [], changed: false });
});

function loadRenderer(mentions) {
  const code = fs.readFileSync(new URL('../compat/render-qq-mention-markdown.template.js', import.meta.url), 'utf8')
    .replace('/*__MENTIONS__*/{}', JSON.stringify(mentions));
  return new Function(`${code}; return renderQqMentionMarkdown;`)();
}

test('dsh-im renderer：只在群聊把配置里的 @昵称 转真 mention', () => {
  const render = loadRenderer({ '@大肥鱼': 'EEEE5555FFFF6666AAAA7777BBBB8888' });
  const target = { scope: 'group' };
  assert.equal(render('@大肥鱼 你好', target), '<qqbot-at-user id="EEEE5555FFFF6666AAAA7777BBBB8888" /> 你好');
  assert.equal(render('辛苦 @大肥鱼 了', target), '辛苦 <qqbot-at-user id="EEEE5555FFFF6666AAAA7777BBBB8888" /> 了');
  assert.equal(render('@小鲸 你好', target), '@小鲸 你好');
  assert.equal(render('@大肥鱼 你好', { scope: 'c2c' }), '@大肥鱼 你好');
  assert.equal(render('@大肥鱼 你好', null), '@大肥鱼 你好');
});

test('dsh-im renderer：围栏代码、行内代码、未闭合反引号都不乱转', () => {
  const render = loadRenderer({ '@大肥鱼': 'ID_BIG_FISH' });
  const tag = '<qqbot-at-user id="ID_BIG_FISH" />';
  const target = { scope: 'group' };
  const fenced = '```js\n// @大肥鱼\n```\n@大肥鱼 看代码';
  assert.equal(render(fenced, target), `\`\`\`js\n// @大肥鱼\n\`\`\`\n${tag} 看代码`);
  const tilde = '~~~\n@大肥鱼\n~~~\n@大肥鱼';
  assert.equal(render(tilde, target), `~~~\n@大肥鱼\n~~~\n${tag}`);
  assert.equal(render('说 `@大肥鱼` 就行', target), '说 `@大肥鱼` 就行');
  assert.equal(render('`没闭合 @大肥鱼', target), `\`没闭合 ${tag}`);
  assert.equal(render('``@大肥鱼``', target), '``@大肥鱼``');
  const indented = '    @大肥鱼\n@大肥鱼';
  assert.equal(render(indented, target), `    @大肥鱼\n${tag}`);
});

test('dsh-im renderer：多个身份按最长昵称优先，不自动 ping', () => {
  const render = loadRenderer({ '@小鱼': 'ID_SMALL', '@小鱼干': 'ID_DRIED' });
  const target = { scope: 'group' };
  assert.equal(render('@小鱼干 和 @小鱼', target), '<qqbot-at-user id="ID_DRIED" /> 和 <qqbot-at-user id="ID_SMALL" />');
  assert.equal(render('今天天气不错', target), '今天天气不错');
});

async function callApi(sendToGroup, { method = 'POST', url = `${PROACTIVE_ROUTE}/api/group-proactive`, body = '' } = {}) {
  const handler = createProactiveHandler({ sendToGroup });
  let status = 0;
  let text = '';
  const req = new PassThrough();
  req.method = method;
  req.url = url;
  const res = {
    writableEnded: false,
    writeHead(code) { status = code; },
    end(chunk) { text += String(chunk ?? ''); this.writableEnded = true; },
  };
  const pending = handler(req, res);
  req.end(body);
  await pending;
  return { status, json: JSON.parse(text) };
}

test('主动群聊接口 2.0：正文原样交给桥（只 trim），必带的 targets 结构化透传并原样回执', async () => {
  let seen = null;
  const result = { ok: true, messageId: 'ROBOT1.0_x', targets: ['owner'], mentioned: { peer: false, xiaozhou: false, xiaodeng: false, owner: true }, sent: '<qqbot-at-user id="X" /> 嗨' };
  const { status, json } = await callApi(async (text, options) => {
    seen = { text, options };
    return result;
  }, { body: JSON.stringify({ text: '  @小鲸 嗨  ', targets: ['owner'] }) });
  assert.equal(status, 200);
  // 接口不解析、不删正文 @（那是桥的展示层职责）；这里原样带 '@小鲸 嗨'，但收件人只看 targets。
  assert.deepEqual(seen, { text: '@小鲸 嗨', options: { targets: ['owner'] } });
  assert.deepEqual(json, { ok: true, ...result });
});

test('主动群聊接口 2.0：targets 必填且严格校验，缺省/空/非法直接 400 且不调用桥', async () => {
  let seenOptions = 'unset';
  let calls = 0;
  const send = async (_text, options) => { calls += 1; seenOptions = options; return { ok: true }; };
  const res = await callApi(send, { body: JSON.stringify({ text: '嗨', targets: ['owner', 'owner', 'peer'] }) });
  assert.equal(res.status, 200);
  assert.deepEqual(seenOptions, { targets: ['peer', 'owner'] });
  const before = calls;
  for (const payload of [
    { text: '嗨' },
    { text: '嗨', targets: [] },
    { text: '嗨', targets: ['admin'] },
    { text: '嗨', targets: ['peer', 'admin'] },
    { text: '嗨', targets: 'peer' },
    { text: '嗨', targets: [1] },
    { text: '嗨', targets: null },
  ]) {
    const bad = await callApi(send, { body: JSON.stringify(payload) });
    assert.equal(bad.status, 400, JSON.stringify(payload));
    assert.equal(bad.json.ok, false);
    assert.match(bad.json.error, /targets/);
  }
  assert.equal(calls, before, '非法请求不应到达桥/QQ');
});

test('主动群聊接口：前缀剥不剥都认；方法、正文、JSON 错误都显式报', async () => {
  const ok = await callApi(async () => ({ ok: true }), {
    url: '/api/group-proactive',
    body: JSON.stringify({ text: '在吗', targets: ['peer'] }),
  });
  assert.equal(ok.status, 200);
  for (const url of [
    '/dsh-bots-chart/api/group-proactive',
    '/dsh-qq-bots/api/group-proactive',
    '/dsh-qq-bots',
    '/dsh-bots-chart',
  ]) {
    const prefix = await callApi(async () => ({ ok: true }), { url, body: JSON.stringify({ text: '在吗', targets: ['peer'] }) });
    assert.equal(prefix.status, url.endsWith('group-proactive') ? 200 : 404, url);
  }
  assert.equal((await callApi(async () => ({ ok: true }), { method: 'GET', body: '' })).status, 405);
  assert.equal((await callApi(async () => ({ ok: true }), { body: '{}' })).status, 400);
  assert.equal((await callApi(async () => ({ ok: true }), { body: JSON.stringify({ text: '在吗' }) })).status, 400);
  assert.equal((await callApi(async () => ({ ok: true }), { body: '{oops' })).status, 400);
  assert.equal((await callApi(async () => ({ ok: true }), { url: '/api/nope', body: '{}' })).status, 404);
});

test('主动群聊接口：桥报错回 502 + 可读原因，不假装成功', async () => {
  const { status, json } = await callApi(async () => {
    throw new Error('大肥鱼 QQ 群主动消息发送失败：quota');
  }, { body: JSON.stringify({ text: '嗨', targets: ['peer'] }) });
  assert.equal(status, 502);
  assert.equal(json.ok, false);
  assert.match(json.error, /quota/);
});

test('主动群聊接口：新包名注册新路由，同时保留旧前缀兼容别名', () => {
  assert.equal(PROACTIVE_ROUTE, '/dsh-bots-chart');
  assert.equal(LEGACY_PROACTIVE_ROUTE, '/dsh-qq-bots');
  const seen = [];
  const server = {
    register(options) {
      seen.push(options);
      return () => { seen.push('dispose'); };
    },
  };
  const handler = () => {};
  const disposeNew = registerProactiveRoute(server, handler);
  registerProactiveRoute(server, handler, LEGACY_PROACTIVE_ROUTE);
  assert.deepEqual(seen.map((x) => x.path), ['/dsh-bots-chart', '/dsh-qq-bots']);
  assert.equal(seen[0].kind, 'prefix');
  assert.equal(seen[1].kind, 'prefix');
  assert.equal(typeof disposeNew, 'function');
  disposeNew();
  assert.deepEqual(seen, [{ kind: 'prefix', path: '/dsh-bots-chart', handler }, { kind: 'prefix', path: '/dsh-qq-bots', handler }, 'dispose']);
});

test('主动回执 2.0：requested 就是结构化 targets，source=targets；私聊回执指向主人', () => {
  const at = new Date(2026, 11, 26, 21, 5, 30);
  const group = buildProactiveReceipt({
    kind: 'group',
    requestedTargets: ['owner', 'peer', 'peer'],
    mentioned: { peer: true, xiaozhou: false, xiaodeng: false, owner: true },
    messageId: 'ROBOT1.0_text',
    at,
  });
  assert.deepEqual(group, {
    at: at.toISOString(),
    day: localDayKey(at),
    kind: 'group',
    requested: ['peer', 'owner'],
    mentioned: ['peer', 'owner'],
    fallback: false,
    source: 'targets',
    messageId: 'ROBOT1.0_text',
  });
  assert.throws(() => buildProactiveReceipt({ kind: 'group', mentioned: { peer: true } }), /targets 必须/);
  assert.throws(() => buildProactiveReceipt({ kind: 'group', requestedTargets: [], mentioned: [] }), /targets 必须/);
  assert.throws(() => buildProactiveReceipt({ kind: 'group', requestedTargets: ['admin'], mentioned: [] }), /targets 只能包含/);
  const owner = buildProactiveReceipt({ kind: 'owner', messageId: 'ROBOT1.0_private', at });
  assert.deepEqual(owner.requested, ['owner']);
  assert.deepEqual(owner.mentioned, ['owner']);
  assert.equal(owner.fallback, false);
  assert.equal(owner.source, 'private');
  assert.throws(() => buildProactiveReceipt({ kind: 'unknown' }), /kind/);
});

test('主动回执与今日计数：只留最近 5 条、旧→新排列、跨日清零但回执不丢；新回执不再计入旧式兜底', () => {
  const day1 = new Date(2026, 11, 26, 9, 0, 0);
  const state = {};
  const targetSets = [['peer'], ['owner'], ['peer', 'owner'], ['peer', 'owner'], ['owner'], ['peer']];
  for (let i = 1; i <= 6; i += 1) {
    const targets = targetSets[i - 1];
    appendProactiveReceipt(state, buildProactiveReceipt({
      kind: 'group',
      requestedTargets: targets,
      mentioned: { peer: targets.includes('peer'), xiaozhou: targets.includes('xiaozhou'), xiaodeng: targets.includes('xiaodeng'), owner: targets.includes('owner') },
      messageId: `g${i}`,
      at: new Date(day1.getTime() + i * 60_000),
    }));
  }
  appendProactiveReceipt(state, buildProactiveReceipt({ kind: 'owner', messageId: 'p1', at: new Date(day1.getTime() + 7 * 60_000) }));
  assert.deepEqual(state.proactiveReceipts.map((r) => r.messageId), ['g3', 'g4', 'g5', 'g6', 'p1']);
  assert.equal(state.proactiveDaily.day, localDayKey(day1));
  assert.deepEqual(state.proactiveDaily, { day: localDayKey(day1), owner: 1, group: 6, groupMentionedPeer: 4, groupMentionedOwner: 4, groupFallback: 0 });
  assert.ok(state.proactiveReceipts.filter((r) => r.kind === 'group').every((r) => r.source === 'targets' && r.fallback === false));
  let view = proactiveStatus(state, new Date(day1.getTime() + 8 * 60_000));
  assert.deepEqual(view.today, state.proactiveDaily);
  assert.deepEqual(view.receipts.map((r) => r.messageId), ['g3', 'g4', 'g5', 'g6', 'p1']);
  assert.equal(view.receipts.at(-1).source, 'private');

  const day2 = new Date(2026, 11, 27, 0, 5, 0);
  appendProactiveReceipt(state, buildProactiveReceipt({
    kind: 'group',
    requestedTargets: ['owner'],
    mentioned: { peer: false, xiaozhou: false, xiaodeng: false, owner: true },
    messageId: 'next-day',
    at: day2,
  }));
  assert.deepEqual(state.proactiveDaily, { day: localDayKey(day2), owner: 0, group: 1, groupMentionedPeer: 0, groupMentionedOwner: 1, groupFallback: 0 });
  assert.deepEqual(state.proactiveReceipts.map((r) => r.messageId), ['g4', 'g5', 'g6', 'p1', 'next-day']);
  view = proactiveStatus(state, day2);
  assert.equal(view.today.day, localDayKey(day2));
  assert.equal(view.today.group, 1);
  assert.equal(view.receipts.length, 5);
  assert.deepEqual(proactiveStatus({ counts: { proactive: 30 } }, day2), {
    today: { day: localDayKey(day2), owner: 0, group: 0, groupMentionedPeer: 0, groupMentionedOwner: 0, groupFallback: 0 },
    receipts: [],
  });
});

test('旧协议回执仍可读：历史手写 @ / 桥兜底标出来源，原始 requested 不被改写', () => {
  const day = new Date(2026, 11, 26, 21, 0, 0);
  const legacy = {
    proactiveReceipts: [
      // 1.3.x 落盘的真实形状：没有 source，requested 可能为空。
      { at: day.toISOString(), day: localDayKey(day), kind: 'group', requested: [], mentioned: ['peer'], fallback: true, messageId: 'old-fallback' },
      { at: day.toISOString(), day: localDayKey(day), kind: 'group', requested: ['owner'], mentioned: ['owner'], fallback: false, messageId: 'old-handwritten' },
      { at: day.toISOString(), day: localDayKey(day), kind: 'owner', requested: ['owner'], mentioned: ['owner'], fallback: false, messageId: 'old-private' },
      buildProactiveReceipt({ kind: 'group', requestedTargets: ['owner'], mentioned: { owner: true }, messageId: 'new-targets', at: day }),
    ],
    proactiveDaily: { day: localDayKey(day), owner: 1, group: 3, groupMentionedPeer: 1, groupMentionedOwner: 2, groupFallback: 1 },
  };
  const view = proactiveStatus(legacy, day);
  assert.deepEqual(view.receipts.map((r) => r.source), ['fallback', 'handwritten', 'private', 'targets']);
  assert.deepEqual(view.receipts.map((r) => r.requested), [[], ['owner'], ['owner'], ['owner']]);
  assert.deepEqual(view.receipts.map((r) => r.fallback), [true, false, false, false]);
  assert.equal(view.today.groupFallback, 1);
  // appendProactiveReceipt 对历史数据的兜底计数只认 fallback===true；新回执不传/不带这个标记。
  const copy = {};
  appendProactiveReceipt(copy, legacy.proactiveReceipts[0]);
  assert.equal(copy.proactiveDaily.groupFallback, 1);
});

test('工具改名与 2.0 协议：群发必须给 targets，旧工具名保留；状态回执区分新 targets 与旧来源', async () => {
  assert.deepEqual([SEND_TOOL, LEGACY_SEND_TOOL, STATUS_TOOL, LEGACY_STATUS_TOOL], ['bots_chart_send', 'pet_qq_send', 'bots_chart_status', 'qq_bots_status']);
  const defs = [];
  const ctx = { tools: { register(def) { defs.push(def); } } };
  const calls = [];
  const bridge = {
    async sendProactive(text) { calls.push(['owner', text]); return { ok: true, messageId: 'private-id' }; },
    async sendGroupProactive(text, options) { calls.push(['group', text, options]); return { ok: true, messageId: 'group-id', targets: options.targets, mentioned: { peer: options.targets.includes('peer'), xiaozhou: options.targets.includes('xiaozhou'), xiaodeng: options.targets.includes('xiaodeng'), owner: options.targets.includes('owner') } }; },
  };
  registerBotTools(ctx, { callPet: async () => { throw new Error('不应调用桌宠'); }, qqBridge: bridge });
  assert.deepEqual(defs.map((d) => d.name), ['bots_chart_send', 'pet_qq_send', 'bots_chart_status', 'qq_bots_status']);
  const by = Object.fromEntries(defs.map((d) => [d.name, d]));
  assert.doesNotMatch(by.bots_chart_send.description, /^【旧名兼容/);
  assert.match(by.bots_chart_send.description, /bots_chart_status/);
  assert.match(by.pet_qq_send.description, /^【旧名兼容，已弃用】请优先改用 bots_chart_send/);
  assert.doesNotMatch(by.bots_chart_status.description, /^【旧名兼容/);
  assert.match(by.bots_chart_status.description, /最近 5 条主动投递回执/);
  assert.match(by.bots_chart_status.description, /结构化 targets/);
  assert.match(by.qq_bots_status.description, /^【旧名兼容，已弃用】请优先改用 bots_chart_status/);
  assert.ok(by.bots_chart_send.parameters.properties.targets, '工具参数暴露 targets');

  const sent = await by.bots_chart_send.execute({ text: '嗨', target: 'group', targets: ['owner', 'owner', 'peer', 'xiaodeng'] });
  assert.equal(sent.messageId, 'group-id');
  assert.deepEqual(calls.at(-1), ['group', '嗨', { targets: ['peer', 'xiaodeng', 'owner'] }]);
  assert.deepEqual(sent.targets, ['peer', 'xiaodeng', 'owner']);
  assert.deepEqual(sent.mentioned, { peer: true, xiaozhou: false, xiaodeng: true, owner: true });
  assert.equal('selfAt' in sent, false);
  assert.equal('fallback' in sent, false);

  // 正文手写 @ 不影响 targets；传什么结构化收件人就调桥时给什么（规范化排序后）。
  await by.pet_qq_send.execute({ text: '@主人 只叫小鲸', target: 'group', targets: ['peer'] });
  assert.deepEqual(calls.at(-1), ['group', '@主人 只叫小鲸', { targets: ['peer'] }]);
  await assert.rejects(() => by.bots_chart_send.execute({ text: '在吗', target: 'group' }), /必须给 targets/);
  await assert.rejects(() => by.bots_chart_send.execute({ text: '在吗', target: 'group', targets: [] }), /targets 必须/);
  await assert.rejects(() => by.bots_chart_send.execute({ text: '在吗', target: 'group', targets: ['admin'] }), /targets 只能包含/);
  await assert.rejects(() => by.bots_chart_send.execute({ text: '在吗', targets: ['owner'] }), /只用于 target=group/);
  assert.equal(calls.length, 2, '被拒绝的调用不应到达桥');

  const legacySent = await by.pet_qq_send.execute({ text: '在吗' });
  assert.equal(legacySent.target, 'owner');
  assert.equal(legacySent.messageId, 'private-id');
  assert.deepEqual(legacySent.targets, ['owner']);
  assert.deepEqual(legacySent.mentioned, { peer: false, xiaozhou: false, xiaodeng: false, owner: true });
  assert.deepEqual(calls.at(-1), ['owner', '在吗']);
  await assert.rejects(() => by.bots_chart_send.execute({}), /^Error: bots_chart_send: 要给 text/);
  await assert.rejects(() => by.pet_qq_send.execute({}), /^Error: pet_qq_send: 要给 text/);

  const summary = {
    ok: true, version: 'test', configured: true, connected: true, petId: 'main', allowedPeers: ['小鲸'], counts: 'proactive=4',
    lastReadyAt: '', lastReplyAt: '', lastError: '', proactiveToday: { day: '2026-12-26', owner: 1, group: 3, groupMentionedPeer: 2, groupMentionedOwner: 2, groupFallback: 1 },
    proactiveReceipts: [
      { at: new Date(2026, 11, 26, 21, 5, 30).toISOString(), kind: 'owner', requested: ['owner'], mentioned: ['owner'], fallback: false, source: 'private', messageId: 'private-id' },
      { at: new Date(2026, 11, 26, 21, 6, 0).toISOString(), kind: 'group', requested: [], mentioned: ['peer'], fallback: true, source: 'fallback', messageId: 'group-fallback-id' },
      { at: new Date(2026, 11, 26, 21, 7, 0).toISOString(), kind: 'group', requested: ['owner'], mentioned: ['owner'], fallback: false, source: 'handwritten', messageId: 'group-text-id' },
      { at: new Date(2026, 11, 26, 21, 8, 0).toISOString(), kind: 'group', requested: ['peer', 'owner'], mentioned: ['peer', 'owner'], fallback: false, source: 'targets', messageId: 'group-targets-id' },
    ],
    lastProactiveError: '', lastGroupProactiveError: '', compat: 'patched', profileDir: 'C:/profile',
  };
  for (const name of ['bots_chart_status', 'qq_bots_status']) {
    const rendered = by[name].output.render({}, summary)[0].text;
    assert.match(rendered, /今日主动（2026-12-26）：私聊 1 条｜群聊 3 条/);
    assert.match(rendered, /旧协议桥兜底 1 条/);
    assert.match(rendered, /请求：小鲸、主人｜实际 @：小鲸、主人｜来源：结构化 targets（桥统一生成真 @）｜messageId：group-targets-id/);
    assert.match(rendered, /请求：主人｜实际 @：主人｜来源：旧协议：正文自己写的 @｜messageId：group-text-id/);
    assert.match(rendered, /请求：未指定（1\.3\.x 旧协议）｜实际 @：小鲸｜来源：旧协议：桥按目标兜底｜messageId：group-fallback-id/);
    assert.ok(rendered.indexOf('group-text-id') < rendered.indexOf('group-fallback-id'));
    assert.ok(rendered.indexOf('group-fallback-id') < rendered.indexOf('private-id'));
    assert.ok(rendered.indexOf('group-targets-id') < rendered.indexOf('group-text-id'));
  }
});
