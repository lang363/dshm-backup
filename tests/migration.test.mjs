import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import { createArchive, inspectArchive } from '../src/archive.mjs';
import { runtimeVersion } from '../src/backup.mjs';
import { importMigration, inspectMigration } from '../src/migration.mjs';

const password = 'synthetic-migration-fixture';
const metadata = {kind:'dshm-backup', dsh:runtimeVersion};
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const session = (id, cwd) => ({type:'session', version:4, id, createdAt:5, isSeeded:false, delegationDepth:0, ...(cwd ? {cwd} : {})});
const header = (id, cwd) => JSON.stringify(session(id,cwd)) + '\n';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dshm-clean-import-')));
  t.after(() => rm(root, {recursive:true, force:true}));
  const source = join(root, 'archive.dshmbak'), target = join(root, 'migration-fixture');
  const live = join(root, 'live');
  await mkdir(live);
  await writeFile(join(live,'keep'), 'live data untouched');
  async function build(entries) {
    const files = [];
    for (const [path, content] of Object.entries(entries)) {
      const source = join(root, `input-${files.length}`);
      await writeFile(source, content);
      files.push({source,path});
    }
    const {archiveId} = await createArchive({target:source, password, metadata, files});
    return {source, target, password, metadata, archivePaths:Object.keys(entries), expectedArchiveId:archiveId};
  }
  return {root, source,target,live,build};
}

test('builds a separate DSH data root with verified v4 session headers and content-addressed attachment files', async t => {
  const {build, source, target,live,root} = await fixture(t);
  const content = Buffer.from([0,1,2,255,10]);
  const hash = digest(content), bucket = hash.slice(0,2);
  const alias = `attachments/v1/files/${bucket}/${hash}/附件.bin`;
  const object = `attachments/v1/file-objects/${bucket}/${hash}`;
  const plugin = 'plugins/demo/1.0.0/copy-1/index.mjs';
  const workspace = 'workspaces/1/demo/unsaved.txt';
  const uncompressed = 'sessions/--src-~6D4B~8BD5--/fixture~0020one/session.v4.jsonl';
  const entries = {
    [`home/${uncompressed}`]:header('fixture one', '/src/测试'),
    [`home/${alias}`]:content,
    [`home/${object}`]:content,
    'home/storages/schedule.json':'{"active":true}',
    'home/storages/workspace.json':'{"legacy":"/src/测试"}',
    'home/.credentials.yaml':'synthetic only; never include',
    'home/profiles/web/cordis.patch.yml':'never activate',
    [plugin]:'throw new Error("must never execute");\n',
    [workspace]:'uncommitted text',
  };
  let compressed;
  if (typeof zlib.zstdCompressSync === 'function') {
    const compress = line => zlib.zstdCompressSync(line, {params:{[zlib.constants.ZSTD_c_checksumFlag]:1}});
    compressed = Buffer.concat([compress(header('child', undefined)), compress('{"seq":0,"type":"fixture"}\n')]);
    entries['home/sessions/_no-cwd/child/session.v4.jsonl.zstd'] = compressed;
  }
  const options = await build(entries);
  const preview = inspectMigration(options);
  assert.equal(preview.sessions, compressed ? 2 : 1);
  assert.equal(preview.attachments, 2);
  assert.equal(preview.plugins, 1);
  assert.equal(preview.workspaces, 1);
  assert.equal(preview.requiresOriginalPaths, true);
  assert.ok(!JSON.stringify(preview).includes(root));
  await assert.rejects(lstat(target), {code:'ENOENT'});
  const imported = await importMigration(options);
  assert.equal(imported.files, compressed ? 6 : 5);
  assert.equal(imported.summary.verifiedSessions, preview.sessions);
  assert.equal(imported.summary.verifiedAttachments, 2);
  assert.equal(imported.summary.unverifiedSessions, 0);
  assert.deepEqual((await readdir(join(target,'dsh-home'))).sort(), ['attachments','sessions']);
  assert.equal(await readFile(join(target,'dsh-home',uncompressed),'utf8'), entries[`home/${uncompressed}`]);
  assert.deepEqual(await readFile(join(target,'dsh-home',alias)), content);
  assert.deepEqual(await readFile(join(target,'dsh-home',object)), content);
  if (compressed) assert.deepEqual(await readFile(join(target,'dsh-home/sessions/_no-cwd/child/session.v4.jsonl.zstd')), compressed);
  assert.equal(await readFile(join(target,plugin),'utf8'), entries[plugin]);
  assert.equal(await readFile(join(target,workspace),'utf8'), 'uncommitted text');
  assert.equal(await readFile(join(live,'keep'),'utf8'), 'live data untouched');
  await assert.rejects(importMigration(options), {code:'ERR_DSHM_MIGRATION_CONFLICT'});
  assert.equal((await inspectArchive({source,password})).archiveId, options.expectedArchiveId);
});

test('published output is absent when session header or attachment violates its path identity', async t => {
  const {build, target, root} = await fixture(t);
  for (const entries of [
    {'home/sessions/--source--/record/session.v4.jsonl':header('record','/different')},
    {'home/sessions/_no-cwd/different/session.v4.jsonl':header('record')},
    {'home/sessions/_no-cwd/record/session.v4.jsonl':'{"broken":true}\n'},
    {[`home/attachments/v1/objects/aa/${'a'.repeat(64)}`]:'valid archive, wrong attachment identity'},
  ]) {
    const options = await build(entries);
    await assert.rejects(importMigration(options), {code:'ERR_DSHM_MIGRATION_FORMAT'});
    await assert.rejects(lstat(target), {code:'ENOENT'});
    assert.equal((await readdir(root)).some(name => name.endsWith('.tmp')), false);
    await rm(options.source);
  }
});

test('preview excludes control-plane records and refuses duplicate session IDs before extracting', () => {
  assert.throws(() => inspectMigration({metadata, archivePaths:['home/storages/schedule.json','home/.credentials.yaml']}),
    {code:'ERR_DSHM_MIGRATION_EMPTY'});
  assert.throws(() => inspectMigration({metadata, archivePaths:[
    'home/sessions/--first--/fixture/session.v4.jsonl','home/sessions/--second--/fixture/session.v4.jsonl',
  ]}), {code:'ERR_DSHM_MIGRATION_CONFLICT'});
  assert.throws(() => inspectMigration({metadata, archivePaths:['home/../plugins/escape']}),
    {code:'ERR_DSHM_MIGRATION_FORMAT'});
});
