import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createArchive, inspectArchive, restoreArchive } from '../src/archive.mjs';

const password = 'fixture-only backup passphrase';
const pluginPath = 'plugins/fixture/plugin.mjs';
const attachmentPath = 'attachments/目录/fixture.bin';
const metadata = { label: 'fixture', nested: { flags: [true, false] } };
const plugin = Buffer.from('export const label = "backup fixture";\n', 'utf8');
const attachment = Buffer.from(Array.from({ length: 1024 }, (_, index) => index % 256));

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dshm-backup-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pluginSource = join(root, 'sample-plugin.mjs');
  const attachmentSource = join(root, 'sample-attachment.bin');
  await Promise.all([writeFile(pluginSource, plugin), writeFile(attachmentSource, attachment)]);
  const target = join(root, 'fixture.dshmbak');
  const restoreTarget = join(root, 'restored');
  const files = [
    { source: pluginSource, path: pluginPath },
    { source: attachmentSource, path: attachmentPath, limit: attachment.length },
  ];
  return { root, pluginSource, attachmentSource, target, restoreTarget, files };
}

async function assertMissing(path) {
  await assert.rejects(() => lstat(path), { code: 'ENOENT' });
}

async function assertRejectedRestore({ root, target: source, restoreTarget: target }, credentials) {
  const before = (await readdir(root)).sort();
  await assert.rejects(() => restoreArchive({ source, target, ...credentials }));
  await assertMissing(target);
  assert.deepEqual((await readdir(root)).sort(), before, 'no staging files or directories left behind');
}

test('inspects and restores a snapshot of changed plugin and binary attachment files', async (t) => {
  const { target, restoreTarget, files, pluginSource, attachmentSource } = await fixture(t);
  await createArchive({ target, password, files, metadata });

  const changedPlugin = Buffer.from('export const label = "changed after backup";\n');
  const changedAttachment = Buffer.from([0xff, 0x00, 0x80, 0x0a, 0xc3]);
  await Promise.all([
    writeFile(pluginSource, changedPlugin),
    writeFile(attachmentSource, changedAttachment),
  ]);

  const inspected = await inspectArchive({ source: target, password });
  assert.deepEqual(inspected.metadata, metadata);
  const entries = inspected.files.map(({ path, size, sha256 }) => [path, { size, sha256 }]);
  assert.equal(entries.length, 2);
  assert.deepEqual(new Map(entries), new Map([
    [pluginPath, { size: plugin.length, sha256: sha256(plugin) }],
    [attachmentPath, { size: attachment.length, sha256: sha256(attachment) }],
  ]));

  await assertMissing(restoreTarget);
  await restoreArchive({ source: target, password, target: restoreTarget });
  assert.deepEqual(await readFile(join(restoreTarget, pluginPath)), plugin);
  assert.deepEqual(await readFile(join(restoreTarget, attachmentPath)), attachment);
  assert.deepEqual(await readFile(pluginSource), changedPlugin);
  assert.deepEqual(await readFile(attachmentSource), changedAttachment);
});

test('rejects a wrong password for inspect and restore without leaving output', async (t) => {
  const state = await fixture(t);
  await createArchive({ target: state.target, password, files: state.files, metadata });
  const wrong = 'not the fixture password';
  await assert.rejects(() => inspectArchive({ source: state.target, password: wrong }));
  await assertRejectedRestore(state, { password: wrong });
});

test('rejects a truncated archive without leaving output', async (t) => {
  const state = await fixture(t);
  await createArchive({ target: state.target, password, files: state.files, metadata });
  const { size } = await lstat(state.target);
  assert.ok(size > 16, 'fixture archive is large enough to truncate');
  await truncate(state.target, size - 13);
  await assert.rejects(() => inspectArchive({ source: state.target, password }));
  await assertRejectedRestore(state, { password });
});

test('rejects a same-length modification of archive bytes without leaving output', async (t) => {
  const state = await fixture(t);
  await createArchive({ target: state.target, password, files: state.files, metadata });
  const bytes = await readFile(state.target);
  assert.ok(bytes.length > 16, 'fixture archive is large enough to modify');
  bytes[Math.floor(bytes.length / 2)] ^= 0x80;
  await writeFile(state.target, bytes);
  await assert.rejects(() => inspectArchive({ source: state.target, password }));
  await assertRejectedRestore(state, { password });
});

test('create refuses to overwrite an existing archive target', async (t) => {
  const { target, files } = await fixture(t);
  const existing = Buffer.from('existing user archive placeholder');
  await writeFile(target, existing);
  await assert.rejects(() => createArchive({ target, password, files, metadata }));
  assert.deepEqual(await readFile(target), existing);
});

test('restore refuses an existing directory and preserves its contents', async (t) => {
  const { target, files, restoreTarget, root } = await fixture(t);
  await createArchive({ target, password, files, metadata });
  await mkdir(restoreTarget);
  await assert.rejects(() => restoreArchive({ source: target, password, target: restoreTarget }));
  assert.deepEqual(await readdir(restoreTarget), []);

  const sentinel = join(restoreTarget, 'keep.txt');
  await writeFile(sentinel, 'pre-existing data');
  const before = (await readdir(root)).sort();
  await assert.rejects(() => restoreArchive({ source: target, password, target: restoreTarget }));
  assert.equal(await readFile(sentinel, 'utf8'), 'pre-existing data');
  assert.deepEqual(await readdir(restoreTarget), ['keep.txt']);
  assert.deepEqual((await readdir(root)).sort(), before);
});

test('create rejects traversing, absolute, and backslash archive paths', async (t) => {
  const { root, files, target } = await fixture(t);
  const outside = join(root, 'outside.txt');
  const before = (await readdir(root)).sort();
  for (const path of ['../outside.txt', 'plugins/../../outside.txt', outside, '..\\outside.txt']) {
    await t.test(path, async () => {
      await assert.rejects(() => createArchive({
        target, password, metadata, files: [files[0], { ...files[1], path }],
      }));
      await assertMissing(target);
      await assertMissing(outside);
      assert.deepEqual((await readdir(root)).sort(), before);
    });
  }
});

test('create refuses a symbolic-link source rather than reading the linked file', async (t) => {
  const { root, files, attachmentSource, target } = await fixture(t);
  const linkedSource = join(root, 'attachment-link');
  try {
    await symlink(attachmentSource, linkedSource);
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) {
      t.skip(`symbolic links are unavailable in this temporary directory (${error.code})`);
      return;
    }
    throw error;
  }
  const before = (await readdir(root)).sort();
  await assert.rejects(() => createArchive({
    target, password, metadata, files: [files[0], { ...files[1], source: linkedSource }],
  }));
  await assertMissing(target);
  assert.deepEqual((await readdir(root)).sort(), before);
  assert.deepEqual(await readFile(attachmentSource), attachment);
});

test('create refuses a specified prefix that exceeds the source without leaving output', async (t) => {
  const { root, files, target } = await fixture(t);
  const before = (await readdir(root)).sort();
  await assert.rejects(() => createArchive({
    target, password, metadata, files: [files[0], { ...files[1], limit: attachment.length + 1 }],
  }));
  await assertMissing(target);
  assert.deepEqual((await readdir(root)).sort(), before);
});

test('honors user abort signals for create, inspect, and restore', async (t) => {
  const { root, target, files, restoreTarget } = await fixture(t);
  const signal = AbortSignal.abort();
  const isAbort = (error) => error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
  const before = (await readdir(root)).sort();
  await assert.rejects(() => createArchive({ target, password, files, metadata, signal }), isAbort);
  await assertMissing(target);
  assert.deepEqual((await readdir(root)).sort(), before);

  await createArchive({ target, password, files, metadata });
  await assert.rejects(() => inspectArchive({ source: target, password, signal }), isAbort);
  await assert.rejects(() => restoreArchive({
    source: target, password, target: restoreTarget, signal,
  }), isAbort);

  const controller = new AbortController();
  const beforeRestore = (await readdir(root)).sort();
  const pending = restoreArchive({ source: target, password, target: restoreTarget, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, isAbort);
  await assertMissing(restoreTarget);
  assert.deepEqual((await readdir(root)).sort(), beforeRestore);
});
