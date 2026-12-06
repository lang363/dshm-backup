import { isDeepStrictEqual } from 'node:util';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { restoreArchive } from './archive.mjs';
import { ensureChildDir, newId } from './backup.mjs';
import { readStoredSession, storedSessionPath } from './restore-session-source.mjs';

const unavailable = message => Object.assign(new Error(message), {code:'ERR_DSHM_REINSTALL_UNAVAILABLE'});

// 待写回插件项，由 preparePlugins 产生、applyPlugins 消费。恢复过程会立即消费，不再跨请求保留。
const pendingPlugins = new Map();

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

/** 扫描已解压的插件原文件，返回待写回列表，不执行任何覆盖。
 * archivePaths：归档中 plugins/ 下的相对路径；metadata.packages 提供 name/version/archiveRoot/sourceRoot；
 * directory：restoreArchive 解压后的暂存目录，其下按 archiveRoot 存放了各包文件。
 * 若 sourceRoot 不存在或不是目录，则跳过该包并记入 warnings。 */
export async function preparePlugins({archivePaths = [], metadata, directory, fallbackRoot}) {
  const items = [];
  const warnings = [];
  const packages = Array.isArray(metadata?.packages) ? metadata.packages : [];
  const wanted = new Set(archivePaths.filter(path => typeof path === 'string' && path.startsWith('plugins/')));
  for (const pkg of packages) {
    const {name, version, archiveRoot, sourceRoot} = pkg;
    if (!name || !archiveRoot) continue;
    // 仅处理本次归档中确实存在的插件包
    if (!wanted.has(`${archiveRoot}/package.json`) && !archivePaths.some(path => path.startsWith(`${archiveRoot}/`))) continue;
    // 优先写回原路径；原路径不存在时，落到当前 profile 的插件目录，
    // 这样重启后仍会被加载（profile 的依赖清单随用户数据一起恢复）。
    let targetPath = typeof sourceRoot === 'string' ? sourceRoot : '';
    let usable = false;
    if (targetPath) {
      try {
        const stat = await lstat(targetPath);
        usable = stat.isDirectory() && !stat.isSymbolicLink();
      } catch { usable = false; }
    }
    if (!usable) {
      if (!fallbackRoot) {
        warnings.push(`插件 ${name}@${version} 的原路径 ${sourceRoot ?? '(未记录)'} 不存在，且没有可用的 profile 目录，已跳过`);
        continue;
      }
      targetPath = join(fallbackRoot, name);
      try {
        await mkdir(targetPath, {recursive: true, mode: 0o700});
        usable = true;
        warnings.push(`插件 ${name}@${version} 原路径不存在，已改写到 ${targetPath}`);
      } catch {
        warnings.push(`插件 ${name}@${version} 无法创建目录 ${targetPath}，已跳过`);
        continue;
      }
    }
    const archiveDir = join(directory, archiveRoot);
    let entries;
    try { entries = await readdir(archiveDir, {recursive: true}); } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const files = [];
    for (const entry of entries) {
      if (!entry || !entry.isFile()) continue;
      const source = entry.path;
      const rel = relative(archiveDir, source);
      let content;
      try { content = await readFile(source); } catch { continue; }
      files.push({relative: rel, content, size: content.length});
    }
    items.push({name, version, path: targetPath, files});
  }
  return {items, warnings};
}

/** 原子写回插件原文件：no-follow、0600、先写临时文件再 rename 覆盖。 */
export async function applyPlugins({items = []}) {
  let applied = 0, failed = 0;
  const results = [];
  for (const item of items) {
    const fileResults = [];
    for (const file of item.files) {
      const destination = join(item.path, file.relative);
      try {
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
    }
    results.push({name: item.name, version: item.version, path: item.path, files: fileResults});
  }
  return {applied, failed, results};
}

/** 按 id 消费并删除待写回插件项（供设置层调用）。 */
export function takePendingPluginItems(id) {
  if (!id || typeof id !== 'string') return undefined;
  const items = pendingPlugins.get(id);
  if (!items) return undefined;
  pendingPlugins.delete(id);
  return items;
}

async function canonicalDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return;
  try {
    const resolved = await realpath(path);
    if ((await lstat(resolved)).isDirectory()) return resolved;
  } catch { /* A path from another device is not a target workspace. */ }
}

function workspaceApi(registry) {
  for (const name of ['create', 'add', 'register', 'initializeDefault']) {
    if (typeof registry?.[name] === 'function') return name;
  }
  return undefined;
}

/** 若该目录尚未登记为工作区，则尝试用当前核心提供的方法自动创建工作区。 */
async function ensureWorkspace(registry, path) {
  if (!path) return undefined;
  for (const workspace of registry.list()) {
    if (await canonicalDirectory(workspace.path) === path) return workspace;
  }
  const method = workspaceApi(registry);
  if (!method) return undefined;
  for (const arg of [async () => path, path]) {
    try { await registry[method](arg); } catch { /* 换一种参数再试 */ }
    for (const workspace of registry.list()) {
      if (await canonicalDirectory(workspace.path) === path) return workspace;
    }
  }
  return undefined;
}

/** 原工作区目录已不存在时，尝试在允许的根目录下重建；越界或不可写则返回 undefined。 */
async function recreateDirectory(path, roots) {
  if (typeof path !== 'string' || !isAbsolute(path)) return undefined;
  const bases = [roots?.home, roots?.download].filter(value => typeof value === 'string' && isAbsolute(value));
  const inside = bases.some(base => path === base || path.startsWith(base.endsWith('/') ? base : base + '/'));
  if (!inside) {
    // 原路径不在可写范围（跨设备/其他沙箱）：在下载目录下用同名文件夹重建一个可用工作区。
    const base = roots?.download ?? roots?.home;
    if (!base) return undefined;
    const fallbackPath = join(base, 'restored-workspaces', basename(path));
    try {
      await mkdir(fallbackPath, {recursive: true, mode: 0o700});
      const resolvedFallback = await realpath(fallbackPath);
      return (await lstat(resolvedFallback)).isDirectory() ? resolvedFallback : undefined;
    } catch {
      return undefined;
    }
  }
  if (!inside) return undefined;
  try {
    await mkdir(path, {recursive: true, mode: 0o700});
    const resolved = await realpath(path);
    const stat = await lstat(resolved);
    return stat.isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

async function workspaceFor(registry, root, home, roots) {
  const locations = new Map();
  for (const workspace of registry.list()) {
    const path = await canonicalDirectory(workspace.path);
    if (path) locations.set(path,workspace);
  }
  const claimed = await canonicalDirectory(root);
  let fallback = locations.get(claimed) ?? locations.values().next().value;
  if (!fallback) {
    // 当前设备没有任何可用工作区时，自动创建一个（优先用下载目录，其次数据目录）。
    const base = claimed ?? await canonicalDirectory(await ensureChildDir(home, join(home, 'workspace')));
    fallback = await ensureWorkspace(registry, base);
    if (fallback) locations.set(await canonicalDirectory(fallback.path), fallback);
  }
  if (!fallback || !await canonicalDirectory(fallback.path)) {
    throw unavailable('当前设备无法自动创建工作区，恢复未开始。请先在 DSHM 添加一个可访问目录。');
  }
  return {locations, fallback, registry, ensure: path => ensureWorkspace(registry, path), recreate: path => recreateDirectory(path, roots)};
}

/** 把会话挂到工作区；失败时把原因记录成可读提示，而不是静默计数。 */
async function attachToWorkspace(target, id, warnings, signal) {
  signal?.throwIfAborted();
  try {
    await target.attachSession(id);
    return undefined;
  } catch (first) {
    // 刚写入的会话索引可能尚未就绪，稍等后重试一次。
    await new Promise(resolve => setTimeout(resolve, 180));
    try {
      await target.attachSession(id);
      return undefined;
    } catch (error) {
      first = error;
    }
    const reason = first?.code ? `${first.code}` : (first?.message ? String(first.message).slice(0, 120) : '未知原因');
    warnings.push(`会话 ${id} 未能加入工作区 ${target.path}（${reason}），可在未分组列表查看。`);
    return first;
  }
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
async function restoreHomeData({roots, directory, paths, signal, onStep}) {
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
      onStep?.();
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
      restoredHomeFiles:0,updatedHomeFiles:0,failedHomeFiles:0,keptPlugins:0,keptWorkspaceFiles:0,attached:0,pluginRestore:{items:[],warnings:[]},warnings};
    let movedCwd = 0, attachFailed = 0, nonRoot = 0, started = false;
    let progressDone = 0;
    const total = plan.sessions.length + plan.attachments.length + plan.homeData.length + plan.extras.length;
    const advance = (count, phase) => { progressDone += count; onProgress?.(progressDone, total, phase) };
    onProgress?.(0, total, '验证');
    try {
      const extracted = await extractArchive({source,password,target:directory,expectedArchiveId,signal,
        select:[...plan.sessions.map(row => row.path),...plan.attachments,...plan.homeData,...plan.extras]});
      const metadata = extracted.metadata;
      const workspace = plan.sessions.length ? await workspaceFor(services.registry,roots.download,roots.home) : null;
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
          // 会话优先回到原来的工作区；该目录仍存在但未登记时自动创建工作区，否则用默认工作区。
          let target = workspace.locations.get(original);
          if (!target && original) {
            // 原目录被删除时，在允许的根目录下重建它，再登记为工作区。
            const recreated = await workspace.recreate(original);
            target = await workspace.ensure(recreated ?? original);
            if (target) workspace.locations.set(original, target);
          }
          target = target ?? workspace.fallback;
          const actual = await canonicalDirectory(target.path);
          if (!actual) throw unavailable('目标工作区已不可用。');
          const header = {...artifact.header,cwd:actual};
          const {persistence,projectionCache} = services;
          if (await persistence.stat(header.id,{signal})) {
            summary.existingSessions++;
            // 上次可能写入成功但没挂上：内容一致时补挂（含子会话）。
            if (await equalStored(persistence,artifact,header,signal)) {
              if (await attachToWorkspace(target, header.id, warnings, signal)) attachFailed++;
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
          // 根会话与子会话都要挂到工作区，否则子会话会落在未分组。
          if (await attachToWorkspace(target, header.id, warnings, signal)) attachFailed++;
          else summary.attached++;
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
        const data = await restoreHomeData({roots,directory,paths:plan.homeData,signal,
          onStep: () => advance(1, '配置')});
        summary.restoredHomeFiles = data.restored;
        summary.updatedHomeFiles = data.updated;
        summary.failedHomeFiles = data.failed;
        if (data.updated) warnings.push(`${data.updated} 个配置或数据文件已按备份覆盖为备份时的内容。`);
        if (data.failed) warnings.push(`${data.failed} 个 DSH 数据文件未能写回，原文件保留在备份包中。`);
        if (plan.homeData.some(path => /^home\/storages\/(?:schedule|workspace)\.json$/u.test(path))) {
          warnings.push('已写回任务和工作区登记记录；重装后定时任务会按原计划恢复运行，请立即检查并停用不需要的任务。');
        }
        // 进度按文件逐个推进（在上面的 onStep 里）
      }
      if (plan.extras.length) {
        // 工作区文件与已审查配置按旧方式原样留存到恢复目录，不覆盖工作区；插件原文件不再“保留”，
        // 而是按原路径写回：先 prepare（本函数内），界面二次确认后再 apply（settings-api 的 apply-plugins 动作）。
        const keptWorkspace = plan.extras.filter(path => path.startsWith('workspaces/') || path.startsWith('reviewed/'));
        const pluginPaths = plan.extras.filter(path => path.startsWith('plugins/'));
        if (keptWorkspace.length) {
          const supplement = join(scratch,'supplements');
          await mkdir(supplement,{mode:0o700});
          for (const path of new Set(keptWorkspace.map(path => path.split('/')[0]))) {
            await rename(join(directory,path),join(supplement,path));
          }
          await rename(supplement,join(parent,newId('supplements')));
        }
        summary.keptWorkspaceFiles = keptWorkspace.filter(path => path.startsWith('workspaces/')).length;
        summary.keptPlugins = pluginPaths.length;
        if (pluginPaths.length) {
          // 一次动作完成：直接按原路径写回插件原文件（保留本机修改），最后在结果里汇总。
          const profileDir = options.getProfileDir?.() ?? join(roots.home, 'profiles', 'ondevice');
          const {items, warnings: prepareWarnings} = await preparePlugins({
            archivePaths: pluginPaths, metadata, directory,
            fallbackRoot: join(profileDir, 'node_modules'),
          });
          const appliedResult = await applyPlugins({items});
          summary.pluginRestore = {
            applied: appliedResult.applied, failed: appliedResult.failed,
            packages: appliedResult.results.length,
            items: appliedResult.results, warnings: prepareWarnings,
          };
          summary.pluginPackages = appliedResult.results.length;
          summary.pluginFilesApplied = appliedResult.applied;
          summary.pluginFilesFailed = appliedResult.failed;
          if (appliedResult.results.length) {
            warnings.push(`已按原路径写回 ${appliedResult.results.length} 个插件包、${appliedResult.applied} 个文件；重启 DSHM 后生效。`);
          }
          if (appliedResult.failed) warnings.push(`${appliedResult.failed} 个插件文件未能写回，原文件仍在备份包中。`);
          warnings.push(...prepareWarnings);
        }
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
