function renderQqMentionMarkdown(markdown, target) {
  if (!target || target.scope !== 'group' || typeof markdown !== 'string') return markdown;
  const MENTIONS = /*__MENTIONS__*/{};
  const pairs = Object.keys(MENTIONS).sort((a, b) => b.length - a.length).map((token) => [token, MENTIONS[token]]);
  if (!pairs.length) return markdown;
  let out = '';
  let i = 0;
  let fenceChar = '';
  let fenceLen = 0;
  while (i < markdown.length) {
    if (i === 0 || markdown[i - 1] === '\n') {
      // 缩进 4 空格 / 1 个 Tab 的整行是 Markdown 缩进代码块：原样跳过。
      if (!fenceChar) {
        let k = i;
        let cols = 0;
        while (k < markdown.length && markdown[k] !== '\n') {
          if (markdown[k] === ' ') cols += 1;
          else if (markdown[k] === '\t') cols += 4;
          else break;
          k += 1;
        }
        if (cols >= 4) {
          let end = markdown.indexOf('\n', i);
          if (end < 0) end = markdown.length;
          out += markdown.slice(i, end);
          i = end;
          continue;
        }
      }
      let j = i;
      while (j < markdown.length && markdown[j] === ' ' && j - i < 4) j++;
      const ch = markdown[j];
      if (ch === '`' || ch === '~') {
        let k = j;
        while (markdown[k] === ch) k++;
        const run = k - j;
        if (run >= 3) {
          if (!fenceChar) {
            fenceChar = ch;
            fenceLen = run;
          } else if (ch === fenceChar && run >= fenceLen) {
            fenceChar = '';
            fenceLen = 0;
          }
          out += markdown.slice(i, k);
          i = k;
          continue;
        }
      }
    }
    if (fenceChar) {
      out += markdown[i++];
      continue;
    }
    if (markdown[i] === '`') {
      let j = i;
      while (markdown[j] === '`') j++;
      const run = j - i;
      const ticks = markdown.slice(i, j);
      const close = markdown.indexOf(ticks, j);
      if (close >= 0) {
        out += markdown.slice(i, close + run);
        i = close + run;
        continue;
      }
    }
    let hit = '';
    for (const [token, id] of pairs) {
      if (markdown.startsWith(token, i)) {
        hit = '<qqbot-at-user id="' + id + '" />';
        i += token.length;
        break;
      }
    }
    if (hit) {
      out += hit;
      continue;
    }
    out += markdown[i++];
  }
  return out;
}
