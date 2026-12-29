window.__ModuleLoader__.load({
  id: "dsh-bots-chart",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require("react");
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const CSS = `
[data-dsh-bots-chart]{--bc-accent:var(--dsw-alias-brand-primary-new-colorprimary-new-color,#4176e6);--bc-on-accent:var(--dsw-alias-label-on-color,#fff);color:var(--dsw-alias-label-primary,#1f2329);font-size:13px;line-height:20px}
[data-dsh-bots-chart] *{box-sizing:border-box}
[data-dsh-bots-chart] .bc-section{padding:20px 0;border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1))}
[data-dsh-bots-chart] .bc-section:first-of-type{padding-top:2px;border-top:0}
[data-dsh-bots-chart] .bc-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 0 12px;flex-wrap:wrap}
[data-dsh-bots-chart] .bc-title{margin:0;font-size:14px;line-height:22px;font-weight:600}
[data-dsh-bots-chart] .bc-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 18px}
[data-dsh-bots-chart] .bc-field{display:flex;flex-direction:column;gap:6px;min-width:0}
[data-dsh-bots-chart] .bc-span{grid-column:1/-1}
[data-dsh-bots-chart] .bc-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#646a73)}
[data-dsh-bots-chart] .bc-input{width:100%;height:32px;padding:0 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font:inherit;outline:none}
[data-dsh-bots-chart] .bc-input:focus{border-color:var(--bc-accent,#4176e6)}
[data-dsh-bots-chart] .bc-input::placeholder{color:var(--dsw-alias-label-tertiary,#8f959e)}
[data-dsh-bots-chart] .bc-hint{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#8f959e)}
[data-dsh-bots-chart] .bc-btn{height:30px;padding:0 12px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font:inherit;cursor:pointer;white-space:nowrap}
[data-dsh-bots-chart] .bc-btn:hover{background:var(--dsw-alias-bg-skeleton,rgba(0,0,0,.04))}
[data-dsh-bots-chart] .bc-btn.primary{border-color:transparent;background:var(--bc-accent,#4176e6);color:var(--bc-on-accent,#fff)}
[data-dsh-bots-chart] .bc-btn:disabled{opacity:.5;cursor:default}
[data-dsh-bots-chart] .bc-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
[data-dsh-bots-chart] .bc-toggle{display:inline-flex;align-items:center;gap:8px;cursor:pointer;user-select:none}
[data-dsh-bots-chart] .bc-box{position:relative;width:34px;height:20px;border-radius:999px;background:var(--dsw-alias-border-l2,rgba(0,0,0,.2));transition:background .15s;flex:none}
[data-dsh-bots-chart] .bc-box.on{background:var(--bc-accent,#4176e6)}
[data-dsh-bots-chart] .bc-knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left .15s}
[data-dsh-bots-chart] .bc-box.on .bc-knob{left:16px}
[data-dsh-bots-chart] .bc-status{min-height:20px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#646a73)}
[data-dsh-bots-chart] .bc-status.error{color:#d92d20}
[data-dsh-bots-chart] .bc-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;word-break:break-all}
[data-dsh-bots-chart] .bc-pill{display:inline-flex;align-items:center;gap:6px;padding:1px 8px;border-radius:999px;background:var(--dsw-alias-bg-skeleton,rgba(0,0,0,.05));font-size:12px;white-space:nowrap}
[data-dsh-bots-chart] .bc-pill.ok{color:#067647;background:rgba(18,183,106,.12)}
[data-dsh-bots-chart] .bc-pill.warn{color:#b54708;background:rgba(247,144,9,.14)}
[data-dsh-bots-chart] .bc-pill.bad{color:#b42318;background:rgba(240,68,56,.12)}
[data-dsh-bots-chart] .bc-stats{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:8px;margin:12px 0}
[data-dsh-bots-chart] .bc-stat{padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-skeleton,rgba(0,0,0,.04))}
[data-dsh-bots-chart] .bc-stat b{display:block;font-size:18px;line-height:24px;font-weight:600}
[data-dsh-bots-chart] .bc-stat span{font-size:12px;color:var(--dsw-alias-label-secondary,#646a73)}
[data-dsh-bots-chart] .bc-list{display:flex;flex-direction:column;gap:6px;margin:0;padding:0;list-style:none}
[data-dsh-bots-chart] .bc-kv{display:flex;gap:10px;align-items:baseline;font-size:13px}
[data-dsh-bots-chart] .bc-kv > span:first-child{flex:none;width:84px;color:var(--dsw-alias-label-secondary,#646a73)}
[data-dsh-bots-chart] .bc-kv > span:last-child{min-width:0;word-break:break-word}
[data-dsh-bots-chart] .bc-alert{margin:0 0 12px;padding:8px 10px;border-radius:8px;font-size:12px;line-height:18px;color:#b54708;background:rgba(247,144,9,.14)}
[data-dsh-bots-chart] .bc-peer{display:grid;grid-template-columns:minmax(0,0.8fr) minmax(0,1.4fr) minmax(0,1.2fr) auto;gap:8px;align-items:center}
[data-dsh-bots-chart] .bc-footer{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-top:16px;border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));flex-wrap:wrap}
@media (max-width:640px){[data-dsh-bots-chart] .bc-stats{grid-template-columns:repeat(3,minmax(0,1fr))}[data-dsh-bots-chart] .bc-peer{grid-template-columns:1fr 1fr}}
`;

    function useStyle() {
      useEffect(() => {
        if (typeof document === 'undefined' || document.getElementById('dsh-bots-chart-style')) return;
        const style = document.createElement('style');
        style.id = 'dsh-bots-chart-style';
        style.textContent = CSS;
        document.head.appendChild(style);
      }, []);
    }

    function apiConfig() {
      const injected = globalThis.__DSH_BOTS_CHART_SETTINGS__;
      if (!injected || typeof injected.url !== 'string') return null;
      try {
        const url = new URL(injected.url);
        const token = url.searchParams.get('token') || '';
        if (!token) return null;
        // 始终走当前页面同源路径：DSH Desktop 页面是 dsh-app://app，而宿主注入的 url
        // 写的是 127.0.0.1:<随机端口>。跨源直接请求本机端口会被 CORS 拦成 Failed to fetch；
        // 同源相对路径由桌面外壳带认证转发到宿主（浏览器里当前 origin 本来也是宿主）。
        const base = url.pathname.replace(/\/+$/, '') + '/api';
        return { token, base };
      } catch {
        return null;
      }
    }

    async function apiCall(api, action, body) {
      const res = await fetch(api.base + action, {
        method: body === undefined ? 'GET' : 'POST',
        cache: 'no-store',
        headers: body === undefined
          ? { 'x-bots-chart-token': api.token }
          : { 'x-bots-chart-token': api.token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    }

    function fmtTime(iso) {
      if (!iso) return '—';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      try {
        return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
      } catch {
        return d.toISOString();
      }
    }

    const names = (list) => (list || []).map((key) => (key === 'peer' ? '小鲸' : key === 'owner' ? '主人' : key)).join('、') || '无';

    function normalizeDraft(config) {
      return {
        enabled: config.enabled !== false,
        appId: config.appId || '',
        petId: config.petId || 'main',
        allowedBotPeers: (config.allowedBotPeers || []).map((peer) => ({
          name: peer.name || '',
          openid: peer.openid || '',
          mentionId: peer.mentionId || '',
        })),
      };
    }

    function Field(props) {
      return h('div', { className: 'bc-field' + (props.span ? ' bc-span' : '') },
        h('label', { className: 'bc-label' }, props.label),
        props.children,
        props.hint ? h('p', { className: 'bc-hint' }, props.hint) : null);
    }

    function Pill(props) {
      return h('span', { className: 'bc-pill' + (props.tone ? ' ' + props.tone : '') }, props.children);
    }

    function CompatPill({ compat }) {
      const map = {
        patched: ['已打补丁', 'ok'],
        partial: ['部分打过补丁', 'warn'],
        unpatched: ['未打补丁', 'warn'],
        'not-installed': ['未安装 dsh-im', ''],
      };
      const entry = map[compat] || [compat || '未知', 'warn'];
      return h(Pill, { tone: entry[1] }, '小鲸侧 dsh-im 兼容层：' + entry[0]);
    }

    function kv(label, value, mono) {
      return h('div', { className: 'bc-kv', key: label },
        h('span', null, label),
        h('span', { className: mono ? 'bc-mono' : undefined }, value));
    }

    function StatusSection({ status, configInfo, busy, onReconnect }) {
      const s = status;
      const counts = s.counts || {};
      const t = s.proactiveToday || {};
      const receipts = Array.isArray(s.proactiveReceipts) ? [...s.proactiveReceipts].reverse() : [];
      const peerNames = s.allowedPeers && s.allowedPeers.length ? s.allowedPeers.join('、') : '无';
      const statusPills = [
        h(Pill, { key: 'conn', tone: s.connected ? 'ok' : 'warn' }, s.connected ? 'QQ 桥在线' : 'QQ 桥离线'),
        h(Pill, { key: 'cfg', tone: s.configured ? 'ok' : '' }, s.configured ? '配置就绪' : (s.enabled ? '配置未完成' : '已停用')),
        h(Pill, { key: 'ver' }, 'v' + s.version),
      ];
      const stats = [
        ['收到', counts.received], ['回复', counts.replied], ['忽略', counts.ignored],
        ['失败', counts.failed], ['主动私聊', counts.proactive], ['主动群聊', counts.proactiveGroup],
      ];
      return h('div', { className: 'bc-section' },
        h('div', { className: 'bc-head' },
          h('h3', { className: 'bc-title' }, '运行状态'),
          h('div', { className: 'bc-row' },
            statusPills,
            h('button', { className: 'bc-btn', type: 'button', disabled: busy !== '', onClick: onReconnect },
              busy === 'restart' ? '重连中…' : '重新连接'))),
        h('div', { className: 'bc-stats' },
          stats.map(([label, value]) => h('div', { className: 'bc-stat', key: label },
            h('b', null, Number.isFinite(value) ? value : 0),
            h('span', null, label)))),
        h('div', { className: 'bc-list', style: { gap: '4px' } },
          kv('连接', s.connected ? ('在线' + (s.lastReadyAt ? '（最近就绪 ' + fmtTime(s.lastReadyAt) + '）' : '')) : (s.configured ? '当前离线，正在重连或等待重连…' : (s.enabled ? '未连接：AppID / AppSecret 还没填全' : '已停用：QQ 桥不会连接'))),
          kv('最近回复', fmtTime(s.lastReplyAt)),
          kv('主人认领', s.claimed && s.claimed.owner ? '已认领' : '未认领：让大肥鱼先在 QQ 私聊里收到你一条消息'),
          kv('小群认领', s.claimed && s.claimed.group ? '已认领' : '未认领：先在三人小群里 @ 大肥鱼一次'),
          kv('白名单', peerNames),
          kv('今日主动', '（' + (t.day || '—') + '）私聊 ' + (t.owner || 0) + ' 条｜群聊 ' + (t.group || 0) + ' 条（@小鲸 ' + (t.groupMentionedPeer || 0) + '、@主人 ' + (t.groupMentionedOwner || 0) + (t.groupFallback ? '、旧协议兜底 ' + t.groupFallback : '') + '）'),
          s.lastError ? kv('最近错误', fmtTime(s.lastErrorAt) + ' · ' + s.lastError) : null,
          s.lastProactiveError ? kv('主动私聊错误', s.lastProactiveError) : null,
          s.lastGroupProactiveError ? kv('主动群聊错误', s.lastGroupProactiveError) : null),
        h('div', { style: { marginTop: '14px' } },
          h('div', { className: 'bc-label', style: { marginBottom: '6px' } }, '最近主动回执（新 → 旧，最多 5 条）'),
          receipts.length === 0
            ? h('p', { className: 'bc-hint' }, '暂无主动回执。')
            : h('ul', { className: 'bc-list' },
              receipts.map((r, i) => {
                const who = r.kind === 'owner'
                  ? '私聊主人'
                  : '群聊｜请求：' + (r.requested && r.requested.length ? names(r.requested) : '未指定（旧协议）') + '｜实际 @：' + names(r.mentioned);
                const detail = r.kind === 'owner'
                  ? '对象：主人'
                  : '来源：' + (r.source === 'targets' ? '结构化 targets（桥统一生成真 @）' : r.fallback ? '旧协议：桥按目标兜底' : '旧协议：正文自己写的 @');
                return h('li', { key: i, style: { padding: '6px 10px', borderRadius: '8px', background: 'var(--dsw-alias-bg-skeleton,rgba(0,0,0,.04))' } },
                  h('div', null, fmtTime(r.at) + ' · ' + who),
                  h('div', { className: 'bc-hint' }, detail + ' · messageId：' + (r.messageId || '平台未返回')));
              }))),
        h('div', { className: 'bc-row', style: { marginTop: '14px' } }, h(CompatPill, { compat: s.compat })),
        h('p', { className: 'bc-hint', style: { marginTop: '8px' } },
          '配置文件：', h('span', { className: 'bc-mono' }, (configInfo && configInfo.path) || (s.profileDir ? s.profileDir + '\\dsh-pet-qq.config.json' : '—'))));
    }

    function SettingsTab() {
      useStyle();
      const apiRef = useRef(null);
      const dirtyRef = useRef(false);
      const [draft, setDraft] = useState(null);
      const [meta, setMeta] = useState(null);
      const [status, setStatus] = useState(null);
      const [secret, setSecret] = useState('');
      const [busy, setBusy] = useState('');
      const [notice, setNotice] = useState('');
      const [error, setError] = useState('');
      const [dirty, setDirty] = useState(false);

      const markDirty = () => {
        if (!dirtyRef.current) {
          dirtyRef.current = true;
          setDirty(true);
        }
        if (notice) setNotice('');
        if (error) setError('');
      };

      const load = useCallback(async (reset) => {
        const api = apiRef.current || apiConfig();
        if (!api) {
          setError('没有拿到设置接口（插件可能刚加载完）。刷新页面或重开插件页再试。');
          return;
        }
        apiRef.current = api;
        try {
          const data = await apiCall(api, '/state');
          setStatus(data.status);
          setMeta(data.config);
          if (reset || !dirtyRef.current) {
            setDraft(normalizeDraft(data.config));
            setError('');
            if (reset) {
              dirtyRef.current = false;
              setDirty(false);
            }
          }
        } catch (e) {
          if (reset || !dirtyRef.current) setError(String(e.message || e));
        }
      }, []);

      useEffect(() => {
        void load(true);
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          void load(false);
        }, 4000);
        return () => clearInterval(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);

      if (!draft || !meta || !status) {
        return h('div', { 'data-dsh-bots-chart': true, className: 'bc-section' },
          h('div', { className: 'bc-status' + (error ? ' error' : '') }, error || '加载中…'),
          error ? h('div', { style: { marginTop: '10px' } },
            h('button', { className: 'bc-btn', type: 'button', onClick: () => { setError(''); void load(true); } }, '重新加载')) : null);
      }

      const update = (patch) => {
        setDraft((current) => ({ ...current, ...patch }));
        markDirty();
      };
      const updatePeer = (index, field, value) => {
        setDraft((current) => ({
          ...current,
          allowedBotPeers: current.allowedBotPeers.map((peer, i) => (i === index ? { ...peer, [field]: value } : peer)),
        }));
        markDirty();
      };
      const addPeer = () => {
        setDraft((current) => ({ ...current, allowedBotPeers: [...current.allowedBotPeers, { name: '', openid: '', mentionId: '' }] }));
        markDirty();
      };
      const removePeer = (index) => {
        setDraft((current) => ({ ...current, allowedBotPeers: current.allowedBotPeers.filter((_, i) => i !== index) }));
        markDirty();
      };

      const reload = async () => {
        setBusy('reload'); setNotice(''); setError('');
        dirtyRef.current = false;
        setDirty(false);
        setSecret('');
        await load(true);
        setNotice('已重新读取配置文件');
        setBusy('');
      };

      const save = async () => {
        const api = apiRef.current;
        if (!api) return;
        setBusy('save'); setNotice(''); setError('');
        try {
          const payload = {
            enabled: Boolean(draft.enabled),
            appId: String(draft.appId || '').trim(),
            petId: String(draft.petId || '').trim(),
            allowedBotPeers: draft.allowedBotPeers.map((peer) => ({
              name: String(peer.name || '').trim(),
              openid: String(peer.openid || '').trim(),
              mentionId: String(peer.mentionId || '').trim(),
            })),
          };
          if (secret.trim()) payload.appSecret = secret.trim();
          const data = await apiCall(api, '/config', payload);
          setStatus(data.status);
          setMeta(data.config);
          setDraft(normalizeDraft(data.config));
          setSecret('');
          dirtyRef.current = false;
          setDirty(false);
          if (!data.changed) setNotice('没有改动，配置保持原样。');
          else if (!data.config.enabled) setNotice('已保存，QQ 桥已停用。');
          else setNotice(data.restarted ? '已保存，正在用新配置重新连接 QQ 桥…' : '已保存（QQ 桥未重连）。');
          setTimeout(() => { void load(false); }, 1500);
        } catch (e) {
          setError(String(e.message || e));
        } finally {
          setBusy('');
        }
      };

      const reconnect = async () => {
        const api = apiRef.current;
        if (!api) return;
        setBusy('restart'); setNotice(''); setError('');
        try {
          const data = await apiCall(api, '/restart', {});
          setStatus(data.status);
          setMeta(data.config);
          setNotice(data.restarted ? '已重新读取配置，正在重连 QQ 桥…' : 'QQ 桥已停止（插件卸载中）。');
          setTimeout(() => { void load(false); }, 1500);
        } catch (e) {
          setError(String(e.message || e));
        } finally {
          setBusy('');
        }
      };

      const fileBroken = meta.valid === false;
      return h('div', { 'data-dsh-bots-chart': true, className: 'bc-section' },
        h(StatusSection, { status, configInfo: { path: meta.path || (status.profileDir ? status.profileDir + '\\dsh-pet-qq.config.json' : '') }, busy, onReconnect: reconnect }),

        h('div', { className: 'bc-section' },
          h('div', { className: 'bc-head' },
            h('h3', { className: 'bc-title' }, 'QQ 机器人配置'),
            h('div', { className: 'bc-row' },
              dirty ? h('span', { className: 'bc-pill warn' }, '有未保存的改动') : null)),
          fileBroken ? h('div', { className: 'bc-alert' },
            '配置文件无法解析（' + (meta.fileError || '格式错误') + '）。' + (meta.path ? '路径：' + meta.path + '。' : '') + '为避免覆盖，修好或移走这个文件之前这里的保存会被拒绝。') : null,
          h('p', { className: 'bc-hint', style: { marginBottom: '14px' } },
            '配置存放在本机 profile 目录的 dsh-pet-qq.config.json，和 QQ 桥读的是同一份文件。保存后立即生效；改了连接相关设置会自动重连。'),

          h('div', { className: 'bc-grid' },
            h('div', { className: 'bc-field bc-span' },
              h('label', { className: 'bc-toggle', onClick: () => update({ enabled: !draft.enabled }) },
                h('span', { className: 'bc-box' + (draft.enabled ? ' on' : '') }, h('span', { className: 'bc-knob' })),
                h('span', null, '启用 QQ 桥')),
              h('p', { className: 'bc-hint' }, '关掉后 QQ 桥停止连接，已认领关系和计数保留；工具会提示桥未启用。')),

            h(Field, { label: 'AppID', hint: 'QQ 开放平台机器人资料里的 AppID。' },
              h('input', {
                className: 'bc-input', type: 'text', value: draft.appId, spellCheck: false, autoComplete: 'off',
                placeholder: 'QQ 机器人 AppID',
                onChange: (event) => update({ appId: event.target.value }),
              })),
            h(Field, { label: 'AppSecret', hint: '只写在本机配置里，页面永远不回显原文。' },
              h('input', {
                className: 'bc-input', type: 'password', value: secret, spellCheck: false, autoComplete: 'new-password',
                placeholder: meta.appSecretSet ? '已设置（留空保持不变）' : '未设置',
                onChange: (event) => { setSecret(event.target.value); markDirty(); },
              })),
            h(Field, { label: '桌宠 id', hint: '默认 main（大肥鱼）。只能包含字母、数字、下划线和短横线。' },
              h('input', {
                className: 'bc-input', type: 'text', value: draft.petId, spellCheck: false, autoComplete: 'off',
                placeholder: 'main',
                onChange: (event) => update({ petId: event.target.value }),
              })),
            h('div', { className: 'bc-field bc-span' },
              h('span', { className: 'bc-label' }, '伙伴 bot 白名单（群聊里只放行这些机器人）'),
              draft.allowedBotPeers.length === 0
                ? h('p', { className: 'bc-hint' }, '没有伙伴 bot：群聊里其他机器人的消息会被忽略，主动群聊也找不到可 @ 的伙伴。')
                : h('div', { className: 'bc-list', style: { gap: '8px' } },
                  draft.allowedBotPeers.map((peer, index) => h('div', { className: 'bc-peer', key: index },
                    h('input', { className: 'bc-input', type: 'text', value: peer.name, placeholder: '名字（如 小鲸）', spellCheck: false, autoComplete: 'off', onChange: (event) => updatePeer(index, 'name', event.target.value) }),
                    h('input', { className: 'bc-input', type: 'text', value: peer.openid, placeholder: '对方 openid', spellCheck: false, autoComplete: 'off', onChange: (event) => updatePeer(index, 'openid', event.target.value) }),
                    h('input', { className: 'bc-input', type: 'text', value: peer.mentionId, placeholder: 'mentionId（可选，默认同 openid）', spellCheck: false, autoComplete: 'off', onChange: (event) => updatePeer(index, 'mentionId', event.target.value) }),
                    h('button', { className: 'bc-btn', type: 'button', title: '删除这个伙伴', onClick: () => removePeer(index) }, '删除')))),
              h('div', { className: 'bc-row', style: { marginTop: '4px' } },
                h('button', { className: 'bc-btn', type: 'button', disabled: draft.allowedBotPeers.length >= 20, onClick: addPeer }, '＋ 添加伙伴 bot'),
                h('span', { className: 'bc-hint' }, 'openid 是对方机器人视角下你的成员号；mentionId 留空则用 openid。'))),),

          h('div', { className: 'bc-footer', style: { marginTop: '16px' } },
            h('span', { className: 'bc-status' + (error ? ' error' : '') }, error || notice || (dirty ? '有改动尚未保存。' : '')),
            h('div', { className: 'bc-row' },
              h('button', { className: 'bc-btn', type: 'button', disabled: busy !== '', onClick: reload }, busy === 'reload' ? '读取中…' : '重新读取'),
              h('button', { className: 'bc-btn primary', type: 'button', disabled: busy !== '', onClick: save }, busy === 'save' ? '保存中…' : '保存设置')))));
    }

    function BundleConfig(props) {
      return props && props.view === 'page' ? h(SettingsTab) : null;
    }

    function apply(ctx) {
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: 'dsh-bots-chart',
      }, BundleConfig));
    }

    exports.apply = apply;
    exports.inject = ['slots'];
    return module.exports;
  },
});
