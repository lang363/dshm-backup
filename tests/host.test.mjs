import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { apply, createBackupHandler, route } from '../src/host.mjs';
import { collectBackup } from '../src/backup.mjs';

const origin = 'http://127.0.0.1:3120';
const owner = {principal:{kind:'owner'}, signal:new AbortController().signal};

async function request(handler, {values, sourceOrigin = origin, address = '127.0.0.1', peer = owner, host = '127.0.0.1:3120'} = {}) {
  const req = Readable.from(values ? [Buffer.from(new URLSearchParams(values).toString())] : []);
  Object.assign(req, {method:values ? 'POST' : 'GET', url:route, socket:{remoteAddress:address},
    headers:{host, origin:sourceOrigin, 'content-type':'application/x-www-form-urlencoded'}});
  const res = new EventEmitter();
  res.writeHead = (status, headers) => { Object.assign(res, {status, headers}); return res; };
  res.end = body => { Object.assign(res, {body, writableEnded:true}); };
  await handler(req, res, peer);
  return res;
}

test('registers an authenticated exact HTTP route; no network listener created', () => {
  let registered;
  let removed = false;
  let dispose;
  apply({webServer:{getOrigin:()=>origin, register(spec){ registered = spec; return ()=>{removed = true;}; }},
    get: () => undefined, effect: run => {dispose = run();}});
  assert.equal(registered.path, route);
  assert.equal(registered.auth, 'required');
  assert.equal(registered.kind, 'exact');
  dispose();
  assert.equal(removed, true);
});

test('denies unauthorized, off-device, host mismatch and forged form requests', async () => {
  let scans = 0;
  const handler = createBackupHandler({origin, getProfile(){}, getRoots:async()=>({backup:missing}),
    collect:async()=>{scans++; return {report:[]};}, flush(){}});
  const missing = join(tmpdir(), 'dshm-nonexistent-archive-dir-4d9c9');
  assert.equal((await request(handler, {peer:{principal:{kind:'viewer'}}})).status, 403);
  assert.equal((await request(handler, {address:'192.0.2.3'})).status, 403);
  assert.equal((await request(handler, {host:'localhost:3120'})).status, 403);
  assert.equal((await request(handler, {values:{action:'inventory'}, sourceOrigin:'http://example.test'})).status, 403);
  assert.equal((await request(handler, {values:{action:'inventory', csrf:'wrong'}})).status, 403);
  const page = await request(handler);
  assert.equal(page.status, 200);
  assert.equal(page.headers['Cache-Control'], 'no-store');
  assert.match(page.headers['Content-Security-Policy'], /frame-ancestors 'none'/);
  assert.equal(scans, 0);
});

test('creates, previews, and selectively restores real bytes without installing packages', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dshm-backup-host-')));
  t.after(() => rm(root, {recursive:true, force:true}));
  const home = join(root, 'home'), plugin = join(root, 'plugin'), workspace = join(root, 'project');
  const download = join(root, 'downloads');
  await mkdir(download);
  const roots = {home, download, backup:join(download, 'DSHM Backups'), restore:join(home, 'backup/restore-staging')};
  async function put(where, contents) { await mkdir(dirname(where), {recursive:true}); await writeFile(where, contents); }
  await put(join(plugin, 'package.json'), JSON.stringify({name:'fixture-plugin', version:'1.0.0'}));
  const localCode = 'throw new Error("This modified plugin must not run");\n';
  await put(join(plugin, 'plugin.mjs'), localCode);
  await put(join(plugin, '.npmrc'), 'never-export-fixture-token');
  await put(join(home, 'sessions/_no-cwd/fixture/session.jsonl'), 'opaque session fixture');
  await put(join(home, '.credentials.yaml'), 'never-export-fixture-token');
  await put(join(workspace, 'unfinished.txt'), 'not committed');
  await put(join(workspace, '.env'), 'never-export-fixture-token');
  const reviewed = join(root, 'reviewed-settings.json');
  await put(reviewed, '{"color":"blue"}');
  const collect = data => collectBackup({...data, pluginRoots:[plugin], workspaceRoots:[workspace], reviewedFiles:[reviewed]});
  const plan = await collect({home});
  for (const path of ['.env', '.credentials.yaml', '.npmrc']) assert.ok(!plan.files.some(item => item.path.endsWith(path)));
  assert.ok(plan.files.some(item => item.path === 'workspaces/1/project/unfinished.txt'));
  assert.ok(plan.files.some(item => item.path === 'reviewed/1/reviewed-settings.json'));
  let flushed = 0;
  const handler = createBackupHandler({origin, getProfile(){}, getRoots:()=>roots, collect, flush:()=>{flushed++;}});
  const page = await request(handler);
  const csrf = page.body.match(/name="csrf" value="([a-f0-9]+)"/)[1];
  const inventory = await request(handler, {values:{action:'inventory', csrf}});
  assert.equal(inventory.status, 200);
  assert.match(inventory.body, /已收集 1 份包/);
  const password = 'synthetic integration passphrase';
  const create = await request(handler, {values:{action:'create', csrf, accepted:'yes', password, confirmPassword:password}});
  assert.equal(create.status, 201, create.body);
  assert.equal(flushed, 1);
  assert.ok(!create.body.includes(password));
  const file = create.body.match(/DSHM-[A-Za-z0-9.-]+\.dshmbak/)[0];
  const inspect = await request(handler, {values:{action:'inspect', csrf, file, password}});
  assert.equal(inspect.status, 200, inspect.body);
  const preview = inspect.body.match(/name="preview" value="([a-f0-9]+)"/)[1];
  const restore = await request(handler, {values:{action:'restore', csrf, file, password, preview, selection:'plugins/'}});
  assert.equal(restore.status, 201, restore.body);
  const target = restore.body.match(/<code>([^<]+\/restore-[^<]+)<\/code>/)[1];
  assert.equal(await readFile(join(target, plan.packages[0].archiveRoot, 'plugin.mjs'), 'utf8'), localCode);
  await assert.rejects(readFile(join(target, 'home/sessions/_no-cwd/fixture/session.jsonl')), {code:'ENOENT'});
  assert.equal((await request(handler, {values:{action:'restore', csrf, file, password, preview, selection:'plugins/'}})).status, 400);
});
