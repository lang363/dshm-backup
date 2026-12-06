// Browser entry for the reinstall workflow; it replaces, not supplements, ./client.
window.__ModuleLoader__.load({
  id: 'dshm-backup',
  factory(require) {
    const { createElement: h, useEffect, useId, useRef, useState } = require('react');
    const { Button, Input, Tag } = require('@deepseek-ai/dsh-client-ui-primitives/client');
    const sectionId = 'dshm-backup';
    const endpoint = '/dshm-backup/api';
    const cssId = `${sectionId}/ReinstallSettings.css`;
    const number = new Intl.NumberFormat('zh-CN');
    const fraction = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
    const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
    const labels = new Map([
      ['sessions', '会话'], ['attachments', '附件'], ['plugins', '插件包'],
      ['schedule', '定时任务'], ['workspace', '工作区登记'], ['workspaceFiles', '工作区文件'],
      ['reviewedFiles', '已审查的独立配置文件'], ['config', '配置'], ['skills', '技能'],
      ['presets', '预设'], ['pluginRuntime', '运行时插件记录'], ['dshHome', '配置与数据文件'],
    ]);
    const statuses = new Map([
      ['included', ['已纳入', 'success']], ['partial', ['部分覆盖', 'warning']],
      ['missing', ['未发现', 'quiet']], ['excluded', ['不包含', 'neutral']], ['skipped', ['已跳过', 'warning']],
    ]);
    const css = `
      .dshmReinstall{--db-r:14px;--db-pad:20px;--db-gap:14px;--db-hair:var(--dsw-alias-border-l2);
        min-width:0;max-width:640px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.6;
        -webkit-font-smoothing:antialiased;overflow-wrap:anywhere}
      .dshmReinstall :is(h2,h3,p,ul,dl,dt,dd){margin:0}
      .dshmReinstall h2{font-size:17px;line-height:1.3;font-weight:600;letter-spacing:-.01em}
      .dshmReinstall h3{font-size:14px;line-height:1.3;font-weight:600;letter-spacing:.01em}
      .dshmReinstall .db-group{display:grid;gap:var(--db-gap);padding:var(--db-pad);
        border:.5px solid var(--db-hair);border-radius:var(--db-r);background:var(--dsw-alias-bg-layer-1);
        box-shadow:0 1px 2px rgb(0 0 0 / .04);margin-block-end:var(--db-gap)}
      .dshmReinstall .db-group:last-child{margin-block-end:0}
      .dshmReinstall .db-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
      .dshmReinstall .db-copy{display:grid;gap:4px;min-width:0}
      .dshmReinstall .db-note{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.55}
      .dshmReinstall .db-path{color:var(--dsw-alias-label-primary);font-size:12px;
        font-family:ui-monospace,SFMono-Regular,Menlo,monospace;padding:1px 6px;border-radius:6px;
        background:var(--dsw-alias-bg-layer-2);user-select:text}
      .dshmReinstall .db-chip{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;
        font-size:11px;font-weight:500;letter-spacing:.02em;background:var(--dsw-alias-bg-layer-2);
        color:var(--dsw-alias-label-secondary);white-space:nowrap}
      .dshmReinstall .db-chip[data-tone="ok"]{color:var(--dsw-alias-state-success-primary)}
      .dshmReinstall .db-chip[data-tone="warn"]{color:var(--dsw-alias-state-warning-primary)}
      .dshmReinstall .db-rule{height:.5px;background:var(--db-hair);margin-block:2px}
      .dshmReinstall .db-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
      .dshmReinstall .db-actions{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
      .dshmReinstall .db-actions button{min-height:36px;padding:0 16px;border-radius:9px;font-weight:500}
      .dshmReinstall .db-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr));gap:12px}
      .dshmReinstall .db-label{display:grid;gap:6px;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}
      .dshmReinstall .db-input,.dshmReinstall .db-select{box-sizing:border-box;width:100%;min-width:0;min-height:38px;
        padding:7px 12px;font:inherit;font-size:13px;border-radius:9px;border:.5px solid var(--dsw-alias-border-l4);
        background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);transition:border-color .15s,box-shadow .15s}
      .dshmReinstall .db-input:focus,.dshmReinstall .db-select:focus{border-color:var(--dsw-alias-state-business-primary);
        box-shadow:0 0 0 3px rgb(59 130 246 / .12);outline:none}
      .dshmReinstall .db-input:disabled,.dshmReinstall .db-select:disabled{opacity:.55}
      .dshmReinstall .db-progress{display:grid;gap:10px;padding:16px;border-radius:var(--db-r);
        background:var(--dsw-alias-bg-layer-2)}
      .dshmReinstall .db-progress-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
      .dshmReinstall .db-progress-phase{font-size:12px;font-weight:600;letter-spacing:.04em;
        text-transform:uppercase;color:var(--dsw-alias-label-secondary)}
      .dshmReinstall .db-progress-pct{font-size:18px;font-weight:600;font-variant-numeric:tabular-nums;
        letter-spacing:-.01em;color:var(--dsw-alias-state-business-primary)}
      .dshmReinstall .db-track{position:relative;height:8px;border-radius:999px;overflow:hidden;
        background:var(--dsw-alias-border-l2)}
      .dshmReinstall .db-track>i{position:absolute;inset-block:0;inset-inline-start:0;border-radius:999px;
        background:linear-gradient(90deg,var(--dsw-alias-state-business-primary),color-mix(in oklab,
          var(--dsw-alias-state-business-primary) 70%,white));transition:width .25s ease}
      .dshmReinstall .db-progress-foot{display:flex;gap:14px;flex-wrap:wrap;font-size:11px;
        color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
      .dshmReinstall .db-result{display:grid;gap:14px;padding:var(--db-pad);border-radius:var(--db-r);
        background:var(--dsw-alias-bg-layer-2);border:.5px solid var(--db-hair)}
      .dshmReinstall .db-result-head{display:flex;align-items:center;gap:9px;font-size:15px;font-weight:600}
      .dshmReinstall .db-dot{width:9px;height:9px;border-radius:50%;flex:none;
        background:var(--dsw-alias-state-success-primary);box-shadow:0 0 0 3px rgb(34 197 94 / .16)}
      .dshmReinstall .db-dot.warn{background:var(--dsw-alias-state-warning-primary);box-shadow:0 0 0 3px rgb(234 179 8 / .16)}
      .dshmReinstall .db-dot.fail{background:var(--dsw-alias-state-error-primary);box-shadow:0 0 0 3px rgb(239 68 68 / .16)}
      .dshmReinstall .db-counts{display:grid;grid-template-columns:repeat(auto-fit,minmax(8.5rem,1fr));
        gap:1px;background:var(--db-hair);border-radius:10px;overflow:hidden}
      .dshmReinstall .db-counts div{display:grid;gap:3px;padding:11px 14px;background:var(--dsw-alias-bg-layer-1)}
      .dshmReinstall .db-counts dt{font-size:11px;letter-spacing:.02em;color:var(--dsw-alias-label-secondary)}
      .dshmReinstall .db-counts dd{font-size:17px;font-weight:600;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
      .dshmReinstall .db-report{display:grid;gap:7px;list-style:none;padding:0;font-size:12px}
      .dshmReinstall .db-report li{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px;
        padding-block-start:7px;border-block-start:.5px solid var(--db-hair)}
      .dshmReinstall .db-report li:first-child{border-block-start:0;padding-block-start:0}
      .dshmReinstall summary{cursor:pointer;width:fit-content;max-width:100%;font-size:12px;font-weight:500;
        color:var(--dsw-alias-label-secondary);list-style:none}
      .dshmReinstall summary::-webkit-details-marker{display:none}
      .dshmReinstall summary::after{content:" ›";font-weight:600}
      .dshmReinstall details[open]>summary::after{content:" ⌄"}
      .dshmReinstall details[open]>summary{margin-block-end:10px}
      .dshmReinstall .db-error{color:var(--dsw-alias-state-error-primary);font-size:12px}
      .dshmReinstall .db-empty{display:grid;place-items:center;gap:6px;padding:22px;border-radius:var(--db-r);
        border:.5px dashed var(--dsw-alias-border-l4);color:var(--dsw-alias-label-secondary);font-size:12px;text-align:center}
      .dshmReinstall .db-progress.is-modal{position:fixed;inset-block-start:50%;inset-inline-start:50%;
        transform:translate(-50%,-50%);width:min(92vw,420px);z-index:2147483000;
        background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l2);
        box-shadow:0 0 0 100vmax rgb(0 0 0 / .42),0 24px 60px rgb(0 0 0 / .28)}
      @media(pointer:coarse){.dshmReinstall :is(.db-select,.db-input){font-size:16px;min-height:44px}
        .dshmReinstall .db-actions button{min-height:44px;padding:0 18px}}
    `;

    class RequestError extends Error {
      constructor(message, status, uncertain = false) {
        super(message);
        this.status = status;
        this.uncertain = uncertain;
      }
    }

    async function request(signal, body, csrf, upload = false, query) {
      const headers = { Accept: 'application/json' };
      if (body) {
        if (!nonempty(csrf)) throw new RequestError('请刷新备份包列表后重试。');
        headers['Content-Type'] = upload ? 'application/octet-stream' : 'application/json';
        headers['X-DSHM-Backup-CSRF'] = csrf;
        if (upload) headers['X-DSHM-Backup-Upload'] = '1';
      }
      const response = await fetch(`${endpoint}${query ? '?' + new URLSearchParams(query).toString() : ''}`, {
        signal, headers, credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
        ...(body ? { method: 'POST', body: upload ? body : JSON.stringify(body) } : {}),
      });
      const type = response.headers.get('Content-Type') || '';
      const data = type.split(';')[0].trim().toLowerCase() === 'application/json'
        ? await response.json().catch(() => null) : null;
      if (response.ok && data?.ok === true) return data;
      const fallback = response.status === 401 || response.status === 403
        ? '仅本机已登录的 DSHM 所有者可操作。请刷新备份包列表后重试。'
        : response.status === 404 ? '备份服务或所选文件不可用。请确认插件已启用，再刷新备份包列表。'
          : '备份服务没有返回有效结果。';
      const message = data?.message;
      const reflectsSecret = nonempty(message) && [body?.password, body?.confirmPassword, body?.preview, csrf]
        .some(secret => nonempty(secret) && message.includes(secret));
      throw new RequestError(data?.ok === false && nonempty(message) && !reflectsSecret ? message.slice(0, 1000) : fallback,
        response.status, response.ok || response.status >= 500 || data?.ok !== false);
    }

    // 每 700ms 轮询一次进度接口；操作结束或信号中断后停止。
    function watchProgress(signal, csrf, onState) {
      let running = true;
      const loop = async () => {
        while (running && !signal.aborted) {
          try {
            const data = await request(signal, null, csrf, false, { action: 'progress', csrf });
            if (!running || signal.aborted) return;
            onState(data?.ok ? data.progress ?? null : null);
            if (!data?.ok) running = false;
          } catch {
            running = false;
          }
          if (running && !signal.aborted) await new Promise(resolve => setTimeout(resolve, 700));
        }
        onState(null);
      };
      loop();
      return () => { running = false };
    }

    const nonempty = value => typeof value === 'string' && value.length > 0;
    const validName = value => nonempty(value) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.dshmbak$/u.test(value);
    const isCount = value => Number.isSafeInteger(value) && value >= 0;
    const countFields = [
      ['restoredSessions', '已导入会话'], ['existingSessions', '已有会话（未覆盖）'],
      ['failedSessions', '未能导入的会话'], ['restoredAttachments', '已恢复附件'],
      ['restoredHomeFiles', '已写回配置/数据'], ['updatedHomeFiles', '已按备份覆盖'],
      ['failedHomeFiles', '未能写回的文件'],
      ['attached', '已挂到工作区'], ['pluginPackages', '已写回插件包'],
      ['pluginFilesApplied', '已写回插件文件'], ['pluginFilesFailed', '插件写回失败'],
      ['restoredWorkspaceFiles', '已恢复工作区文件'], ['keptWorkspaceFiles', '单独保留的工作区文件'],
      ['keptPlugins', '单独保留的插件包'],
    ];
    const optionalCounts = new Set(['restoredWorkspaceFiles','restoredHomeFiles','updatedHomeFiles','failedHomeFiles','attached','pluginPackages','pluginFilesApplied','pluginFilesFailed']);
    const formatFiles = value => isCount(value) ? `${number.format(value)} 个文件` : '';
    const facts = (...values) => values.filter(Boolean).join(' · ');

    function sizeText(value) {
      if (!isCount(value)) return '';
      const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, value)) / 10));
      return `${fraction.format(value / 1024 ** unit)} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]}`;
    }

    function dateText(value) {
      const time = nonempty(value) ? Date.parse(value) : NaN;
      return Number.isFinite(time) ? date.format(time) : '';
    }

    function speedText(speed, unit) {
      if (!isCount(speed) || speed <= 0) return '';
      return unit === 'bytes' ? `${sizeText(speed)}/s` : `${number.format(speed)} 项/s`;
    }

    function timeText(ms) {
      if (!isCount(ms) || ms <= 0) return '';
      const seconds = Math.round(ms / 1000);
      if (seconds < 60) return `${seconds} 秒`;
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
      return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
    }

    function parseStatus(value) {
      if (!nonempty(value.csrf) || !nonempty(value.directory) || !Array.isArray(value.archives) ||
        typeof value.canRestore !== 'boolean' || typeof value.externalBackup !== 'boolean') {
        throw new RequestError('备份服务没有返回完整状态，请刷新列表确认。');
      }
      const archives = new Map();
      for (const row of value.archives) {
        if (validName(row?.name) && !archives.has(row.name)) {
          archives.set(row.name, { name: row.name, bytes: row.bytes, modifiedAt: row.modifiedAt });
        }
      }
      return { archives, csrf: value.csrf, directory: value.directory,
        canRestore: value.canRestore, externalBackup: value.externalBackup };
    }

    function parseSummary(summary) {
      if (!summary || !countFields.every(([key]) =>
        (optionalCounts.has(key) && summary[key] === undefined) || isCount(summary[key])) ||
        !Array.isArray(summary.warnings) || !summary.warnings.every(warning => typeof warning === 'string')) {
        throw new RequestError('服务没有返回可核实的恢复结果。', undefined, true);
      }
      return { ...Object.fromEntries(countFields.map(([key]) => [key, summary[key]])), warnings: summary.warnings };
    }

    function Note({ children, id }) {
      return h('p', { className: 'db-note', id }, children);
    }

    function Path({ children }) {
      return h('code', { className: 'db-path' }, children);
    }

    function Actions({ children }) {
      return h('div', { className: 'db-actions' }, children);
    }

    function notice(message, error = false) {
      return h('p', { className: `db-box${error ? ' db-error' : ''}`, role: error ? 'alert' : 'status' }, message);
    }

    function Coverage({ report }) {
      if (!Array.isArray(report) || !report.length) return null;
      return h('details', null, h('summary', null, '查看备份实际覆盖范围'),
        h('ul', { className: 'db-report', 'aria-label': '覆盖范围' },
          ...report.slice(0, 100).map((row, index) => {
            const [label, tone] = statuses.get(row?.status) ?? ['未标注', 'neutral'];
            return h('li', { key: index },
              h('span', null, labels.get(row?.category) ?? (nonempty(row?.category) ? row.category : '其他')),
              h(Tag, { tone }, label), facts(formatFiles(row?.count), sizeText(row?.bytes)) || null,
              nonempty(row?.reason) ? h(Note, null, row.reason) : null);
          }), report.length > 100 ? h('li', { key: 'more' }, '仅显示前 100 项。') : null));
    }

    function RestoreResult({ result }) {
      const { summary, file } = result;
      const wrote = [summary.restoredSessions, summary.restoredAttachments, summary.restoredWorkspaceFiles,
        summary.restoredHomeFiles, summary.updatedHomeFiles].some(value => value > 0);
      const kept = summary.keptPlugins > 0 || summary.keptWorkspaceFiles > 0;
      const needsAttention = kept || summary.existingSessions > 0 || summary.failedSessions > 0 ||
        summary.failedHomeFiles > 0 || summary.warnings.length > 0;
      const title = wrote ? (needsAttention ? '已恢复部分内容，请查看结果' : '已恢复到当前 DSHM')
        : kept ? '已单独保留文件，未恢复数据到当前 DSHM'
          : summary.failedSessions > 0 ? '未能恢复数据到当前 DSHM'
            : summary.existingSessions > 0 ? '已有会话未覆盖，没有新增恢复数据' : '没有新增恢复数据';
      const tone = summary.failedSessions > 0 || summary.failedHomeFiles > 0 ? 'fail' : needsAttention ? 'warn' : '';
      return h('div', { className: 'db-result', role: 'status' },
        h('div', { className: 'db-copy' },
          h('div', { className: 'db-result-head' }, h('span', { className: `db-dot${tone ? ` ${tone}` : ''}` }), h('strong', null, title)),
          h(Note, null, h(Path, null, file))),
        h('dl', { className: 'db-counts' }, ...countFields.filter(([key]) => summary[key] !== undefined).map(([key, label]) =>
          h('div', { key }, h('dt', null, label), h('dd', null, number.format(summary[key]))))),
        summary.existingSessions ? h(Note, null, '发生冲突的已有会话已跳过，当前会话未被替换。') : null,
        summary.failedSessions ? h(Note, null, '有些会话未导入。请检查当前会话列表及下方提示。') : null,
        kept ? h(Note, null, '单独保留的插件包未自动安装；单独保留的工作区文件未写回原位置。') : null,
        summary.warnings.length ? h('ul', { className: 'db-report', 'aria-label': '恢复提示' },
          ...summary.warnings.slice(0, 100).map((warning, index) => h('li', { key: index }, warning)),
          summary.warnings.length > 100 ? h('li', { key: 'more' }, '仅显示前 100 条提示。') : null) : null);
    }

    function Password({ inputRef, label, creating, disabled, description }) {
      const id = useId();
      return h('label', { className: 'db-label', htmlFor: id }, label,
        h(Input, { id, ref: inputRef, className: 'db-input', type: 'password', required: true,
          autoComplete: creating ? 'new-password' : 'off', maxLength: 256,
          autoCapitalize: 'off', spellCheck: false, disabled, 'aria-describedby': description }));
    }

    function takePassword(input) {
      const node = input.current;
      if (!node) return '';
      const value = node.value;
      node.value = '';
      return value;
    }

    function BackupSettings({ refreshSessions } = {}) {
      const id = useId();
      const newPassword = useRef(null);
      const confirmPassword = useRef(null);
      const inspectPassword = useRef(null);
      const inFlight = useRef(null);
      const [status, setStatus] = useState(null);
      const [stale, setStale] = useState(false);
      const [pending, setPending] = useState(null);
      const [progress, setProgress] = useState(null);
      const [feedback, setFeedback] = useState(null);
      const [file, setFile] = useState('');
      const [backup, setBackup] = useState(null);
      const [preview, setPreview] = useState(null);
      const [restored, setRestored] = useState(null);

      const busy = Boolean(pending);
      const blocked = busy || stale || !status;
      const selected = status?.archives.get(file);
      const canRestore = status?.canRestore === true;
      const validPreview = selected && preview?.file === file ? preview : null;

      function clearPreview() {
        setPreview(null);
      }

      async function run(zone, text, operation) {
        if (inFlight.current) return;
        const controller = new AbortController();
        inFlight.current = controller;
        const { signal } = controller;
        setPending({ zone, text });
        setFeedback(null);
        try {
          await operation(signal);
        } catch (error) {
          if (!signal.aborted) {
            if (error?.status === 401 || error?.status === 403) {
              setStale(true);
              clearPreview();
            }
            setFeedback({ zone, message: error instanceof RequestError ? error.message : '无法连接到本机备份服务，请重试。' });
          }
        } finally {
          if (inFlight.current === controller) {
            inFlight.current = null;
            setPending(null);
          }
        }
      }

      function reload() {
        return run('status', '正在读取备份包列表…', async signal => {
          clearPreview();
          takePassword(inspectPassword);
          try {
            const next = parseStatus(await request(signal));
            if (signal.aborted) return;
            setStatus(next);
            setStale(false);
            setFile(previous => next.archives.has(previous) ? previous : '');
          } catch (error) {
            if (!signal.aborted) setStale(true);
            throw error;
          }
        });
      }

      useEffect(() => {
        void reload();
        return () => {
          inFlight.current?.abort();
          inFlight.current = null;
        };
      }, []);

      function create(event) {
        event.preventDefault();
        if (blocked || inFlight.current) return;
        const password = takePassword(newPassword);
        const confirmation = takePassword(confirmPassword);
        if (password.length > 256 || [...password].length < 12 || password !== confirmation) {
          setFeedback({ zone: 'backup', message: password.length > 256 || [...password].length < 12
            ? '口令至少需要 12 个字符，且不得超过输入框的长度限制。请重新输入。' : '两次口令不一致，请重新输入。' });
          newPassword.current?.focus();
          return;
        }
        setBackup(null);
        void run('backup', '正在创建加密备份，请不要关闭此页…', async signal => {
          const progressController = new AbortController();
          const stopProgress = watchProgress(progressController.signal, status.csrf, state => setProgress(state));
          try {
            let data;
            try {
              data = await request(signal, { action: 'backup', password, confirmPassword: confirmation }, status.csrf);
              if (!validName(data.name) || !nonempty(data.directory) || !isCount(data.files) || !Array.isArray(data.report)) {
                throw new RequestError('服务没有返回可核实的备份结果。', undefined, true);
              }
            } catch (error) {
              if (error instanceof RequestError && !error.uncertain) throw error;
              throw new RequestError('无法确认是否已写出备份包，请先刷新列表或查看备份目录。', error?.status, true);
            }
            if (signal.aborted) return;
            setBackup({ name: data.name, directory: data.directory, files: data.files, report: data.report });
            if (data.directory === status.directory) {
              setStatus(previous => ({ ...previous, archives: new Map([[data.name, { name: data.name }], ...previous.archives]) }));
            }
          } finally {
            progressController.abort();
            stopProgress();
            setProgress(null);
          }
        });
      }

      function importFile(event) {
        const input = event.currentTarget;
        const picked = input.files?.[0];
        input.value = '';
        if (!picked || blocked || inFlight.current) return;
        if (!/\.dshmbak$/iu.test(picked.name) || picked.size < 32 || picked.size > 8 * 1024 ** 3) {
          setFeedback({ zone: 'restore', message: '请选择完整的 .dshmbak 文件（最多 8 GiB）。' });
          return;
        }
        clearPreview();
        takePassword(inspectPassword);
        setRestored(null);
        void run('restore','正在接收所选的加密备份…',async signal => {
          const data = await request(signal,picked,status.csrf,true);
          if (!validName(data.name) || data.bytes !== picked.size) throw new RequestError('未收到完整的备份文件，请重新选择。');
          if (signal.aborted) return;
          setStatus(previous => ({...previous,archives:new Map([[data.name,{name:data.name,bytes:data.bytes}],...previous.archives])}));
          setFile(data.name);
        });
      }

      function inspect(event) {
        event.preventDefault();
        if (blocked || inFlight.current || !selected) return;
        const password = takePassword(inspectPassword);
        if (!password) return;
        clearPreview();
        setRestored(null);
        void run('restore', canRestore ? '正在验证备份并恢复，请不要关闭此页…' : '正在验证备份包…', async signal => {
          const data = await request(signal, { action: 'inspect', file, password }, status.csrf);
          if (!nonempty(data.preview) || !isCount(data.files) || !Array.isArray(data.report)) {
            throw new RequestError('服务没有返回有效的备份验证结果。');
          }
          if (signal.aborted) return;
          if (!canRestore) {
            setPreview({ file, files: data.files, createdAt: data.createdAt, report: data.report });
            return;
          }
          try {
            const progressController = new AbortController();
            const stopProgress = watchProgress(progressController.signal, status.csrf, state => setProgress(state));
            try {
              const result = await request(signal, {action:'reinstall',file,password,preview:data.preview,confirm:true}, status.csrf);
              const summary = parseSummary(result.summary);
              if (!signal.aborted) setRestored({file,summary});
            } finally {
              progressController.abort();
              stopProgress();
              setProgress(null);
            }
          } catch (error) {
            if (error instanceof RequestError && !error.uncertain) throw error;
            throw new RequestError('无法确认恢复结果。请先检查会话列表，再决定是否重试。',error?.status,true);
          } finally {
            // Restored sessions were never live Agents; no session-created event
            // updates the browser model. Use its public reload just like DSH's importer.
            try { await refreshSessions?.(); }
            catch { /* Keep the restore result; reopening DSHM refreshes the list. */ }
          }
        });
      }

      function showFeedback(zone) {
        if (pending?.zone === zone) return notice(pending.text);
        if (feedback?.zone === zone) return notice(feedback.message, true);
        return null;
      }

      return h('div', { className: 'dshmReinstall' },
        h('div', { className: 'db-group' },
          h('div', { className: 'db-head' },
            h('div', { className: 'db-copy' }, h('h2', null, '备份与恢复'),
              h(Note, null, '为卸载重装准备：备份会话、附件、配置与插件，恢复时一次写回。')),
            h('span', { className: 'db-chip' }, '端到端加密')),
          status ? h(Note, null, '备份包目录：', h(Path, null, status.directory)) : null,
          showFeedback('status'),
          pending && h('div', { className: 'db-progress is-modal', role: 'status', 'aria-live': 'polite' },
            h('div', { className: 'db-progress-head' },
              h('span', { className: 'db-progress-phase' }, (progress && nonempty(progress.phase) ? progress.phase : '') || pending.text),
              h('span', { className: 'db-progress-pct' }, `${number.format(progress ? progress.percent : 0)}%`)),
            h('div', { className: 'db-track' },
              h('i', { style: { width: `${Math.max(1, Math.min(100, progress ? progress.percent : 0))}%` } })),
            progress && progress.total ? h('div', { className: 'db-progress-foot' },
              h('span', null, `${number.format(progress.done)} / ${number.format(progress.total)}${progress.unit === 'bytes' ? ' 字节' : ' 项'}`),
              progress.speed ? h('span', null, speedText(progress.speed, progress.unit)) : null,
              progress.etaMs ? h('span', null, `剩余 ${timeText(progress.etaMs)}`) : null,
              nonempty(progress.message) ? h('span', null, progress.message) : null) : null),
          !status || stale ? h(Actions, null, h(Button, { variant: 'outline', disabled: busy, onClick: reload }, '重新加载备份状态')) : null),
        status ? h('section', { className: 'db-group', 'aria-labelledby': `${id}-backup` },
          h('div', { className: 'db-copy' }, h('h3', { id: `${id}-backup` }, '备份'),
            h(Note, null, '等会话与文件停止写入后再备份。实际纳入的内容以备份结果为准。')),
          h('div', { className: 'db-box' },
            h('strong', null, '卸载前，请把备份包另存到应用专用目录之外'),
            h(Note, null, status.externalBackup
              ? '即使备份包保存在应用认领的下载目录，也不要把它当作唯一副本。请使用文件管理器复制一份到另一处。'
              : '当前未使用应用认领的下载目录。应用内部的备份包可能随卸载删除；确认已把备份包复制到另一处之后再卸载。')),
          h('form', { className: 'db-form', autoComplete: 'off', onSubmit: create },
            h(Note, { id: `${id}-password` }, '使用至少 12 个字符的口令。请与备份包分开保管，忘记口令将无法恢复。'),
            h('div', { className: 'db-fields' },
              h(Password, { inputRef: newPassword, label: '新备份口令', creating: true, disabled: blocked, description: `${id}-password` }),
              h(Password, { inputRef: confirmPassword, label: '再次输入口令', creating: true, disabled: blocked })),
            h(Actions, null, h(Button, { variant: 'primary', type: 'submit', disabled: blocked }, '创建加密备份'))),
          showFeedback('backup'),
          backup ? h('div', { className: 'db-box', role: 'status' },
            h('strong', null, facts('已创建加密备份', formatFiles(backup.files))),
            h('p', null, h(Path, null, backup.name)), h(Note, null, '所在目录：', h(Path, null, backup.directory)),
            h(Note, null, '卸载前请先用文件管理器另存此包，并单独保管口令。'),
            h(Coverage, { report: backup.report })) : null) : null,
        status ? h('section', { className: 'db-group', 'aria-labelledby': `${id}-restore` },
          h('div', { className: 'db-copy' }, h('h3', { id: `${id}-restore` }, '恢复'),
            h(Note, null, '选择你自己保存的 .dshmbak 备份包即可，不需要先放进应用目录。')),
          h('label', { className: 'db-label' }, '从本机选择备份包',
            h('input', { type:'file', accept:'.dshmbak,application/octet-stream', disabled:blocked,
              className:'db-input', onChange:importFile })),
          !canRestore ? h('div', { className: 'db-box' },
            h('strong', null, '当前不能恢复到 DSHM'),
            h(Note, null, '本机实际恢复能力尚未就绪。可以验证备份包，但验证通过不表示数据已恢复。')) : null,
          selected ? h('form', { className: 'db-form', autoComplete: 'off', onSubmit: inspect },
            h(Note, null, '已选择：', h(Path, null, file)),
            h(Note, null, facts(sizeText(selected.bytes), dateText(selected.modifiedAt))),
            h(Password, { inputRef: inspectPassword, label: '备份包口令', disabled: blocked }),
            canRestore ? h(Note, null, '恢复会一次写回会话、附件、用户数据、登录数据与插件（同名文件按备份覆盖）；已有会话不覆盖。') : null,
            h(Actions, null, h(Button, { variant: canRestore ? 'primary' : 'outline', type: 'submit', disabled: blocked }, canRestore ? '恢复' : '仅验证备份包')))
            : h('div', { className: 'db-empty' }, h('span', null, '选择 .dshmbak 备份包'),
              h('span', null, '文件只在本机解密，不会上传')),
          validPreview ? h('div', { className: 'db-box' },
            h('strong', { role: 'status' }, facts('备份验证通过，尚未恢复', formatFiles(validPreview.files))),
            dateText(validPreview.createdAt) ? h(Note, null, `备份时间：${dateText(validPreview.createdAt)}`) : null,
            h(Coverage, { report: validPreview.report })) : null,
          showFeedback('restore'),
          restored ? h(RestoreResult, { result: restored }) : null) : null);
    }

    function apply(ctx) {
      if (!document.querySelector(`style[data-plugin-css="${cssId}"]`)) {
        const style = document.createElement('style');
        style.dataset.plugin = sectionId;
        style.dataset.pluginCss = cssId;
        style.textContent = css;
        document.head.appendChild(style);
        ctx.effect(() => () => style.remove(), 'dshm-backup: reinstall settings styles');
      }
      const refreshSessions = () => ctx.get?.('sessions')?.refresh?.();
      const Settings = () => h(BackupSettings,{refreshSessions});
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section', id: sectionId, order: 55,
        label: () => '备份与恢复', locale: 'settings.dshmBackup',
      }, Settings)), 'dshm-backup: settings section');
    }

    return { apply, inject: ['slots'], [Symbol.toStringTag]: 'Module' };
  },
});
