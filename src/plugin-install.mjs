import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

// DSHM installs plugins through a host-side queue: writing "<name>.req" with a
// package spec makes the in-process installer resolve and install it, then it
// writes "<name>.done" (success) or "<name>.fail" (failure). Only npm names,
// versions/ranges and GitHub repositories are understood; local directories and
// native modules are not supported by that channel.
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(?:@(?:[~^<>=]{0,2})?[0-9][0-9A-Za-z.+-]*)?$/u;
const GITHUB = /^(?:https?:\/\/)?github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:#[A-Za-z0-9._\/-]+)?$/u;

export function validPluginSpec(value) {
  if (typeof value !== 'string' || value.length < 2 || value.length > 300) return false;
  if (/[\s\u0000-\u001f\u007f]/u.test(value)) return false;
  return PACKAGE.test(value) || GITHUB.test(value);
}

/** Versioned npm spec for an archived package, or undefined when unverifiable. */
export function installSpecFor(pkg) {
  if (!pkg || typeof pkg.name !== 'string' || !PACKAGE.test(pkg.name)) return undefined;
  if (typeof pkg.version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.+-]*$/u.test(pkg.version)) return undefined;
  return `${pkg.name}@${pkg.version}`;
}

const fail = (code, message) => Object.assign(new Error(message), {code});

export function createPluginInstaller({home, pollMs = 500, timeoutMs = 90_000, sleep} = {}) {
  const wait = sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));

  async function queueDirectory(signal) {
    signal?.throwIfAborted();
    const directory = join(home, 'install-queue');
    try {
      await mkdir(directory, {mode: 0o700});
    } catch (error) {
      if (error.code !== 'EEXIST') throw fail('ERR_DSHM_INSTALL_QUEUE', '无法访问插件安装队列。');
    }
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(directory) !== directory) {
      throw fail('ERR_DSHM_INSTALL_QUEUE', '插件安装队列不安全。');
    }
    return directory;
  }

  async function writeReq(directory, name, spec) {
    const path = join(directory, `${name}.req`);
    const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try { await handle.writeFile(spec, 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    return path;
  }

  async function readResult(path) {
    try {
      const text = await readFile(path, 'utf8');
      try { return JSON.parse(text); } catch { return {ok: false, error: '安装器返回了无法解析的结果。'}; }
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw fail('ERR_DSHM_INSTALL_QUEUE', '无法读取插件安装结果。');
    }
  }

  /** Queue one spec and wait for the host installer's verdict. */
  async function install({spec, signal, name = `api-${randomBytes(8).toString('hex')}`} = {}) {
    if (!validPluginSpec(spec)) throw fail('ERR_DSHM_INSTALL_SPEC', '该插件无法通过安装队列安装（只支持 npm 包名或 GitHub 仓库）。');
    const directory = await queueDirectory(signal);
    const req = await writeReq(directory, name, spec);
    const done = join(directory, `${name}.done`);
    const failed = join(directory, `${name}.fail`);
    const deadline = Date.now() + timeoutMs;
    try {
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        const ok = await readResult(done);
        if (ok) {
          await cleanup(directory, name);
          if (ok.ok !== true) return {ok: false, error: typeof ok.error === 'string' ? ok.error.slice(0, 500) : '安装失败。'};
          return {ok: true, installed: Array.isArray(ok.installed) ? ok.installed.slice(0, 50).map(String) : []};
        }
        const bad = await readResult(failed);
        if (bad) {
          await cleanup(directory, name);
          return {ok: false, error: typeof bad.error === 'string' ? bad.error.slice(0, 500) : '安装失败。'};
        }
        await wait(pollMs);
      }
      return {ok: false, pending: true, error: '安装仍在后台进行；稍后在 DSHM 插件页查看，完成后需重启应用。'};
    } finally {
      // The .req stays only if the installer has not picked it up yet.
      await unlink(req).catch(() => {});
    }
  }

  async function cleanup(directory, name) {
    for (const suffix of ['done', 'fail']) await unlink(join(directory, `${name}.${suffix}`)).catch(() => {});
  }

  return {install};
}

/** List plugin packages preserved under any restored supplements directory. */
export async function listRestoredPlugins({home, signal} = {}) {
  const { readdir } = await import('node:fs/promises');
  const base = join(home, 'backup', 'reinstall');
  let entries;
  try { entries = await readdir(base); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw fail('ERR_DSHM_INSTALL_QUEUE', '无法读取恢复目录。');
  }
  const found = new Map();
  async function walk(dir, depth) {
    if (depth > 6) return;
    signal?.throwIfAborted();
    let names;
    try { names = await readdir(dir); } catch { return; }
    for (const name of names) {
      const path = join(dir, name);
      if (name === 'package.json') {
        let manifest;
        try { manifest = JSON.parse(await readFile(path, 'utf8')); } catch { continue; }
        if (typeof manifest?.name !== 'string' || typeof manifest.version !== 'string' || found.has(manifest.name)) continue;
        const spec = installSpecFor({name:manifest.name, version:manifest.version});
        found.set(manifest.name, {name:manifest.name, version:manifest.version, spec, installable:Boolean(spec)});
        continue;
      }
      let stat;
      try { stat = await lstat(path); } catch { continue; }
      if (stat.isDirectory() && !stat.isSymbolicLink()) await walk(path, depth + 1);
    }
  }
  for (const entry of entries.filter(name => name.startsWith('supplements')).sort().reverse()) {
    await walk(join(base, entry, 'plugins'), 0);
  }
  return [...found.values()];
}
