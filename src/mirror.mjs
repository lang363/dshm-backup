import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { createArchive, restoreArchive } from './archive.mjs';
import { ensureChildDir, newId } from './backup.mjs';
import { createProgress } from './progress.mjs';

// 镜像式备份：把 DSH 数据目录整体打包，恢复时整体写回。
// 目标只有一个——新设备恢复后和旧设备一样（会话、设置、个人数据、插件与依赖）。
export const mirrorKind = 'dshm-mirror-v1';

const SKIP_DIR = new Set([
  'logs', 'cache', 'caches', 'tmp', 'temp', '.cache', '.tmp',
  'restore-staging', 'install-queue', 'projection', 'projections',
]);
const SKIP_FILE = /(?:\.lock|\.tmp|\.sock|\.pid|-wal|-shm|-journal|\.DS_Store)$/iu;
const MAX_FILES = 200_000;

function inside(parent, child) {
  const sub = relative(parent, child);
  return sub !== '' && sub !== '..' && !sub.startsWith(`..${sep}`);
}

export async function collectMirrorFiles(home, { signal, exclude = [] } = {}) {
  const root = await realpath(home);
  const blocked = [...exclude, join(root, 'backup')].filter(Boolean).map(path => path);
  const files = [];
  async function walk(dir, depth) {
    signal?.throwIfAborted();
    if (depth > 24) return;
    let names;
    try { names = (await readdir(dir)).sort(); } catch { return; }
    for (const name of names) {
      signal?.throwIfAborted();
      // 只跳过数据根一级的缓存/日志/临时目录；深层同名目录可能是插件自己的数据（如 storages/<插件>/cache）。
      if ((depth === 0 && SKIP_DIR.has(name.toLowerCase())) || SKIP_FILE.test(name)) continue;
      const source = join(dir, name);
      if (blocked.some(prefix => source === prefix || inside(prefix, source))) continue;
      let stat;
      try { stat = await lstat(source); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) { await walk(source, depth + 1); continue; }
      if (!stat.isFile() || stat.size > 512 * 1024 * 1024) continue;
      if (files.length >= MAX_FILES) throw new Error('文件过多，已停止');
      files.push({ source, path: relative(root, source).split(sep).join('/') });
    }
  }
  await walk(root, 0);
  return { root, files };
}

export function mirrorEngine({ resolveHome, resolveOutputRoots, ensureChildDir: ensure = ensureChildDir }) {
  return {
    async backup({ profile, password, signal, onProgress, webView }) {
      const roots = await resolveOutputRoots({ profile });
      if (!roots.download) throw Object.assign(new Error('没有可用的外部下载目录。'), { code: 'ERR_DSHM_MIRROR_NO_TARGET' });
      await ensure(roots.download, roots.backup);
      const task = createProgress();
      task.begin(1, { phase: '扫描', unit: 'files' });
      const { root, files } = await collectMirrorFiles(roots.home, { signal });
      if (!files.length) throw new Error('数据目录为空，没有可备份的内容。');
      task.begin(files.length, { phase: '写入', unit: 'files' });
      // 浏览器站点数据（localStorage）不在数据目录里，由界面随备份一起上传，这里落成包内文件。
      if (webView && typeof webView === 'object') {
        const staging = await mkdtemp(join(roots.home, 'backup', 'mirror', '.webview-'));
        const file = join(staging, 'local-storage.json');
        await writeFile(file, JSON.stringify(webView), { mode: 0o600 });
        files.push({ source: file, path: 'webview/local-storage.json' });
      }
      const name = `${newId('DSHM-mirror')}.dshmbak`;
      const target = join(roots.backup, name);
      let last = 0;
      const archive = await createArchive({
        target, password, files,
        metadata: { kind: mirrorKind, dsh: '0.2.3-alpha.3', createdAt: new Date().toISOString(), root },
        signal,
        onProgress: (done, total) => {
          const step = Math.max(0, done - last); last = done; task.step(step);
          try { onProgress?.(done, total, '写入'); } catch { /* 进度不得中断备份 */ }
        },
      });
      task.finish('备份完成');
      return { name, directory: roots.backup, files: archive.files.length, archiveId: archive.archiveId, progress: task.state() };
    },

    async restore({ profile, source, password, expectedArchiveId, signal, onProgress }) {
      const roots = await resolveOutputRoots({ profile });
      const parent = await ensure(roots.home, join(roots.home, 'backup', 'mirror'));
      const scratch = await mkdtemp(join(parent, '.restore-'));
      const directory = join(scratch, 'unpacked');
      await restoreArchive({ source, password, target: directory, expectedArchiveId, signal });
      let webView;
      try { webView = JSON.parse(await readFile(join(directory, 'webview', 'local-storage.json'), 'utf8')); }
      catch { webView = undefined; }
      const root = roots.home;
      let copied = 0, skipped = 0, total = 0;
      // 先数一遍文件总数，进度才有真实分母。
      async function count(dir) {
        const names = await readdir(dir).catch(() => []);
        for (const name of names) {
          const item = join(dir, name);
          const stat = await lstat(item).catch(() => undefined);
          if (!stat) continue;
          if (stat.isDirectory()) { await count(item); continue; }
          if (stat.isFile()) total++;
        }
      }
      await count(directory);
      onProgress?.(0, total, '写回');
      async function walk(dir) {
        signal?.throwIfAborted();
        const names = await readdir(dir);
        for (const name of names) {
          const source2 = join(dir, name);
          const stat = await lstat(source2);
          if (stat.isSymbolicLink()) { skipped++; continue; }
          if (stat.isDirectory()) { await walk(source2); continue; }
          const rel = relative(directory, source2);
          const destination = join(root, rel);
          if (rel === 'backup' || rel.startsWith(`backup${sep}`)) { skipped++; continue; }
          await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
          await copyFile(source2, destination, constants.COPYFILE_FICLONE ?? 0);
          copied++;
        }
      }
      try {
        await walk(directory);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
      return { restored: copied, skipped, restart: true, ...(webView ? { webView } : {}) };
    },
  };
}