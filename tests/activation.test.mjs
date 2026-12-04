import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply, inject } from '../src/host.mjs';

test('Cordis activates the plugin with only webServer available', () => {
  const dependencies = Array.isArray(inject) ? inject : Object.keys(inject);
  const webServer = {
    getOrigin: () => 'http://127.0.0.1:3120',
    register(spec) { registered = spec; return () => { registered = undefined; }; },
  };
  const services = new Map([['webServer', webServer]]);
  const missing = dependencies.filter(name => !services.has(name));
  assert.deepEqual(missing, [], 'Cordis would keep the plugin pending');
  assert.deepEqual(dependencies, ['webServer']);

  let registered;
  let dispose;
  apply({ webServer, get: name => services.get(name), effect: run => { dispose = run(); } });
  assert.equal(registered.path, '/dshm-backup/api');
  assert.equal(registered.kind, 'exact');
  assert.equal(registered.auth, 'required');
  dispose();
  assert.equal(registered, undefined);
});
