import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createArchive, inspectArchive } from '../src/archive.mjs';
import { buildMetadata } from '../src/backup.mjs';
import { defaultPreferences } from '../src/preferences.mjs';
import { createBackupSettingsHandler, settingsApiRoute } from '../src/settings-api.mjs';

const origin = 'http://127.0.0.1:3120';
const host = new URL(origin).host;
const authCookie = `dsh-auth-${createHash('sha256').update(host).digest('base64url')}`;
const owner = {principal:{kind:'owner'}, signal:new AbortController().signal};
const password = 'a long synthetic passphrase';
const report = [{category:'sessions', status:'included', count:1, bytes:12}];

async function request(handler, {body, chunks, csrf, peer = owner, address = '127.0.0.1',
  url = settingsApiRoute, method = body || chunks ? 'POST' : 'GET', headers = {}} = {}) {
  const req = Readable.from(chunks ?? (body ? [Buffer.from(JSON.stringify(body))] : []));
  Object.assign(req, {method, url, socket:{remoteAddress:address}, headers:{
    host, origin, 'content-type':'application/json', cookie:`${authCookie}=first-session`,
    'x-dshm-backup-csrf':csrf, ...headers,
  }});
  const res = new EventEmitter();
  res.writeHead = (status, headers) => { Object.assign(res, {status, headers}); return res; };
  res.end = body => { Object.assign(res, {body:JSON.parse(body), writableEnded:true}); };
  await handler(req, res, peer);
  return res;
}

async function fixture(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dshm-backup-settings-')));
  t.after(() => rm(root, {recursive:true, force:true}));
  const home = join(root, 'home');
  await mkdir(home);
  const roots = {home, backup:join(home, 'backup/archives'), restore:join(home, 'backup/restore-staging')};
  const makeHandler = extra => createBackupSettingsHandler({getOrigin:()=>origin,
    getProfile:()=>undefined, getRoots:()=>roots, flush(){},
    collect:async()=>({files:[], report:[]}), ...options, ...extra});
  const handler = makeHandler();
  return {root, roots, home, handler, makeHandler};
}

test('settings API admits only exact local owner requests, bound to the browser auth session', async t => {
  const {handler, makeHandler} = await fixture(t);
  const initial = await request(handler);
  assert.equal(initial.status, 200);
  assert.equal(initial.headers['Cache-Control'], 'no-store');
  assert.match(initial.headers['Content-Type'], /^application\/json/);
  assert.deepEqual(initial.body.preferences, defaultPreferences);
  assert.deepEqual(initial.body.archives, []);
  const {csrf} = initial.body;
  const body = {action:'inventory'};
  assert.equal((await request(handler, {address:'192.0.2.1'})).status, 403);
  assert.equal((await request(handler, {peer:{principal:{kind:'viewer'}}})).status, 403);
  assert.equal((await request(handler, {headers:{host:'localhost:3120'}})).status, 403);
  assert.equal((await request(handler, {body, csrf, headers:{origin:'https://example.test'}})).status, 403);
  assert.equal((await request(handler, {body, csrf:'invalid'})).status, 403);
  assert.equal((await request(handler, {body, csrf, headers:{cookie:`${authCookie}=other-session`}})).status, 403);
  assert.equal((await request(handler, {body, csrf, peer:{...owner}})).status, 403);
  assert.equal((await request(handler, {body, csrf, headers:{'content-type':'text/plain'}})).status, 415);
  assert.equal((await request(handler, {body, csrf, headers:{'content-length':'8193'}})).status, 413);
  assert.equal((await request(handler, {chunks:[Buffer.alloc(4096), Buffer.alloc(4097)], csrf})).status, 413);
  assert.equal((await request(handler, {chunks:[Buffer.from('{invalid')], csrf})).status, 400);
  assert.equal((await request(handler, {method:'PUT'})).status, 405);
  assert.equal((await request(handler, {url:`${settingsApiRoute}?ignored=yes`})).status, 404);
  assert.equal((await request(handler, {body, csrf, headers:{cookie:`unused=1; ${authCookie}=first-session`}})).status, 200);
  const remote = makeHandler({getOrigin:()=> 'http://192.0.2.1:3120'});
  assert.equal((await request(remote, {headers:{host:'192.0.2.1:3120'}})).status, 403);
});

test('strict preferences survive a new handler and never follow a symlink', async t => {
  const {root, home, handler, makeHandler} = await fixture(t);
  const {csrf} = (await request(handler)).body;
  const preferences = {...defaultPreferences, sessions:false, attachments:true, reviewedFiles:false};
  const save = data => request(handler, {csrf, body:{action:'save', preferences:data}});
  assert.equal((await save({...preferences, password})).status, 400);
  assert.equal((await save({...preferences, sessions:'false'})).status, 400);
  const directory = join(home, 'backup');
  await assert.rejects(lstat(directory), {code:'ENOENT'});
  assert.deepEqual((await save(preferences)).body, {ok:true, preferences});
  const path = join(directory, 'preferences.json');
  assert.equal((await lstat(path)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), preferences);
  assert.deepEqual((await request(makeHandler())).body.preferences, preferences);
  await chmod(path, 0o644);
  assert.equal((await save(defaultPreferences)).status, 200);
  assert.equal((await lstat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(directory), ['preferences.json']);
  const external = join(root, 'outside.json');
  await writeFile(external, 'do not touch');
  await rm(path);
  await symlink(external, path);
  assert.equal((await request(handler)).status, 400);
  assert.equal((await save(preferences)).status, 400);
  assert.equal(await readFile(external, 'utf8'), 'do not touch');
  await rm(directory, {recursive:true});
  await symlink(root, directory);
  assert.equal((await request(handler)).status, 400);
  assert.equal((await save(preferences)).status, 400);
});

test('creation requires the latest scope and permits growing session bytes, not new sources', async t => {
  let files, selected, flushed = 0;
  const {root, handler} = await fixture(t, {flush(){flushed++;}, collect:async ({preferences}) => {
    selected = preferences;
    return {files, report};
  }});
  const a = join(root, 'a');
  const b = join(root, 'b');
  await writeFile(a, 'first');
  await writeFile(b, 'new source');
  const item = {source:a, path:'home/sessions/first.jsonl'};
  files = [item];
  const {csrf} = (await request(handler)).body;
  const post = body => request(handler, {body, csrf});
  const inventory = async () => (await post({action:'inventory'})).body.planId;
  const create = planId => post({action:'create', planId, password, confirmPassword:password});
  const old = await inventory();
  const latest = await inventory();
  assert.equal((await create(old)).status, 409);
  files = [{...item, source:b}];
  assert.equal((await create(latest)).status, 409);
  files = [item];
  const stale = await inventory();
  await post({action:'save', preferences:{...defaultPreferences, sessions:false}});
  assert.equal((await create(stale)).status, 409);
  const revised = await inventory();
  assert.equal(selected.sessions, false);
  assert.equal(selected.attachments, true);
  await writeFile(a, 'first and the later content');
  const result = await create(revised);
  assert.equal(result.status, 201);
  assert.equal(result.body.files, 1);
  assert.equal(flushed, 1); // The expanded attempt re-flushed when sessions were still enabled.
  assert.ok(!JSON.stringify(result.body).includes(password));
  const [archive] = (await request(handler)).body.archives;
  assert.equal(archive.name, result.body.name);
  assert.ok(archive.bytes > 0);
  assert.ok(Date.parse(archive.modifiedAt));
  assert.equal((await create(revised)).status, 409);
});

test('one task at a time; inspected archive fingerprint and selection control isolated restoration', async t => {
  let release, collected;
  const started = new Promise(resolve => { collected = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const {root, roots, handler} = await fixture(t, {collect:async () => {
    collected();
    await hold;
    return {files:[], report:[]};
  }});
  const {csrf} = (await request(handler)).body;
  const post = body => request(handler, {body, csrf});
  const waiting = post({action:'inventory'});
  try {
    await started;
    assert.equal((await post({action:'save', preferences:defaultPreferences})).status, 409);
  } finally { release(); }
  assert.equal((await waiting).status, 200);

  await mkdir(roots.backup, {recursive:true});
  const a = join(root, 'a'), b = join(root, 'b');
  await writeFile(a, 'not restored');
  await writeFile(b, 'plugin bytes, never executed');
  const files = [{source:a, path:'home/sessions/a.jsonl'}, {source:b, path:'plugins/demo/b.mjs'}];
  const metadata = buildMetadata({files, report, packages:[{archiveRoot:'plugins/demo', name:'demo'}]});
  const file = 'fixture.dshmbak';
  const target = join(roots.backup, file);
  const replace = () => createArchive({target, password, files, metadata});
  await replace();
  const inspect = () => post({action:'inspect', file, password});
  const restore = preview => post({action:'restore', file, password, preview, selection:'plugins/'});
  const inspected = await inspect();
  assert.equal(inspected.status, 200);
  assert.equal(inspected.body.files, 2);
  assert.ok(inspected.body.choices.some(choice => choice.id === 'plugins/'));
  assert.ok(inspected.body.choices.some(choice => choice.id.startsWith('pkg-')));
  assert.equal(inspected.body.createdAt, metadata.createdAt);
  await rm(target);
  await replace(); // Same files and metadata, different authenticated cryptographic fingerprint.
  assert.equal((await restore(inspected.body.preview)).status, 409);
  assert.deepEqual(await readdir(roots.restore), []);
  const latest = await inspect();
  const restored = await restore(latest.body.preview);
  assert.equal(restored.status, 201);
  assert.equal(restored.body.files, 1);
  assert.equal(await readFile(join(restored.body.target, 'plugins/demo/b.mjs'), 'utf8'), 'plugin bytes, never executed');
  await assert.rejects(lstat(join(restored.body.target, 'home')), {code:'ENOENT'});
  assert.equal((await restore(latest.body.preview)).status, 409);
});

const migrationSummary = {
  sessions:1, attachments:0, workspaces:0, plugins:0, requiresOriginalPaths:false, warnings:[],
};

async function migrationArchive(root, roots) {
  const file = 'migration-fixture.dshmbak';
  const source = join(roots.backup, file);
  const archivePath = 'home/sessions/fixture.jsonl';
  const input = join(root, 'migration-payload');
  const files = [{source:input, path:archivePath}];
  const metadata = buildMetadata({files, report, packages:[]});
  await mkdir(roots.backup, {recursive:true});
  await writeFile(input, 'synthetic session');
  const build = () => createArchive({target:source, password, files, metadata});
  const {archiveId} = await build();
  const replace = async () => { await rm(source); return build(); };
  return {archiveId, archivePath, file, source, metadata, replace};
}

test('clean import requires an owner-session plan and explicit confirmation; Host chooses a fresh isolated target', async t => {
  const inspected = [], imported = [];
  const {root, roots, handler} = await fixture(t, {migration:{
    inspectMigration(inputs) { inspected.push(inputs); return migrationSummary; },
    async importMigration(inputs) {
      imported.push(inputs);
      await assert.rejects(lstat(inputs.target), {code:'ENOENT'});
      const checked = await inspectArchive(inputs);
      assert.equal(checked.archiveId, inputs.expectedArchiveId);
      await mkdir(join(inputs.target, 'dsh-home'), {recursive:true});
      await writeFile(join(inputs.target, 'dsh-home', 'fixture'), 'imported');
      return {files:1, summary:migrationSummary};
    },
  }});
  const {archiveId, archivePath, file, source, metadata} = await migrationArchive(root, roots);
  const sentinel = join(roots.home, 'live');
  await writeFile(sentinel, 'must not change');
  const migrationRoot = join(roots.home, 'backup', 'migration-targets');
  const {csrf} = (await request(handler)).body;
  const post = body => request(handler, {body, csrf});
  const inspect = () => post({action:'inspect', file, password});
  assert.equal((await post({action:'prepare-import', file, preview:'f'.repeat(48)})).status, 409);
  const {preview} = (await inspect()).body;
  const prepare = {action:'prepare-import', file, preview};
  const headers = {cookie:`${authCookie}=another-session`};
  const otherCsrf = (await request(handler, {headers})).body.csrf;
  assert.equal((await request(handler, {body:prepare, csrf:otherCsrf, headers})).status, 409);
  assert.equal((await request(handler, {body:prepare, csrf, peer:{principal:{kind:'viewer'}}})).status, 403);
  assert.equal((await post({...prepare, password})).status, 400);
  const first = await post(prepare);
  const planned = await post(prepare);
  assert.equal(planned.status, 200);
  const {importPlan} = planned.body;
  assert.match(importPlan, /^[a-f0-9]{48}$/u);
  assert.notEqual(first.body.importPlan, importPlan);
  assert.deepEqual(planned.body, {ok:true, importPlan, summary:migrationSummary});
  assert.deepEqual(inspected, Array(2).fill({archivePaths:[archivePath], metadata}));
  await assert.rejects(lstat(migrationRoot), {code:'ENOENT'});
  const apply = {action:'import', file, preview, importPlan, password, confirm:true};
  assert.equal((await post({...apply, target:roots.home})).status, 400);
  assert.equal((await post({...apply, confirm:false})).status, 400);
  assert.equal((await post({...apply, importPlan:first.body.importPlan})).status, 409);
  const another = (await inspect()).body.preview;
  assert.equal((await post({...apply, preview:another})).status, 409);
  assert.equal(imported.length, 0);
  const result = await post(apply);
  assert.equal(result.status, 201);
  const {target} = result.body;
  assert.equal(dirname(target), migrationRoot);
  assert.match(basename(target), /^migration-/u);
  assert.deepEqual(result.body, {ok:true, target, files:1, summary:migrationSummary});
  assert.deepEqual(imported, [{source, password, target, expectedArchiveId:archiveId, archivePaths:[archivePath],
    metadata, signal:imported[0].signal}]);
  assert.equal(await readFile(join(target, 'dsh-home', 'fixture'), 'utf8'), 'imported');
  assert.equal(await readFile(sentinel, 'utf8'), 'must not change');
  assert.equal((await post(apply)).status, 409);
});

test('clean import rejects changed archives, never follows a linked target parent and forwards cancellation', async t => {
  let started, mode = 'verify', called = 0, replace;
  const running = new Promise(resolve => { started = resolve; });
  const {root, roots, handler} = await fixture(t, {migration:{
    inspectMigration() { return migrationSummary; },
    async importMigration(inputs) {
      called++;
      if (mode === 'verify') {
        // Simulate a replacement just after the API's stat-based preflight.
        await replace();
        const checked = await inspectArchive(inputs);
        if (checked.archiveId !== inputs.expectedArchiveId) {
          throw Object.assign(new Error('internal detail'), {code:'ERR_DSHM_ARCHIVE_ID'});
        }
        assert.fail('a replacement must have a different archive ID');
      }
      await new Promise((resolve, reject) => {
        inputs.signal.addEventListener('abort', () => reject(inputs.signal.reason), {once:true});
        started(inputs.signal);
      });
    },
  }});
  const archive = await migrationArchive(root, roots);
  replace = archive.replace;
  const {file} = archive;
  const migrationRoot = join(roots.home, 'backup', 'migration-targets');
  const controller = new AbortController();
  const peer = {principal:{kind:'owner'}, signal:controller.signal};
  const {csrf} = (await request(handler, {peer})).body;
  const post = body => request(handler, {body, csrf, peer});
  const inspect = async () => (await post({action:'inspect', file, password})).body.preview;
  const prepare = preview => post({action:'prepare-import', file, preview});
  const apply = async () => {
    const preview = await inspect();
    const {importPlan} = (await prepare(preview)).body;
    return {action:'import', file, preview, importPlan, password, confirm:true};
  };
  const old = await inspect();
  await replace();
  assert.equal((await prepare(old)).status, 409);

  const external = join(root, 'external');
  await mkdir(external);
  await symlink(external, migrationRoot);
  assert.equal((await post(await apply())).status, 400);
  assert.equal(called, 0);
  assert.deepEqual(await readdir(external), []);
  await rm(migrationRoot);

  const raced = await apply();
  const rejection = await post(raced);
  assert.equal(rejection.status, 409);
  assert.ok(!JSON.stringify(rejection.body).includes('internal detail'));
  assert.equal(called, 1);
  assert.deepEqual(await readdir(migrationRoot), []);
  assert.equal((await post(raced)).status, 409);

  mode = 'cancel';
  const abortable = await apply();
  const pending = post(abortable);
  const signal = await running;
  assert.equal(signal.aborted, false);
  controller.abort();
  assert.equal((await pending).status, 400);
  assert.equal(signal.aborted, true);
  assert.equal(called, 2);
  assert.deepEqual(await readdir(migrationRoot), []);
});
