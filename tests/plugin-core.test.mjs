import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectPlugins } from '../src/plugins.mjs';

test('DSHM 内置插件被排除，只备份用户插件', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dshm-plugin-core-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 核心安装目录：自带的 core-plugin 位于其 node_modules 之下，且列在核心 package.json 依赖里
  const coreNodeModules = join(root, 'node_modules');
  const corePlugin = join(coreNodeModules, 'core-plugin');
  await mkdir(corePlugin, { recursive: true });
  await writeFile(join(corePlugin, 'package.json'), JSON.stringify({ name: 'core-plugin', version: '2.0.0' }));
  await writeFile(join(corePlugin, 'index.mjs'), 'export const core = 1\n');
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'dsh-core', version: '0.1.0', dependencies: { 'core-plugin': '^2.0.0' } }));

  // 用户自行安装/改过的插件
  const userPlugin = join(root, 'user-plugin');
  await mkdir(userPlugin, { recursive: true });
  await writeFile(join(userPlugin, 'package.json'), JSON.stringify({ name: 'user-plugin', version: '1.0.0' }));
  await writeFile(join(userPlugin, 'index.mjs'), 'export const user = 1\n');

  const home = join(root, 'home');
  await mkdir(home);

  const { files, packages, report } = await collectPlugins({
    home,
    pluginRoots: [corePlugin, userPlugin],
    coreRoots: [coreNodeModules],
  });

  const paths = files.map(file => file.path).sort();
  assert.deepEqual(packages.map(pkg => `${pkg.name}@${pkg.version}`), ['user-plugin@1.0.0']);
  assert.ok(paths.some(p => p.includes('user-plugin') && p.endsWith('package.json')), '用户包清单应被收录');
  assert.ok(paths.some(p => p.includes('user-plugin') && p.endsWith('index.mjs')), '用户包文件应被收录');
  assert.ok(!paths.some(p => p.includes('core-plugin')), '核心内置插件不得写入备份');
  assert.ok(report.some(row => row.category === 'plugins' && row.status === 'excluded'
    && row.reason === '已跳过 1 个 DSHM 内置插件，只备份用户插件'
    && row.count === 1), 'report 应包含内置插件跳过说明');
});

test('coreRoots 缺省时行为与以前一致', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dshm-plugin-core-legacy-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const plugin = join(root, 'core-plugin');
  await mkdir(plugin, { recursive: true });
  await writeFile(join(plugin, 'package.json'), JSON.stringify({ name: 'core-plugin', version: '2.0.0' }));
  await writeFile(join(plugin, 'index.mjs'), 'export const core = 1\n');

  const home = join(root, 'home');
  await mkdir(home);

  const { packages } = await collectPlugins({ home, pluginRoots: [plugin] });
  assert.deepEqual(packages.map(pkg => `${pkg.name}@${pkg.version}`), ['core-plugin@2.0.0']);
});
