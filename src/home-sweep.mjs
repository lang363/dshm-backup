import { lstat, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

// Full-home sweep: everything else under the DSH data root (configuration,
// storages, skills, presets and other first-party data) so a reinstall can be
// brought back close to its previous state. Known secrets, volatile files and
// the strictly-validated session/attachment trees are never duplicated here.
const SKIP_TOP = new Set([
  'sessions', 'attachments', 'backup', 'logs', 'cache', 'tmp', 'node_modules',
  'downloads', 'restore-staging', 'install-queue', 'projection', 'projections',
  'session-projections',
])
// Login data (auth tokens, credential stores, keychain) is included so a
// reinstall keeps the signed-in state. Private keys and cloud/SSH config stay
// out: they are not DSHM logins and are dangerous to copy around.
const CREDENTIAL = /^(?:\.?(?:credentials?|secrets?|tokens?|cookies?|passwords?|passwd|keyring|keystore|auth|oauth|login|session)(?:\.|$)|\.env(?:\.|$)|\.netrc$|\.npmrc$|_netrc$|keychain\.json$)/iu
const PRIVATE = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)|\.ssh$|\.gnupg$|\.aws$|\.(?:pem|key|p12|pfx|kdbx)$)/iu
// 易变/运行时文件：按文件名匹配，备份时整体跳过，不进入归档。
const VOLATILE = /(?:\.lock$|\.tmp$|\.sock$|\.pid$|heartbeat|projection|-wal$|-shm$|-journal$|^\.DS_Store$|^Thumbs\.db$|~$)/iu
const PORTABLE = /^[^\\/:*?"<>|\u0000-\u001f\u007f]+(?![\s\S])/u
const DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu
// 依赖树与构建产物在任何层级都不进入备份：profile 的 node_modules 常有数万文件，
// 既让备份极慢，也让包体膨胀，而插件本体另有 plugins/ 归档。
const SKIP_ANYWHERE = new Set(['node_modules', '.pnpm', '.pnpm-store', 'dist', 'build'])
const MAX_FILES = 100_000
const MAX_FILE_BYTES = 512 * 1024 * 1024
const MAX_DEPTH = 24

function portable(name) {
  return PORTABLE.test(name) && !/[. ]$/u.test(name) && !DEVICE.test(name)
}

export async function collectDshHomeRemainder({ home, signal } = {}) {
  const files = []
  const report = []
  const abort = () => signal?.throwIfAborted()
  const issues = new Set()
  let count = 0, bytes = 0, skipped = 0, credentials = 0
  if (typeof home !== 'string' || !isAbsolute(home)) throw new TypeError('备份的数据根必须是绝对路径')
  let root
  try {
    root = await realpath(home)
    if (!(await lstat(root)).isDirectory()) throw new Error('not a directory')
  } catch {
    report.push({ category:'dshHome', status:'missing', reason:'无法读取 DSH 数据根。' })
    return { files, report }
  }

  async function visit(dir, parts, depth) {
    abort()
    if (depth > MAX_DEPTH) { skipped++; return }
    let names
    try { names = (await readdir(dir)).sort() } catch { issues.add('部分目录不可读取'); return }
    for (const name of names) {
      abort()
      if (!portable(name) || PRIVATE.test(name) || VOLATILE.test(name)) { skipped++; continue }
      if (SKIP_ANYWHERE.has(name.toLowerCase())) { skipped++; continue }
      if (parts.length === 0 && SKIP_TOP.has(name.toLowerCase())) continue
      const source = join(dir, name)
      let stat
      try { stat = await lstat(source) } catch { issues.add('扫描期间有文件变更'); continue }
      if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) { skipped++; continue }
      try { if (await realpath(source) !== source) { skipped++; continue } } catch { skipped++; continue }
      if (stat.isDirectory()) { await visit(source, [...parts, name], depth + 1); continue }
      if (!Number.isSafeInteger(stat.size) || stat.size > MAX_FILE_BYTES) { skipped++; continue }
      if (++count > MAX_FILES) { issues.add('数据目录文件过多，已截断'); return }
      files.push({ source, path: ['home', ...parts, name].join('/'),
        ...(CREDENTIAL.test(name) ? { category: 'credentials' } : {}) })
      if (CREDENTIAL.test(name)) credentials++
      bytes += stat.size
    }
  }

  await visit(root, [], 0)
  report.push({
    category:'dshHome', status: issues.size ? 'partial' : (count ? 'included' : 'missing'),
    count, bytes,
    reason: [issues.size ? [...issues].join('；') : '',
      '包含配置、存储文档、技能、预设等第一方数据；登录凭据与令牌一并加密备份（' + credentials + ' 个文件）。排除私钥、SSH/云凭据、缓存、日志、锁文件和临时文件。']
      .filter(Boolean).join('；'),
  })
  return { files, report }
}
