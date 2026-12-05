import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import { createArchive } from '../src/archive.mjs';
import { runtimeVersion } from '../src/backup.mjs';
import { createReinstallService } from '../src/reinstall.mjs';
import { createAttachmentRecovery } from '../src/restore-attachments.mjs';
import { readStoredSession, storedSessionPath } from '../src/restore-session-source.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const row = {type:'session',version:4,id:'note',createdAt:2,isSeeded:false,delegationDepth:0};
const event = {seq:0,type:'test/message',time:3,data:{text:'old conversation'}};
const line = value => JSON.stringify(value)+'\n';
const path = 'home/sessions/_no-cwd/note/session.v4.jsonl';

const catalog = {currentVersion:4,createRestore({type,...header}, options) {
  assert.equal(type,'session');
  assert.deepEqual(options,{recovery:'strict',validation:'current'});
  const events = [];
  return {decodeRow:row => events.push(row),finish:() => ({header,events,inheritedEventCount:0})};
}};

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'dshm-reinstall-test-')));
  t.after(() => rm(root,{recursive:true,force:true}));
  const home = join(root,'new-home'), download = join(root,'downloads');
  await mkdir(home); await mkdir(download);
  return {root,home,download};
}

test('recovers a synthetic archive into current persistence and workspace services; files can be read back',async t => {
  const roots = await fixture(t);
  const file = Buffer.from([0,255,11]);
  const hash = digest(file);
  const filePath = `home/attachments/v1/files/${hash.slice(0,2)}/${hash}/old.bin`;
  const source = join(roots.root,'blank-install.dshmbak');
  const password = 'synthetic test passphrase';
  const plugin = 'plugins/test/1.0.0/copy-1/index.mjs';
  const entries = {[path]:line(row)+line(event),[filePath]:file,[plugin]:'throw Error("Never activate")',
    'home/storages/schedule.json':'stored, never applied','home/credentials.json':'excluded'};
  const files = [];
  for (const [path,bytes] of Object.entries(entries)) {
    const source = join(roots.root,`entry-${files.length}`);
    await writeFile(source,bytes);
    files.push({source,path});
  }
  const {archiveId:expectedArchiveId} = await createArchive({target:source,password,files,
    metadata:{kind:'dshm-backup',dsh:runtimeVersion}});
  const active = new Map(), filesById = new Map(), side = new Set();
  const workspace = {path:roots.download,async attachSession(id) { assert.ok(active.has(id)); side.add(id); }};
  const services = {
    registry:{list:() => [workspace]},
    persistence:{
      async stat(id) { return active.get(id); },
      async create(header,options) {
        assert.ok(!active.has(header.id));
        let events = [], flushed = false;
        return {async append(value) {events = value;},async flush() {flushed = true;},async close() {
          assert.equal(flushed,true); active.set(header.id,{header,events,inheritedEventCount:options.inheritedEventCount});
        }};
      },
      async open(id,access) { assert.equal(access,'read'); const stored = active.get(id); return {...stored,
        async read(start,n) {return {events:stored.events.slice(start,start+n)};}, async close(){},
      }; },
    },
    attachments:{
      async *readFileStream(ref) {
        const existing = filesById.get(ref.attachmentId);
        if (!existing) throw Object.assign(new Error('missing'),{code:'ATTACHMENT_NOT_FOUND'});
        yield existing;
      },
      async saveFileStream({name,data}) {
        const chunks = [];
        for await (const chunk of data) chunks.push(chunk);
        const bytes = Buffer.concat(chunks), attachmentId = 'sha256:'+digest(bytes);
        filesById.set(attachmentId,bytes);
        return {attachmentId,name,bytes:bytes.length};
      },
    },
  };
  const service = createReinstallService({catalog,getServices:() => services,restoreAttachments:createAttachmentRecovery()});
  const input = {roots,source,password,expectedArchiveId,archivePaths:Object.keys(entries)};
  await assert.rejects(service.restore({...input,expectedArchiveId:'0'.repeat(64)}),{code:'ERR_DSHM_ARCHIVE_ID'});
  assert.equal(active.size,0);
  assert.equal(filesById.size,0);
  const result = await service.restore(input);
  assert.equal(result.restoredSessions,1);
  assert.equal(result.restoredAttachments,1);
  assert.equal(result.keptPlugins,1);
  assert.deepEqual([...side],['note']);
  assert.deepEqual(active.get('note').events,[event]);
  assert.deepEqual(filesById.get('sha256:'+hash),file);
  // Login data is restored so the signed-in state survives a reinstall.
  assert.equal(await readFile(join(roots.home,'credentials.json'),'utf8'),'excluded');
  assert.equal(await readFile(join(roots.home,'storages','schedule.json'),'utf8'),'stored, never applied');
  const parent = join(roots.home,'backup','reinstall');
  const [supplement] = await readdir(parent);
  assert.deepEqual((await readdir(join(parent,supplement))).sort(),['plugins']);
  assert.equal(await readFile(join(parent,supplement,plugin),'utf8'),entries[plugin]);
  const again = await service.restore(input);
  assert.equal(again.existingSessions,1);
  assert.equal(again.restoredAttachments,0);
  assert.equal(active.size,1);
});

test('restores DSH home configuration and storage documents in place, overwriting to match the backup',async t => {
  const roots = await fixture(t);
  const source = join(roots.root,'full-home.dshmbak');
  const password = 'synthetic full home passphrase';
  const entries = {
    [path]:line(row)+line(event),
    'home/storages/schedule.json':'{"tasks":[{"id":"old"}]}',
    'home/storages/workspace.json':'{"workspaces":[{"path":"/gone"}]}',
    'home/config/settings.json':'{"theme":"dark"}',
    'home/skills/demo/SKILL.md':'# demo skill',
  };
  const files = [];
  for (const [entry,bytes] of Object.entries(entries)) {
    const file = join(roots.root,`home-entry-${files.length}`);
    await writeFile(file,bytes);
    files.push({source:file,path:entry});
  }
  const {archiveId:expectedArchiveId} = await createArchive({target:source,password,files,
    metadata:{kind:'dshm-backup',dsh:runtimeVersion}});
  // Pre-existing differing content must be replaced by the archived version.
  await mkdir(join(roots.home,'storages'),{recursive:true});
  await writeFile(join(roots.home,'storages','schedule.json'),'{"tasks":[]}');
  const active = new Map();
  const services = {
    registry:{list:() => [{path:roots.download,async attachSession(){}}]},
    persistence:{
      async stat(id) { return active.get(id); },
      async create(header,options) {
        let events = [];
        return {async append(value) {events = value;},async flush(){},async close() {
          active.set(header.id,{header,events,inheritedEventCount:options.inheritedEventCount});
        }};
      },
      async open(id) { const stored = active.get(id); return {...stored,
        async read(start,n) {return {events:stored.events.slice(start,start+n)};}, async close(){}}; },
    },
  };
  const service = createReinstallService({catalog,getServices:() => services});
  const input = {roots,source,password,expectedArchiveId,archivePaths:Object.keys(entries)};
  const result = await service.restore(input);
  assert.equal(result.restoredSessions,1);
  assert.equal(result.restoredHomeFiles,3);
  assert.equal(result.updatedHomeFiles,1);
  assert.equal(result.failedHomeFiles,0);
  assert.equal(await readFile(join(roots.home,'storages','schedule.json'),'utf8'),entries['home/storages/schedule.json']);
  assert.equal(await readFile(join(roots.home,'storages','workspace.json'),'utf8'),entries['home/storages/workspace.json']);
  assert.equal(await readFile(join(roots.home,'config','settings.json'),'utf8'),entries['home/config/settings.json']);
  assert.equal(await readFile(join(roots.home,'skills','demo','SKILL.md'),'utf8'),entries['home/skills/demo/SKILL.md']);
  const again = await service.restore(input);
  assert.equal(again.restoredHomeFiles,0);
  assert.equal(again.updatedHomeFiles,4);
});

test('parses every checksummed Zstandard frame and rejects a truncated event frame',async t => {
  if (typeof zlib.zstdCompressSync !== 'function') return t.skip('Node build has no Zstandard');
  const {root} = await fixture(t);
  const gz = path+'.zstd';
  await mkdir(join(root,'home/sessions/_no-cwd/note'),{recursive:true});
  const compress = bytes => zlib.zstdCompressSync(bytes,{params:{[zlib.constants.ZSTD_c_checksumFlag]:1}});
  const bytes = Buffer.concat([compress(line(row)),compress(line(event))]);
  await writeFile(join(root,gz),bytes);
  const opts = {directory:root,record:storedSessionPath(gz),catalog};
  assert.deepEqual((await readStoredSession(opts)).events,[event]);
  await writeFile(join(root,gz),bytes.subarray(0,-1));
  await assert.rejects(readStoredSession(opts),{code:'ERR_DSHM_REINSTALL_SESSION_FORMAT'});
});
