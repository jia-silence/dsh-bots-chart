import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { formatPeerInput, formatPeerReply } from '../qq-bridge.js';

const PEER = { name: '小鲸', openid: 'OPENID_XIAOJING', mentionId: 'D3990D13DA03965738551ED100504EBE' };
const MENTION = '<qqbot-at-user id="D3990D13DA03965738551ED100504EBE" />';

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
