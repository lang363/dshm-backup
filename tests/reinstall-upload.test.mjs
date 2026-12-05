import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createBackupSettingsHandler, settingsApiRoute } from '../src/settings-api.mjs';

test('local file import is owner-only, streamed, bounded and never publishes malformed or short uploads',async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(),'dshm-upload-')));
  t.after(() => rm(home,{recursive:true,force:true}));
  const roots = {home,backup:join(home,'backup/archives'),restore:join(home,'backup/restore-staging')};
  const origin = 'http://127.0.0.1:3120';
  const handler = createBackupSettingsHandler({getProfile(){},getOrigin:()=>origin,getRoots:()=>roots});
  const owner = {principal:{kind:'owner'}};
  async function request(chunks,headers,peer=owner) {
    const req = Object.assign(Readable.from(chunks ?? []),{method:chunks?'POST':'GET',url:settingsApiRoute,
      headers:{host:'127.0.0.1:3120',origin,...headers},socket:{remoteAddress:'127.0.0.1'}});
    const res = new EventEmitter();
    res.writeHead = code => { res.status=code; return res; };
    res.end = body => {res.body=JSON.parse(body);res.writableEnded=true;};
    await handler(req,res,peer);
    return res;
  }
  const csrf = (await request()).body.csrf;
  const body = Buffer.concat([Buffer.from('DSHMBK\x01\x00','ascii'),Buffer.alloc(90)]);
  const headers = {'x-dshm-backup-upload':'1','x-dshm-backup-csrf':csrf,'content-type':'application/octet-stream',
    'content-length':String(body.length)};
  assert.equal((await request([body],{...headers,origin:'https://example.test'})).status,403);
  assert.equal((await request([body],headers,{principal:{kind:'viewer'}})).status,403);
  assert.equal((await request([body],{...headers,'x-dshm-backup-csrf':'bad'})).status,403);
  await assert.rejects(readdir(roots.backup),{code:'ENOENT'});
  assert.equal((await request([body],{...headers,'content-length':String(9*1024**3)})).status,400);
  assert.equal((await request([Buffer.alloc(body.length)],headers)).status,400);
  assert.equal((await request([body.subarray(0,-1)],headers)).status,400);
  assert.equal((await request([body,Buffer.from('extra')],headers)).status,400);
  assert.deepEqual(await readdir(roots.backup),[]);
  const uploaded = await request([body.subarray(0,3),body.subarray(3)],headers);
  assert.equal(uploaded.status,201);
  assert.match(uploaded.body.name,/^Imported-[a-f0-9]{32}\.dshmbak$/u);
  assert.deepEqual(await readFile(join(roots.backup,uploaded.body.name)),body);
  assert.deepEqual(await readdir(roots.backup),[uploaded.body.name]);
  const existing = await request();
  assert.equal(existing.body.archives[0].name,uploaded.body.name);
  // Transfer confirmation is not cryptographic verification or a restore.
  assert.equal(existing.body.canRestore,false);
});
