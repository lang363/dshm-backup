import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createArchive, inspectArchive, restoreArchive } from './archive.mjs';
import { buildMetadata, ensureChildDir, extension, listArchives, newId, resolveOutputRoots, runtimeVersion, validBackupName } from './backup.mjs';
import { inspectMigration, importMigration } from './migration.mjs';
import { defaultPreferences } from './preferences.mjs';
import { receiveArchive, uploadSize } from './reinstall-upload.mjs';
import { createProgress } from './progress.mjs';
import { applyPlugins, takePendingPluginItems } from './reinstall.mjs';

export const settingsApiRoute = '/dshm-backup/api';
const csrfHeader = 'x-dshm-backup-csrf';
const maxJsonBytes = 8 * 1024;
const shortLifetime = 10 * 60_000;
const progressLifetime = 60 * 1000;
const preferenceKeys = Object.keys(defaultPreferences);
const utf8 = new TextDecoder('utf-8', {fatal:true});
const noFollow = constants.O_NOFOLLOW ?? 0;
const noBlock = constants.O_NONBLOCK ?? 0;
const headers = {
  'Content-Type':'application/json; charset=utf-8',
  'Cache-Control':'no-store',
  'X-Content-Type-Options':'nosniff',
  'Cross-Origin-Resource-Policy':'same-origin',
  'Referrer-Policy':'no-referrer',
};

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const invalid = () => new ApiError(400, '请求内容无效。');
const obsoletePlan = () => new ApiError(409, '盘点已过期或备份范围已变化，请重新盘点并确认。');
const obsoletePreview = () => new ApiError(409, '预览已过期或备份包已变化，请重新检查备份包。');
const obsoleteImportPlan = () => new ApiError(409, '导入计划无效或已过期，请重新检查备份包并准备导入。');
const unsafePreferences = () => new ApiError(400, '无法安全读取或写入备份设置。');
const missingArchive = () => new ApiError(404, '找不到指定备份包。');
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hex = bytes => randomBytes(bytes).toString('hex');
const isIdentifier = value => typeof value === 'string' && /^[a-f0-9]{48}$/u.test(value);
const loopback = host => typeof host === 'string' && (host === '::1' ||
  /^(?:::ffff:)?127(?:\.\d{1,3}){3}$/u.test(host));

function send(res, status, payload, otherHeaders) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {...headers, ...otherHeaders}).end(JSON.stringify(payload));
}

function progressQueryCsrf(url) {
  if (typeof url !== 'string') return undefined
  try {
    const query = new URL(url, 'http://localhost').searchParams
    if (query.get('action') === 'progress') return query.get('csrf') || undefined
  } catch { /* 未能解析的查询字符串不作为进度请求 */ }
  return undefined
}

function progressStateOf(entry, now) {
  if (!entry) return null
  const current = typeof entry.state === 'function' ? entry.state() : entry.state
  if (entry.expires === undefined || now <= entry.expires) return current
  return null
}

function failed(res, error) {
  if (error instanceof ApiError) {
    send(res, error.status, {ok:false, message:error.message}, error.status === 413 ? {'Connection':'close'} : undefined);
  } else if (error?.code === 'ERR_DSHM_ARCHIVE_ID' || error?.code === 'ERR_DSHM_ARCHIVE_CHANGED') {
    send(res, 409, {ok:false, message:'备份包或源文件在操作期间发生变化，请重新检查或盘点。'});
  } else if (error?.code === 'ERR_DSHM_ARCHIVE_AUTH') {
    send(res, 400, {ok:false, message:'口令不正确，或备份包已损坏。'});
  } else if (error?.code === 'ERR_DSHM_UPLOAD_FORMAT' || error?.code === 'ERR_DSHM_UPLOAD_UNSAFE') {
    send(res, 400, {ok:false, message:error.message}, {'Connection':'close'});
  } else if (error?.code === 'ERR_DSHM_REINSTALL_UNAVAILABLE') {
    send(res, 409, {ok:false, message:error.message});
  } else if (error?.code === 'ERR_DSHM_MIGRATION_EMPTY') {
    send(res, 400, {ok:false, message:'此备份没有可导入干净数据目录的内容，仍可使用隔离提取。'});
  } else if (error?.code === 'ERR_DSHM_MIGRATION_FORMAT') {
    send(res, 400, {ok:false, message:'此备份的内容不适合导入干净数据目录。'});
  } else if (error?.code === 'ERR_DSHM_MIGRATION_CONFLICT') {
    send(res, 409, {ok:false, message:'导入未完成：备份内容或隔离目标存在冲突。'});
  } else if (error?.code === 'ENOSPC') {
    send(res, 500, {ok:false, message:'磁盘空间不足。'});
  } else if (['EACCES','EPERM','EROFS'].includes(error?.code)) {
    send(res, 400, {ok:false, message:'当前系统不允许访问备份所需的文件或目录。'});
  } else {
    // Parser, crypto and filesystem errors may include sensitive input or source paths.
    send(res, 400, {ok:false, message:'操作未完成。请检查备份包与访问权限，或等文件写入结束再试。'});
  }
}

async function readJson(req, signal) {
  const oversize = () => new ApiError(413, '请求内容过大。');
  const length = req.headers['content-length'];
  if (length !== undefined && Number(length) > maxJsonBytes) throw oversize();
  const chunks = [];
  let size = 0;
  // Preserve the socket long enough to send a 413 for oversized chunked bodies.
  for await (const chunk of (req.iterator?.({destroyOnReturn:false}) ?? req)) {
    signal.throwIfAborted();
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxJsonBytes) throw oversize();
    chunks.push(bytes);
  }
  try {
    const value = JSON.parse(utf8.decode(Buffer.concat(chunks, size)));
    if (isRecord(value)) return value;
  } catch { /* Do not expose parser details. */ }
  throw invalid();
}

function normalPreferences(value) {
  if (!isRecord(value) || Object.keys(value).length !== preferenceKeys.length ||
      preferenceKeys.some(key => !Object.hasOwn(value, key) || typeof value[key] !== 'boolean')) {
    throw new ApiError(400, '备份范围设置无效，请重新打开设置。');
  }
  return Object.fromEntries(preferenceKeys.map(key => [key, value[key]]));
}

const statIfExists = (path, options) => lstat(path, options).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
const sameNode = (a, b) => !!a && !!b && a.ino === b.ino && a.dev === b.dev;

async function verifyDirectory(directory, expected) {
  const state = await lstat(directory);
  if (!state.isDirectory() || (expected && !sameNode(state, expected)) || await realpath(directory) !== directory) {
    throw unsafePreferences();
  }
  return state;
}

async function preferenceFile(path) {
  const state = await statIfExists(path);
  if (state && (!state.isFile() || state.nlink !== 1 || state.size > maxJsonBytes || await realpath(path) !== path)) {
    throw unsafePreferences();
  }
  return state;
}

async function readPreferences(home) {
  const directory = join(home, 'backup');
  if (!await statIfExists(directory)) return {...defaultPreferences};
  const parent = await verifyDirectory(directory);
  const path = join(directory, 'preferences.json');
  const before = await preferenceFile(path);
  if (!before) return {...defaultPreferences};
  const reader = await open(path, constants.O_RDONLY | noFollow | noBlock);
  try {
    if (!sameNode(before, await reader.stat())) throw unsafePreferences();
    const bytes = Buffer.alloc(maxJsonBytes + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const {bytesRead} = await reader.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > maxJsonBytes) throw unsafePreferences();
    await verifyDirectory(directory, parent);
    const after = await preferenceFile(path);
    if (!sameNode(before, after) || before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs) throw unsafePreferences();
    try { return normalPreferences(JSON.parse(utf8.decode(bytes.subarray(0, offset)))); }
    catch { throw unsafePreferences(); }
  } finally {
    await reader.close();
  }
}

async function savePreferences(home, preferences, signal) {
  const directory = await ensureChildDir(home, join(home, 'backup'));
  const parent = await verifyDirectory(directory);
  const path = join(directory, 'preferences.json');
  const before = await preferenceFile(path);
  const temporary = join(directory, `.preferences-${hex(16)}.tmp`);
  signal.throwIfAborted();
  const writer = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
  let owned;
  let committed = false;
  try {
    try {
      owned = await writer.stat();
      await writer.writeFile(`${JSON.stringify(preferences, null, 2)}\n`);
      await writer.sync();
    } finally {
      await writer.close();
    }
    await verifyDirectory(directory, parent);
    const current = await preferenceFile(path);
    if ((before || current) && !sameNode(before, current) || !sameNode(owned, await preferenceFile(temporary))) {
      throw unsafePreferences();
    }
    signal.throwIfAborted();
    await rename(temporary, path);
    committed = true;
  } finally {
    if (owned && !committed) {
      // Do not unlink an intervening replacement or follow a replaced directory.
      await verifyDirectory(directory, parent);
      if (sameNode(owned, await statIfExists(temporary))) await unlink(temporary);
    }
  }
}

function passwordFor(params, creating = false) {
  const {password} = params;
  if (typeof password !== 'string' || !password.length || password.length > 256 ||
      Buffer.from(password, 'utf8').toString('utf8') !== password || (creating && [...password].length < 12)) {
    throw new ApiError(400, creating ? '新备份请使用 12–256 个字符的口令。' : '请输入备份口令。');
  }
  if (creating && password !== params.confirmPassword) throw new ApiError(400, '两次输入的口令不一致。');
  return password;
}

const fieldsByAction = new Map([
  ['save',['preferences']], ['inventory',[]], ['create',['password','confirmPassword','planId']],
  ['inspect',['file','password']], ['restore',['file','password','preview','selection']],
  ['prepare-import',['file','preview']], ['import',['file','preview','importPlan','password','confirm']],
  ['backup',['password','confirmPassword']], ['reinstall',['file','preview','password','confirm']],
  ['apply-plugins',['pluginRestoreId']],
  ['progress',[]],
]);

function validateRequest(params) {
  const fields = fieldsByAction.get(params.action);
  if (!fields) throw new ApiError(400, '不支持此操作。');
  if (Object.keys(params).length !== fields.length + 1 || fields.some(key => !Object.hasOwn(params, key))) throw invalid();
}

/** Check scope membership, not file size or the changing length of a session log. */
function activeCategories(plan) {
  return plan.report.filter(row => preferenceKeys.includes(row?.category) &&
    ['included','partial'].includes(row.status) && (row.count === undefined || row.count > 0)).map(row => row.category);
}

function fileKey({path, source}) {
  return `${path}\0${source}`;
}

function expanded(plan, approved, signal) {
  if (activeCategories(plan).some(category => !approved.categories.has(category))) return true;
  return plan.files.some(file => {
    signal.throwIfAborted();
    return !approved.files.has(fileKey(file));
  });
}

async function archivesAt(directory) {
  const result = [];
  for (const name of await listArchives(directory)) {
    const path = join(directory, name);
    const stat = await statIfExists(path);
    // Ignore the empty reservation the archive engine uses during atomic publish.
    if (stat?.isFile() && stat.size > 0 && await realpath(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    }) === path) {
      result.push({name, bytes:stat.size, modifiedAt:stat.mtime.toISOString()});
    }
  }
  return result;
}

async function findArchive(directory, file) {
  if (!validBackupName(file)) throw missingArchive();
  const source = join(directory, file);
  const stamp = await statIfExists(source, {bigint:true});
  if (!stamp?.isFile() || await realpath(source).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  }) !== source) throw missingArchive();
  return {source, stamp};
}

function sameArchiveStamp(before, after) {
  return after?.isFile() && sameNode(before, after) && before.mode === after.mode &&
    before.nlink === after.nlink && before.size === after.size && before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs;
}

function restoreChoices(archive) {
  const groups = new Map([['all',{id:'all', label:'全部'}]]);
  const seen = new Set();
  const add = (id, label, prefix) => {
    if (!seen.has(prefix) && archive.files.some(entry => entry.path.startsWith(prefix))) {
      seen.add(prefix);
      groups.set(id, {id, label, prefix});
    }
  };
  for (const [prefix, label] of [
    ['home/','会话、附件及已包含的 DSH 数据'], ['plugins/','插件包'],
    ['workspaces/','工作区文件'], ['reviewed/','已审查的独立配置文件'],
  ]) add(prefix, label, prefix);
  const packages = Array.isArray(archive.metadata.packages) ? archive.metadata.packages : [];
  for (const pkg of packages.slice(0, 100)) {
    if (typeof pkg?.archiveRoot !== 'string' || !pkg.archiveRoot.startsWith('plugins/')) continue;
    const label = `${typeof pkg.name === 'string' ? pkg.name.slice(0, 160) : '插件'} ${typeof pkg.version === 'string' ? pkg.version.slice(0, 48) : ''}`.trim();
    add(`pkg-${groups.size}`, label, `${pkg.archiveRoot}/`);
  }
  return groups;
}

function previewReport(rows) {
  return Array.isArray(rows) ? rows.slice(0, 100).filter(isRecord).map(row => ({
    category:typeof row.category === 'string' ? row.category.slice(0, 100) : 'other',
    status:typeof row.status === 'string' ? row.status.slice(0, 100) : '',
    ...(Number.isSafeInteger(row.count) && row.count >= 0 ? {count:row.count} : {}),
    ...(Number.isSafeInteger(row.bytes) && row.bytes >= 0 ? {bytes:row.bytes} : {}),
    ...(typeof row.reason === 'string' ? {reason:row.reason.slice(0, 500)} : {}),
  })) : [];
}

function boundedSet(map, key, value, maxSize) {
  map.delete(key);
  if (map.size >= maxSize) map.delete(map.keys().next().value);
  map.set(key, value);
}

export function createBackupSettingsHandler({getOrigin, getProfile, collect, flush,
  getRoots = profile => resolveOutputRoots({profile}), engine = {createArchive, inspectArchive, restoreArchive},
  migration = {inspectMigration, importMigration}, reinstall}) {
  const csrfSecret = randomBytes(32);
  const peers = new WeakMap();
  const plans = new Map();
  const previews = new Map();
  // 按 csrf 区分的任务进度：运行中保存进度对象，完成后保留最近一次结果 60 秒。
  const progressByCsrf = new Map();
  let busy = false;

  function csrfFor(req, peer, authority) {
    let id = peers.get(peer);
    if (id === undefined) { id = hex(16); peers.set(peer, id); }
    // Host token auth shares one owner Peer across browser logins. Bind the token
    // to the same authority-scoped authentication cookie, not arbitrary cookies.
    const audience = authority.protocol === 'https:' ? authority.origin : authority.host;
    const name = `dsh-auth-${createHash('sha256').update(audience).digest('base64url')}`;
    const cookie = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`));
    return createHmac('sha256', csrfSecret).update(`${id}\0${authority.origin}\0${cookie ?? ''}`).digest('hex');
  }

  return async function handleBackupSettings(req, res, peer) {
    let authority;
    try { authority = new URL(getOrigin()); } catch { /* Fail closed during startup or rebind. */ }
    if (!authority || !['http:','https:'].includes(authority.protocol) ||
        !(authority.hostname === 'localhost' || authority.hostname === '[::1]' || loopback(authority.hostname)) ||
        !loopback(req.socket?.remoteAddress) || req.headers.host !== authority.host ||
        (req.headersDistinct?.host && req.headersDistinct.host.length !== 1) ||
        peer?.principal?.kind !== 'owner' || peer.signal?.aborted) {
      send(res, 403, {ok:false, message:'备份设置仅限本机已登录的 DSHM 所有者。'});
      return;
    }
    if (req.method !== 'GET' && req.method !== 'POST') {
      send(res, 405, {ok:false, message:'请求方式不受支持。'}, {Allow:'GET, POST'});
      return;
    }
    if (req.method === 'POST' && req.headers.origin !== authority.origin) {
      send(res, 403, {ok:false, message:'仅接收本机设置页发起的同源请求。'});
      return;
    }
    const csrf = csrfFor(req, peer, authority);
    const receiving = req.method === 'POST' && req.headers['x-dshm-backup-upload'] === '1';
    // 进度轮询通过 GET 查询参数 action=progress&csrf=... 访问同一路径。
    const progressCsrf = req.method === 'GET' ? progressQueryCsrf(req.url) : undefined;
    if (req.url !== settingsApiRoute && progressCsrf === undefined) {
      send(res, 404, {ok:false, message:'请求路径无效。'});
      return;
    }
    if (req.method === 'POST') {
      const provided = req.headers[csrfHeader];
      if (typeof provided !== 'string' || !/^[a-f0-9]{64}$/u.test(provided) ||
          !timingSafeEqual(Buffer.from(csrf, 'hex'), Buffer.from(provided, 'hex'))) {
        send(res, 403, {ok:false, message:'请求验证已失效，请重新打开备份设置。'});
        return;
      }
      const contentType = req.headers['content-type'];
      if (!receiving && (typeof contentType !== 'string' || contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json')) {
        send(res, 415, {ok:false, message:'请求必须使用 JSON 格式。'});
        return;
      }
    }

    const controller = new AbortController();
    const close = () => controller.abort();
    res.once('close', close);
    const signal = peer.signal ? AbortSignal.any([controller.signal, peer.signal]) : controller.signal;
    let locked = false;
    try {
      signal.throwIfAborted();
      let params;
      if (req.method === 'POST') {
        if (receiving) uploadSize(req);
        else {
          params = await readJson(req, signal);
          validateRequest(params);
        }
        if (busy) throw new ApiError(409, '已有备份操作在运行，请稍后再试。');
        busy = locked = true;
      }
      signal.throwIfAborted();
      const profile = getProfile();
      const roots = await getRoots(profile);
      if (receiving) {
        const directory = await ensureChildDir(roots.download ?? roots.home,roots.backup);
        const received = await receiveArchive({req,directory,signal});
        send(res,201,{ok:true,...received});
        return;
      }
      if (req.method === 'GET') {
        if (progressCsrf !== undefined) {
          const now = Date.now()
          const entry = progressByCsrf.get(progressCsrf)
          send(res, 200, {ok:true, progress: progressStateOf(entry, now)})
          return;
        }
        const [preferences, archives] = await Promise.all([readPreferences(roots.home), archivesAt(roots.backup)]);
        send(res, 200, {ok:true, preferences, archives, directory:roots.backup, csrf,
          externalBackup:!!roots.download, canRestore:reinstall?.available?.() === true});
        return;
      }
      const now = Date.now();
      for (const map of [plans, previews]) for (const [key, entry] of map) if (entry.expires <= now) map.delete(key);
      const {action} = params;
      if (action === 'progress') {
        const now = Date.now()
        const entry = progressByCsrf.get(csrf)
        send(res, 200, {ok:true, progress: progressStateOf(entry, now)})
        return;
      }
      if (action === 'save') {
        const preferences = normalPreferences(params.preferences);
        await savePreferences(roots.home, preferences, signal);
        // Discard plans across sessions, even if settings are later changed back.
        for (const [key, entry] of plans) if (entry.home === roots.home) plans.delete(key);
        send(res, 200, {ok:true, preferences});
        return;
      }
      if (action === 'backup') {
        if (!roots.download) throw new ApiError(409, '无法访问外部备份目录。重新打开 DSHM 并授权下载目录后再试；不会将重装备份只留在应用私有空间。');
        const password = passwordFor(params, true);
        await flush?.();
        signal.throwIfAborted();
        const plan = await collect({home:roots.home, profile, preferences:defaultPreferences, signal});
        signal.throwIfAborted();
        if (!plan.files.length) throw new ApiError(400, '没有可以写入的备份文件。');
        await ensureChildDir(roots.download, roots.backup);
        const name = newId('DSHM') + extension;
        const task = createProgress();
        task.begin(plan.files.length, {phase: 'backup', message: '正在写入加密备份…', unit: 'files'});
        progressByCsrf.set(csrf, task);
        let last = 0;
        const archive = await engine.createArchive({target:join(roots.backup, name), password, files:plan.files,
          metadata:buildMetadata(plan), signal,
          onProgress: (done, total) => {
            // 归档按字节回报；总量变化时切到字节模式，百分比才是真实进度。
            if (total > 0 && total !== task.state().total) task.begin(total, {phase: '写入', message: '正在写入加密备份…', unit: 'bytes'});
            task.set(done); last = done;
          }});
        task.finish('备份完成');
        progressByCsrf.set(csrf, {state: task.state(), expires: Date.now() + progressLifetime});
        send(res, 201, {ok:true, name, directory:roots.backup, files:archive.files.length, report:previewReport(plan.report)});
        return;
      }
      if (action === 'inventory' || action === 'create') {
        const preferences = await readPreferences(roots.home);
        const scope = JSON.stringify([roots.home, roots.backup, profile?.dir, profile?.id, preferences]);
        if (action === 'inventory') {
          plans.delete(csrf);
          const plan = await collect({home:roots.home, profile, preferences, signal});
          signal.throwIfAborted();
          const id = hex(24);
          boundedSet(plans, csrf, {id, scope, home:roots.home, categories:new Set(activeCategories(plan)),
            files:new Set(plan.files.map(fileKey)), expires:Date.now() + shortLifetime}, 4);
          send(res, 200, {ok:true, report:previewReport(plan.report), files:plan.files.length, planId:id});
          return;
        }
        const approved = plans.get(csrf);
        if (!approved || !isIdentifier(params.planId) || approved.id !== params.planId || approved.scope !== scope) throw obsoletePlan();
        const password = passwordFor(params, true);
        plans.delete(csrf);
        if (preferences.sessions) await flush?.();
        signal.throwIfAborted();
        const plan = await collect({home:roots.home, profile, preferences, signal});
        signal.throwIfAborted();
        if (!plan.files.length) throw new ApiError(400, '没有可以写入的备份文件。');
        if (expanded(plan, approved, signal) || JSON.stringify(await readPreferences(roots.home)) !== JSON.stringify(preferences)) {
          throw obsoletePlan();
        }
        await ensureChildDir(roots.download ?? roots.home, roots.backup);
        const name = newId('DSHM') + extension;
        const archive = await engine.createArchive({target:join(roots.backup, name), password, files:plan.files,
          metadata:buildMetadata(plan), signal});
        send(res, 201, {ok:true, name, directory:roots.backup, files:archive.files.length, report:previewReport(plan.report)});
        return;
      }

      const {source, stamp} = await findArchive(roots.backup, params.file);
      signal.throwIfAborted();
      if (action === 'inspect') {
        const password = passwordFor(params);
        const archive = await engine.inspectArchive({source, password, signal});
        if (archive.metadata?.kind !== 'dshm-backup' || archive.metadata.dsh !== runtimeVersion ||
            typeof archive.archiveId !== 'string' || !/^[a-f0-9]{64}$/u.test(archive.archiveId)) {
          throw new ApiError(400, '这不是当前版本可恢复的 DSHM 备份。');
        }
        if (!sameArchiveStamp(stamp, await statIfExists(source, {bigint:true}))) throw obsoletePreview();
        signal.throwIfAborted();
        const groups = restoreChoices(archive);
        const preview = hex(24);
        // The authenticated archive parser bounds metadata, path lengths and file count.
        // Keep only those inputs and restore choices, never the password or file contents.
        boundedSet(previews, preview, {csrf, source, stamp, home:roots.home, restore:roots.restore, id:archive.archiveId,
          groups, metadata:archive.metadata, paths:archive.files.map(entry => entry.path), expires:Date.now() + shortLifetime}, 4);
        const createdAt = typeof archive.metadata.createdAt === 'string' ? archive.metadata.createdAt.slice(0, 64) : '';
        send(res, 200, {ok:true, preview, report:previewReport(archive.metadata.coverage), files:archive.files.length,
          createdAt, choices:[...groups.values()].map(({id,label}) => ({id,label}))});
        return;
      }

      const preview = isIdentifier(params.preview) && previews.get(params.preview);
      if (!preview || preview.csrf !== csrf || preview.source !== source || preview.restore !== roots.restore ||
          preview.home !== roots.home || preview.expires <= Date.now()) throw obsoletePreview();
      if (action === 'reinstall') {
        if (params.confirm !== true) throw new ApiError(400, '请确认恢复备份到当前 DSHM。');
        if (!reinstall?.available?.()) throw new ApiError(409, '当前核心无法使用重装恢复。备份包未修改。');
        if (!sameArchiveStamp(preview.stamp, stamp)) {
          previews.delete(params.preview);
          throw obsoletePreview();
        }
        const password = passwordFor(params);
        previews.delete(params.preview);
        const task = createProgress();
        progressByCsrf.set(csrf, task);
        let last = 0;
        const summary = await reinstall.restore({roots,source,password,expectedArchiveId:preview.id,archivePaths:preview.paths,signal,
          onProgress: (done, total, phase) => {
            const state = task.state();
            if (total > 0 && total !== state.total) {
              task.begin(total, {phase});
              last = 0;
            } else if (phase && phase !== state.phase) {
              task.begin(total, {phase});
            }
            task.step(done - last);
            last = done;
          }});
        task.finish('恢复完成');
        progressByCsrf.set(csrf, {state: task.state(), expires: Date.now() + progressLifetime});
        send(res, 201, {ok:true,summary});
        return;
      }
      if (action === 'apply-plugins') {
        const {pluginRestoreId} = params;
        if (typeof pluginRestoreId !== 'string' || !pluginRestoreId) throw new ApiError(400, '缺少插件写回标识。');
        const items = takePendingPluginItems(pluginRestoreId);
        if (!items) throw new ApiError(409, '插件写回项已过期或不存在，请重新恢复备份。');
        const task = createProgress();
        const totalFiles = items.reduce((sum, item) => sum + item.files.length, 0);
        task.begin(totalFiles, {phase: '插件', message: '正在将插件写回原路径…'});
        progressByCsrf.set(csrf, task);
        let done = 0, applied = 0, failed = 0;
        const results = [];
        for (const item of items) {
          signal?.throwIfAborted();
          const fileResults = [];
          for (const file of item.files) {
            try {
              const destination = join(item.path, file.relative);
              const parent = dirname(destination);
              await mkdir(parent, {mode: 0o700, recursive: true});
              const temporary = join(parent, `.restore-plugin-${newId('file')}.tmp`);
              const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
              try {
                await handle.writeFile(file.content);
                await handle.sync();
              } finally {
                await handle.close();
              }
              await rename(temporary, destination);
              applied++;
              fileResults.push({relative: file.relative, status: 'applied'});
            } catch {
              failed++;
              fileResults.push({relative: file.relative, status: 'failed'});
            }
            done++;
            task.step(1);
          }
          results.push({name: item.name, version: item.version, path: item.path, files: fileResults});
        }
        task.finish('插件写回完成');
        progressByCsrf.set(csrf, {state: task.state(), expires: Date.now() + progressLifetime});
        send(res, 201, {ok:true, applied, failed, results});
        return;
      }
      if (action === 'prepare-import' || action === 'import') {
        // A stat stamp detects obvious replacements without retaining or asking for a
        // password here. Only the archive engine can reauthenticate its fingerprint.
        if (!sameArchiveStamp(preview.stamp, stamp)) {
          previews.delete(params.preview);
          throw obsoletePreview();
        }
        const inputs = {archivePaths:preview.paths, metadata:preview.metadata};
        if (action === 'prepare-import') {
          const summary = await migration.inspectMigration(inputs);
          signal.throwIfAborted();
          if (preview.expires <= Date.now()) throw obsoletePreview();
          const importPlan = hex(24);
          preview.importPlan = importPlan;
          send(res, 200, {ok:true, importPlan, summary});
          return;
        }

        if (params.confirm !== true) throw new ApiError(400, '请明确确认导入到新的隔离数据目录。');
        if (!isIdentifier(params.importPlan) || preview.importPlan !== params.importPlan) throw obsoleteImportPlan();
        const password = passwordFor(params);
        // Consume before running any side effect, even if the password later fails.
        previews.delete(params.preview);
        const directory = await ensureChildDir(roots.home, join(roots.home, 'backup', 'migration-targets'));
        signal.throwIfAborted();
        const target = join(directory, newId('migration'));
        const {files, summary} = await migration.importMigration({source, password, target,
          expectedArchiveId:preview.id, ...inputs, signal});
        signal.throwIfAborted();
        send(res, 201, {ok:true, target, files, summary});
        return;
      }

      const password = passwordFor(params);
      if (!preview.groups.has(params.selection)) throw obsoletePreview();
      previews.delete(params.preview);
      await ensureChildDir(roots.home, roots.restore);
      const target = join(roots.restore, newId('restore'));
      const {prefix} = preview.groups.get(params.selection);
      const select = prefix === undefined ? undefined : preview.paths.filter(path => path.startsWith(prefix));
      const restored = await engine.restoreArchive({source, password, target, expectedArchiveId:preview.id, select, signal});
      send(res, 201, {ok:true, target, files:restored.restored.length});
    } catch (error) {
      failed(res, error);
    } finally {
      if (locked) busy = false;
      res.off('close', close);
    }
  };
}
