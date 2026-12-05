import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';
import { createArchive } from '../src/archive.mjs';
import { collectHome } from '../src/sources.mjs';
import { buildMetadata } from '../src/backup.mjs';
import { createReinstallService } from '../src/reinstall.mjs';
import { createAttachmentRecovery } from '../src/restore-attachments.mjs';
import { readStoredSession, storedSessionPath } from '../src/restore-session-source.mjs';

// Opt in with a directory containing the exact published DSH release packages. This never starts a host
// or reads an installed profile. Full mode also requires a platform supported by the native packages.
const modules = process.env.DSH_REINSTALL_TEST_DEPS;
const full = process.env.DSH_REINSTALL_TEST_NATIVE === '1';
const withArchive = process.env.DSH_REINSTALL_TEST_NATIVE_ARCHIVE === '1';
const skip = modules ? false : 'requires an isolated installation of official DSH 0.2.3-alpha.3 libraries';
const version = '0.2.3-alpha.3';
const id = 'official-fixture-session';
const password = 'only for real dependency integration fixtures';
const header = {id,version:4,createdAt:10,isSeeded:false,delegationDepth:0};
const text = 'synthetic text after reinstall';
const example = (content = [{type:'text',text}]) => [
  {type:'turn/start',data:{turn:1}},
  {type:'step/start',data:{turn:1,step:1}},
  {type:'system/message',surfaceOp:'append',data:{turn:1,step:1,message:{id:'seed',role:'system',content:[],source:{kind:'system-prompt'}}}},
  {type:'user/message',surfaceOp:'append',data:{id:'message-1',role:'user',source:{kind:'user'},content}},
  {type:'step/end',data:{turn:1,step:1}},
  {type:'turn/end',data:{turn:1,reason:{kind:'completed'}}},
].map((event,seq) => ({...event,seq,time:10+seq}));

function fixturePng() {
  const signature = Buffer.from([137,80,78,71,13,10,26,10]);
  const chunk = (type,body) => {
    const size = Buffer.alloc(4), crc = Buffer.alloc(4);
    const data = Buffer.concat([Buffer.from(type,'ascii'),body]);
    size.writeUInt32BE(body.length);
    crc.writeUInt32BE(zlib.crc32(data));
    return Buffer.concat([size,data,crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1,0); header.writeUInt32BE(1,4);
  header[8] = 8; header[9] = 2;
  return Buffer.concat([signature,chunk('IHDR',header),chunk('IDAT',zlib.deflateSync(Buffer.from([0,239,61,92]))),chunk('IEND',Buffer.alloc(0))]);
}

function loader(root) {
  const require = createRequire(join(resolve(root),'test-loader.cjs'));
  return async (name,{exact=true}={}) => {
    if (exact) assert.equal(require(`${name}/package.json`).version,version,`${name} version mismatch`);
    return import(pathToFileURL(require.resolve(name)).href);
  };
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'dshm-real-backend-')));
  t.after(() => rm(root,{recursive:true,force:true}));
  return root;
}

test('decodes a complete DSH-generated v4 artifact with the official format catalog', {skip}, async t => {
  const official = loader(modules);
  const {sessionFormatCatalog:catalog} = await official('@deepseek-ai/dsh-session-format-catalog');
  const directory = await fixture(t);
  const events = example();
  const path = `home/sessions/_no-cwd/${id}/session.v4.jsonl.zstd`;
  await mkdir(join(directory,`home/sessions/_no-cwd/${id}`),{recursive:true});
  const encode = row => zlib.zstdCompressSync(JSON.stringify(row)+'\n',{params:{[zlib.constants.ZSTD_c_checksumFlag]:1}});
  await writeFile(join(directory,path),Buffer.concat([encode(catalog.encodeCurrentHeader(header,0)),
    ...events.map(event => encode(catalog.encodeCurrentEvent(event)))]));
  const actual = await readStoredSession({directory,record:storedSessionPath(path),catalog});
  assert.equal(actual.header.id,id);
  assert.equal(actual.inheritedEventCount,0);
  assert.deepEqual(actual.events,events);
});

test('writes and reopens a conversation using the real JSONL backend',{skip:skip || !full && 'requires native JSONL write lease'},async t => {
  const official = loader(modules);
  const {Context} = await official('@deepseek-ai/cordis',{exact:false});
  const {JsonlSessionPersistence} = await official('@deepseek-ai/dsh-session-persistence-jsonl');
  const root = await fixture(t);
  const config={root:join(root,'sessions'),compression:'zstd'};
  const first = new JsonlSessionPersistence(new Context(),config);
  const events = example();
  const handle = await first.create({...header,cwd:root});
  try { await handle.append(events); await handle.flush(); }
  finally { await handle.close(); }
  const second = new JsonlSessionPersistence(new Context(),config);
  assert.deepEqual((await second.list()).map(row=>row.header.id),[id]);
  const reader = await second.open(id,'read');
  try { assert.deepEqual((await reader.read()).events,events); }
  finally { await reader.close(); }
});

test('restores images and files with the real local attachment provider',{skip:skip || !full && 'requires native image codec'},async t => {
  const official = loader(modules);
  const {Context} = await official('@deepseek-ai/cordis',{exact:false});
  const local = await official('@deepseek-ai/dsh-attachment-local');
  const root = await fixture(t);
  const directory = join(root,'staged'), home = join(root,'clean');
  await mkdir(home);
  const store = new local.LocalAttachmentStore(new Context(),{dshHome:home});
  const hash = data => createHash('sha256').update(data).digest('hex');
  const png = fixturePng(), file = Buffer.from('fixture file');
  const imageId = hash(png), fileId = hash(file);
  const imagePath = `home/attachments/v1/objects/${imageId.slice(0,2)}/${imageId}`;
  const filePath = `home/attachments/v1/files/${fileId.slice(0,2)}/${fileId}/fixture.txt`;
  for (const [path,data] of [[imagePath,png],[filePath,file]]) {
    await mkdir(join(directory,path,'..'),{recursive:true});
    await writeFile(join(directory,path),data);
  }
  const imageRef = {attachmentId:`sha256:${imageId}`,mediaType:'image/png',width:1,height:1,bytes:png.length};
  const saved = createAttachmentRecovery(local)({paths:[imagePath,filePath],directory,services:{attachments:store}});
  await saved.files();
  await saved.events(example([{type:'image',attachment:imageRef}]));
  const result = saved.result();
  assert.equal(result.count,2,JSON.stringify(result));
  assert.deepEqual(Buffer.from((await store.readImage(imageRef)).data),png);
  const chunks = [];
  for await (const part of store.readFileStream({attachmentId:`sha256:${fileId}`,name:'fixture.txt',bytes:file.length})) chunks.push(part);
  assert.deepEqual(Buffer.concat(chunks),file);
});

test(`reinstall into empty official JSONL persistence (${withArchive ? 'encrypted archive' : 'verified staging fixture'})`,
  {skip:skip || !full && 'set DSH_REINSTALL_TEST_NATIVE=1 on a supported Node platform'}, async t => {
    const official = loader(modules);
    const {Context} = await official('@deepseek-ai/cordis',{exact:false});
    const {JsonlSessionPersistence} = await official('@deepseek-ai/dsh-session-persistence-jsonl');
    const {sessionFormatCatalog:catalog} = await official('@deepseek-ai/dsh-session-format-catalog');
    const attachmentModule = await official('@deepseek-ai/dsh-attachment-local');
    const {LocalAttachmentStore} = attachmentModule;
    const root = await fixture(t);
    const before = join(root,'before'), after = join(root,'after'), workspace = join(root,'workspace');
    await mkdir(before); await mkdir(after); await mkdir(workspace);
    const bytes = Buffer.from([0,255,254,1,10]);
    const image = fixturePng();
    const original = new LocalAttachmentStore(new Context(),{dshHome:before});
    const attachment = await original.saveFile({data:bytes,name:'fixture.bin'});
    const imageRef = await original.saveImage({data:image,mediaType:'image/png',name:'pixel.png'});
    const refBytes = Buffer.from((await original.readImage(imageRef)).data);
    const events = example([{type:'text',text},{type:'file',attachment},{type:'image',attachment:imageRef}]);
    const beforePersistence = new JsonlSessionPersistence(new Context(),{root:join(before,'sessions'),compression:'zstd'});
    const writer = await beforePersistence.create(header);
    try { await writer.append(events); await writer.flush(); }
    finally { await writer.close(); }
    const {files,report} = await collectHome({home:before});
    const source = join(root,'external.dshmbak');
    const expectedArchiveId = withArchive ? (await createArchive({target:source,password,files,
      metadata:buildMetadata({files,report,packages:[]})})).archiveId : 'a'.repeat(64);
    // Lower-memory mode replaces only decryption with an equivalent owned fixture.
    // The generated source, format checks, restore orchestration and both stores are real.
    const extractArchive = withArchive ? undefined : async ({target,expectedArchiveId:id,select}) => {
      assert.equal(id,expectedArchiveId);
      for (const file of files) if (select.includes(file.path)) {
        const copied = join(target,file.path);
        await mkdir(join(copied,'..'),{recursive:true});
        await cp(file.source,copied,{errorOnExist:true,force:false});
      }
    };
    assert.deepEqual(await readdir(after),[]);
    const active = new JsonlSessionPersistence(new Context(),{root:join(after,'sessions'),compression:'zstd'});
    const attached = new Set();
    const registry = { list:() => [{path:workspace,async attachSession(id) {
      const stored = await active.stat(id); assert.equal(stored.header.cwd,workspace); attached.add(id);
    }}] };
    const provider = new LocalAttachmentStore(new Context(),{dshHome:after});
    const service = createReinstallService({catalog,getServices:() => ({persistence:active,registry,attachments:provider}),
      extractArchive,restoreAttachments:createAttachmentRecovery(attachmentModule)});
    const restored = await service.restore({source,password,expectedArchiveId,archivePaths:files.map(file => file.path),
      roots:{home:after,download:workspace}});
    assert.equal(restored.restoredSessions,1,JSON.stringify(restored));
    assert.equal(restored.restoredAttachments,2,JSON.stringify(restored));
    assert.deepEqual([...attached],[id]);
    const restarted = new JsonlSessionPersistence(new Context(),{root:join(after,'sessions'),compression:'zstd'});
    const listed = await restarted.list();
    assert.equal(listed.length,1);
    assert.equal(listed[0].header.id,id);
    assert.equal(listed[0].header.cwd,workspace);
    const reader = await restarted.open(id,'read');
    try { assert.deepEqual((await reader.read()).events,events); }
    finally { await reader.close(); }
    const destination = new LocalAttachmentStore(new Context(),{dshHome:after});
    const chunks = [];
    for await (const part of destination.readFileStream(attachment)) chunks.push(part);
    assert.deepEqual(Buffer.concat(chunks),bytes);
    assert.deepEqual(Buffer.from((await destination.readImage(imageRef)).data),refBytes);
  });
