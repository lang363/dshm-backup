// Browser bundle: DSH discovers this entry from the package's ./client export.
window.__ModuleLoader__.load({
  id: 'dshm-backup',
  factory(require) {
    const { createElement: h, useEffect, useId, useRef, useState } = require('react');
    const { Button, Checkbox, Input, Switch, Tag } = require('@deepseek-ai/dsh-client-ui-primitives/client');

    const endpoint = '/dshm-backup/api';
    const sectionId = 'dshm-backup';
    const cssId = `${sectionId}/BackupSettings.css`;
    const fields = [
      ['sessions', '会话', '本机可读取的会话记录。'],
      ['attachments', '附件', '本机可访问的会话附件。'],
      ['plugins', '插件包', '可备份的本机插件文件，不包括联网重新下载或自动安装。'],
      ['schedule', '定时任务', '保存任务数据；隔离恢复不会启动任务。'],
      ['workspace', '工作区登记', '仅备份工作区登记记录，不包含文件本身。'],
      ['workspaceFiles', '工作区文件', '只纳入已配置且可读取的工作区文件。'],
      ['reviewedFiles', '已审查的独立配置文件', '只纳入已明确配置并审查过的独立文件。'],
    ];
    const category = new Map([
      ...fields.map(([key, label]) => [key, label]),
      ['config', '原始配置'], ['skills', '技能'], ['presets', '预设'], ['pluginRuntime', '运行时插件发现'],
    ]);
    const statuses = new Map([
      ['included', ['已纳入', 'success']], ['partial', ['部分覆盖', 'warning']],
      ['missing', ['未发现', 'quiet']], ['excluded', ['不包含', 'neutral']], ['skipped', ['已跳过', 'warning']],
    ]);
    const counts = new Intl.NumberFormat('zh-CN');
    const sizes = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
    const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
    const css = `
      .dshmBackup{min-width:0;color:var(--dsw-alias-label-primary);font-size:14px;line-height:22px;overflow-wrap:anywhere}
      .dshmBackup h2,.dshmBackup h3,.dshmBackup p,.dshmBackup ul{margin:0}
      .dshmBackup h2{font-size:16px;line-height:24px;font-weight:600}
      .dshmBackup h3{font-size:14px;line-height:22px;font-weight:600}
      .dshmBackup .db-group{display:grid;gap:12px;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}
      .dshmBackup .db-group:first-child{padding-top:0}
      .dshmBackup .db-group:last-child{border-bottom:0}
      .dshmBackup .db-copy,.dshmBackup .db-label{display:grid;gap:3px;min-width:0}
      .dshmBackup .db-note{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
      .dshmBackup .db-path{color:var(--dsw-alias-label-primary);font-size:12px;user-select:text}
      .dshmBackup .db-row{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:12px;min-height:42px;padding:6px 0}
      .dshmBackup .db-row+.db-row{border-top:.5px solid var(--dsw-alias-border-l2)}
      .dshmBackup .db-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px}
      .dshmBackup .db-actions>*{min-width:0;max-width:100%;white-space:normal;text-align:left}
      .dshmBackup .db-inset{display:grid;gap:10px;min-width:0;padding:12px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2)}
      .dshmBackup .db-form{display:grid;gap:10px;min-width:0}
      .dshmBackup .db-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr));gap:10px;min-width:0}
      .dshmBackup .db-input,.dshmBackup .db-select{box-sizing:border-box;width:100%;min-width:0;max-width:100%;min-height:34px}
      .dshmBackup .db-select{font:inherit;text-overflow:ellipsis;padding:4px 8px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
      .dshmBackup .db-select:focus-visible,.dshmBackup summary:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
      .dshmBackup .db-report{display:grid;gap:7px;list-style:none;padding:0}
      .dshmBackup .db-report li{display:flex;flex-wrap:wrap;align-items:baseline;gap:3px 8px}
      .dshmBackup .db-report .db-note{flex-basis:100%}
      .dshmBackup summary{cursor:pointer;width:fit-content;max-width:100%;color:var(--dsw-alias-label-secondary)}
      .dshmBackup details[open]>summary{margin-bottom:8px}
      .dshmBackup .db-notice{display:grid;gap:8px;padding:8px 10px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);font-size:13px}
      .dshmBackup .db-error{color:var(--dsw-alias-state-error-primary)}
      @media(pointer:coarse){.dshmBackup .db-select{font-size:16px}.dshmBackup .db-actions button,.dshmBackup .db-select{min-height:40px}}
    `;

    class RequestError extends Error {
      constructor(message, status) {
        super(message);
        this.status = status;
      }
    }

    async function request(signal, body, csrf) {
      const headers = { Accept: 'application/json' };
      if (body) {
        headers['Content-Type'] = 'application/json';
        headers['X-DSHM-Backup-CSRF'] = csrf;
      }
      const response = await fetch(endpoint, {
        signal, headers, credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      });
      const type = response.headers.get('Content-Type') || '';
      const data = type.split(';')[0].trim().toLowerCase() === 'application/json'
        ? await response.json().catch(() => null) : null;
      if (response.ok && data?.ok === true) return data;
      const fallback = response.status === 401 || response.status === 403
        ? '此操作仅限本机已登录的 DSHM 所有者。请刷新状态后重试。'
        : response.status === 404 ? '备份服务或文件不可用。请确认插件已启用，再刷新状态。'
          : '备份服务没有返回有效结果，请稍后重试。';
      throw new RequestError(typeof data?.message === 'string' && data.message ? data.message : fallback, response.status);
    }

    function parsePreferences(value) {
      if (!value || fields.some(([key]) => typeof value[key] !== 'boolean')) throw new RequestError('备份范围数据无效。请刷新状态后重试。');
      return Object.fromEntries(fields.map(([key]) => [key, value[key]]));
    }

    const filesText = value => Number.isSafeInteger(value) && value >= 0 ? `${counts.format(value)} 个文件` : '';
    function sizeText(value) {
      if (!Number.isFinite(value) || value < 0) return '';
      const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, value)) / 10));
      return `${sizes.format(value / 1024 ** unit)} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]}`;
    }
    function dateText(value) {
      const time = typeof value === 'string' && value ? Date.parse(value) : NaN;
      return Number.isFinite(time) ? dates.format(time) : '';
    }
    const facts = (...values) => values.filter(Boolean).join(' · ');

    function Note({ children, id }) {
      return h('p', { className: 'db-note', id }, children);
    }
    function Path({ children }) {
      return h('code', { className: 'db-path' }, children);
    }
    function Actions({ children }) {
      return h('div', { className: 'db-actions' }, children);
    }
    function Notice({ error, children }) {
      return h('div', { className: `db-notice${error ? ' db-error' : ''}`, role: error ? 'alert' : 'status' }, children);
    }
    function Report({ report }) {
      if (!Array.isArray(report) || !report.length) return null;
      return h('ul', { className: 'db-report', 'aria-label': '覆盖情况' },
        ...report.slice(0, 100).map((row, index) => {
          const [status, tone] = statuses.get(row?.status) ?? [row?.status || '未标注', 'neutral'];
          return h('li', { key: index },
            h('span', null, category.get(row?.category) ?? row?.category ?? '其他'),
            h(Tag, { tone }, status),
            facts(filesText(row?.count), sizeText(row?.bytes)) || null,
            typeof row?.reason === 'string' && row.reason ? h(Note, null, row.reason) : null);
        }),
        report.length > 100 ? h('li', { key: 'more' }, '仅显示前 100 项覆盖记录。') : null);
    }

    function Password({ inputRef, label, creating, disabled, description }) {
      const id = useId();
      return h('label', { className: 'db-label', htmlFor: id }, label,
        h(Input, {
          id, ref: inputRef, className: 'db-input', type: 'password', required: true,
          autoComplete: creating ? 'new-password' : 'off', maxLength: 256,
          autoCapitalize: 'off', spellCheck: false, disabled, 'aria-describedby': description,
        }));
    }

    function takePassword(input) {
      if (!input.current) return '';
      const value = input.current.value;
      input.current.value = '';
      return value;
    }

    function BackupSettings() {
      const id = useId();
      const createPassword = useRef(null);
      const createConfirm = useRef(null);
      const inspectPassword = useRef(null);
      const restorePassword = useRef(null);
      const inFlight = useRef(null);
      const [state, setState] = useState(null);
      const [draft, setDraft] = useState(null);
      const [pending, setPending] = useState(null);
      const [feedback, setFeedback] = useState(null);
      const [needsReload, setNeedsReload] = useState(false);
      const [plan, setPlan] = useState(null);
      const [acceptedPlan, setAcceptedPlan] = useState(false);
      const [created, setCreated] = useState(null);
      const [file, setFile] = useState('');
      const [preview, setPreview] = useState(null);
      const [selection, setSelection] = useState('');
      const [acceptedRestore, setAcceptedRestore] = useState(false);
      const [restored, setRestored] = useState(null);

      const dirty = state && draft && fields.some(([key]) => draft[key] !== state.preferences[key]);
      const busy = pending !== null;
      const blocked = busy || needsReload;
      const selectedFile = state?.archives.find(item => item.name === file);
      const selectedChoice = preview?.choices.find(choice => choice.id === selection);

      function resetPlan() {
        takePassword(createPassword);
        takePassword(createConfirm);
        setAcceptedPlan(false);
        setPlan(null);
      }

      function resetPreview() {
        takePassword(restorePassword);
        setAcceptedRestore(false);
        setSelection('');
        setPreview(null);
      }

      async function run(zone, text, task) {
        if (inFlight.current) return;
        const controller = new AbortController();
        inFlight.current = controller;
        setFeedback(null);
        setPending({ zone, text });
        try {
          await task(controller.signal);
        } catch (error) {
          if (!controller.signal.aborted) {
            const message = error instanceof RequestError ? error.message : '无法连接到本机备份服务，请重试。';
            if (error.status === 401 || error.status === 403) setNeedsReload(true);
            setFeedback({ zone, message, error: true });
          }
        } finally {
          if (inFlight.current === controller) {
            inFlight.current = null;
            setPending(null);
          }
        }
      }

      function loadStatus() {
        return run('setup', state ? '正在刷新备份包列表…' : '正在读取备份设置…', async signal => {
          const data = await request(signal);
          const preferences = parsePreferences(data.preferences);
          if (typeof data.csrf !== 'string' || !data.csrf || typeof data.directory !== 'string' || !Array.isArray(data.archives)) {
            throw new RequestError('备份状态数据无效，请重试。');
          }
          const archives = data.archives.filter(item => typeof item?.name === 'string' && item.name);
          if (signal.aborted) return;
          setState({ preferences, archives, directory: data.directory, csrf: data.csrf });
          setDraft(dirty ? draft : preferences);
          setNeedsReload(false);
          if (needsReload || (state && fields.some(([key]) => preferences[key] !== state.preferences[key]))) resetPlan();
          if (needsReload || (file && !archives.some(item => item.name === file))) resetPreview();
          if (file && !archives.some(item => item.name === file)) setFile('');
          if (state) setFeedback({ zone: 'setup', message: '备份状态已刷新。' });
        });
      }

      useEffect(() => {
        void loadStatus();
        return () => {
          inFlight.current?.abort();
          inFlight.current = null;
        };
      }, []);

      function save() {
        if (blocked || !dirty) return;
        void run('scope', '正在保存备份范围…', async signal => {
          const data = await request(signal, { action: 'save', preferences: draft }, state.csrf);
          const preferences = data.preferences === undefined ? draft : parsePreferences(data.preferences);
          if (signal.aborted) return;
          setState(previous => ({ ...previous, preferences }));
          setDraft(preferences);
          resetPlan();
          setFeedback({ zone: 'scope', message: '备份范围已保存。' });
        });
      }

      function inventory() {
        if (blocked || dirty) return;
        void run('create', '正在盘点已保存的范围（只读）…', async signal => {
          resetPlan();
          const data = await request(signal, { action: 'inventory' }, state.csrf);
          if (typeof data.planId !== 'string' || !data.planId) throw new RequestError('服务没有返回可确认的盘点结果，请重新盘点。');
          if (signal.aborted) return;
          setPlan(data);
        });
      }

      function create(event) {
        event.preventDefault();
        if (blocked || dirty || !plan || !acceptedPlan || !(plan.files > 0)) return;
        const password = takePassword(createPassword);
        const confirmPassword = takePassword(createConfirm);
        if ([...password].length < 12 || password !== confirmPassword) {
          setFeedback({ zone: 'create', error: true, message: [...password].length < 12 ? '口令至少需要 12 个字符，请重新输入。' : '两次口令不一致，请重新输入。' });
          createPassword.current?.focus();
          return;
        }
        void run('create', '正在创建加密备份，请保持设置打开…', async signal => {
          try {
            const data = await request(signal, { action: 'create', password, confirmPassword, planId: plan.planId }, state.csrf);
            if (typeof data.name !== 'string' || !data.name) throw new RequestError('服务没有返回备份包名称，请刷新列表确认是否已创建。');
            if (signal.aborted) return;
            setCreated(data);
            setState(previous => ({ ...previous, archives: [{ name: data.name }, ...previous.archives.filter(item => item.name !== data.name)] }));
          } finally {
            if (!signal.aborted) resetPlan(); // The host may have consumed the confirmation.
          }
        });
      }

      function inspect(event) {
        event.preventDefault();
        if (blocked || !selectedFile) return;
        const password = takePassword(inspectPassword);
        if (!password) return;
        void run('restore', '正在验证备份包…', async signal => {
          resetPreview();
          setRestored(null);
          const data = await request(signal, { action: 'inspect', file, password }, state.csrf);
          const choices = Array.isArray(data.choices) ? data.choices.filter(choice =>
            typeof choice?.id === 'string' && choice.id && typeof choice.label === 'string') : [];
          if (typeof data.preview !== 'string' || !data.preview || !choices.length) throw new RequestError('服务没有返回可恢复的预览，请重新验证。');
          if (signal.aborted) return;
          setPreview({ ...data, choices, file });
        });
      }

      function restore(event) {
        event.preventDefault();
        if (blocked || !preview || preview.file !== file || !selectedChoice || !acceptedRestore) return;
        const password = takePassword(restorePassword);
        if (!password) return;
        void run('restore', '正在恢复到隔离目录，请保持设置打开…', async signal => {
          try {
            const data = await request(signal, { action: 'restore', file, password, preview: preview.preview, selection }, state.csrf);
            if (typeof data.target !== 'string' || !data.target) throw new RequestError('服务没有返回隔离目录，无法确认恢复结果。');
            if (signal.aborted) return;
            setRestored(data);
          } finally {
            if (!signal.aborted) resetPreview(); // A confirmation may have consumed the preview token.
          }
        });
      }

      function messages(zone) {
        if (pending?.zone === zone) return h(Notice, null, pending.text);
        if (feedback?.zone === zone) return h(Notice, { error: feedback.error }, feedback.message);
        return null;
      }

      return h('div', { className: 'dshmBackup' },
        h('div', { className: 'db-group' },
          h('div', { className: 'db-copy' },
            h('h2', null, '备份与恢复'),
            h(Note, null, '在本机创建加密备份，或把备份内容恢复到隔离目录。不会联网或覆盖当前 DSHM 数据。')),
          state?.directory ? h(Note, null, '备份包目录：', h(Path, null, state.directory)) : null,
          messages('setup'),
          needsReload || (!state && !busy) ? h(Actions, null,
            h(Button, { variant: 'outline', disabled: busy, onClick: loadStatus }, '重新加载备份状态')) : null),
        state && draft ? h('section', { className: 'db-group', 'aria-labelledby': `${id}-scope` },
          h('div', { className: 'db-copy' },
            h('h3', { id: `${id}-scope` }, '备份范围'),
            h(Note, null, '范围设置会保存在本机。实际备份内容以盘点为准；备份不是整机镜像。')),
          h('div', null, ...fields.map(([key, label, description]) => h('div', { className: 'db-row', key },
            h('div', { className: 'db-copy' }, h('span', null, label), h(Note, { id: `${id}-${key}` }, description)),
            h(Switch, {
              checked: draft[key], label, describedBy: `${id}-${key}`, disabled: blocked,
              onChange: checked => {
                setDraft(previous => ({ ...previous, [key]: checked }));
                resetPlan();
                if (feedback?.zone === 'scope' || feedback?.zone === 'create') setFeedback(null);
              },
            })))),
          h(Actions, null,
            h(Button, { variant: dirty ? 'primary' : 'outline', disabled: blocked || !dirty, onClick: save }, '保存范围'),
            dirty ? h(Note, null, '有未保存的更改') : null),
          messages('scope')) : null,
        state ? h('section', { className: 'db-group', 'aria-labelledby': `${id}-create` },
          h('div', { className: 'db-copy' },
            h('h3', { id: `${id}-create` }, '创建加密备份'),
            h(Note, null, '先只读盘点，再确认要备份的范围。建议等会话和文件停止写入后再创建。')),
          h(Actions, null,
            h(Button, { variant: 'outline', disabled: blocked || Boolean(dirty), onClick: inventory }, plan ? '重新盘点' : '只读盘点'),
            dirty ? h(Note, null, '请先保存范围。') : null),
          plan ? h('div', { className: 'db-inset' },
            h('strong', null, facts('盘点完成', filesText(plan.files))),
            h(Report, { report: plan.report }),
            plan.files > 0 ? h('form', { className: 'db-form', autoComplete: 'off', onSubmit: create },
              h(Note, { id: `${id}-new-pass` }, '使用至少 12 个字符的口令，忘记后无法解密。请与备份包分开保管。'),
              h('div', { className: 'db-fields' },
                h(Password, { inputRef: createPassword, label: '新备份口令', creating: true, disabled: blocked, description: `${id}-new-pass` }),
                h(Password, { inputRef: createConfirm, label: '再次输入口令', creating: true, disabled: blocked })),
              h(Checkbox, { checked: acceptedPlan, disabled: blocked, onChange: setAcceptedPlan, label: '确认仅备份上述可读取的内容' }),
              h(Actions, null, h(Button, { type: 'submit', variant: 'primary', disabled: blocked || !acceptedPlan }, '创建加密备份')))
              : h(Note, null, '盘点没有找到可备份的文件。请调整范围后重新盘点。')) : null,
          messages('create'),
          created ? h('div', { className: 'db-inset', role: 'status' },
            h('strong', null, facts('已创建加密备份', filesText(created.files))),
            h('p', null, h(Path, null, created.name)),
            typeof created.directory === 'string' && created.directory !== state.directory ? h(Note, null, '所在目录：', h(Path, null, created.directory)) : null,
            h(Note, null, '建议另存一份备份包，并单独保管口令。'),
            Array.isArray(created.report) && created.report.length ? h('details', null,
              h('summary', null, '本次备份实际覆盖范围'), h(Report, { report: created.report })) : null) : null) : null,
        state ? h('section', { className: 'db-group', 'aria-labelledby': `${id}-restore` },
          h('div', { className: 'db-copy' },
            h('h3', { id: `${id}-restore` }, '验证与隔离恢复'),
            h(Note, null, '把已有的 .dshmbak 包放进备份包目录，刷新列表后选择。验证不会解包到磁盘。')),
          h(Actions, null, h(Button, { variant: 'outline', disabled: busy, onClick: loadStatus }, '刷新备份包列表')),
          !state.archives.length ? h(Note, null, '目录中还没有可选的备份包。') :
            h('form', { className: 'db-form', autoComplete: 'off', onSubmit: inspect },
              h('label', { className: 'db-label' }, '选择备份包',
                h('select', {
                  className: 'db-select', value: file, required: true, disabled: blocked,
                  onChange: event => {
                    takePassword(inspectPassword);
                    setFile(event.target.value);
                    resetPreview();
                    setRestored(null);
                    if (feedback?.zone === 'restore') setFeedback(null);
                  },
                }, h('option', { value: '' }, '请选择备份包'), ...state.archives.map(item =>
                  h('option', { key: item.name, value: item.name }, item.name)))),
              selectedFile ? h(Note, null, facts(sizeText(selectedFile.bytes), dateText(selectedFile.modifiedAt))) : null,
              selectedFile ? h(Password, { inputRef: inspectPassword, label: '备份包口令', disabled: blocked }) : null,
              h(Actions, null, h(Button, { type: 'submit', variant: 'outline', disabled: blocked || !selectedFile }, preview ? '重新验证' : '验证并预览'))),
          preview ? h('div', { className: 'db-inset' },
            h('strong', null, facts('备份验证通过', filesText(preview.files))),
            preview.createdAt ? h(Note, null, dateText(preview.createdAt) ? `备份时间：${dateText(preview.createdAt)}` : '') : null,
            Array.isArray(preview.report) && preview.report.length ? h('details', null,
              h('summary', null, '查看备份覆盖范围'), h(Report, { report: preview.report })) : null,
            h('form', { className: 'db-form', autoComplete: 'off', onSubmit: restore },
              h('label', { className: 'db-label' }, '恢复内容',
                h('select', {
                  className: 'db-select', value: selection, required: true, disabled: blocked,
                  onChange: event => {
                    setSelection(event.target.value);
                    setAcceptedRestore(false);
                    takePassword(restorePassword);
                  },
                }, h('option', { value: '' }, '请选择类别或单个插件'), ...preview.choices.map(choice =>
                  h('option', { key: choice.id, value: choice.id }, choice.label)))),
              h(Note, null, '只解包到新的隔离目录，不覆盖当前数据、不安装插件，也不启动定时任务。'),
              h(Password, { inputRef: restorePassword, label: '再次输入备份包口令', disabled: blocked || !selectedChoice }),
              h(Checkbox, { label: '确认仅恢复所选内容到隔离目录', checked: acceptedRestore, disabled: blocked || !selectedChoice, onChange: setAcceptedRestore }),
              h(Actions, null, h(Button, { type: 'submit', variant: 'primary', disabled: blocked || !selectedChoice || !acceptedRestore }, '确认隔离恢复')))) : null,
          messages('restore'),
          restored ? h('div', { className: 'db-inset', role: 'status' },
            h('strong', null, facts('已恢复到隔离目录', filesText(restored.files))),
            h('p', null, h(Path, null, restored.target)),
            h(Note, null, '当前 DSHM 的数据和设置未被替换。')) : null) : null);
    }

    function apply(ctx) {
      if (!document.querySelector(`style[data-plugin-css="${cssId}"]`)) {
        const style = document.createElement('style');
        style.dataset.plugin = sectionId;
        style.dataset.pluginCss = cssId;
        style.textContent = css;
        document.head.appendChild(style);
        ctx.effect(() => () => style.remove(), 'dshm-backup: settings styles');
      }
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section', id: sectionId, order: 55,
        label: () => '备份与恢复', locale: 'settings.dshmBackup',
      }, BackupSettings)), 'dshm-backup: settings section');
    }

    return { apply, inject: ['slots'], [Symbol.toStringTag]: 'Module' };
  },
});
