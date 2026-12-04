import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { collectHome } from '../src/sources.mjs'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dshm-backup-sources-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  async function put(path, bytes = 'fixture') {
    const dest = join(root, path)
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, bytes)
    return dest
  }
  return { root, put }
}

test('only recognizes installed default durable artifacts', async t => {
  const { root, put } = await fixture(t)
  const kept = [
    'sessions/--project--/id/session.v4.jsonl.zstd',
    'sessions/--project--/id/session.jsonl.zstd',
    'sessions/_no-cwd/encoded~0020id/session.v1.jsonl',
    'attachments/v1/objects/aa/' + 'a'.repeat(64),
    'attachments/v1/file-objects/bb/' + 'b'.repeat(64),
    'attachments/v1/files/bb/' + 'b'.repeat(64) + '/中文资料.txt',
    'storages/schedule.json',
    'storages/workspace.json',
  ]
  const excluded = [
    'sessions/--project--/id/session.lock',
    'sessions/--project--/id/session.v4.jsonl.zstd.tmp',
    'sessions/--project--/id/session.v07.jsonl',
    'sessions/--project--/flat.jsonl',
    'attachments/v1/tmp/secret',
    'attachments/v1/files/cc/' + 'c'.repeat(64) + '/.env',
    'attachments/v1/files/cc/' + 'c'.repeat(64) + '/also.txt',
    'attachments/v1/file-objects/cc/' + 'c'.repeat(64),
    'storages/session_projcache/session.json',
    'storages/unknown.json',
    'profiles/web/cordis.patch.yml',
    'skills/example/SKILL.md',
    '.credentials.yaml',
  ]
  for (const path of [...kept, ...excluded]) await put(path)
  const { files, report } = await collectHome({ home: root })
  assert.deepEqual(files.map(entry => entry.path).sort(), kept.map(path => 'home/' + path).sort())
  for (const file of files) assert.equal(file.source, join(root, file.path.slice(5)))
  const byCategory = Object.fromEntries(report.map(row => [row.category, row]))
  assert.equal(byCategory.sessions.status, 'partial') // skipped legacy flat file
  assert.equal(byCategory.sessions.count, 3)
  assert.equal(byCategory.sessions.bytes, 21)
  assert.equal(byCategory.attachments.status, 'partial') // skipped named credential alias and object
  assert.equal(byCategory.attachments.count, 3)
  assert.equal(byCategory.schedule.status, 'included')
  assert.equal(byCategory.workspace.status, 'included')
  assert.equal(byCategory.config.status, 'excluded')
  assert.ok(!JSON.stringify(report).includes(root))
})

test('absent categories are normal and a pre-aborted scan rejects', async t => {
  const { root } = await fixture(t)
  const { files, report } = await collectHome({ home: root })
  assert.deepEqual(files, [])
  assert.deepEqual(report.filter(row => row.status === 'missing').map(row => row.category), [
    'sessions', 'attachments', 'schedule', 'workspace',
  ])
  await assert.rejects(collectHome({ home: root, signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('never follows a symlink at an allowlisted file or directory', { skip: process.platform === 'win32' }, async t => {
  const { root, put } = await fixture(t)
  const other = await put('elsewhere/session.v4.jsonl.zstd')
  const session = join(root, 'sessions/_no-cwd/id')
  await mkdir(session, { recursive: true })
  await symlink(other, join(session, 'session.v4.jsonl.zstd'))
  await symlink(dirname(other), join(root, 'sessions/_no-cwd/another'))
  const { files, report } = await collectHome({ home: root })
  assert.deepEqual(files, [])
  assert.equal(report.find(row => row.category === 'sessions')?.status, 'partial')
})
