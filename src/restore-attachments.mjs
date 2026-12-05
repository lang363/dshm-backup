import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

const rootPath = 'home/attachments/v1';
const missing = error => error?.code === 'ATTACHMENT_NOT_FOUND';
const sha = /^[a-f0-9]{64}$/u;
const maxFileBytes = 512 * 1024 ** 2;
const maxImageBytes = 16 * 1024 ** 2;
const imageTypes = new Set(['image/png','image/jpeg','image/webp','image/gif']);
const asId = hash => `sha256:${hash}`;
const hashBytes = () => createHash('sha256');

function identify(path) {
  const [home,attachments,v1,kind,shard,hash,name,extra] = path.split('/');
  if (`${home}/${attachments}/${v1}` !== rootPath || !sha.test(hash) || shard !== hash.slice(0,2) || extra) return null;
  if (kind === 'files' && name) return {kind,hash,name,path};
  if (kind === 'objects' && !name) return {kind,hash,path};
  return null;
}

async function* checkedFile(path, size, expected, signal) {
  const hash = hashBytes();
  let length = 0;
  for await (const bytes of createReadStream(path,{signal,highWaterMark:256*1024})) {
    length += bytes.length;
    if (length > size) throw new Error('Attachment exceeded declared size');
    hash.update(bytes);
    yield bytes;
  }
  if (length !== size || hash.digest('hex') !== expected) throw new Error('Attachment identity mismatch');
}

async function verifyStream(bytes, size, expected, signal) {
  const hash = hashBytes();
  let length = 0;
  for await (const part of bytes) {
    signal?.throwIfAborted();
    length += part.length;
    if (length > size) throw new Error('Unexpected attachment size');
    hash.update(part);
  }
  if (length !== size || hash.digest('hex') !== expected) throw new Error('Unexpected attachment digest');
}

export function createAttachmentRecovery(local) {
  return ({paths,directory,services,signal}) => {
    const store = services.attachments;
    const localRoot = local?.LocalAttachmentStore && store instanceof local.LocalAttachmentStore ? store.root : null;
    const byPath = new Map(), objects = new Map(), done = new Set();
    let count = 0, failed = 0;
    for (const path of paths) {
      const entry = identify(path);
      if (entry?.kind === 'objects') objects.set(entry.hash,entry);
      if (entry?.kind === 'files') byPath.set(path,entry);
    }

    async function files() {
      for (const entry of byPath.values()) {
        signal?.throwIfAborted();
        try {
          const path = join(directory,entry.path);
          const info = await lstat(path);
          if (!info.isFile() || info.size > maxFileBytes) throw new Error('Unsupported attachment size');
          const ref = {attachmentId:asId(entry.hash), name:entry.name,bytes:info.size};
          // Validate the staged source even when an equivalent object already exists.
          await verifyStream(checkedFile(path,info.size,entry.hash,signal),info.size,entry.hash,signal);
          try { await verifyStream(store.readFileStream(ref,signal),info.size,entry.hash,signal); continue; }
          catch (error) { if (!missing(error)) throw error; }
          const saved = await store.saveFileStream({name:ref.name,data:checkedFile(path,ref.bytes,entry.hash,signal),signal});
          if (saved.attachmentId !== ref.attachmentId || saved.bytes !== ref.bytes || saved.name !== ref.name) throw new Error('File alias changed');
          await verifyStream(store.readFileStream(ref,signal),info.size,entry.hash,signal);
          count++;
        } catch { signal?.throwIfAborted(); failed++; }
      }
    }

    async function events(events) {
      if (!objects.size) return;
      // Archived event trees are data; only bounded, well-formed image references
      // may cause a write to the content-addressed local attachment provider.
      for (const event of events) {
        const stack = [[event,0]];
        for (let processed=0; stack.length && processed<100_000; processed++) {
          signal?.throwIfAborted();
          const [value,depth] = stack.pop();
          if (!value || typeof value !== 'object' || depth > 28) continue;
          const hash = typeof value.attachmentId === 'string' ? value.attachmentId.slice(7) : '';
          if (value.attachmentId === asId(hash) && objects.has(hash) && imageTypes.has(value.mediaType)) {
            const {mediaType,width,height,bytes} = value;
            if (![width,height,bytes].every(n => Number.isSafeInteger(n) && n > 0) || width*height > 64_000_000 || bytes > maxImageBytes) continue;
            const key = `${hash}:${mediaType}:${width}:${height}:${bytes}`;
            if (done.has(key)) continue;
            done.add(key);
            const ref = {attachmentId:asId(hash),mediaType,width,height,bytes};
            try {
              const source = join(directory,objects.get(hash).path);
              if ((await lstat(source)).size !== bytes || !localRoot) throw new Error('Image provider is unavailable');
              const image = await local.readImageFile(join(directory,rootPath),ref,signal);
              try { await store.readImage(ref,signal); objects.delete(hash); continue; }
              catch (error) { if (!missing(error)) throw error; }
              await store.validateImage({data:image.data,mediaType});
              signal?.throwIfAborted();
              await local.commitPreparedImageFile(localRoot,{ref,data:image.data});
              await store.readImage(ref,signal);
              objects.delete(hash);
              count++;
            } catch { signal?.throwIfAborted(); }
            continue;
          }
          for (const child of Object.values(value)) if (child && typeof child === 'object') stack.push([child,depth+1]);
        }
      }
    }

    function result() {
      const warnings = [];
      if (failed || objects.size) warnings.push(`有 ${failed+objects.size} 个附件文件或图像未在当前附件库读回验证；原件仍在备份包中。`);
      if (byPath.size) warnings.push('普通附件已可由存储服务读取；部分 DSHM 版本的历史文件卡片没有下载按钮。');
      return {count,warnings};
    }
    return {files,events,result};
  };
}
