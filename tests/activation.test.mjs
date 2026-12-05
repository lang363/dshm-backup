import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply, inject } from '../src/host.mjs';

test('Cordis activates the plugin with only webServer available', () => {
  const dependencies = Array.isArray(inject) ? inject : Object.keys(inject);
  const webServer = {
    getOrigin: () => 'http://127.0.0.1:3120',
    register() { return () => {}; },
  };
  const services = new Map([['webServer', webServer]]);
  const missing = dependencies.filter(name => !services.has(name));
  assert.deepEqual(missing, [], 'Cordis would keep the plugin pending');
  assert.deepEqual(dependencies, ['webServer']);

  const registered = [];
  const disposers = [];
  apply({ webServer: { ...webServer, register: spec => { registered.push(spec); return () => {}; } },
    get: name => services.get(name), effect: run => { disposers.push(run()); } });
  assert.deepEqual(registered.map(spec => spec.path).sort(), ['/dshm-backup/api','/dshm-backup/plugins']);
  for (const spec of registered) {
    assert.equal(spec.kind, 'exact');
    assert.equal(spec.auth, 'required');
    assert.equal(typeof spec.handler, 'function');
  }
  for (const dispose of disposers) if (typeof dispose === 'function') dispose();
});
