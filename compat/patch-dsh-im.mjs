#!/usr/bin/env node
// dsh-bots-chart · 小鲸侧 dsh-im 多 bot 兼容补丁（适用于 @xmanrui/dsh-im 5.14.1–5.16.2）。
// 配置、marker 和环境变量沿用旧名（dsh-qq-bots.* / DSH_QQ_BOTS_*），已装好的机器不用迁移。
//
// 做两件事：
//   1) 入站：QQ 群里的 bot 消息只在 @了本 bot 时放行；其它 bot 消息（含私聊）照旧丢弃。
//      能不能触发命令仍由 dsh-im 自己的 workspaces.json 访问策略决定，本脚本不碰它。
//   2) 出站：群里最终回复里显式写的 @<昵称> 转成 QQ 真 mention；代码块/行内代码不动，
//      私聊不动，绝不自动 @。昵称↔成员号来自本地配置（身份表），不写死在脚本里。
//
// 幂等；锚点对不上（dsh-im 升级换了代码）就直接报错、一个字节都不写。
// 用法：
//   DSH_PROFILE_DIR=C:/Users/you/.dsh/profiles/desktop node compat/patch-dsh-im.mjs
// 可选环境变量：DSH_QQ_BOTS_COMPAT_CONFIG（默认 <profile>/dsh-qq-bots.compat.json）、
//   DSH_QQ_BOTS_DSH_IM_DIR（只测试时指向 dsh-im 的临时副本）、DSH_QQ_BOTS_COMPAT_MARKER。
// 打完补丁后要在 DSH 里重载 @xmanrui/dsh-im（关→开，或重启 DSH）才会加载新代码。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function profileDir() {
  if (process.env.DSH_QQ_BOTS_PROFILE_DIR) return process.env.DSH_QQ_BOTS_PROFILE_DIR;
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR;
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'profiles', 'desktop');
}

function replaceExactly(text, oldText, newText, label) {
  const first = text.indexOf(oldText);
  if (first < 0) throw new Error(`锚点没找到：${label}（dsh-im 版本可能变了，未写入任何改动）`);
  if (text.indexOf(oldText, first + 1) >= 0) throw new Error(`锚点不唯一：${label}（dsh-im 版本可能变了，未写入任何改动）`);
  return text.slice(0, first) + newText + text.slice(first + oldText.length);
}

function replaceRegexExactly(text, regex, newText, label) {
  const matches = [...text.matchAll(regex)];
  if (matches.length !== 1) throw new Error(`锚点${matches.length ? '不唯一' : '没找到'}：${label}（dsh-im 版本可能变了，未写入任何改动）`);
  return text.replace(regex, newText);
}

function writeAtomic(target, text) {
  const tmp = `${target}.dsh-qq-bots-tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, target);
}

function loadMentions() {
  const configPath = process.env.DSH_QQ_BOTS_COMPAT_CONFIG || path.join(profileDir(), 'dsh-qq-bots.compat.json');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    throw new Error(`读不到身份表 ${configPath}：${error.message}。可复制 compat/dsh-im-compat.example.json 后填入 mentions。`);
  }
  const mentions = raw?.mentions;
  if (!mentions || typeof mentions !== 'object' || Array.isArray(mentions)) throw new Error('身份表缺少 mentions 对象');
  const entries = Object.entries(mentions);
  if (!entries.length) throw new Error('身份表 mentions 为空');
  for (const [token, id] of entries) {
    if (!token.startsWith('@') || token.length < 2) throw new Error(`mention 昵称要写成 @名字：${JSON.stringify(token)}`);
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,}$/.test(id)) throw new Error(`mention 成员号不合法：${token}`);
  }
  return { configPath, mentions };
}

const profile = profileDir();
const pkgDir = process.env.DSH_QQ_BOTS_DSH_IM_DIR || path.join(profile, 'node_modules', '@xmanrui', 'dsh-im');
const bundlePath = path.join(pkgDir, 'lib', 'index.js');
const markerPath = process.env.DSH_QQ_BOTS_COMPAT_MARKER || path.join(profile, 'dsh-qq-bots.compat-state.json');
const { configPath, mentions } = loadMentions();

let dshImVersion = 'unknown';
try {
  dshImVersion = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).version || dshImVersion;
} catch {
  /* 版本只用于记录 */
}

// 1. 运行时 bundle —— DSH 实际加载的那份。
const bundle = fs.existsSync(bundlePath) ? fs.readFileSync(bundlePath, 'utf8') : '';
if (!bundle) throw new Error(`找不到 dsh-im 运行时 bundle：${bundlePath}`);
let next = bundle;
const steps = {};

// 1a. 入站：群内且 addressed 的 bot 消息放行。
// 压缩后的 addressed 函数名也不写死，从唯一含 GROUP_AT_MESSAGE_CREATE 的判定函数抓。
const addressedShape = /function ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\)\{return!!\2&&\(\2\.kind!=="group"\|\|\2\[[^\]]+\]===!0\|\|\2\.rawEventType==="GROUP_AT_MESSAGE_CREATE"/g;
const addressedMatches = [...next.matchAll(addressedShape)];
if (addressedMatches.length !== 1) {
  throw new Error(`锚点${addressedMatches.length ? '不唯一' : '没找到'}：bundle addressed check（dsh-im 版本可能变了，未写入任何改动）`);
}
const addressedFn = addressedMatches[0][1];
const acceptPatched = /t\?\.senderIsBot===!0&&!\(t\?\.kind==="group"&&[A-Za-z_$][\w$]*\(t\)\)/g;
const acceptOld = /t\?\.senderIsBot===!0\|\|!\["c2c","group"\]\.includes\(t\?\.kind\)/g;
const processPatched = /t\.senderIsBot===!0&&!\(t\.kind==="group"&&[A-Za-z_$][\w$]*\(t\)\)/g;
const processOld = /t\.senderIsBot===!0\|\|!\["c2c","group"\]\.includes\(t\.kind\)/g;
if ([...next.matchAll(acceptPatched)].length === 1) steps.accept = 'already-present';
else {
  next = replaceRegexExactly(next, acceptOld, `(t?.senderIsBot===!0&&!(t?.kind==="group"&&${addressedFn}(t)))||!["c2c","group"].includes(t?.kind)`, 'bundle #accept');
  steps.accept = 'patched';
}
if ([...next.matchAll(processPatched)].length === 1) steps.process = 'already-present';
else {
  next = replaceRegexExactly(next, processOld, `(t.senderIsBot===!0&&!(t.kind==="group"&&${addressedFn}(t)))||!["c2c","group"].includes(t.kind)`, 'bundle #process');
  steps.process = 'patched';
}

// 1b. 出站：群回复分片前把显式 @昵称 转真 mention。
// dsh-im 每次发版都会重新压缩变量名（5.16.1 的 cu/Pg/jet 到 5.16.2 变成 yu/Ug/bN），
// 所以不写死压缩后的名字：按“带 passiveRepliesUsed 的 sendMarkdownReply 函数开头”抓稳定结构。
const chunkMarker = '.map(m=>({...m,markdown:renderQqMentionMarkdown(m.markdown,t)}))';
const chunkShape = /async function [A-Za-z_$][\w$]*\([^)]*?\{logger:[^}]*passiveRepliesUsed[^}]*\}=\{\}\)\{let r=([A-Za-z_$][\w$]*)\(o\),s=\[\],c=([A-Za-z_$][\w$]*)\(\)/g;
const helperShape = /async function [A-Za-z_$][\w$]*\([^)]*?\{logger:[^}]*passiveRepliesUsed[^}]*\}=\{\}\)\{let r=[A-Za-z_$][\w$]*\(o\)/g;
let helperAnchor = '';
if (next.includes(chunkMarker)) {
  steps.chunk = 'already-present';
} else {
  const matches = [...next.matchAll(chunkShape)];
  if (matches.length !== 1) {
    throw new Error(`锚点${matches.length ? '不唯一' : '没找到'}：bundle chunk call（dsh-im 版本可能变了，未写入任何改动）`);
  }
  const match = matches[0];
  const oldChunk = `let r=${match[1]}(o),s=[],c=${match[2]}()`;
  const newChunk = `let r=${match[1]}(o)${chunkMarker},s=[],c=${match[2]}()`;
  next = replaceExactly(next, oldChunk, newChunk, 'bundle chunk call');
  helperAnchor = match[0].slice(0, match[0].indexOf('{let r='));
  steps.chunk = 'patched';
}
if (!helperAnchor) {
  const helperMatches = [...next.matchAll(helperShape)];
  if (helperMatches.length !== 1) {
    throw new Error(`锚点${helperMatches.length ? '不唯一' : '没找到'}：bundle helper insert（dsh-im 版本可能变了，未写入任何改动）`);
  }
  helperAnchor = helperMatches[0][0];
}

let helper = fs.readFileSync(path.join(here, 'render-qq-mention-markdown.template.js'), 'utf8').trimEnd();
const helperMarker = '/*__MENTIONS__*/{}';
if (!helper.includes(helperMarker)) throw new Error('mention 模板缺少 MENTIONS 占位符');
helper = helper.replace(helperMarker, JSON.stringify(mentions));

const warnings = [];
// 身份表更新后（例如新增一个伙伴 bot），把已插入 helper 里的 MENTIONS 字面量刷新成当前配置。
function refreshHelperMentions(text, functionHead) {
  const re = new RegExp(`(${functionHead}[\\s\\S]*?const MENTIONS = )(\\{[^\\n]*?\\})(;)`);
  const match = text.match(re);
  if (!match) return null;
  if (match[2] === JSON.stringify(mentions)) return text;
  return text.replace(re, (_all, head, _old, tail) => `${head}${JSON.stringify(mentions)}${tail}`);
}

if (next.includes('function renderQqMentionMarkdown(')) {
  const refreshed = refreshHelperMentions(next, 'function renderQqMentionMarkdown\\(markdown, target\\) \\{');
  if (refreshed === null) {
    steps.helper = 'already-present';
    warnings.push('bundle 里已有的 renderer 与当前模板格式不一致（可能是旧版写死的 helper）；如行为不符请按 dsh-im 版本重打或手动升级');
  } else if (refreshed !== next) {
    next = refreshed;
    steps.helper = 'mentions-updated';
  } else {
    steps.helper = 'already-present';
  }
} else {
  next = replaceExactly(next, helperAnchor, `${helper}\n${helperAnchor}`, 'bundle helper insert');
  steps.helper = 'inserted';
}

if (steps.helper === 'already-present' && !next.includes(helper)) {
  warnings.push('bundle 里已有的 renderer 与当前模板/身份表不一致（可能是旧版写死的 helper，或身份表改过）；如行为不符请按 dsh-im 版本重打或手动升级');
}

const bundleChanged = next !== bundle;
if (bundleChanged) writeAtomic(bundlePath, next);
const bundleSha256 = createHash('sha256').update(Buffer.from(next, 'utf8')).digest('hex');

// 2. 可读源码镜像（运行时不用，只为下次重装/构建时对照；没有就跳过）。
const sourcePath = path.join(pkgDir, 'src', 'channels', 'qq', 'qq-bridge.mjs');
let sourceResult = 'absent';
if (fs.existsSync(sourcePath)) {
  let source = fs.readFileSync(sourcePath, 'utf8');
  const oldSourceAccept = `    if (!messageId || !sender || message?.senderIsBot === true
      || !['c2c', 'group'].includes(message?.kind)`;
  const newSourceAccept = `    if (!messageId || !sender
      || (message?.senderIsBot === true
        && !(message.kind === 'group' && isQqMessageAddressed(message)))
      || !['c2c', 'group'].includes(message?.kind)`;
  const oldSourceProcess = `    if (!messageId || !sender || message.senderIsBot === true) return;
    if (!['c2c', 'group'].includes(message.kind)) return;`;
  const newSourceProcess = `    if (!messageId || !sender
      || (message.senderIsBot === true
        && !(message.kind === 'group' && isQqMessageAddressed(message)))) return;
    if (!['c2c', 'group'].includes(message.kind)) return;`;
  let srcChanged = false;
  if (!source.includes(newSourceAccept)) {
    source = replaceExactly(source, oldSourceAccept, newSourceAccept, 'source #accept');
    srcChanged = true;
  }
  if (!source.includes(newSourceProcess)) {
    source = replaceExactly(source, oldSourceProcess, newSourceProcess, 'source #process');
    srcChanged = true;
  }
  if (srcChanged) writeAtomic(sourcePath, source);
  sourceResult = srcChanged ? 'patched' : 'already-present';
}

const markdownPath = path.join(pkgDir, 'src', 'channels', 'qq', 'markdown-reply.mjs');
let markdownResult = 'absent';
if (fs.existsSync(markdownPath)) {
  let markdown = fs.readFileSync(markdownPath, 'utf8');
  const oldChunksSource = '  const chunks = chunkMarkdownParts(text);';
  const newChunksSource = '  const chunks = chunkMarkdownParts(text).map((chunk) => ({\n    ...chunk,\n    markdown: renderQqMentionMarkdown(chunk.markdown, target),\n  }));';
  if (!markdown.includes('export function renderQqMentionMarkdown(')) {
    const exportHelper = helper.replace('function renderQqMentionMarkdown(', 'export function renderQqMentionMarkdown(');
    markdown = replaceExactly(markdown, oldChunksSource, newChunksSource, 'source markdown chunk call');
    markdown = replaceExactly(markdown,
      '/**\n * 以 markdown（msg_type=2）发送回复',
      `${exportHelper}\n\n/**\n * 以 markdown（msg_type=2）发送回复`,
      'source markdown helper insert');
    writeAtomic(markdownPath, markdown);
    markdownResult = 'patched';
  } else {
    const refreshed = refreshHelperMentions(markdown, 'export function renderQqMentionMarkdown\\(markdown, target\\) \\{');
    if (refreshed !== null && refreshed !== markdown) {
      writeAtomic(markdownPath, refreshed);
      markdownResult = 'mentions-updated';
    } else {
      markdownResult = 'already-present';
    }
  }
}

if (!process.env.DSH_QQ_BOTS_DSH_IM_DIR || process.env.DSH_QQ_BOTS_COMPAT_MARKER) {
  const marker = {
    patched: true,
    dshImVersion,
    bundleSha256,
    patchedAt: new Date().toISOString(),
    mentionTokens: Object.keys(mentions),
    steps,
    warnings,
  };
  writeAtomic(markerPath, JSON.stringify(marker, null, 2));
}

console.log(JSON.stringify({
  ok: true,
  dshImVersion,
  bundlePath,
  bundleChanged,
  bundleBytes: next.length,
  steps,
  source: sourceResult,
  markdown: markdownResult,
  identityTable: configPath,
  mentionTokens: Object.keys(mentions),
  warnings,
}, null, 2));
