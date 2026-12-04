import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { collectBackup } from '../src/backup.mjs';
import { defaultPreferences } from '../src/preferences.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dshm-backup-scope-')));
  t.after(() => rm(root, {recursive:true, force:true}));
  const home = join(root,'home'), workspace = join(root,'project'), plugin = join(root,'plugin');
  async function put(file, content) { await mkdir(dirname(file), {recursive:true}); await writeFile(file, content); }
  await put(join(home, 'sessions/_no-cwd/fixture/session.jsonl'), 'fixture session');
  const digest = 'a'.repeat(64);
  await put(join(home, 'attachments/v1/objects/aa', digest), 'fixture bytes');
  await put(join(home, 'storages/schedule.json'), '{}');
  await put(join(home, 'storages/workspace.json'), '{}');
  await put(join(home, '.credentials.yaml'), 'synthetic credentials');
  await put(join(plugin, 'package.json'), '{"name":"fixture-plugin","version":"1.0.0"}');
  await put(join(plugin, 'plugin.mjs'), 'throw new Error("must not load");');
  await put(join(plugin, '.npmrc'), 'synthetic credentials');
  await put(join(workspace, 'unfinished.txt'), 'uncommitted');
  await put(join(workspace, '.env'), 'synthetic credentials');
  const reviewed = join(root, 'reviewed-settings.json');
  await put(reviewed, '{"color":"blue"}');
  return {home, workspaceRoots:[workspace], pluginRoots:[plugin], reviewedFiles:[reviewed]};
}

test('each enabled preference selects the corresponding actual archive files', async t => {
  const data = await fixture(t);
  const all = await collectBackup(data);
  assert.equal(all.files.length, 8);
  assert.equal(all.packages.length, 1);
  assert.ok(!all.files.some(file => /(?:\.env|\.credentials\.yaml|\.npmrc)$/.test(file.path)));
  const prefixes = {
    sessions:'home/sessions/', attachments:'home/attachments/', schedule:'home/storages/schedule.json',
    workspace:'home/storages/workspace.json', plugins:'plugins/', workspaceFiles:'workspaces/', reviewedFiles:'reviewed/',
  };
  for (const [key, prefix] of Object.entries(prefixes)) {
    const selected = await collectBackup({...data, preferences:{...defaultPreferences, [key]:false}});
    assert.deepEqual(selected.files, all.files.filter(file => !file.path.startsWith(prefix)));
    assert.ok(selected.report.some(row => row.category === key && row.status === 'excluded'));
  }
});

test('disabling plugins bypasses the runtime package inventory', async t => {
  const data = await fixture(t);
  const ctx = { get() { assert.fail('disabled plugin discovery must not inspect runtime'); } };
  const result = await collectBackup({...data, ctx, preferences:{plugins:false}});
  assert.deepEqual(result.packages, []);
});
