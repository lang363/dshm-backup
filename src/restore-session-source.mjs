import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import * as zlib from 'node:zlib';

const maxHeaderBytes = 64 * 1024;
const maxLogBytes = 64 * 1024 * 1024;
const maxRowBytes = 8 * 1024 * 1024;
const maxRows = 150_000;
const project = /^(?:_no-cwd|--[A-Za-z0-9._~-]{1,251}--)$/u;
const sessionId = /^(?:[A-Za-z0-9._-]|~[0-9A-F]{4})+$/u;
const generation = /^session(?:\.v([1-9]\d{0,9}))?\.jsonl(\.zstd)?$/u;
const format = () => Object.assign(new Error('会话记录无法完整、安全地读取。'), {code:'ERR_DSHM_REINSTALL_SESSION_FORMAT'});

function escapeUnits(str) {
  let text = '';
  for (let i = 0; i < str.length; i++) text += '~' + str.charCodeAt(i).toString(16).toUpperCase().padStart(4,'0');
  return text;
}

function encodeId(id) {
  if (typeof id !== 'string' || !id) throw format();
  return id === '.' || id === '..' ? escapeUnits(id) : id.replace(/[^A-Za-z0-9._-]/gu,escapeUnits);
}

function projectKey(cwd) {
  if (cwd === undefined) return '_no-cwd';
  if (typeof cwd !== 'string' || !cwd) throw format();
  const slug = cwd.replace(/[/\\:]+/gu,'-').replace(/[^A-Za-z0-9._-]/gu,escapeUnits).replace(/^-+/u,'') || 'root';
  return `--${slug.slice(0,251)}--`;
}

export function storedSessionPath(path) {
  const [home,sessions,scope,id,file,extra] = path.split('/');
  if (home !== 'home' || sessions !== 'sessions' || !file || extra !== undefined || !project.test(scope) || !sessionId.test(id)) return null;
  const match = generation.exec(file);
  if (!match) return null;
  return {scope, id, version:Number(match[1] ?? 0), compressed:!!match[2], path};
}

/** Return each physical Zstandard frame; concatenation is not a single frame in Node 22. */
function* frames(bytes, signal) {
  let offset = 0;
  while (offset < bytes.length) {
    signal?.throwIfAborted();
    const start = offset;
    if (offset + 6 > bytes.length || bytes.readUInt32LE(offset) !== 0xfd2fb528) throw format();
    const flags = bytes[offset + 4];
    if (flags & 0x18) throw format();
    const single = !!(flags & 0x20);
    offset += 5 + (single ? 0 : 1) + [0,1,2,4][flags & 3] + [single ? 1 : 0,2,4,8][flags >>> 6];
    for (;;) {
      if (offset + 3 > bytes.length) throw format();
      const block = bytes.readUIntLE(offset,3);
      const type = (block >>> 1) & 3;
      const size = block >>> 3;
      if (type === 3 || size > 128 * 1024) throw format();
      offset += 3 + (type === 1 ? 1 : size);
      if (offset > bytes.length) throw format();
      if (block & 1) break;
    }
    if (flags & 4) offset += 4;
    if (offset > bytes.length) throw format();
    yield bytes.subarray(start,offset);
  }
}

function defaultDecompress(bytes, maxOutputLength) {
  if (typeof zlib.zstdDecompressSync !== 'function') throw format();
  const key = zlib.constants.ZSTD_d_windowLogMax;
  return zlib.zstdDecompressSync(bytes,{maxOutputLength,...(key === undefined ? {} : {params:{[key]:26}})});
}

async function readBounded(path, signal) {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size === 0 || before.size > maxLogBytes) throw format();
    const buffer = Buffer.alloc(before.size);
    for (let offset = 0; offset < buffer.length;) {
      signal?.throwIfAborted();
      const {bytesRead} = await handle.read(buffer,offset,Math.min(1024 * 1024,buffer.length-offset),offset);
      if (!bytesRead) throw format();
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw format();
    return buffer;
  } finally { await handle.close(); }
}

/** Decode the complete current-format artifact using the same catalog as DSH. */
export async function readStoredSession({directory, record, catalog, signal, decompress = defaultDecompress}) {
  if (catalog?.currentVersion !== 4 || !record || record.version !== 4) throw format();
  const declared = storedSessionPath(record.path);
  if (!declared || declared.scope !== record.scope || declared.id !== record.id || declared.version !== record.version ||
      declared.compressed !== record.compressed) throw format();
  const bytes = await readBounded(join(directory,...record.path.split('/')),signal);
  const data = record.compressed ? frames(bytes,signal) : [bytes];
  const utf8 = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
  let decoder, rows = 0, decodedBytes = 0, sourceSeqs = 0;
  try {
    for (const block of data) {
      signal?.throwIfAborted();
      const remaining = maxLogBytes - decodedBytes;
      if (remaining <= 0) throw format();
      const plain = record.compressed ? decompress(block,Math.min(remaining,decoder ? maxLogBytes : maxHeaderBytes)) : block;
      decodedBytes += plain.length;
      if (!plain.length || decodedBytes > maxLogBytes || plain[plain.length - 1] !== 10) throw format();
      for (let start = 0; start < plain.length;) {
        signal?.throwIfAborted();
        const end = plain.indexOf(10,start);
        const limit = decoder ? maxRowBytes : maxHeaderBytes;
        if (++rows > maxRows || end < 0 || end - start > limit) throw format();
        const row = JSON.parse(utf8.decode(plain.subarray(start,end)));
        if (!decoder) {
          if (row?.type !== 'session' || row.version !== 4 || encodeId(row.id) !== record.id ||
              projectKey(row.cwd) !== record.scope || (record.compressed && end !== plain.length - 1)) throw format();
          decoder = catalog.createRestore(row,{recovery:'strict',validation:'current'});
        } else {
          if (row?.seq !== rows - 2) throw format();
          if (row.sourceEventSeqs !== undefined) {
            if (!Array.isArray(row.sourceEventSeqs)) throw format();
            for (const entry of row.sourceEventSeqs) {
              if (Array.isArray(entry)) {
                if (entry.length !== 2 || !entry.every(n => Number.isSafeInteger(n) && n >= 0 && n < row.seq) || entry[0] > entry[1]) throw format();
                sourceSeqs += entry[1] - entry[0] + 1;
              } else sourceSeqs++;
              if (sourceSeqs > 1_000_000) throw format();
            }
          }
          decoder.decodeRow(row);
        }
        start = end+1;
      }
    }
    if (!decoder) throw format();
    return decoder.finish();
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.code === 'ERR_DSHM_REINSTALL_SESSION_FORMAT') throw error;
    throw format();
  }
}
