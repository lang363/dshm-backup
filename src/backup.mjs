import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { collectHome } from './sources.mjs';
import { collectDshHomeRemainder } from './home-sweep.mjs';
import { collectPlugins } from './plugins.mjs';
import { collectExtra } from './extra.mjs';

export const extension = '.dshmbak';
export const runtimeVersion = '0.2.3-alpha.3';

export function validBackupName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.dshmbak$/.test(value);
}

export function newId(prefix) {
  return `${prefix}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(6).toString('hex')}`;
}

function isWithin(root, value) {
  const part = relative(root, value);
  return part && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

function nodeModulesAncestor(path) {
  const parts = path.split(sep);
  const i = parts.lastIndexOf('node_modules');
  return i > 0 ? parts.slice(0, i + 1).join(sep) : undefined;
}

export function resolveHome(profile, env = process.env) {
  return resolve(profile?.home || env.DSH_HOME?.trim() || join(homedir(), '.dsh'));
}

export async function resolveOutputRoots({profile, env = process.env} = {}) {
  const home = await realpath(resolveHome(profile, env));
  const published = env.DSHM_PUBLIC_DOWNLOAD;
  let download;
  if (published && isAbsolute(published)) {
    try { download = await realpath(published); } catch { /* no claim */ }
  }
  return {
    home, download,
    backup: download ? join(download, 'DSHM Backups') : join(home, 'backup', 'archives'),
    restore: join(home, 'backup', 'restore-staging'),
  };
}

// Trusted base is a canonical app root; ensure no child directories are links.
export async function ensureChildDir(base, target) {
  if (!isWithin(base, target)) throw new Error('INVALID_OUTPUT_DIRECTORY');
  let at = base;
  for (const segment of relative(base, target).split(sep)) {
    at = join(at, segment);
    try { await mkdir(at, {mode: 0o700}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = await lstat(at);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(at) !== at) {
      throw new Error('UNSAFE_OUTPUT_DIRECTORY');
    }
  }
  return at;
}

export async function listArchives(directory) {
  try {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || await realpath(directory) !== directory) throw new Error('UNSAFE_OUTPUT_DIRECTORY');
    return (await readdir(directory, {withFileTypes: true})).filter(entry => (
      entry.isFile() && validBackupName(entry.name)
    )).map(entry => entry.name).sort().reverse().slice(0, 100);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function detectPlugins({ctx, profile, configured, signal}) {
  const trusted = new Set();
  for (const path of [profile?.dir && join(profile.dir, 'node_modules'),
    profile?.installAnchor && nodeModulesAncestor(profile.installAnchor)]) {
    if (path) {
      try { if (await realpath(path) === path) trusted.add(path); } catch { /* root not found */ }
    }
  }
  const roots = new Set(configured);
  const packages = ctx?.get?.('pluginPackages');
  let unresolved = 0;
  if (packages && typeof ctx.loader?.entries === 'function') {
    for (const entry of ctx.loader.entries()) {
      signal?.throwIfAborted();
      const name = entry?.options?.name;
      if (entry?.options?.group || !name || typeof name !== 'string') continue;
      const base = entry.parent?.tree?.ctx?.baseUrl;
      try {
        const pkg = typeof base === 'string' && base.startsWith('file:') && packages.packageOf(name, base);
        const dir = pkg?.dir && await realpath(pkg.dir);
        if (dir && [...trusted].some(root => isWithin(root, dir))) roots.add(dir);
        else if (!dir || !roots.has(dir)) unresolved++;
      } catch { unresolved++; }
    }
  }
  return {roots: [...roots], unresolved, available: Boolean(packages && typeof ctx.loader?.entries === 'function')};
}

// 核心安装目录下的包是 DSHM 内置插件，只备份用户安装或本地改过的插件。
async function coreInstallRoots(profile) {
  const roots = []
  const anchorRoot = profile?.installAnchor && nodeModulesAncestor(profile.installAnchor)
  const profileModules = profile?.dir && join(profile.dir, 'node_modules')
  for (const candidate of [anchorRoot, profileModules]) {
    if (!candidate) continue
    try {
      const canonical = await realpath(candidate)
      if (canonical !== candidate) continue
      if (!(await lstat(canonical)).isDirectory()) continue
      if (candidate !== anchorRoot && (!anchorRoot || !isWithin(anchorRoot, candidate))) continue
      roots.push(canonical)
    } catch {
      // 核心安装不可用时不纳入内置插件排除范围
    }
  }
  return roots
}

export async function collectBackup({home, ctx, profile, pluginRoots = [], workspaceRoots = [], reviewedFiles = [], preferences, signal}) {
  const enabled = key => preferences?.[key] !== false;
  const excluded = category => ({category, status:'excluded', reason:'已在备份设置中关闭，此次不扫描'});
  const discovered = enabled('plugins') ? await detectPlugins({ctx, profile, configured: pluginRoots, signal}) : null;
  const canonicalHome = await realpath(home);
  const coreRoots = await coreInstallRoots(profile);
  // A workspace may not contain the live DSH tree, including its credentials and staging.
  const wantedRoots = enabled('workspaceFiles') ? workspaceRoots : [];
  const blockedRoots = wantedRoots.filter(root => root === canonicalHome || isWithin(root, canonicalHome) || isWithin(canonicalHome, root));
  const [user, plugins, extra] = await Promise.all([
    collectHome({home:canonicalHome, preferences, signal}),
    discovered ? collectPlugins({home:canonicalHome, pluginRoots:discovered.roots, coreRoots, signal})
      : {files:[], packages:[], report:[excluded('plugins')]},
    collectExtra({workspaceRoots:wantedRoots.filter(root => !blockedRoots.includes(root)),
      reviewedFiles:enabled('reviewedFiles') ? reviewedFiles : [], signal}),
  ]);
  // Everything else under the DSH data root, so a reinstall can be restored
  // close to its previous state rather than only chats and attachments.
  // schedule/workspace have their own preference switches: a disabled category
  // must not reappear through the generic sweep.
  const remainder = await collectDshHomeRemainder({home:canonicalHome, signal});
  remainder.files = remainder.files.filter(file => (
    (enabled('schedule') || file.path !== 'home/storages/schedule.json') &&
    (enabled('workspace') || file.path !== 'home/storages/workspace.json')));
  const extraReport = [...extra.report];
  for (const category of ['workspaceFiles','reviewedFiles']) {
    if (!enabled(category)) extraReport.push(excluded(category));
    else if (!extraReport.some(row => row.category === category)) {
      extraReport.push({category, status:'missing', reason:'没有配置可归档的授权路径'});
    }
  }
  const covered = new Set([...extraReport.map(row => row.category), 'config', 'skills', 'presets']);
  const report = [...user.report.filter(row => !covered.has(row.category)), ...plugins.report,
    ...remainder.report, ...extraReport];
  if (blockedRoots.length) report.push({category:'workspaceFiles', status:'partial', reason:'已拒绝包含或位于活动 DSH 数据目录内的工作区。'});
  if (discovered && (!discovered.available || discovered.unresolved > 0)) {
    report.push({category:'pluginRuntime', status:'partial', reason: discovered.available
      ? `${discovered.unresolved} 条运行项未定位到可备份的插件包。`
      : '没有可用的运行时插件目录，只扫描已知安装目录和明确指定的包。'});
  }
  // Deduplicate by archive path: the strict session/attachment trees and the
  // full-home sweep can both see the same file. First writer wins.
  const seen = new Set();
  const files = [];
  for (const file of [...user.files, ...remainder.files, ...plugins.files, ...extra.files]) {
    if (seen.has(file.path)) continue;
    seen.add(file.path);
    files.push(file);
  }
  return {files, report, packages: plugins.packages};
}

export function buildMetadata(plan) {
  return {
    kind: 'dshm-backup', createdAt: new Date().toISOString(), dsh: runtimeVersion,
    consistency: 'checked-files-not-global-snapshot', packages: plan.packages, coverage: plan.report,
  };
}
