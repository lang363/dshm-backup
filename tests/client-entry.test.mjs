import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

test('published client bundle registers its own section in DSH settings', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.dsh.client.platform, 'web');
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-slots'));
  const entry = new URL(manifest.exports['./client'].default, new URL('../', import.meta.url));
  const code = await readFile(entry, 'utf8');
  let row;
  let moduleId;
  const slots = {
    inject(name, activate) { assert.equal(name, 'settings.section'); return activate(); },
    register(spec, component) { if (spec.name === 'settings.section') row = {spec, component}; return () => {}; },
  };
  const ctx = { slots, effect: run => run(), get: () => undefined };
  const fakeReact = new Proxy({}, { get: () => () => {} });
  const window = {__ModuleLoader__: {load({id, factory}) {
    moduleId = id;
    const plugin = factory(name => name === 'react' ? fakeReact : {});
    assert.ok(plugin.inject.includes('slots'));
    plugin.apply(ctx);
  }}};
  const document = {querySelector: () => null, getElementById: () => null,
    createElement: () => ({dataset:{}, setAttribute() {}, remove() {}}), head:{append() {}, appendChild() {}}};
  runInNewContext(code, {window, document, console, React:fakeReact}, {timeout:1000});
  assert.equal(moduleId, manifest.name);
  assert.ok(row, 'settings.section is registered');
  assert.equal(typeof row.component, 'function');
  assert.match(String(typeof row.spec.label === 'function' ? row.spec.label() : row.spec.label), /备份.*恢复|Backup.*Restore/i);
});
