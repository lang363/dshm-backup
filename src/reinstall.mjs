import { isDeepStrictEqual } from 'node:util';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { restoreArchive } from './archive.mjs';
import { ensureChildDir, newId } from './backup.mjs';
import { readStoredSession, storedSessionPath } from './restore-session-source.mjs';

const unavailable = message => Object.assign(new Error(message), {code:'ERR_DSHM_REINSTALL_UNAVAILABLE'});

function planPaths(archivePaths) {
  const groups = new Map(), extras = [], attachments = [], homeData = [];
  for (const path of archivePaths) {
    if (path.startsWith('home/sessions/')) {
      const row = storedSessionPath(path);
      if (!row) continue;
      if (!groups.has(row.id)) groups.set(row.id,[]);
      groups.get(row.id).push(row);
    } else if (path.startsWith('home/attachments/v1/')) {
      attachments.push(path);
    } else if (path.startsWith('home/')) {
      // Other DSH home data (config, storages, skills, presets) is restored in
      // place so the reinstalled app comes back close to its previous state.
      if (safeRelative(path.slice(5))) homeData.push(path);
    } else if (/^(?:plugins|workspaces|reviewed)\//u.test(path)) {
      extras.push(path);
    }
  }
  const sessions = [];
  for (const group of groups.values()) {
    const current = group.filter(row => row.version === 4);
    if (current.length === 1 && group.every(row => row.scope === current[0].scope && row.version <= 4)) sessions.push(current[0]);
  }
  return {sessions, unsupported:groups.size-sessions.length, extras, attachments, homeData};
}

/** Relative archive paths we are willing to write back into the live data root. */
// Login data is restored so the signed-in state survives a reinstall; private
// keys and SSH/cloud configuration are still refused even if present.
const privateLeaf = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)|\.ssh$|\.gnupg$|\.aws$|\.(?:pem|key|p12|pfx|kdbx)$)/iu;
function safeRelative(path) {
  if (typeof path !== 'string' || !path) return null;
  const parts = path.split('/');
  if (parts.length > 32 || Buffer.byteLength(path) > 1024) return null;
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || Buffer.byteLength(part) > 255) return null;
    if (/[\\:\u0000-\u001f\u007f]/u.test(part) || privateLeaf.test(part)) return null;
  }
  return path;
}

async function canonicalDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return;
  try {
    const resolved = await realpath(path);
    if ((await lstat(resolved)).isDirectory()) return resolved;
  } catch { /* A path from another device is not a target workspace. */ }
}

async function workspaceFor(registry, root) {
  const locations = new Map();
  for (const workspace of registry.list()) {
    const path = await canonicalDirectory(workspace.path);
    if (path) locations.set(path,workspace);
  }
  const claimed = await canonicalDirectory(root);
  let fallback = locations.get(claimed) ?? locations.values().next().value;
  if (!fallback && claimed) {
    fallback = await registry.initializeDefault?.(async () => claimed);
    if (fallback) locations.set(await canonicalDirectory(fallback.path),fallback);
  }
  if (!fallback || !await canonicalDirectory(fallback.path)) {
    throw unavailable('请先在当前 DSHM 添加一个可访问的工作区，再恢复历史会话。');
  }
  return {locations,fallback};
}

async function equalStored(persistence, artifact, header, signal) {
  const reader = await persistence.open(header.id,'read',{signal});
  try {
    if (reader.header.id !== header.id || reader.header.cwd !== header.cwd || reader.header.createdAt !== header.createdAt ||
        reader.header.parentSession !== header.parentSession || reader.header.origin !== header.origin ||
        reader.header.agentPreset !== header.agentPreset || reader.header.isSeeded !== header.isSeeded ||
        (reader.header.delegationDepth ?? 0) !== (header.delegationDepth ?? 0) ||
        reader.inheritedEventCount !== artifact.inheritedEventCount) return false;
    // Read back through the real persistence seam, not the extracted source.
    for (let offset = 0; offset <= artifact.events.length; offset += 512) {
      signal?.throwIfAborted();
      const want = artifact.events.slice(offset,offset+512);
      const {events} = await reader.read(offset,want.length+1,{signal});
      if (events.length !== Math.min(want.length+1,artifact.events.length-offset) ||
          !want.every((event,i) => isDeepStrictEqual(event,events[i]))) return false;
    }
    return true;
  } finally { await reader.close(); }
}

/** Write non-session DSH home data back to its original relative location. */
async function restoreHomeData({roots, directory, paths, signal}) {
  let restored = 0, updated = 0, failed = 0;
  for (const path of paths) {
    signal?.throwIfAborted();
    const rel = safeRelative(path.slice('home/'.length));
    if (!rel) { failed++; continue; }
    try {
      const parts = rel.split('/');
      const source = join(directory, ...path.split('/'));
      const parent = parts.length > 1
        ? await ensureChildDir(roots.home, join(roots.home, ...parts.slice(0, -1)))
        : roots.home;
      const destination = join(roots.home, ...parts);
      let existed = false;
      try {
        const current = await lstat(destination);
        if (!current.isFile() || current.isSymbolicLink()) { failed++; continue; }
        existed = true;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const temporary = join(parent, `.restore-${newId('file')}.tmp`);
      await copyFile(source, temporary, constants.COPYFILE_EXCL);
      await chmod(temporary, 0o600);
      signal?.throwIfAborted();
      await rename(temporary, destination);
      if (existed) updated++; else restored++;
    } catch {
      signal?.throwIfAborted();
      failed++;
    }
  }
  return {restored, updated, failed};
}

export function createReinstallService(options) {
  const {getServices,restoreAttachments,extractArchive = restoreArchive} = options;
  const hasServices = value => options.catalog?.currentVersion === 4 && typeof value?.registry?.list === 'function' &&
    ['create','stat','open'].every(name => typeof value?.persistence?.[name] === 'function');
  function available() { return hasServices(getServices()); }

  async function restore({roots, source, password, expectedArchiveId, archivePaths, signal, onProgress}) {
    const services = getServices();
    if (!hasServices(services)) throw unavailable('当前 DSHM 核心未提供受支持的会话恢复服务。');
    if (typeof expectedArchiveId !== 'string' || !/^[0-9a-f]{64}$/u.test(expectedArchiveId)) throw unavailable('请先验证备份。');
    const catalog = options.catalog;
    const plan = planPaths(archivePaths);
    if (!plan.sessions.length && !plan.extras.length && !plan.attachments.length && !plan.homeData.length) throw unavailable('备份包内没有本版可恢复的内容。');
    const parent = await ensureChildDir(roots.home,join(roots.home,'backup','reinstall'));
    const scratch = await mkdtemp(join(parent,'.import-'));
    const before = await lstat(scratch,{bigint:true});
    const directory = join(scratch,'verified');
    const warnings = [];
    const summary = {restoredSessions:0,existingSessions:0,failedSessions:plan.unsupported,restoredAttachments:0,
      restoredHomeFiles:0,updatedHomeFiles:0,failedHomeFiles:0,keptPlugins:0,keptWorkspaceFiles:0,warnings};
    let movedCwd = 0, attachFailed = 0, nonRoot = 0, started = false;
    let progressDone = 0;
    const total = plan.sessions.length + plan.attachments.length + plan.homeData.length + plan.extras.length;
    const advance = (count, phase) => { progressDone += count; onProgress?.(progressDone, total, phase) };
    onProgress?.(0, total, '验证');
    try {
      await extractArchive({source,password,target:directory,expectedArchiveId,signal,
        select:[...plan.sessions.map(row => row.path),...plan.attachments,...plan.homeData,...plan.extras]});
      const workspace = plan.sessions.length ? await workspaceFor(services.registry,roots.download) : null;
      const attachments = plan.attachments.length && services.attachments
        ? restoreAttachments?.({paths:plan.attachments,directory,services,signal}) : undefined;
      if (attachments) {
        started = true;
        await attachments.files();
        advance(plan.attachments.length, '附件');
      } else if (plan.attachments.length) {
        warnings.push('本次未将附件写入当前附件库；附件仍在原备份包中。');
      }
      for (const record of plan.sessions) {
        signal?.throwIfAborted();
        try {
          const artifact = await readStoredSession({directory,record,catalog,signal});
          await attachments?.events(artifact.events);
          const original = await canonicalDirectory(artifact.header.cwd);
          const target = workspace.locations.get(original) ?? workspace.fallback;
          const actual = await canonicalDirectory(target.path);
          if (!actual) throw unavailable('目标工作区已不可用。');
          const header = {...artifact.header,cwd:actual};
          const {persistence,projectionCache} = services;
          if (await persistence.stat(header.id,{signal})) {
            summary.existingSessions++;
            // A prior successful write may have been interrupted before attachment.
            if (!header.origin && await equalStored(persistence,artifact,header,signal)) {
              try { await target.attachSession(header.id); } catch { attachFailed++; }
            }
            continue;
          }
          signal?.throwIfAborted();
          started = true;
          const handle = await persistence.create(header,{inheritedEventCount:artifact.inheritedEventCount,signal});
          try {
            if (artifact.events.length) await handle.append(artifact.events);
            await handle.flush();
          } finally { await handle.close(); }
          if (!await equalStored(persistence,artifact,header)) throw unavailable('写入后未能核对会话。');
          summary.restoredSessions++;
          if (artifact.header.cwd !== actual) movedCwd++;
          if (header.origin) nonRoot++;
          else try { await target.attachSession(header.id); } catch { attachFailed++; }
          try { projectionCache?.coldSnapshot(header,artifact.inheritedEventCount,artifact.events); } catch { /* The history itself is already durable. */ }
        } catch (error) {
          signal?.throwIfAborted();
          if (error?.name === 'SessionAlreadyExistsError') summary.existingSessions++;
          else summary.failedSessions++;
        }
        advance(1, '会话');
      }
      if (plan.homeData.length) {
        started = true;
        const data = await restoreHomeData({roots,directory,paths:plan.homeData,signal});
        summary.restoredHomeFiles = data.restored;
        summary.updatedHomeFiles = data.updated;
        summary.failedHomeFiles = data.failed;
        if (data.updated) warnings.push(`${data.updated} 个配置或数据文件已按备份覆盖为备份时的内容。`);
        if (data.failed) warnings.push(`${data.failed} 个 DSH 数据文件未能写回，原文件保留在备份包中。`);
        if (plan.homeData.some(path => /^home\/storages\/(?:schedule|workspace)\.json$/u.test(path))) {
          warnings.push('已写回任务和工作区登记记录；重装后定时任务会按原计划恢复运行，请立即检查并停用不需要的任务。');
        }
        advance(plan.homeData.length, '配置');
      }
      if (plan.extras.length) {
        // Plugin and workspace source files are kept verbatim as an archive of
        // record; they are never installed, loaded or written over live config.
        const supplement = join(scratch,'supplements');
        await mkdir(supplement,{mode:0o700});
        for (const path of new Set(plan.extras.map(path => path.split('/')[0]))) {
          await rename(join(directory,path),join(supplement,path));
        }
        await rename(supplement,join(parent,newId('supplements')));
        summary.keptPlugins = plan.extras.filter(path => path.startsWith('plugins/')).length;
        summary.keptWorkspaceFiles = plan.extras.filter(path => path.startsWith('workspaces/')).length;
        warnings.push('插件原文件与工作区文件已原样留存到恢复目录；未自动安装插件或覆盖工作区。');
        advance(plan.extras.length, '插件');
      }
      if (attachments) {
        const result = attachments.result();
        summary.restoredAttachments = result.count;
        warnings.push(...result.warnings);
      }
      if (summary.failedSessions) warnings.push('部分会话格式不受支持、损坏或未能写入；原备份仍可重试。');
      if (attachFailed) warnings.push(`${attachFailed} 个会话已存在于存储，但未加入目标工作区；可在未分组列表核对。`);
      if (nonRoot) warnings.push(`${nonRoot} 个子会话保留原关系，本身不一定单独显示在侧栏。`);
      if (movedCwd) warnings.push(`${movedCwd} 个会话登记到了当前可访问的目录；历史中的命令和路径未改写。`);
      return summary;
    } catch (error) {
      if (started && !signal?.aborted) throw unavailable('恢复中途停止，可能已有部分数据写入。请先检查会话列表，现有会话不会被覆盖。');
      throw error;
    } finally {
      const after = await lstat(scratch,{bigint:true});
      if (after.isDirectory() && before.dev === after.dev && before.ino === after.ino && await realpath(scratch) === scratch) {
        await rm(scratch,{recursive:true});
      }
    }
  }
  return {available,restore};
}
