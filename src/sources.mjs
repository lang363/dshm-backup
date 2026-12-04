import { constants } from 'node:fs'
import { access, lstat, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'

// DSH Base mounts JSONL Sessions and the single-document JSON KV backend.
// These are physical paths relative to the resolved DSH_HOME, not profile paths.
const PROJECT = /^(?:_no-cwd|--[A-Za-z0-9._~-]{1,251}--)(?![\s\S])/u
const SESSION_ID = /^(?:[A-Za-z0-9._-]|~[A-F0-9]{4})+(?![\s\S])/u
const GENERATION = /^session(?:\.v([1-9][0-9]*))?\.jsonl(?:\.zstd)?(?![\s\S])/u
const PREFIX = /^[a-f0-9]{2}(?![\s\S])/u
const DIGEST = /^[a-f0-9]{64}(?![\s\S])/u
const CREDENTIAL_NAME = /^(?:\.credentials|\.env(?:\.|$))/iu
const PORTABLE_NAME = /^[^\\/:*?"<>|\u0000-\u001f\u007f]+(?![\s\S])/u
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu

function generation(name) {
  const match = GENERATION.exec(name)
  return match !== null && (match[1] === undefined || Number.isSafeInteger(Number(match[1])))
}

function portableLeaf(name) {
  return PORTABLE_NAME.test(name) && !/[. ]$/u.test(name) && !DEVICE_NAME.test(name)
}

function excluded(category, reason) {
  return { category, status: 'excluded', reason }
}

/**
 * Discover only the known physical artifacts of the installed default backend.
 * No file contents or profile patches are inspected. This is not a snapshot
 * lock: the archive writer must revalidate opened files and detect changes.
 * @param {{home: string, signal?: AbortSignal}} options
 * @returns {Promise<{files: {source: string, path: string}[], report: {category:string,status:string,reason?:string,count?:number,bytes?:number}[]}>}
 */
export async function collectHome({ home, preferences, signal }) {
  if (typeof home !== 'string' || !isAbsolute(home)) throw new TypeError('备份的数据根必须是绝对路径')
  const files = []
  const report = []
  const abort = () => signal?.throwIfAborted()
  const missing = error => error?.code === 'ENOENT'
  let root
  let rootState = 'missing'
  abort()
  try {
    const input = resolve(home)
    const stat = await lstat(input)
    rootState = 'partial'
    if (stat.isDirectory()) {
      root = await realpath(input)
      rootState = 'included'
    }
  } catch (error) {
    if (!missing(error)) rootState = 'partial'
  }
  abort()

  // All segments come from a fixed allowlist or a single enumerated basename.
  // Reject symlinks even when they point at an otherwise approved path.
  async function category(name, collect, notes) {
    if (preferences?.[name] === false) {
      report.push(excluded(name, '已在备份设置中关闭，此次不扫描'))
      return
    }
    const issues = new Set()
    let count = 0
    let bytes = 0
    const mark = reason => issues.add(reason)
    const result = status => report.push({
      category: name, status, count, bytes,
      ...(issues.size || notes && status !== 'missing'
        ? { reason: [...issues, ...(notes ? [notes] : [])].join('；') }
        : {}),
    })
    abort()
    if (rootState !== 'included') {
      if (rootState === 'partial') mark('无法访问数据根或数据根不是普通目录')
      result(rootState)
      return
    }

    async function inspect(parts, kind, optional) {
      abort()
      const source = join(root, ...parts)
      try {
        const stat = await lstat(source)
        if (!(kind === 'dir' ? stat.isDirectory() : stat.isFile()) || await realpath(source) !== source) {
          mark('已跳过符号链接、特殊文件或路径异常')
          return
        }
        await access(source, constants.R_OK)
        abort()
        return { source, stat }
      } catch (error) {
        abort()
        if (optional && missing(error)) return
        mark(missing(error) ? '扫描期间有文件变更' : '部分文件或目录不可读取')
      }
    }

    async function directory(parts, optional = false) {
      const entry = await inspect(parts, 'dir', optional)
      if (!entry) return
      try {
        const names = await readdir(entry.source)
        abort()
        return names.sort()
      } catch (error) {
        abort()
        mark(missing(error) ? '扫描期间有目录变更' : '部分目录不可读取')
      }
    }

    async function file(parts, optional = false) {
      const entry = await inspect(parts, 'file', optional)
      if (!entry) return false
      if (!Number.isSafeInteger(entry.stat.size) || !Number.isSafeInteger(bytes + entry.stat.size)) {
        mark('部分文件大小无法安全计数')
        return false
      }
      files.push({ source: entry.source, path: ['home', ...parts].join('/') })
      count++
      bytes += entry.stat.size
      return true
    }

    const found = await collect({ directory, file, mark, inspect })
    result(issues.size ? 'partial' : found ? 'included' : 'missing')
  }

  await category('sessions', async ({ directory, file, mark }) => {
    const projects = await directory(['sessions'], true)
    if (projects === undefined) return false
    for (const project of projects) {
      if (!PROJECT.test(project)) continue
      const projectPath = ['sessions', project]
      for (const id of await directory(projectPath) ?? []) {
        if (/\.jsonl(?:\.zstd)?$/u.test(id)) {
          mark('已跳过不受支持的旧版扁平会话文件')
          // An encoded ID can happen to end in .jsonl. If already a normal
          // directory, still look for canonical generation files within it.
        }
        if (!SESSION_ID.test(id)) continue
        if (!portableLeaf(id)) {
          mark('已跳过非可移植会话路径')
          continue
        }
        const sessionPath = [...projectPath, id]
        for (const name of await directory(sessionPath) ?? []) {
          if (generation(name)) await file([...sessionPath, name])
        }
      }
    }
    return true
  })

  await category('attachments', async ({ directory, file, mark, inspect }) => {
    const base = ['attachments', 'v1']
    if (!await inspect(['attachments'], 'dir', true) || !await inspect(base, 'dir', true)) return false
    // File bytes can be reachable both by digest object and by display-name
    // alias. If a known credential filename is encountered, exclude that
    // digest from both trees, not just the alias with the sensitive name.
    const blocked = new Set()
    const aliases = []
    const aliasTree = [...base, 'files']
    for (const prefix of await directory(aliasTree, true) ?? []) {
      if (!PREFIX.test(prefix)) continue
      const bucket = [...aliasTree, prefix]
      for (const digest of await directory(bucket) ?? []) {
        if (!DIGEST.test(digest) || !digest.startsWith(prefix)) continue
        const parent = [...bucket, digest]
        for (const name of await directory(parent) ?? []) {
          if (CREDENTIAL_NAME.test(name)) {
            blocked.add(digest)
            mark('已按名称排除凭据类附件及对应内容对象')
          } else if (portableLeaf(name)) {
            aliases.push({ digest, parts: [...parent, name] })
          } else {
            mark('已跳过非可移植附件文件名')
          }
        }
      }
    }
    const admitted = new Set()
    for (const { digest, parts } of aliases) if (!blocked.has(digest) && await file(parts)) admitted.add(digest)
    for (const tree of ['objects', 'file-objects']) {
      const parent = [...base, tree]
      for (const prefix of await directory(parent, true) ?? []) {
        if (!PREFIX.test(prefix)) continue
        const bucket = [...parent, prefix]
        for (const digest of await directory(bucket) ?? []) {
          if (DIGEST.test(digest) && digest.startsWith(prefix) && !blocked.has(digest)) {
            if (tree === 'file-objects' && !admitted.has(digest)) {
              mark('已跳过没有可审查名称的文件附件内容对象')
              continue
            }
            await file([...bucket, digest])
          }
        }
      }
    }
    return true
  })

  for (const [name, note] of [
    ['schedule', '只备份原样任务记录；不得覆盖在线任务，人工核对并停用触发后再迁移'],
    ['workspace', '仅含工作区注册表，不含工作文件、系统目录授权或其他设备的路径映射'],
  ]) {
    await category(name, async ({ inspect, file }) => {
      if (!await inspect(['storages'], 'dir', true)) return false
      return file(['storages', `${name}.json`], true)
    }, note)
  }

  report.push(
    excluded('config', '配置和插件清单可能包含内联秘密、机器路径或可执行配置，首版不备份'),
    excluded('skills', '技能及其附带脚本和资源需独立审查，首版不备份'),
    excluded('presets', '预设及其外部引用需独立审查，首版不备份'),
    excluded('workspaceFiles', '实际工作文件与工作区注册表不同，首版不扫描外部目录'),
  )
  abort()
  return { files, report }
}
