import { mkdir, open, rename } from 'node:fs/promises';
import { isAbsolute, join, posix, win32 } from 'node:path';
import * as zlib from 'node:zlib';
import { restoreArchive } from './archive.mjs';
import { runtimeVersion } from './backup.mjs';

const CURRENT_SESSION_VERSION = 4; // DSH 0.2.3-alpha.3 session event catalog.
const maxHeader = 64 * 1024;
const maxFrame = 128 * 1024;
const generation = /^session(?:\.v([1-9]\d{0,9}))?\.jsonl(\.zstd)?$/u;
const project = /^(?:_no-cwd|--[A-Za-z0-9._~-]{1,251}--)$/u;
const sessionId = /^(?:[A-Za-z0-9._-]|~[A-F0-9]{4})+$/u;
const sha256 = /^[a-f0-9]{64}$/u;
const maxPaths = 100_000;

function fail(code, message) { return Object.assign(new Error(message), {code:`ERR_DSHM_MIGRATION_${code}`}); }
const invalid = () => fail('FORMAT', 'Unsupported or invalid migration data');
const conflict = () => fail('CONFLICT', 'Conflicting migration data or destination');

function partsOf(path) {
  if (typeof path !== 'string' || Buffer.byteLength(path) > 1024) throw invalid();
  const parts = path.split('/');
  if (parts.length > 32 || parts.some(part => !part || part === '.' || part === '..' ||
    /[\\:<>"|?*\u0000-\u001f\u007f]/u.test(part) || /[. ]$/u.test(part))) throw invalid();
  return parts;
}

function planFor({archivePaths, metadata}) {
  if (metadata?.kind !== 'dshm-backup' || metadata.dsh !== runtimeVersion ||
      !Array.isArray(archivePaths) || archivePaths.length > maxPaths) throw invalid();
  const paths = new Map();
  const sessions = new Map();
  const workspaces = new Set();
  const plugins = new Set();
  let attachments = 0, skipped = 0, unrecognizedSessions = 0;
  let requiresOriginalPaths = false;
  for (const path of archivePaths) {
    const [root, a, b, c, d, e, f, ...more] = partsOf(path);
    if (paths.has(path)) throw conflict();
    if (root === 'home' && a === 'sessions' && d && !e && project.test(b) && sessionId.test(c)) {
      const match = generation.exec(d);
      if (!match) { skipped++; continue; }
      const version = Number(match[1] ?? 0);
      if (version > CURRENT_SESSION_VERSION) { unrecognizedSessions++; skipped++; continue; }
      if (sessions.has(c) && sessions.get(c) !== b) throw conflict();
      sessions.set(c, b);
      if (b !== '_no-cwd') requiresOriginalPaths = true;
      paths.set(path, {kind:'session', project:b, id:c, version, compressed:!!match[2]});
    } else if (root === 'home' && a === 'attachments' && b === 'v1' && sha256.test(e) &&
        d === e.slice(0, 2) && !more.length && ((['objects','file-objects'].includes(c) && !f) || (c === 'files' && f))) {
      attachments++;
      paths.set(path, {kind:'attachment', digest:e});
    } else if (root === 'plugins' && a && b && c && d) {
      // Packages are ordinary files in a separate tree, never in dsh-home.
      const identity = a.startsWith('@') ? [a,b,c,d] : [a,b,c];
      if (!/^copy-[1-9]\d*$/u.test(identity.at(-1)) || (a.startsWith('@') && !e)) { skipped++; continue; }
      plugins.add(identity.join('/'));
      paths.set(path, {kind:'extra'});
    } else if (root === 'workspaces' && /^[1-9]\d*$/u.test(a) && b && c) {
      workspaces.add(a);
      paths.set(path, {kind:'extra'});
    } else if (root === 'reviewed' && /^[1-9]\d*$/u.test(a) && b && !c) {
      paths.set(path, {kind:'extra'});
    } else {
      // In particular, never import scheduler state, workspace registration,
      // credentials, or CLI/profile config into a runnable data root.
      skipped++;
    }
  }
  if (!paths.size) throw fail('EMPTY', 'No eligible files for a clean data directory');
  const warnings = [
    '会话路径保持原样。换机后需重新添加工作区；原路径变化可能影响继续会话。',
    '定时任务、原工作区登记、账号和 Profile 不导入。插件和工作区文件仅另存，不启用插件或安装依赖。',
  ];
  if (skipped) warnings.push(`${skipped} 个文件超出此导入方式支持的范围，未导入。仍可使用隔离提取查看原包。`);
  if (unrecognizedSessions) warnings.push(`${unrecognizedSessions} 个较新版本的会话文件未导入。`);
  if (!sessions.size && !attachments) warnings.push('此备份只含补充文件，新的 DSH 数据根中没有可放入的会话或附件。');
  const summary = {sessions:sessions.size, attachments, workspaces:workspaces.size, plugins:plugins.size,
    requiresOriginalPaths, warnings};
  return {paths, summary};
}

export function inspectMigration(inputs) { return planFor(inputs).summary; }

// The core stores a single, newline-terminated header in the first frame.
// Node 22's zstd decoder only promises a single frame; do not read unbounded
// session contents or mistake a second event frame for part of the header.
function firstZstdFrame(data) {
  if (data.length < 6 || data.readUInt32LE(0) !== 0xfd2fb528) throw invalid();
  const flags = data[4];
  if (flags & 0x18) throw invalid();
  const single = !!(flags & 0x20);
  const code = flags >>> 6;
  let offset = 5 + (single ? 0 : 1) + [0,1,2,4][flags & 3] + [single ? 1 : 0,2,4,8][code];
  for (;;) {
    if (offset + 3 > data.length) throw invalid();
    const block = data.readUIntLE(offset, 3);
    offset += 3;
    const type = (block >>> 1) & 3;
    const size = block >>> 3;
    if (type === 3 || size > 128 * 1024) throw invalid();
    offset += type === 1 ? 1 : size;
    if (offset > data.length) throw invalid();
    if (block & 1) break;
  }
  if (flags & 4) offset += 4;
  if (offset > data.length) throw invalid();
  return data.subarray(0, offset);
}

function escapeId(value) {
  if (value === '.' || value === '..') return value.replaceAll('.', '~002E');
  return value.replace(/[^A-Za-z0-9._-]/gu, chars => escapeUnits(chars));
}

function escapeUnits(string) {
  let result = '';
  for (let i = 0; i < string.length; i++) result += '~' + string.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  return result;
}

function projectOf(cwd) {
  if (cwd === undefined) return '_no-cwd';
  const text = cwd.replace(/[/\\:]+/gu, '-').replace(/[^A-Za-z0-9._-]/gu, escapeUnits);
  return `--${(text.replace(/^-+/u, '') || 'root').slice(0, 251)}--`;
}

async function checkSession(directory, path, record, signal) {
  signal?.throwIfAborted();
  if (record.version < CURRENT_SESSION_VERSION) return {verified:false}; // Legacy converter is part of DSH, not this plugin.
  const handle = await open(join(directory, ...path.split('/')), 'r');
  let data;
  try {
    const buffer = Buffer.alloc(record.compressed ? maxFrame : maxHeader + 1);
    let length = 0;
    while (length < buffer.length) {
      signal?.throwIfAborted();
      const {bytesRead} = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (!record.compressed && buffer.subarray(0,length).includes(10)) break;
    }
    data = buffer.subarray(0,length);
  } finally { await handle.close(); }
  if (record.compressed) {
    const frame = firstZstdFrame(data);
    if (typeof zlib.zstdDecompressSync !== 'function') return {verified:false};
    try {
      const windowLogMax = zlib.constants.ZSTD_d_windowLogMax;
      data = zlib.zstdDecompressSync(frame, {maxOutputLength:maxHeader,
        ...(windowLogMax !== undefined ? {params:{[windowLogMax]:20}} : {})});
    } catch { throw invalid(); }
  }
  const newline = data.indexOf(10);
  if (newline < 0 || newline >= maxHeader || (record.compressed && newline !== data.length - 1)) throw invalid();
  let line;
  try { line = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(data.subarray(0,newline))); }
  catch { throw invalid(); }
  if (line?.type !== 'session' || line.version !== record.version || typeof line.id !== 'string' ||
      escapeId(line.id) !== record.id || !Number.isSafeInteger(line.createdAt) || line.createdAt < 0 ||
      typeof line.isSeeded !== 'boolean' || !Number.isSafeInteger(line.delegationDepth) || line.delegationDepth < 0 ||
      (line.cwd !== undefined && (typeof line.cwd !== 'string' || !(posix.isAbsolute(line.cwd) || win32.isAbsolute(line.cwd)))) ||
      projectOf(line.cwd) !== record.project || Object.hasOwn(line,'sandboxMode') || Object.hasOwn(line,'approvalPolicy')) throw invalid();
  return {verified:true, foreignPath:line.cwd !== undefined && !isAbsolute(line.cwd)};
}

export async function importMigration({source, password, target, expectedArchiveId, archivePaths, metadata, signal}) {
  if (typeof expectedArchiveId !== 'string' || !sha256.test(expectedArchiveId)) throw invalid();
  signal?.throwIfAborted();
  const plan = planFor({archivePaths, metadata});
  let summary;
  try {
    const result = await restoreArchive({source, password, target, expectedArchiveId, signal,
      select:[...plan.paths.keys()],
      async prepareOutput({directory, metadata:verifiedMetadata, restored}) {
        if (verifiedMetadata?.kind !== 'dshm-backup' || verifiedMetadata.dsh !== runtimeVersion) throw invalid();
        const verifiedIds = new Set();
        const unverifiedIds = new Set();
        let verifiedAttachments = 0, foreignPaths = 0;
        for (const {path, sha256:digest} of restored) {
          signal?.throwIfAborted();
          const record = plan.paths.get(path);
          if (record.kind === 'attachment') {
            if (record.digest !== digest) throw invalid();
            verifiedAttachments++;
          } else if (record.kind === 'session') {
            const checked = await checkSession(directory, path, record, signal);
            (checked.verified ? verifiedIds : unverifiedIds).add(record.id);
            if (checked.foreignPath) foreignPaths++;
          }
        }
        const warnings = [...plan.summary.warnings,
          '会话检查覆盖当前代的文件头与路径，不等同于 DSHM 真机重放历史事件。'];
        const unverifiedSessions = [...unverifiedIds].filter(id => !verifiedIds.has(id)).length;
        if (unverifiedSessions) warnings.push(`${unverifiedSessions} 个会话只有旧代或当前设备无法验证其压缩头；已保留，需交给 DSHM 验证。`);
        if (foreignPaths) warnings.push('部分会话头指向其他操作系统的路径；当前 DSHM 可能不会加载这些会话。');
        summary = {...plan.summary, warnings, verifiedSessions:verifiedIds.size, unverifiedSessions, verifiedAttachments};
        const data = join(directory, 'dsh-home');
        if ([...plan.paths.values()].some(record => record.kind === 'session' || record.kind === 'attachment')) {
          await rename(join(directory, 'home'), data);
        } else {
          await mkdir(data, {mode:0o700});
        }
      },
    });
    return {files:result.restored.length, summary};
  } catch (error) {
    if (error?.code === 'EEXIST') throw conflict();
    throw error;
  }
}
