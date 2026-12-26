import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { buildGroupProactiveRequest, formatGroupProactiveReply, formatPeerInput, formatPeerReply } from '../qq-bridge.js';
import { createProactiveHandler, LEGACY_PROACTIVE_ROUTE, PROACTIVE_ROUTE, registerProactiveRoute } from '../proactive-api.js';

const PEER = { name: '小鲸', openid: 'OPENID_XIAOJING', mentionId: 'D3990D13DA03965738551ED100504EBE' };
const MENTION = '<qqbot-at-user id="D3990D13DA03965738551ED100504EBE" />';
const OWNER_ID = 'OWNER_MEMBER_OPENID';
const OWNER_TAG = `<qqbot-at-user id="${OWNER_ID}" />`;

function ownerFormat(reply, targets) {
  return formatGroupProactiveReply(PEER, reply, { ownerMentionId: OWNER_ID, ...(targets ? { targets } : {}) });
}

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

test('主动群回复：大肥鱼写 @小鲸 / @主人 / 两个都写 → 各自转真 mention', () => {
  assert.deepEqual(ownerFormat('@小鲸 上午好'), {
    text: `${MENTION} 上午好`, selfAt: true, fallback: false, mentioned: { peer: true, owner: false },
  });
  assert.deepEqual(ownerFormat('@主人 报表我看了'), {
    text: `${OWNER_TAG} 报表我看了`, selfAt: false, fallback: false, mentioned: { peer: false, owner: true },
  });
  assert.deepEqual(ownerFormat('@小鲸 @主人 晚上好'), {
    text: `${MENTION} ${OWNER_TAG} 晚上好`, selfAt: true, fallback: false, mentioned: { peer: true, owner: true },
  });
  assert.deepEqual(ownerFormat('@主人、＠小鲸，晚上好'), {
    text: `${OWNER_TAG} ${MENTION}，晚上好`, selfAt: true, fallback: false, mentioned: { peer: true, owner: true },
  });
  assert.deepEqual(ownerFormat('**@主人**：喝茶吗'), {
    text: `${OWNER_TAG}：喝茶吗`, selfAt: false, fallback: false, mentioned: { peer: false, owner: true },
  });
  assert.deepEqual(ownerFormat('@小鲸和@主人 一起晚上好'), {
    text: `${MENTION} ${OWNER_TAG} 一起晚上好`, selfAt: true, fallback: false, mentioned: { peer: true, owner: true },
  });
});

test('主动群回复：她一个 @ 都没写，才按目标兜底；老调用仍默认 @小鲸', () => {
  assert.deepEqual(ownerFormat('听得到', ['owner']), {
    text: `${OWNER_TAG} 听得到`, selfAt: false, fallback: true, mentioned: { peer: false, owner: true },
  });
  assert.deepEqual(ownerFormat('听得到', ['peer', 'owner']), {
    text: `${MENTION} ${OWNER_TAG} 听得到`, selfAt: false, fallback: true, mentioned: { peer: true, owner: true },
  });
  const legacy = formatGroupProactiveReply(PEER, '听得到');
  assert.deepEqual(legacy, {
    text: `${MENTION} 听得到`, selfAt: false, fallback: true, mentioned: { peer: true, owner: false },
  });
  // 她自己写了就尊重她写的，上游 targets 不能改口。
  assert.deepEqual(ownerFormat('@主人 听得到', ['peer']), {
    text: `${OWNER_TAG} 听得到`, selfAt: false, fallback: false, mentioned: { peer: false, owner: true },
  });
});

test('主动群回复：只在句首生效，不误伤别的名字、句中 @、缺主人 id', () => {
  assert.equal(ownerFormat('回 @主人 一下', ['owner']).text, `${OWNER_TAG} 回 @主人 一下`);
  assert.equal(ownerFormat('回 @主人 一下', ['owner']).fallback, true);
  assert.equal(ownerFormat('@小鲸鱼 你好', ['owner']).text, `${OWNER_TAG} @小鲸鱼 你好`);
  assert.equal(ownerFormat('@主人 你好').text, `${OWNER_TAG} 你好`);
  assert.throws(() => formatGroupProactiveReply(PEER, '@主人 你好'), /member_openid/);
  assert.throws(() => formatGroupProactiveReply(PEER, '嗨', { targets: ['owner'] }), /member_openid/);
});

function loadRenderer(mentions) {
  const code = fs.readFileSync(new URL('../compat/render-qq-mention-markdown.template.js', import.meta.url), 'utf8')
    .replace('/*__MENTIONS__*/{}', JSON.stringify(mentions));
  return new Function(`${code}; return renderQqMentionMarkdown;`)();
}

test('dsh-im renderer：只在群聊把配置里的 @昵称 转真 mention', () => {
  const render = loadRenderer({ '@大肥鱼': '4FC81C83F6BAC4D74654A19C2408B587' });
  const target = { scope: 'group' };
  assert.equal(render('@大肥鱼 你好', target), '<qqbot-at-user id="4FC81C83F6BAC4D74654A19C2408B587" /> 你好');
  assert.equal(render('辛苦 @大肥鱼 了', target), '辛苦 <qqbot-at-user id="4FC81C83F6BAC4D74654A19C2408B587" /> 了');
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

test('主动群聊接口：POST 把正文交给桥，并回 messageId / selfAt', async () => {
  let seen = '';
  const { status, json } = await callApi(async (text) => {
    seen = text;
    return { ok: true, messageId: 'ROBOT1.0_x', selfAt: true, sent: '<qqbot-at-user id="X" /> 嗨' };
  }, { body: JSON.stringify({ text: '  @小鲸 嗨  ' }) });
  assert.equal(status, 200);
  assert.equal(seen, '@小鲸 嗨');
  assert.equal(json.ok, true);
  assert.equal(json.messageId, 'ROBOT1.0_x');
  assert.equal(json.selfAt, true);
});

test('主动群聊接口：targets 只透传 peer/owner 白名单，缺省时不传第二参', async () => {
  let seenOptions = 'unset';
  const res = await callApi(async (_text, options) => {
    seenOptions = options;
    return { ok: true };
  }, { body: JSON.stringify({ text: '嗨', targets: ['owner', 'owner', 'admin', 'peer'] }) });
  assert.equal(res.status, 200);
  assert.deepEqual(seenOptions, { targets: ['owner', 'peer'] });
  await callApi(async (_text, options) => {
    seenOptions = options;
    return { ok: true };
  }, { body: JSON.stringify({ text: '嗨', targets: [] }) });
  assert.equal(seenOptions, undefined);
  await callApi(async (_text, options) => {
    seenOptions = options;
    return { ok: true };
  }, { body: JSON.stringify({ text: '嗨' }) });
  assert.equal(seenOptions, undefined);
});

test('主动群聊接口：前缀剥不剥都认；方法、正文、JSON 错误都显式报', async () => {
  const ok = await callApi(async () => ({ ok: true }), {
    url: '/api/group-proactive',
    body: JSON.stringify({ text: '在吗' }),
  });
  assert.equal(ok.status, 200);
  for (const url of [
    '/dsh-bots-chart/api/group-proactive',
    '/dsh-qq-bots/api/group-proactive',
    '/dsh-qq-bots',
    '/dsh-bots-chart',
  ]) {
    const prefix = await callApi(async () => ({ ok: true }), { url, body: JSON.stringify({ text: '在吗' }) });
    assert.equal(prefix.status, url.endsWith('group-proactive') ? 200 : 404, url);
  }
  assert.equal((await callApi(async () => ({ ok: true }), { method: 'GET', body: '' })).status, 405);
  assert.equal((await callApi(async () => ({ ok: true }), { body: '{}' })).status, 400);
  assert.equal((await callApi(async () => ({ ok: true }), { body: '{oops' })).status, 400);
  assert.equal((await callApi(async () => ({ ok: true }), { url: '/api/nope', body: '{}' })).status, 404);
});

test('主动群聊接口：桥报错回 502 + 可读原因，不假装成功', async () => {
  const { status, json } = await callApi(async () => {
    throw new Error('大肥鱼 QQ 群主动消息发送失败：quota');
  }, { body: JSON.stringify({ text: '@小鲸 嗨' }) });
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
