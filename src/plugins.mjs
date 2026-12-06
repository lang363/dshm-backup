import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const RANGE = /^(?:[~^<>=]{0,2}\s*)?\d{1,9}(?:\.(?:\d{1,9}|[xX*])){0,2}$/
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024
const MAX_ARCHIVE_PARTS = 32
const MAX_ARCHIVE_PATH_BYTES = 1024
const SECRET_FIELD = /^(?:_?auth(?:token)?|authorization|credentials?|(?:api|access|refresh|registry|session|bearer|id|oauth)token|token|api(?:secret)?key|awssecretaccesskey|password|passwd|passphrase|clientsecret|secret(?:key)?|privatekey|signingkey|(?:session)?cookie)$/

const SKIP_NAMES = new Set([
  'node_modules', '.pnpm', '.pnpm-store', '.store', '.git', '.hg', '.svn',
  '.cache', 'cache', 'logs', '.ssh', '.aws', '.gnupg', '.secrets', '.credentials',
  '.auth', '.npmrc', 'npmrc', '.yarnrc', '.yarnrc.yml', '.netrc', '_netrc',
  'pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lock', 'bun.lockb',
  'host-ready.json', 'keychain.json', 'id_rsa', 'id_ed25519', 'id_dsa', 'id_ecdsa',
])

// Login/credential files inside a plugin directory are backed up (encrypted)
// so a plugin's own sign-in state can be restored. Private keys stay out.
const CREDENTIAL_FILE = /^(?:\.?(?:credentials?|secrets?|tokens?|cookies?|passwords?|passwd|keyring|keystore|auth|oauth|login|session)(?:$|\.(?:json|ya?ml|toml|txt|ini|dat|enc|db|cfg|conf)$)|\.env(?:[._-]|$)|\.(?:netrc|npmrc)$|_netrc$|keychain\.json$)/i
const PRIVATE_FILE = /\.(?:pem|key|p12|pfx|jks|kdbx|keystore|gpg)(?:$|-(?:wal|shm|journal)$)/i

function skippedName(name) {
  const lower = name.toLowerCase()
  return SKIP_NAMES.has(lower)
    || /^(?:\.?env(?:[._-]|$)|\.?(?:credentials?|secrets?|tokens?|cookies?|passwords?|passwd|keyring|keystore|api[-_]?keys?)(?:$|\.(?:json|ya?ml|toml|txt|ini|xml|csv|dat|enc|db)$|[._-](?:local|prod|production|private)(?:\.|$)))/.test(lower)
    || /\.(?:pem|key|p12|pfx|jks|kdbx|keystore|gpg|log|sqlite3?|db)(?:$|-(?:wal|shm|journal)$)/.test(lower)
}

function validPackageName(name) {
  return typeof name === 'string' && name.length <= 214 && PACKAGE_NAME.test(name)
    && name.split('/').every(safeSegment)
}

function safeSegment(value) {
  return value !== '.' && value !== '..' && Buffer.byteLength(value) <= 255 && !/[\\:\x00-\x1f\x7f<>"|?*]/.test(value)
    && !/[. ]$/.test(value) && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/iu.test(value)
}

const sortText = (a, b) => a < b ? -1 : a > b ? 1 : 0

function inside(parent, child) {
  const sub = relative(parent, child)
  return sub !== '' && sub !== '..' && !sub.startsWith(`..${sep}`) && !isAbsolute(sub)
}

async function readManifest(root) {
  const file = join(root, 'package.json')
  const expected = await lstat(file)
  if (!expected.isFile() || expected.size > MAX_MANIFEST_BYTES) throw new Error('unsafe package manifest')
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino
      || opened.size > MAX_MANIFEST_BYTES) throw new Error('unsafe package manifest')
    const buffer = Buffer.alloc(opened.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== opened.size) throw new Error('package manifest changed')
    const manifest = JSON.parse(buffer.subarray(0, offset).toString('utf8'))
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('invalid package manifest')
    return manifest
  } finally {
    await handle.close()
  }
}

function objectKeys(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : []
}

// Do not stage even a package manifest intact when it contains detectable secrets.
// Code and arbitrary assets are not reliable places to distinguish credentials from examples.
function hasSensitiveManifestData(manifest) {
  const pending = [manifest]
  while (pending.length) {
    const value = pending.pop()
    if (typeof value === 'string') {
      for (const raw of value.match(/\bhttps?:\/\/[^\s<>"'`]+/gi) ?? []) {
        try {
          const url = new URL(raw)
          // Even unfamiliar parameter names can carry private signatures or tokens.
          if (url.username || url.password || url.search) return true
          if (/(?:token|secret|signature|credential|auth|password|key)=/i.test(url.hash)) return true
        } catch {
          if (/\/\/[^/\s]*@|\?/.test(raw)) return true
        }
      }
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (SECRET_FIELD.test(key.toLowerCase().replace(/[-_\s]/g, ''))
          && child !== '' && child !== null && typeof child !== 'boolean') return true
        pending.push(child)
      }
    }
  }
  return false
}

function dependencyFields(manifest) {
  return [manifest.dependencies, manifest.optionalDependencies, manifest.peerDependencies]
}

function dependencySummary(manifest) {
  const summary = new Map()
  for (const field of dependencyFields(manifest)) {
    for (const name of objectKeys(field).sort(sortText)) {
      if (!validPackageName(name) || summary.has(name)) continue
      const spec = field[name]
      summary.set(name, typeof spec === 'string' && spec.length <= 128 && (RANGE.test(spec) || VERSION.test(spec))
        ? spec : '未导出依赖来源')
    }
  }
  return Object.fromEntries(summary)
}

async function profileRoots(home, roots, stats, signal) {
  if (typeof home !== 'string' || !isAbsolute(home)) {
    stats.profileMissing = true
    return
  }
  try {
    // Do not search other profiles or the entire home for packages. In particular,
    // the current device profile must not lead through a redirected profile tree.
    const canonicalHome = await realpath(home)
    const profile = join(canonicalHome, 'profiles', 'ondevice')
    if (await realpath(profile) !== profile) throw new Error('profile link')
    const manifest = await readManifest(profile)
    const names = [...new Set(dependencyFields(manifest).flatMap(objectKeys))].filter(validPackageName).sort(sortText)
    if (!names.length) return
    const modules = join(profile, 'node_modules')
    if (await realpath(modules) !== modules) throw new Error('profile modules link')
    for (const name of names) {
      signal?.throwIfAborted()
      const candidate = join(modules, name)
      try {
        const root = await realpath(candidate)
        if (!inside(modules, root) || !(await lstat(root)).isDirectory()) throw new Error('external dependency')
        roots.add(root)
      } catch {
        stats.unavailableRoots++
      }
    }
  } catch {
    signal?.throwIfAborted()
    stats.profileMissing = true
  }
}

async function walk(root, dir, parts, archiveRoot, state, files, stats, signal) {
  signal?.throwIfAborted()
  let entries
  try {
    if (await realpath(dir) !== dir) throw new Error('directory changed')
    entries = (await readdir(dir)).sort(sortText)
  } catch {
    stats.unreadableEntries++
    return
  }
  for (const name of entries) {
    signal?.throwIfAborted()
    const credential = CREDENTIAL_FILE.test(name) && !PRIVATE_FILE.test(name)
    if ((!credential && skippedName(name)) || !safeSegment(name)) { stats.skippedEntries++; continue }
    const sub = [...parts, name]
    const path = `${archiveRoot}/${sub.join('/')}`
    if (sub.length + archiveRoot.split('/').length > MAX_ARCHIVE_PARTS || Buffer.byteLength(path) > MAX_ARCHIVE_PATH_BYTES) { stats.skippedEntries++; continue }
    // Future extraction might use a case-insensitive filesystem. Do not silently overwrite.
    const portableKey = sub.join('/').normalize('NFC').toUpperCase().normalize('NFC')
    if (state.paths.has(portableKey)) { stats.skippedEntries++; continue }
    const source = join(dir, name)
    try {
      const stat = await lstat(source)
      if (!stat.isFile() && !stat.isDirectory()) { stats.skippedEntries++; continue }
      if (await realpath(source) !== source || !inside(root, source)) { stats.skippedEntries++; continue }
      state.paths.add(portableKey)
      if (stat.isDirectory()) await walk(root, source, sub, archiveRoot, state, files, stats, signal)
      else {
        files.push({ source, path, ...(credential ? { category: 'credentials' } : {}) })
        if (credential) stats.credentialFiles++
        state.bytes += stat.size
      }
    } catch {
      signal?.throwIfAborted()
      stats.unreadableEntries++
    }
  }
}

/** Collect current package files, not installation commands, configuration, or dependency caches. */
export async function collectPlugins({ home, pluginRoots = [], coreRoots = [], signal }) {
  const files = []
  const packages = []
  const stats = { unavailableRoots: 0, profileMissing: false, skippedManifests: 0, skippedEntries: 0, unreadableEntries: 0, credentialFiles: 0 }
  const roots = new Set()
  signal?.throwIfAborted()
  await profileRoots(home, roots, stats, signal)
  for (const candidate of pluginRoots) {
    signal?.throwIfAborted()
    try {
      if (typeof candidate !== 'string' || !isAbsolute(candidate)) throw new Error('root is not absolute')
      const root = await realpath(candidate)
      if (!(await lstat(root)).isDirectory()) throw new Error('not a package directory')
      roots.add(root)
    } catch {
      stats.unavailableRoots++
    }
  }

  // 核心安装目录下的包属于 DSHM 内置插件，只备份用户安装或本地改过的插件。
  // coreRoots 缺省为空时与以往行为完全一致。
  const cores = new Set()
  for (const candidate of coreRoots) {
    signal?.throwIfAborted()
    try {
      if (typeof candidate !== 'string' || !isAbsolute(candidate)) throw new Error('core root is not absolute')
      const root = await realpath(candidate)
      if (!(await lstat(root)).isDirectory()) throw new Error('core root is not a directory')
      cores.add(root)
    } catch {
      // 不可用的核心安装目录不影响用户插件的备份
    }
  }
  const coreNames = new Set()
  for (const core of cores) {
    signal?.throwIfAborted()
    try {
      const manifest = await readManifest(join(core, '..'))
      for (const field of dependencyFields(manifest)) {
        for (const name of objectKeys(field)) {
          if (validPackageName(name)) coreNames.add(name)
        }
      }
    } catch {
      // 核心清单不可读时，仅按目录位置判定内置包
    }
  }
  const isBuiltIn = (root, manifest) => {
    if ([...cores].some(core => inside(core, root))) return true
    return coreNames.has(manifest.name)
  }

  const copies = new Map()
  let bytes = 0
  let builtinExcluded = 0
  for (const root of [...roots].sort(sortText)) {
    signal?.throwIfAborted()
    let manifest
    try { manifest = await readManifest(root) } catch { stats.unavailableRoots++; continue }
    if (!validPackageName(manifest.name) || hasSensitiveManifestData(manifest)) {
      stats.skippedManifests++
      continue
    }
    if (isBuiltIn(root, manifest)) {
      builtinExcluded++
      continue
    }
    const name = manifest.name
    const version = typeof manifest.version === 'string' && manifest.version.length <= 128 && VERSION.test(manifest.version)
      ? manifest.version : 'unversioned'
    const key = `${name}/${version}`.toLowerCase()
    const copy = (copies.get(key) ?? 0) + 1
    // Also canonicalize the version directory for prereleases that differ only in case.
    const archiveRoot = `plugins/${name}/${encodeURIComponent(version.toLowerCase())}/copy-${copy}`
    const packageFiles = []
    const state = { paths: new Set(), bytes: 0 }
    await walk(root, root, [], archiveRoot, state, packageFiles, stats, signal)
    if (!packageFiles.some(file => file.path === `${archiveRoot}/package.json`)) {
      stats.skippedManifests++
      continue
    }
    copies.set(key, copy)
    const dependencies = dependencySummary(manifest)
    files.push(...packageFiles)
    packages.push({ name, version, archiveRoot, sourceRoot: root, ...(Object.keys(dependencies).length ? { dependencies } : {}) })
    bytes += state.bytes
  }

  const report = []
  const add = (status, reason, details = {}) => report.push({ category: 'plugins', status, reason, ...details })
  if (packages.length) add('included', `已收集 ${packages.length} 份包的实际文件（保留本地修改）。`, { count: files.length, bytes })
  if (builtinExcluded) add('excluded', `已跳过 ${builtinExcluded} 个 DSHM 内置插件，只备份用户插件`, { count: builtinExcluded })
  else if (!packages.length) add('skipped', '未找到可安全归档的插件包。')
  if (stats.profileMissing) add('skipped', '无法安全读取标准 ondevice profile 的依赖元数据；仅使用可信显式包根。')
  if (stats.unavailableRoots) add('skipped', '有包根不存在、不可读、无有效清单或链接到 profile 之外。', { count: stats.unavailableRoots })
  if (stats.skippedManifests) add('skipped', '有包因清单身份不安全、疑含凭据或签名来源、或清单未能归档而整包排除。', { count: stats.skippedManifests })
  if (stats.skippedEntries) add('skipped', '排除了依赖目录、锁文件、疑似凭据或运行数据、链接、特殊文件及不安全路径。', { count: stats.skippedEntries })
  if (stats.unreadableEntries) add('partial', '有文件或目录不可读，未保证这些包完整。', { count: stats.unreadableEntries })
  if (stats.credentialFiles) add('partial', `插件目录内的登录/凭据文件已一并加密备份（${stats.credentialFiles} 个）。`, { count: stats.credentialFiles })
  add('partial', '不保证纳入所有内置或禁用插件、子包、依赖闭包、原生模块和运行时生成资源；不是离线安装包。源代码和普通资源仍可能硬编码凭据。')
  return { files, report, packages }
}
