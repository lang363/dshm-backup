import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectPlugins } from '../src/plugins.mjs';

test('plugin-directory login files are backed up while dependencies and private keys are skipped', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(),'dshm-plugin-')));
  t.after(() => rm(root,{recursive:true,force:true}));
  const home = join(root,'home');
  const pkg = join(root,'plugin');
  await mkdir(home); await mkdir(join(pkg,'node_modules','dep'),{recursive:true});
  await writeFile(join(pkg,'package.json'),JSON.stringify({name:'demo-plugin',version:'1.2.3'}));
  await writeFile(join(pkg,'index.mjs'),'export default 1\n');
  await writeFile(join(pkg,'token.json'),'{"access_token":"secret"}');
  await writeFile(join(pkg,'.env'),'API_KEY=x');
  await writeFile(join(pkg,'id_rsa.pem'),'PRIVATE');
  await writeFile(join(pkg,'app.log'),'noise');
  await writeFile(join(pkg,'node_modules','dep','index.js'),'module')

  const {files, packages, report} = await collectPlugins({home, pluginRoots:[pkg]});
  const paths = files.map(file => file.path).sort();
  assert.deepEqual(packages.map(p => `${p.name}@${p.version}`), ['demo-plugin@1.2.3']);
  assert.ok(paths.some(p => p.endsWith('/package.json')));
  assert.ok(paths.some(p => p.endsWith('/index.mjs')));
  assert.ok(paths.some(p => p.endsWith('/token.json')), 'login token should be backed up');
  assert.ok(paths.some(p => p.endsWith('/.env')), 'env file should be backed up');
  assert.ok(!paths.some(p => p.includes('node_modules')), 'dependencies are not archived');
  assert.ok(!paths.some(p => p.endsWith('id_rsa.pem')), 'private keys are not archived');
  assert.ok(!paths.some(p => p.endsWith('app.log')), 'logs are not archived');
  const credentials = files.filter(file => file.category === 'credentials').map(f => f.path.split('/').pop()).sort();
  assert.deepEqual(credentials, ['.env','token.json']);
  assert.ok(report.some(row => row.reason && row.reason.includes('登录/凭据')));
});
