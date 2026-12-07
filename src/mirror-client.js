// 镜像式备份与恢复：备份整个 DSH 数据目录，恢复时整体写回。
window.__ModuleLoader__.load({
  id: 'dshm-backup',
  factory(require) {
    const { createElement: h, useEffect, useId, useRef, useState } = require('react');
    const { Button, Input } = require('@deepseek-ai/dsh-client-ui-primitives/client');
    const sectionId = 'dshm-backup';
    const endpoint = '/dshm-mirror/api';
    const cssId = `${sectionId}/Mirror.css`;
    const number = new Intl.NumberFormat('zh-CN');

    const css = `
      .dshmMirror{--r:14px;--pad:20px;min-width:0;max-width:620px;font-size:13px;line-height:1.6;
        color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
      .dshmMirror :is(h2,h3,p){margin:0}
      .dshmMirror h2{font-size:17px;font-weight:600}
      .dshmMirror h3{font-size:14px;font-weight:600}
      .dshmMirror .card{display:grid;gap:14px;padding:var(--pad);border:.5px solid var(--dsw-alias-border-l2);
        border-radius:var(--r);background:var(--dsw-alias-bg-layer-1);box-shadow:0 1px 2px rgb(0 0 0 / .04);
        margin-block-end:14px}
      .dshmMirror .note{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.55}
      .dshmMirror .field{display:grid;gap:6px;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}
      .dshmMirror .input{box-sizing:border-box;width:100%;min-height:38px;padding:7px 12px;font:inherit;font-size:13px;
        border-radius:9px;border:.5px solid var(--dsw-alias-border-l4);background:var(--dsw-alias-bg-layer-1);
        color:var(--dsw-alias-label-primary)}
      .dshmMirror .input:focus{border-color:var(--dsw-alias-state-business-primary);
        box-shadow:0 0 0 3px rgb(59 130 246 / .12);outline:none}
      .dshmMirror .row{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
      .dshmMirror .row button{min-height:36px;padding:0 16px;border-radius:9px;font-weight:500}
      .dshmMirror .overlay{position:fixed;inset-block-start:50%;inset-inline-start:50%;transform:translate(-50%,-50%);
        width:min(92vw,420px);z-index:2147483000;display:grid;gap:12px;padding:20px;border-radius:16px;
        background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l2);
        box-shadow:0 0 0 100vmax rgb(0 0 0 / .42),0 24px 60px rgb(0 0 0 / .28)}
      .dshmMirror .head{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
      .dshmMirror .phase{font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;
        color:var(--dsw-alias-label-secondary)}
      .dshmMirror .pct{font-size:18px;font-weight:600;font-variant-numeric:tabular-nums;
        color:var(--dsw-alias-state-business-primary)}
      .dshmMirror .track{height:8px;border-radius:999px;overflow:hidden;background:var(--dsw-alias-border-l2)}
      .dshmMirror .track>i{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-state-business-primary);
        transition:width .25s ease}
      .dshmMirror .foot{display:flex;gap:12px;font-size:11px;color:var(--dsw-alias-label-secondary)}
      .dshmMirror .result{display:grid;gap:10px;padding:16px;border-radius:var(--rr,14px);background:var(--dsw-alias-bg-layer-2)}
      .dshmMirror .ok{color:var(--dsw-alias-state-success-primary)}
      .dshmMirror .err{color:var(--dsw-alias-state-error-primary)}
      @media(pointer:coarse){.dshmMirror :is(.input,button){min-height:44px}}
    `;

    async function call(signal, body, token) {
      const headers = { Accept: 'application/json' };
      if (body) { headers['Content-Type'] = 'application/json'; headers['X-DSHM-Mirror-CSRF'] = token; }
      const response = await fetch(endpoint, {
        signal, headers, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      });
      const data = await response.json().catch(() => null);
      if (!data) throw new Error('服务没有返回有效结果。');
      return data;
    }

    async function progressOf(signal, token) {
      const response = await fetch(endpoint, {
        method: 'POST', signal, credentials: 'same-origin', cache: 'no-store',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-DSHM-Mirror-CSRF': token },
        body: JSON.stringify({ action: 'progress' }),
      });
      const data = await response.json().catch(() => null);
      return data ?? null;
    }

    function upload(file, token, onProgress) {
      return new Promise(resolve => {
        const request = new XMLHttpRequest();
        request.open('POST', endpoint, true);
        request.setRequestHeader('Content-Type', 'application/octet-stream');
        request.setRequestHeader('X-DSHM-Mirror-CSRF', token);
        request.setRequestHeader('X-DSHM-Mirror-Upload', '1');
        request.upload.onprogress = event => {
          if (event.lengthComputable) onProgress?.(event.loaded, event.total);
        };
        request.onload = () => {
          try { resolve(JSON.parse(request.responseText)); }
          catch { resolve({ ok: false, message: '上传失败。' }); }
        };
        request.onerror = () => resolve({ ok: false, message: '上传失败。' });
        request.send(file);
      });
    }

    function MirrorSettings() {
      const id = useId();
      const newPassword = useRef(null);
      const confirmPassword = useRef(null);
      const restorePassword = useRef(null);
      const [token, setToken] = useState('');
      const [pending, setPending] = useState(null);
      const [progress, setProgress] = useState(null);
      const [message, setMessage] = useState(null);
      const [result, setResult] = useState(null);
      const [file, setFile] = useState('');
      const [job, setJob] = useState(null);

      useEffect(() => {
        const controller = new AbortController();
        call(controller.signal).then(data => { if (data?.ok && typeof data.token === 'string') setToken(data.token); }).catch(() => {});
        return () => controller.abort();
      }, []);



      const take = ref => { const node = ref.current; if (!node) return ''; const value = node.value; node.value = ''; return value; };

      async function runJob(zone, body) {
        setPending(zone); setResult(null); setMessage(null); setProgress(null);
        try {
          const accepted = await call(undefined, body, token);
          if (!accepted?.jobId) { setResult(accepted ?? { ok: false, message: '未开始。' }); return; }
          for (;;) {
            await new Promise(resolve => setTimeout(resolve, 300));
            const state = await progressOf(undefined, token);
            if (state?.progress) setProgress(state.progress);
            setJob(state);
            if (state?.done) { setResult(state.result ?? { ok: false, message: '未完成。' }); break; }
          }
        } catch (error) {
          setMessage({ tone: 'err', text: error?.message ?? '操作未完成。' });
        } finally { setPending(null); }
      }

      async function backup() {
        if (pending) return;
        const password = take(newPassword);
        const confirm = take(confirmPassword);
        if ([...password].length < 12 || password !== confirm) {
          setMessage({ tone: 'err', text: '口令至少 12 个字符，且两次一致。' });
          return;
        }
        await runJob('backup', { action: 'backup', password });
      }

      async function pick(event) {
        const input = event.currentTarget;
        const picked = input.files?.[0];
        input.value = '';
        if (!picked) return;
        if (!/\.dshmbak$/iu.test(picked.name)) { setMessage({ tone: 'err', text: '请选择 .dshmbak 备份包。' }); return; }
        setPending('upload'); setMessage(null); setProgress(null);
        try {
          const data = await upload(picked, token, (done, total) => {
            setProgress({ phase: '接收', done, total, percent: total > 0 ? Math.round((done / total) * 1000) / 10 : 0 });
          });
          if (data?.ok) { setFile(data.name); setMessage({ tone: 'ok', text: `已选择：${picked.name}` }); }
          else setMessage({ tone: 'err', text: data?.message ?? '上传失败。' });
        } catch { setMessage({ tone: 'err', text: '上传失败，请重试。' }); }
        finally { setPending(null); }
      }

      async function restore() {
        if (pending || !file) return;
        const password = take(restorePassword);
        if (!password) return;
        await runJob('restore', { action: 'restore', file, password });
      }

      const pct = progress ? progress.percent : 0;

      return h('div', { className: 'dshmMirror' },
        h('div', { className: 'card' },
          h('div', null, h('h2', null, '备份与恢复'),
            h('p', { className: 'note' }, '镜像式备份：整个 DSH 数据目录（会话、附件、设置、个人数据、插件与依赖）。恢复后需重启 DSHM。'))),

        h('div', { className: 'card' },
          h('h3', null, '创建备份'),
          h('p', { className: 'note' }, '设置独立口令（至少 12 个字符）。备份包含登录凭据，请与口令分开保管。'),
          h('label', { className: 'field' }, '口令',
            h(Input, { ref: newPassword, className: 'input', type: 'password', maxLength: 256, autoComplete: 'new-password', disabled: Boolean(pending) })),
          h('label', { className: 'field' }, '确认口令',
            h(Input, { ref: confirmPassword, className: 'input', type: 'password', maxLength: 256, autoComplete: 'new-password', disabled: Boolean(pending) })),
          h('div', { className: 'row' },
            h(Button, { variant: 'primary', disabled: Boolean(pending) || !token, onClick: backup }, '创建备份'),
            message?.tone === 'err' ? h('span', { className: 'err' }, message.text) : null)),

        h('div', { className: 'card' },
          h('h3', null, '从备份恢复'),
          h('p', { className: 'note' }, '选择你保存的 .dshmbak。恢复分两段：解包（显示秒数）与写回（显示百分比）；完成后必须重启 DSHM。'),
          h('label', { className: 'field' }, '备份包',
            h('input', { type: 'file', accept: '.dshmbak', className: 'input', disabled: Boolean(pending), onChange: pick })),
          file ? h('label', { className: 'field' }, '口令',
            h(Input, { ref: restorePassword, className: 'input', type: 'password', maxLength: 256, autoComplete: 'off', disabled: Boolean(pending) })) : null,
          h('div', { className: 'row' },
            h(Button, { variant: 'primary', disabled: Boolean(pending) || !file || !token, onClick: restore }, '恢复'),
            message?.tone === 'ok' ? h('span', { className: 'ok' }, message.text) : null)),

        result ? h('div', { className: 'overlay', role: 'dialog', 'aria-modal': 'true' },
          h('div', { className: 'result' },
            h('strong', { className: result.ok ? 'ok' : 'err' },
              result.ok ? (result.restart ? '已恢复，请重启 DSHM' : '备份已创建') : (result.message ?? '未完成')),
            result.ok && result.files ? h('p', { className: 'note' }, `${number.format(result.files)} 个文件 · ${result.name ?? ''}`) : null,
            result.ok && result.restored !== undefined
              ? h('p', { className: 'note' }, `已写回 ${number.format(result.restored)} 个文件，跳过 ${number.format(result.skipped ?? 0)} 个`)
              : null,
            h('div', { className: 'row' }, h(Button, { variant: 'outline', onClick: () => setResult(null) }, '知道了')))) : null,

        pending ? h('div', { className: 'overlay', role: 'dialog', 'aria-modal': 'true' },
          h('div', { className: 'head' },
            h('span', { className: 'phase' }, pending === 'backup' ? '正在写入备份' : pending === 'restore' ? '正在恢复' : '正在接收文件'),
            h('span', { className: 'pct' }, `${number.format(pct)}%`)),
          h('div', { className: 'track' }, h('i', { style: { width: `${Math.max(2, Math.min(100, pct))}%` } })),
          h('div', { className: 'foot' },
            job && job.hasJob === false ? h('span', null, '任务未登记')
              : progress && progress.total ? h('span', null, `${number.format(progress.done)} / ${number.format(progress.total)}`)
                : h('span', null, progress?.phase === '解包'
                  ? `解包中 ${Math.max(0, Math.round((progress?.elapsedMs ?? 0) / 1000))} 秒（此阶段无百分比）`
                  : `进行中 ${Math.max(0, Math.round((progress?.elapsedMs ?? 0) / 1000))} 秒`),
            h('span', null, '请勿关闭此页'))) : null);
    }

    function apply(ctx) {
      if (!document.querySelector(`style[data-plugin-css="${cssId}"]`)) {
        const style = document.createElement('style');
        style.dataset.plugin = sectionId;
        style.dataset.pluginCss = cssId;
        style.textContent = css;
        document.head.appendChild(style);
        ctx.effect(() => () => style.remove(), 'dshm-backup: mirror styles');
      }
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section', id: sectionId, order: 55,
        label: () => '备份与恢复', locale: 'settings.dshmBackup',
      }, MirrorSettings)), 'dshm-backup: settings section');
    }

    return { apply, inject: ['slots'], [Symbol.toStringTag]: 'Module' };
  },
});