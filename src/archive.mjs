import {
  createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, timingSafeEqual,
} from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

// v1: magic || salt || nonce prefix || [uint32be sealed length || ciphertext || tag]…
// Each frame is AES-256-GCM(key, prefix || uint32be index), with the archive header,
// index and frame length as AAD. The encrypted type byte precedes the frame body.
// Frames: manifest (uint32be file count + JSON metadata), then for each file:
// file (uint64be size + UTF-8 path), fixed-size data chunks, SHA-256, and finally end.
// Nothing follows end. No compression, directory records, links, or file attributes.
const MAGIC = Buffer.from('DSHMBK\x01\x00', 'ascii');
const SALT_BYTES = 16;
const PREFIX_BYTES = 8;
const HEADER_BYTES = MAGIC.length + SALT_BYTES + PREFIX_BYTES;
const TAG_BYTES = 16;
const OVERHEAD = 1 + TAG_BYTES;
const CHUNK_BYTES = 256 * 1024;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_PATH_BYTES = 1024;
const MAX_FILES = 100_000;
const MAX_NODES = 200_000;
const MAX_PAYLOAD_BYTES = 1024 ** 4;
const MAX_ARCHIVE_BYTES = MAX_PAYLOAD_BYTES + 1024 ** 3;
const MAX_FRAME_INDEX = 0xffff_ffff;
const MANIFEST = 1;
const FILE = 2;
const DATA = 3;
const HASH = 4;
const END = 5;
const EMPTY = Buffer.alloc(0);
const statOptions = { bigint: true };
const noFollow = constants.O_NOFOLLOW ?? 0;
const noBlock = constants.O_NONBLOCK ?? 0;
const exclusiveWrite = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow;
const deriveKey = promisify(scrypt);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function fail(code, message, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code });
}

function invalid(message, cause) {
  return fail('ERR_DSHM_ARCHIVE_FORMAT', message, cause);
}

function changed(path, cause) {
  return fail('ERR_DSHM_ARCHIVE_CHANGED', '源文件在读取期间发生变化，已跳过或中止。', cause);
}

function checkAbort(signal) {
  signal?.throwIfAborted();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function toUtf8(str, maxBytes) {
  if (typeof str !== 'string' || Buffer.byteLength(str, 'utf8') > maxBytes) return null;
  const bytes = Buffer.from(str, 'utf8');
  return utf8.decode(bytes) === str ? bytes : null;
}

async function keyFor(password, header, signal) {
  const bytes = toUtf8(password, 1024);
  if (!bytes?.length) throw new TypeError('Password must be a non-empty UTF-8 string up to 1024 bytes');
  let key;
  try {
    checkAbort(signal);
    // Fixed v1 work factor; do not let untrusted input choose scrypt parameters.
    key = await deriveKey(bytes, header.subarray(MAGIC.length, MAGIC.length + SALT_BYTES), 32, {
      N: 2 ** 15, r: 8, p: 3, maxmem: 48 * 1024 * 1024,
    });
    checkAbort(signal);
    return key;
  } catch (error) {
    key?.fill(0);
    throw error;
  } finally {
    bytes.fill(0);
  }
}

function partsFor(path) {
  const bytes = toUtf8(path, MAX_PATH_BYTES);
  if (!bytes?.length) throw invalid('Invalid archive path length or encoding');
  const parts = path.split('/');
  if (parts.length > 32 || parts.some((part) =>
    !part || part === '.' || part === '..' || Buffer.byteLength(part, 'utf8') > 255 ||
    /[\\:<>"|?*\u0000-\u001f\u007f]/u.test(part) || /[. ]$/u.test(part) ||
    /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/iu.test(part))) {
    throw invalid('Unsafe archive path');
  }
  return parts;
}

class Paths {
  #root = new Map();
  #size = 0;

  add(path) {
    const parts = partsFor(path);
    let dir = this.#root;
    for (let i = 0; i < parts.length; i++) {
      const name = parts[i];
      const key = name.normalize('NFC').toUpperCase().normalize('NFC');
      const leaf = i === parts.length - 1;
      const existing = dir.get(key);
      if (existing && (existing.name !== name || leaf || !existing.children)) {
        throw invalid('Duplicate or conflicting archive path');
      }
      if (existing) {
        dir = existing.children;
      } else {
        if (++this.#size > MAX_NODES) throw invalid('Too many archive path components');
        const children = leaf ? null : new Map();
        dir.set(key, { name, children });
        dir = children;
      }
    }
    return parts;
  }
}

function absolute(path, name) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) {
    throw new TypeError(`${name} must be an absolute filesystem path`);
  }
  return resolve(path);
}

function sameNode(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameFile(a, b) {
  return b.isFile() && sameNode(a, b) && a.mode === b.mode && a.nlink === b.nlink &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function snapshot(source) {
  const path = absolute(source, 'source');
  const stat = await lstat(path, statOptions);
  if (!stat.isFile() || await realpath(path) !== path) {
    throw fail('ERR_DSHM_ARCHIVE_SOURCE', `Source must be a regular file reached without symlinks: ${path}`);
  }
  return { path, stat };
}

async function verify(snap, handle) {
  try {
    const now = await lstat(snap.path, statOptions);
    if (sameFile(snap.stat, now) && await realpath(snap.path) === snap.path &&
        (!handle || sameFile(snap.stat, await handle.stat(statOptions)))) return;
  } catch (error) {
    throw changed(snap.path, error);
  }
  throw changed(snap.path);
}

async function readInput(snap, use) {
  const handle = await open(snap.path, constants.O_RDONLY | noFollow | noBlock);
  try {
    await verify(snap, handle);
    const result = await use(handle);
    await verify(snap, handle);
    return result;
  } finally {
    await handle.close();
  }
}

async function readExact(handle, length, position, signal, eof) {
  const bytes = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) {
    checkAbort(signal);
    const { bytesRead } = await handle.read(bytes, offset, length - offset, position + offset);
    if (!bytesRead) throw eof();
    offset += bytesRead;
  }
  return bytes;
}

/** 容忍读取：源文件在读取期间若 stat 发生变化，最多重试 3 次（每次间隔 20 ms）。
 * 仍不一致时返回 null，由调用方把该文件计入 skipped 并继续，不抛错。 */
async function hashStable(snap, size, signal) {
  let attempt = 0;
  while (attempt < 3) {
    if (attempt > 0) await sleep(20);
    attempt++;
    try {
      return await readInput(snap, async (input) => {
        const hash = createHash('sha256');
        for (let offset = 0; offset < size;) {
          const length = Math.min(size - offset, CHUNK_BYTES);
          const chunk = await readExact(input, length, offset, signal, () => changed(snap.path));
          hash.update(chunk);
          offset += length;
        }
        return hash.digest();
      });
    } catch (error) {
      if (error?.code === 'ERR_DSHM_ARCHIVE_CHANGED') continue;
      throw error;
    }
  }
  return null;
}

/** 单次读取兜底：不比对 stat，以本次读到的字节为准（用于后台仍在改写的文件）。 */
async function readRaw(snap, size, signal) {
  const handle = await open(snap.path, constants.O_RDONLY | noFollow | noBlock);
  try {
    const out = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      checkAbort(signal);
      const { bytesRead } = await handle.read(out, offset, Math.min(CHUNK_BYTES, size - offset), offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return out.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function writeExact(handle, bytes, signal) {
  for (let offset = 0; offset < bytes.length;) {
    checkAbort(signal);
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, null);
    if (!bytesWritten) throw fail('ERR_DSHM_ARCHIVE_WRITE', 'Short archive write');
    offset += bytesWritten;
  }
}

function frameInfo(header, index, lengthBytes) {
  if (index > MAX_FRAME_INDEX) throw invalid('Archive contains too many frames');
  const nonce = Buffer.allocUnsafe(PREFIX_BYTES + 4);
  header.copy(nonce, 0, HEADER_BYTES - PREFIX_BYTES);
  nonce.writeUInt32BE(index, PREFIX_BYTES);
  return { nonce, aad: Buffer.concat([header, nonce.subarray(PREFIX_BYTES), lengthBytes]) };
}

class Writer {
  #index = 0;
  #fingerprint;

  constructor(handle, header, key, signal) {
    Object.assign(this, { handle, header, key, signal });
    this.#fingerprint = createHash('sha256').update(header);
  }

  async frame(type, body = EMPTY) {
    const len = Buffer.allocUnsafe(4);
    len.writeUInt32BE(body.length + OVERHEAD);
    const { nonce, aad } = frameInfo(this.header, this.#index++, len);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad);
    const frame = Buffer.concat([len, cipher.update(Buffer.of(type)), cipher.update(body), cipher.final(), cipher.getAuthTag()]);
    await writeExact(this.handle, frame, this.signal);
    this.#fingerprint.update(frame);
  }

  async finish() {
    await this.frame(END);
    return this.#fingerprint.digest('hex');
  }
}

class Reader {
  #index = 0;
  #position = HEADER_BYTES;
  #fingerprint;

  constructor(handle, header, key, size, signal) {
    Object.assign(this, { handle, header, key, size, signal });
    this.#fingerprint = createHash('sha256').update(header);
  }

  async frame(type, min, max = min) {
    const eof = () => invalid('Truncated archive');
    const len = await readExact(this.handle, 4, this.#position, this.signal, eof);
    this.#position += 4;
    const size = len.readUInt32BE();
    if (size < min + OVERHEAD || size > max + OVERHEAD) throw invalid('Invalid frame length');
    if (size > this.size - this.#position) throw eof();
    const sealed = await readExact(this.handle, size, this.#position, this.signal, eof);
    this.#position += size;
    const { nonce, aad } = frameInfo(this.header, this.#index++, len);
    const decipher = createDecipheriv('aes-256-gcm', this.key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
    const plain = decipher.update(sealed.subarray(0, -TAG_BYTES));
    try {
      decipher.final(); // GCM emits no buffered plaintext at final; it authenticates.
    } catch {
      throw fail('ERR_DSHM_ARCHIVE_AUTH', 'Incorrect password or damaged archive (authentication failed)');
    }
    if (plain[0] !== type) throw invalid('Unexpected archive frame');
    this.#fingerprint.update(len).update(sealed);
    return plain.subarray(1);
  }

  async finish() {
    await this.frame(END, 0);
    if (this.#position !== this.size) throw invalid('Unexpected trailing archive bytes');
    return this.#fingerprint.digest('hex');
  }
}

async function processArchive(source, password, signal, stage, select) {
  checkAbort(signal);
  const snap = await snapshot(source);
  if (snap.stat.size > BigInt(MAX_ARCHIVE_BYTES)) throw invalid('Archive exceeds the supported size limit');
  const size = Number(snap.stat.size);
  const result = await readInput(snap, async (handle) => {
    const header = await readExact(handle, HEADER_BYTES, 0, signal, () => invalid('Truncated archive header'));
    if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw invalid('Unsupported archive format or version');
    const key = await keyFor(password, header, signal);
    try {
      const reader = new Reader(handle, header, key, size, signal);
      const manifest = await reader.frame(MANIFEST, 5, 4 + MAX_METADATA_BYTES);
      const count = manifest.readUInt32BE();
      if (count > MAX_FILES) throw invalid('Too many archive files');
      let metadata;
      try {
        metadata = JSON.parse(utf8.decode(manifest.subarray(4)));
      } catch (error) {
        throw invalid('Invalid archive metadata', error);
      }
      const files = [];
      const restored = [];
      const paths = new Paths();
      let total = 0;
      for (let i = 0; i < count; i++) {
        const record = await reader.frame(FILE, 9, 8 + MAX_PATH_BYTES);
        const bytes = record.readBigUInt64BE();
        if (bytes > BigInt(MAX_PAYLOAD_BYTES - total)) throw invalid('Archive payload size exceeds the supported limit');
        const size = Number(bytes);
        total += size;
        let path;
        try {
          path = utf8.decode(record.subarray(8));
        } catch (error) {
          throw invalid('Invalid archive path encoding', error);
        }
        const parts = paths.add(path);
        const extract = stage !== undefined && (select === undefined || select.delete(path));
        let output;
        if (extract) {
          const filePath = join(stage, ...parts);
          await mkdir(dirname(filePath), { mode: 0o700, recursive: true });
          output = await open(filePath, exclusiveWrite, 0o600);
        }
        const hash = createHash('sha256');
        let digest;
        try {
          for (let pending = size; pending > 0;) {
            const chunkSize = Math.min(pending, CHUNK_BYTES);
            const chunk = await reader.frame(DATA, chunkSize);
            hash.update(chunk);
            if (output) await writeExact(output, chunk, signal);
            pending -= chunkSize;
          }
          digest = hash.digest();
          if (!timingSafeEqual(digest, await reader.frame(HASH, 32))) throw invalid('Archive file digest mismatch');
          if (output) await output.sync();
        } finally {
          await output?.close();
        }
        const entry = { path, size, sha256: digest.toString('hex') };
        files.push(entry);
        if (extract) restored.push(entry);
      }
      const archiveId = await reader.finish();
      if (select?.size) throw fail('ERR_DSHM_ARCHIVE_SELECTION', 'A selected path is not present in the archive');
      return { archiveId, metadata, files, restored };
    } finally {
      key.fill(0);
    }
  });
  checkAbort(signal);
  return { ...result, snap };
}

async function statIfPresent(path) {
  try {
    return await lstat(path, statOptions);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function targetLocation(input) {
  const path = absolute(input, 'target');
  if (!basename(path)) throw new TypeError('Target must not be a filesystem root');
  const parent = await realpath(dirname(path));
  const parentStat = await lstat(parent, statOptions);
  if (!parentStat.isDirectory()) throw fail('ENOTDIR', 'Target parent is not a directory');
  const target = join(parent, basename(path));
  if (await statIfPresent(target)) throw fail('EEXIST', `Target already exists: ${path}`);
  return { parent, parentStat, path, target };
}

async function verifyParent(location) {
  const { parent, parentStat, path } = location;
  const now = await lstat(parent, statOptions);
  if (!now.isDirectory() || !sameNode(parentStat, now) || await realpath(dirname(path)) !== parent) {
    throw fail('ERR_DSHM_ARCHIVE_TARGET', 'Target parent was replaced');
  }
}

async function ownDirectory(path) {
  await mkdir(path, { mode: 0o700 });
  return { path, stat: await lstat(path, statOptions), directory: true };
}

async function ownFile(path) {
  const handle = await open(path, exclusiveWrite, 0o600);
  try {
    return { path, stat: await handle.stat(statOptions), handle, directory: false };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function verifyOwned(item) {
  const stat = await lstat(item.path, statOptions);
  if (!sameNode(item.stat, stat) || !(item.directory ? stat.isDirectory() : stat.isFile())) {
    throw fail('ERR_DSHM_ARCHIVE_TARGET', 'Temporary or reserved target was replaced');
  }
  return stat;
}

async function cleanup(item, recursive = false) {
  if (!item) return;
  try {
    await verifyOwned(item);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!item.directory) await unlink(item.path);
  else if (recursive) await rm(item.path, { recursive: true });
  else await rmdir(item.path);
}

async function rethrowAfterCleanup(error, item, recursive) {
  try {
    await cleanup(item, recursive);
  } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], `${error.message}; temporary output cleanup also failed`);
  }
  throw error;
}

async function publishStage(location, item, signal, beforeCommit) {
  // Node does not expose renameat2(RENAME_NOREPLACE). Reserve the final name exclusively
  // first and only rename over our own checked placeholder. Concurrent users of this API
  // cannot clobber one another. As with staging below, the parent must be trusted against
  // adversarial rearrangement of filesystem entries by other local processes.
  checkAbort(signal);
  await verifyParent(location);
  let reservation;
  try {
    reservation = await (item.directory ? ownDirectory(location.target) : ownFile(location.target));
    await reservation.handle?.close();
    await beforeCommit();
    await verifyParent(location);
    await verifyOwned(item);
    const stat = await verifyOwned(reservation);
    if (!item.directory && (stat.size !== 0n || stat.nlink !== 1n)) {
      throw fail('ERR_DSHM_ARCHIVE_TARGET', 'Target reservation was modified');
    }
    checkAbort(signal);
    await rename(item.path, location.target);
  } catch (error) {
    await rethrowAfterCleanup(error, reservation, false);
  }
}

/** Write a private encrypted archive to a new absolute target path. */
export async function createArchive({ target, password, files, metadata = null, signal, onProgress }) {
  checkAbort(signal);
  if (!Array.isArray(files) || files.length > MAX_FILES) throw new TypeError('Invalid archive file list');
  const entries = Array.from(files, ({ source, path, limit }) => ({ source, path, limit }));
  if (entries.length > MAX_FILES) throw new TypeError('Invalid archive file list');
  const json = JSON.stringify(metadata);
  if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > MAX_METADATA_BYTES) {
    throw new TypeError('Metadata must be JSON serializable and fit within 1 MiB');
  }
  const location = await targetLocation(target);
  const paths = new Paths();
  const inputs = [];
  let total = 0;
  for (const { source, path, limit } of entries) {
    checkAbort(signal);
    paths.add(path);
    const snap = await snapshot(source);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0 || BigInt(limit) > snap.stat.size)) {
      throw new TypeError('File limit must be a non-negative integer no larger than the source');
    }
    const bytes = limit === undefined ? snap.stat.size : BigInt(limit);
    if (bytes > BigInt(MAX_PAYLOAD_BYTES - total)) throw invalid('Archive payload size exceeds the supported limit');
    const size = Number(bytes);
    total += size;
    inputs.push({ snap, path, size });
  }
  const header = Buffer.concat([MAGIC, randomBytes(SALT_BYTES + PREFIX_BYTES)]);
  const key = await keyFor(password, header, signal);
  const results = [];
  const skipped = [];
  let stage;
  let archiveId;
  let doneBytes = 0;
  const totalBytes = total;
  try {
    await verifyParent(location);
    stage = await ownFile(join(location.parent, `.dshm-backup-${randomBytes(16).toString('hex')}.tmp`));
    try {
      await writeExact(stage.handle, header, signal);
      const writer = new Writer(stage.handle, header, key, signal);
      const metadataRecord = Buffer.allocUnsafe(4 + Buffer.byteLength(json));
      metadataRecord.writeUInt32BE(inputs.length);
      metadataRecord.write(json, 4, 'utf8');
      await writer.frame(MANIFEST, metadataRecord);
      for (const { snap, path, size } of inputs) {
        checkAbort(signal);
        let digest = await hashStable(snap, size, signal);
        let payload;
        if (!digest) {
          // 源文件在后台持续改写：以单次读取的字节为准，绝不跳过，
          // 否则清单声明的文件数与实际数据帧不一致，恢复时会判定归档损坏。
          if (size > 32 * 1024 * 1024) throw changed(snap.path);
          payload = await readRaw(snap, size, signal);
          digest = createHash('sha256').update(payload).digest();
        }
        const recorded = payload ? payload.length : size;
        const pathBytes = Buffer.from(path, 'utf8');
        const fileRecord = Buffer.allocUnsafe(8 + pathBytes.length);
        fileRecord.writeBigUInt64BE(BigInt(recorded));
        pathBytes.copy(fileRecord, 8);
        await writer.frame(FILE, fileRecord);
        if (payload) {
          for (let offset = 0; offset < payload.length;) {
            const length = Math.min(payload.length - offset, CHUNK_BYTES);
            await writer.frame(DATA, payload.subarray(offset, offset + length));
            offset += length;
          }
        } else {
          // 文件已确认稳定，再次读取以写入数据帧（内存占用受限）。
          await readInput(snap, async (input) => {
            for (let offset = 0; offset < size;) {
              const length = Math.min(size - offset, CHUNK_BYTES);
              const bytes = await readExact(input, length, offset, signal, () => changed(snap.path));
              await writer.frame(DATA, bytes);
              offset += length;
            }
          });
        }
        await writer.frame(HASH, digest);
        results.push({ path, size: recorded, sha256: digest.toString('hex') });
        doneBytes += recorded;
        if (typeof onProgress === 'function') {
          try { onProgress(doneBytes, totalBytes) } catch { /* 进度回调不得中断备份 */ }
        }
      }
      archiveId = await writer.finish();
      await stage.handle.sync();
    } finally {
      await stage.handle.close();
    }
    // 发布前的最终核对只作为一致性证据：归档里的数据帧已经来自读到时稳定的副本，
    // 后台随后改写文件不应让整次备份作废，因此这里容忍“仍在变化”的文件。
    await publishStage(location, stage, signal, async () => {
      for (const { snap } of inputs) {
        checkAbort(signal);
        try { await verify(snap); }
        catch (error) {
          if (error?.code !== 'ERR_DSHM_ARCHIVE_CHANGED') throw error;
        }
      }
    });
    return { archiveId, metadata: JSON.parse(json), files: results, skipped };
  } catch (error) {
    await rethrowAfterCleanup(error, stage, false);
  } finally {
    key.fill(0);
  }
}

/** Authenticate the entire archive and return its encrypted metadata and file inventory. */
export async function inspectArchive({ source, password, signal }) {
  const { archiveId, metadata, files } = await processArchive(source, password, signal);
  return { archiveId, metadata, files };
}

/** Authenticate all records, even unselected files; publish only into a new directory. */
export async function restoreArchive({ source, password, target, select, signal, expectedArchiveId, prepareOutput }) {
  checkAbort(signal);
  if (expectedArchiveId !== undefined &&
      (typeof expectedArchiveId !== 'string' || !/^[a-f0-9]{64}$/u.test(expectedArchiveId))) {
    throw new TypeError('expectedArchiveId must be a lowercase SHA-256 hex digest');
  }
  if (select !== undefined) {
    if ((!Array.isArray(select) && !(select instanceof Set)) ||
        (Array.isArray(select) ? select.length : select.size) > MAX_FILES) {
      throw new TypeError('select must be an array or set of archive paths');
    }
    select = new Set(select);
    for (const path of select) partsFor(path);
  }
  const location = await targetLocation(target);
  await verifyParent(location);
  const stage = await ownDirectory(join(location.parent, `.dshm-restore-${randomBytes(16).toString('hex')}.tmp`));
  try {
    const { archiveId, metadata, files, restored, snap } = await processArchive(source, password, signal, stage.path, select);
    if (expectedArchiveId !== undefined && expectedArchiveId !== archiveId) {
      throw fail('ERR_DSHM_ARCHIVE_ID', 'Archive differs from the verified preview');
    }
    // A trusted, in-process caller may validate and reorganize the private
    // staging tree. It never runs before the whole archive has authenticated.
    await prepareOutput?.({directory:stage.path, metadata, restored, signal});
    await publishStage(location, stage, signal, () => verify(snap));
    return { archiveId, metadata, files, restored, target: location.path };
  } catch (error) {
    await rethrowAfterCleanup(error, stage, true);
  }
}
