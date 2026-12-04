import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { createArchive, inspectArchive, restoreArchive } from './archive.mjs';
import { buildMetadata, collectBackup, ensureChildDir, extension, listArchives, newId, resolveOutputRoots, runtimeVersion, validBackupName } from './backup.mjs';

export const name = 'dshm-backup';
// Cordis treats every inject key as a required service name. Optional services use ctx.get().
export const inject = ['webServer'];
export const route = '/dshm-backup';
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const loopbackHost = new Set(['127.0.0.1', '[::1]', 'localhost']);
const categoryLabels = {
  sessions:'会话', attachments:'附件', schedule:'定时任务', workspace:'工作区登记',
  config:'原始配置', skills:'Skills', presets:'预设', workspaceFiles:'工作区文件', reviewedFiles:'已审查的独立配置文件', plugins:'插件包', pluginRuntime:'运行时插件发现',
};
const statusLabels = {included:'已纳入', partial:'部分覆盖', missing:'未发现', excluded:'不包含', skipped:'已跳过'};

const esc = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const hex = bytes => randomBytes(bytes).toString('hex');
const same = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(
  createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest(),
);

const headers = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function render(res, code, contents) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(code, headers).end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>DSHM 备份与恢复</title><style>
  :root{color-scheme:light dark}body{margin:0 auto;padding:1.2rem;max-width:58rem;font:1rem/1.6 system-ui,sans-serif}section{padding:1rem;border:1px solid #8887;border-radius:.7rem;margin:1rem 0}label{display:block;margin:.5rem 0}button,input,select{font:inherit;max-width:100%}button{padding:.25rem .65rem}li{overflow-wrap:anywhere}code{overflow-wrap:anywhere}</style>
  <h1>DSHM 备份与恢复</h1>${contents}</html>`);
}

function reportHtml(report) {
  if (!Array.isArray(report)) return '';
  return `<ul>${report.slice(0, 100).map(row => `<li>${esc(categoryLabels[row?.category] ?? row?.category ?? '其他')}：${esc(statusLabels[row?.status] ?? row?.status ?? '')}${Number.isSafeInteger(row?.count) ? ` · ${row.count} 个文件` : ''}${Number.isSafeInteger(row?.bytes) ? ` · ${row.bytes.toLocaleString('zh-CN')} 字节` : ''}${typeof row?.reason === 'string' ? ` · ${esc(row.reason)}` : ''}</li>`).join('')}${report.length > 100 ? '<li>更多条目见备份中的清单。</li>' : ''}</ul>`;
}

const pw = '<label>备份口令 <input name="password" type="password" maxlength="256" autocomplete="off" required></label>';
const back = `<p><a href="${route}">返回备份页</a></p>`;
const hidden = (name, value) => `<input type="hidden" name="${name}" value="${esc(value)}">`;
const form = (csrf, action, body) => `<form method="post" action="${route}" autocomplete="off">${hidden('csrf', csrf)}${hidden('action', action)}${body}</form>`;

function front(csrf, names, directory) {
  const choose = names.map(file => `<option value="${esc(file)}">${esc(file)}</option>`).join('');
  return `<p>只在本机运行。备份不会联网，也不会自动安装插件、启动定时任务或覆盖正在运行的数据。</p>
  <section><h2>备份</h2><p>先盘点范围，再创建加密文件。建议等会话和文件写入停止。会话或插件文件内原有的敏感内容仍可能进入加密包，请妥善保存。</p>
  ${form(csrf, 'inventory', '<button>盘点备份范围</button>')}
  <p>备份包位置：<code>${esc(directory)}</code>。</p></section>
  <section><h2>检查与恢复</h2><p>将已有的 .dshmbak 备份放到上述目录，再选包检查。只解包到隔离目录。</p>
  ${choose ? form(csrf, 'inspect', `<label>备份包 <select name="file" required>${choose}</select></label>${pw}<button>验证并预览</button>`) : '<p>还没有可检查的备份包。</p>'}</section>`;
}

async function readForm(req, signal) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') throw new Error('FORM');
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    signal.throwIfAborted();
    bytes += chunk.length;
    if (bytes > 8192) throw new Error('FORM_SIZE');
    chunks.push(chunk);
  }
  const f = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  for (const key of f.keys()) if (f.getAll(key).length !== 1) throw new Error('FORM_DUPLICATE');
  return f;
}

function requirePassword(form, creating) {
  const password = form.get('password');
  if (!password || password.length > 256 || (creating && [...password].length < 12)) throw new Error('PASSWORD_LENGTH');
  if (creating && password !== form.get('confirmPassword')) throw new Error('PASSWORD_MISMATCH');
  return password;
}

function describeError(error) {
  if (error?.message === 'PASSWORD_LENGTH') return '新备份请使用至少 12 个字符的口令。';
  if (error?.message === 'PASSWORD_MISMATCH') return '两次输入的口令不一致。';
  if (error?.message === 'PREVIEW_EXPIRED') return '预览已过期，请重新检查备份包。';
  if (error?.message === 'UNSUPPORTED_BACKUP') return '这不是当前版本可恢复的 DSHM 备份。';
  if (error?.message === 'NO_FILES') return '没有可以写入的备份文件。';
  if (error?.message === 'NEED_PARTIAL_CONFIRM') return '范围有排除或遗漏，须重新盘点并确认。';
  if (error?.code === 'ENOSPC') return '磁盘空间不足。';
  if (['EACCES','EPERM','EROFS'].includes(error?.code)) return '当前系统不允许访问备份所需的文件或目录。';
  return '操作未完成。请检查口令、包完整性与访问权限；如果正在写入会话或文件，请等写入结束再试。';
}

export function createBackupHandler({origin, getProfile, collect, flush, getRoots = profile => resolveOutputRoots({profile}), engine = {createArchive, inspectArchive, restoreArchive}}) {
  const authority = new URL(origin);
  const csrf = hex(32);
  const previews = new Map();
  let busy = false;
  const forget = () => { for (const [id, entry] of previews) if (entry.expires < Date.now()) previews.delete(id); };

  return async (req, res, peer) => {
    if (!loopbackHost.has(authority.hostname) || !loopback.has(req.socket?.remoteAddress)
      || req.headers.host !== authority.host || peer?.principal?.kind !== 'owner' || peer.signal?.aborted) {
      render(res, 403, '<p>此页面仅限本机已登录的 DSHM 所有者。</p>');
      return;
    }
    if (req.url !== route || !['GET','POST'].includes(req.method)) {
      render(res, 405, '<p>请求方式不受支持。</p>');
      return;
    }
    if (req.method === 'POST' && req.headers.origin !== authority.origin) {
      render(res, 403, '<p>仅接收此页面发起的同源请求。</p>');
      return;
    }
    const request = new AbortController();
    const handleClose = () => request.abort();
    res.once('close', handleClose);
    const signal = peer.signal ? AbortSignal.any([request.signal, peer.signal]) : request.signal;
    let locked = false;
    try {
      const profile = getProfile();
      const roots = await getRoots(profile);
      if (req.method === 'GET') {
        render(res, 200, front(csrf, await listArchives(roots.backup), roots.backup));
        return;
      }
      const params = await readForm(req, signal);
      if (!same(params.get('csrf'), csrf)) { render(res, 403, '<p>请求已失效，请重新打开页面。</p>'); return; }
      if (busy) { render(res, 409, `<p>已有备份或恢复操作在运行。</p>${back}`); return; }
      busy = locked = true;
      forget();
      const action = params.get('action');
      if (action === 'inventory') {
        const plan = await collect({home: roots.home, profile, signal});
        render(res, 200, `<h2>备份范围</h2>${reportHtml(plan.report)}<p>备份只是所列范围，不是设备镜像。</p>${form(csrf, 'create', `${pw}<label>再次输入 <input type="password" name="confirmPassword" maxlength="256" autocomplete="off" required></label><label><input type="checkbox" name="accepted" value="yes" required> 确认仅备份上述可读取的范围</label><button>创建备份</button>`)}${back}`);
        return;
      }
      if (action === 'create') {
        if (params.get('accepted') !== 'yes') throw new Error('NEED_PARTIAL_CONFIRM');
        const password = requirePassword(params, true);
        await flush();
        const plan = await collect({home: roots.home, profile, signal});
        if (!plan.files.length) throw new Error('NO_FILES');
        await ensureChildDir(roots.download ?? roots.home, roots.backup);
        const filename = newId('DSHM') + extension;
        const archive = await engine.createArchive({target: join(roots.backup, filename), password, files: plan.files, metadata: buildMetadata(plan), signal});
        render(res, 201, `<h2>已创建加密备份</h2><p><code>${esc(join(roots.backup, filename))}</code> · ${archive.files.length} 个文件</p>${reportHtml(plan.report)}<p>请把包另外复制一份；口令不要和备份放在一起。</p>${back}`);
        return;
      }
      const file = params.get('file');
      if (!validBackupName(file) || !(await listArchives(roots.backup)).includes(file)) { render(res, 404, `<p>找不到指定备份。</p>${back}`); return; }
      const source = join(roots.backup, file);
      if (action === 'inspect') {
        const archive = await engine.inspectArchive({source, password: requirePassword(params, false), signal});
        if (archive.metadata?.kind !== 'dshm-backup' || archive.metadata?.dsh !== runtimeVersion || !archive.archiveId) throw new Error('UNSUPPORTED_BACKUP');
        if (previews.size >= 12) previews.delete(previews.keys().next().value);
        const token = hex(24);
        const choices = new Map([['all', undefined]]);
        for (const prefix of ['home/', 'plugins/', 'workspaces/', 'reviewed/']) {
          const selected = archive.files.filter(item => item.path.startsWith(prefix)).map(item => item.path);
          if (selected.length) choices.set(prefix, selected);
        }
        const labels = [['all','全部'], ['home/','会话、附件及已包含的 DSH 数据'], ['plugins/','插件包'], ['workspaces/','工作区文件'], ['reviewed/','已审查的独立配置文件']];
        const packages = Array.isArray(archive.metadata.packages) ? archive.metadata.packages : [];
        for (const pkg of packages.slice(0, 100)) {
          if (typeof pkg?.archiveRoot !== 'string' || !pkg.archiveRoot.startsWith('plugins/')) continue;
          const paths = archive.files.filter(f => f.path.startsWith(`${pkg.archiveRoot}/`)).map(f => f.path);
          if (!paths.length) continue;
          const group = `pkg-${choices.size}`;
          choices.set(group, paths);
          labels.push([group, `${pkg.name ?? '插件'} ${pkg.version ?? ''}`]);
        }
        previews.set(token, {source, id: archive.archiveId, choices, expires: Date.now() + 10 * 60_000});
        const options = labels.filter(([key]) => choices.has(key)).map(([key, label]) => `<option value="${esc(key)}">${esc(label)}</option>`).join('');
        render(res, 200, `<h2>备份校验通过</h2><p><code>${esc(file)}</code> · ${archive.files.length} 个文件 · ${esc(archive.metadata.createdAt ?? '')}</p>${reportHtml(archive.metadata.coverage)}<p>下一步只解到隔离目录；不会启动插件、恢复任务活动状态或覆盖任何数据。</p>${form(csrf, 'restore', `${hidden('file',file)}${hidden('preview',token)}<label>选择恢复内容 <select name="selection">${options}</select></label>${pw}<button>确认恢复到隔离目录</button>`)}${back}`);
        return;
      }
      if (action === 'restore') {
        const token = params.get('preview');
        const preview = previews.get(token);
        const selection = params.get('selection');
        if (!preview || preview.source !== source || !preview.choices.has(selection)) throw new Error('PREVIEW_EXPIRED');
        previews.delete(token);
        await ensureChildDir(roots.home, roots.restore);
        const target = join(roots.restore, newId('restore'));
        const restored = await engine.restoreArchive({source, password: requirePassword(params, false), target, expectedArchiveId: preview.id, select: preview.choices.get(selection), signal});
        render(res, 201, `<h2>已恢复到隔离目录</h2><p><code>${esc(target)}</code> · ${restored.restored.length} 个文件</p><p>尚未写入当前 DSHM，也没有联网下载或加载任何插件。</p>${back}`);
        return;
      }
      render(res, 400, `<p>未知操作。</p>${back}`);
    } catch (error) {
      render(res, 400, `<p>${esc(describeError(error))}</p>${back}`);
    } finally {
      if (locked) busy = false;
      res.off('close', handleClose);
    }
  };
}

export function apply(ctx, config = {}) {
  const paths = {};
  for (const key of ['pluginRoots','workspaceRoots','reviewedFiles']) {
    const values = config[key] ?? [];
    if (!Array.isArray(values) || values.length > 128 || values.some(path => typeof path !== 'string' || !isAbsolute(path))) throw new Error(`dshm-backup: ${key} 必须为绝对路径数组（至多 128 个）`);
    paths[key] = values;
  }
  const handler = createBackupHandler({
    origin: ctx.webServer.getOrigin(),
    getProfile: () => ctx.get('profileContext'),
    collect: options => collectBackup({...options, ...paths, ctx}),
    flush: () => ctx.get('sessionPersistence')?.flush(),
  });
  ctx.effect(() => ctx.webServer.register({kind:'exact', path: route, auth:'required', handler}));
}
