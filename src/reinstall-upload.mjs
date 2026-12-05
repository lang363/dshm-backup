import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export const uploadLimit = 8 * 1024 ** 3;
const magic = Buffer.from('DSHMBK\x01\x00','ascii');
const refuse = (code,message) => Object.assign(new Error(message),{code:`ERR_DSHM_UPLOAD_${code}`});
const format = () => refuse('FORMAT','请选择完整的 .dshmbak 文件（最多 8 GiB）。');
const unsafe = () => refuse('UNSAFE','备份接收目录发生变化，文件未导入。');
const stat = path => lstat(path,{bigint:true});
const identity = (a,b) => a?.dev === b?.dev && a?.ino === b?.ino;
const writerFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

export function uploadSize(req) {
  const length = req.headers['content-length'];
  if (req.headers['content-type'] !== 'application/octet-stream' ||
      req.headers['content-encoding'] !== undefined || typeof length !== 'string' || !/^\d{1,11}$/u.test(length) ||
      Number(length) < 32 || Number(length) > uploadLimit) throw format();
  return Number(length);
}

async function ownedUnlink(path,expected) {
  const latest = await stat(path).catch(error => {if (error.code !== 'ENOENT') throw error;});
  if (latest && latest.isFile() && identity(latest,expected)) await unlink(path);
}

/** Called only after owner/CSRF/origin checks and under the settings operation lock. */
export async function receiveArchive({req,directory,signal}) {
  const size = uploadSize(req);
  signal?.throwIfAborted();
  const parent = await stat(directory);
  const verifyParent = async () => {
    const now = await stat(directory);
    if (!now.isDirectory() || !identity(now,parent) || await realpath(directory) !== directory) throw unsafe();
  };
  await verifyParent();
  const id = randomBytes(16).toString('hex');
  const name = `Imported-${id}.dshmbak`;
  const target = join(directory,name);
  const temporary = join(directory,`.dshm-receive-${id}.tmp`);
  const handle = await open(temporary,writerFlags,0o600);
  let stage, reserved, published = false;
  try {
    try {
      stage = await handle.stat({bigint:true});
      let received = 0;
      const prefix = Buffer.alloc(magic.length);
      for await (const part of (req.iterator?.({destroyOnReturn:false}) ?? req)) {
        signal?.throwIfAborted();
        const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
        if (received+bytes.length > size) throw format();
        if (received < magic.length) {
          const read = bytes.copy(prefix,received,0,magic.length-received);
          if (!prefix.subarray(received,received+read).equals(magic.subarray(received,received+read))) throw format();
        }
        for (let offset=0; offset<bytes.length;) {
          signal?.throwIfAborted();
          const {bytesWritten} = await handle.write(bytes,offset,bytes.length-offset,null);
          if (!bytesWritten) throw unsafe();
          offset += bytesWritten;
        }
        received += bytes.length;
      }
      if (received !== size) throw format();
      await handle.sync();
    } finally { await handle.close(); }
    await verifyParent();
    const reservation = await open(target,writerFlags,0o600);
    try { reserved = await reservation.stat({bigint:true}); }
    finally { await reservation.close(); }
    await verifyParent();
    const [input,output] = await Promise.all([stat(temporary),stat(target)]);
    if (!identity(stage,input) || !input.isFile() || input.size !== BigInt(size) || input.nlink !== 1n ||
        !identity(reserved,output) || !output.isFile() || output.size !== 0n || output.nlink !== 1n) throw unsafe();
    signal?.throwIfAborted();
    await rename(temporary,target);
    published = true;
    return {name,bytes:size};
  } finally {
    if (!published) {
      await verifyParent();
      if (reserved) await ownedUnlink(target,reserved);
      if (stage) await ownedUnlink(temporary,stage);
    }
  }
}
