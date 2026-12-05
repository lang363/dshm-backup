import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectDshHomeRemainder } from '../src/home-sweep.mjs';

test('full-home sweep keeps first-party data and login data, skips private keys, caches and the strict trees',async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(),'dshm-home-')));
  t.after(() => rm(home,{recursive:true,force:true}));
  const write = async (rel, bytes = 'x') => {
    await mkdir(join(home, rel, '..'),{recursive:true});
    await writeFile(join(home, rel), bytes);
  };
  await write('config/settings.json','{"a":1}');
  await write('storages/schedule.json','{"tasks":[]}');
  await write('skills/demo/SKILL.md','# s');
  await write('.env','SECRET=1');
  await write('credentials.json','{"token":"x"}');
  await write('id_rsa','PRIVATE');
  await write('cache/blob.bin');
  await write('logs/app.log');
  await write('run.lock');
  await write('sessions/proj/id/session.v4.jsonl','x');
  await write('attachments/v1/files/aa/bb/cc/f.txt','x');

  const {files, report} = await collectDshHomeRemainder({home});
  assert.deepEqual(files.map(file => file.path).sort(),[
    'home/.env','home/config/settings.json','home/credentials.json','home/skills/demo/SKILL.md','home/storages/schedule.json',
  ]);
  assert.deepEqual(files.filter(file => file.category === 'credentials').map(file => file.path).sort(),
    ['home/.env','home/credentials.json']);
  const row = report.find(entry => entry.category === 'dshHome');
  assert.equal(row.status,'included');
  assert.equal(row.count,5);
  for (const file of files) assert.ok(file.source.startsWith(home));
});
