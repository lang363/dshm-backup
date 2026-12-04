import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';

const privateName = /^(?:\.?env(?:$|[._-])|\.?(?:credential|secret|token|cookie|password|keyring|keystore)s?(?:$|[._-])|\.(?:ssh|gnupg|aws|config|dsh|agents|npmrc|netrc|auth)$)|\.(?:key|pem|pfx|p12|kdbx|dshmbak)$/iu;
const generated = new Set(['.git', '.hg', '.svn', 'node_modules', '.cache', '.venv', '__pycache__', 'dist', 'build', 'dshm backups', 'backup', 'backups']);
function portable(name) {
  return name !== '.' && name !== '..' && Buffer.byteLength(name) <= 255 && !/[\\:<>"|?*\u0000-\u001f\u007f]/u.test(name)
    && !/[. ]$/u.test(name) && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/iu.test(name);
}

async function canonical(path, directory) {
  if (!isAbsolute(path) || path === '/' || resolve(path) !== path || await realpath(path) !== path) throw new Error('UNSAFE_OPTIONAL_PATH');
  const stat = await lstat(path);
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error('UNSAFE_OPTIONAL_TYPE');
  return stat;
}

export async function collectExtra({workspaceRoots = [], reviewedFiles = [], signal} = {}) {
  const files = [];
  const report = [];
  let seen = 0;
  for (const [category, inputs, directory] of [['workspaceFiles', workspaceRoots, true], ['reviewedFiles', reviewedFiles, false]]) {
    let count = 0, bytes = 0, skipped = 0, errors = 0;
    async function visit(source, path, depth, stat) {
      signal?.throwIfAborted();
      if (++seen > 100_000) throw new Error('OPTIONAL_FILE_COUNT_LIMIT');
      if (depth > 30 || Buffer.byteLength(path) > 1024) { skipped++; return; }
      if (stat.isFile()) {
        files.push({source, path}); count++; bytes += stat.size;
        return;
      }
      let entries;
      try { entries = (await readdir(source)).sort(); } catch { errors++; return; }
      const names = new Set();
      for (const part of entries) {
        signal?.throwIfAborted();
        const key = part.normalize('NFC').toUpperCase().normalize('NFC');
        if (!portable(part) || privateName.test(part) || generated.has(part.toLowerCase()) || names.has(key)) { skipped++; continue; }
        names.add(key);
        const child = join(source, part);
        let item;
        try {
          item = await lstat(child);
          if ((!item.isFile() && !item.isDirectory()) || await realpath(child) !== child) { skipped++; continue; }
        } catch { errors++; continue; }
        await visit(child, `${path}/${part}`, depth + 1, item);
      }
    }
    for (const [i, value] of [...new Set(inputs)].entries()) {
      signal?.throwIfAborted();
      const leaf = basename(value);
      if (!portable(leaf) || privateName.test(leaf)) { skipped++; continue; }
      let stat;
      try { stat = await canonical(value, directory); } catch { errors++; continue; }
      const root = directory ? 'workspaces' : 'reviewed';
      await visit(value, `${root}/${i + 1}/${leaf}`, 0, stat);
    }
    if (inputs.length) report.push({category, status: skipped || errors ? 'partial' : 'included', count, bytes,
      reason: `${skipped} 项按规则排除，${errors} 项不可读或不是安全路径。${directory ? '不包含 Git 元数据或目录授权。' : '原样归档已人工审查的文件，不解析引用、不自动导入。'}`});
  }
  return {files, report};
}
