import { randomBytes } from 'node:crypto';
import { resolveHome, resolveOutputRoots } from './backup.mjs';
import { createProgress } from './progress.mjs';
import { mirrorEngine } from './mirror.mjs';
import { receiveArchive } from './reinstall-upload.mjs';

export const name = 'dshm-backup';
export const inject = ['webServer'];

const route = '/dshm-mirror/api';
const uploadLimit = 8 * 1024 ** 3;
const loopback = host => typeof host === 'string' && (host === '::1' || /^(?:::ffff:)?127(?:\.\d{1,3}){3}$/u.test(host));

function send(res, status, payload) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' }).end(JSON.stringify(payload));
}

async function readJson(req, limit = 8 * 1024) {
  const chunks = []; let size = 0;
  for await (const chunk of (req.iterator?.({ destroyOnReturn: false }) ?? req)) {
    size += chunk.length;
    if (size > limit) throw new Error('too large');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function apply(ctx, config = {}) {
  const webServer = ctx.webServer;
  const engine = mirrorEngine({ resolveHome, resolveOutputRoots });
  const tokens = new WeakMap();
  const jobs = new Map();
  let busy = false;

  const profile = () => ctx.get('profileContext');
  const token = peer => {
    let value = tokens.get(peer);
    if (!value) { value = randomBytes(32).toString('hex'); tokens.set(peer, value); }
    return value;
  };

  function start(zone, csrf, peer, operation) {
    const task = createProgress();
    // 任务一开始就进入计时状态：解包阶段没有总量，至少让界面看到“已经过了多久”。
    task.begin(0, { phase: '准备', unit: 'files' });
    const job = { task, done: false, result: null };
    jobs.set(csrf, job);
    // 后台执行，立即返回；进度与结果都通过 GET 查询，避免长请求占住连接。
    (async () => {
      try {
        const result = await operation(task, peer.signal);
        task.finish(zone === 'backup' ? '备份完成' : '恢复完成');
        job.result = { ok: true, ...result, progress: task.state() };
      } catch (error) {
        task.finish('未完成');
        const code = error?.code;
        const message = code === 'ERR_DSHM_ARCHIVE_AUTH' ? '口令不正确，或备份包已损坏。'
          : code === 'ERR_DSHM_ARCHIVE_ID' ? '备份包与校验时不一致，请重新选择。'
            : code === 'ERR_DSHM_MIRROR_NO_TARGET' ? '没有可用的外部下载目录。'
              : (error?.message ? String(error.message).slice(0, 200) : '操作未完成。');
        job.result = { ok: false, message, progress: task.state() };
      } finally {
        job.done = true;
        busy = false;
      }
    })();
    return { ok: true, jobId: csrf, accepted: true };
  }

  const handler = async (req, res, peer) => {
    let authority;
    try { authority = new URL(webServer.getOrigin()); } catch { return send(res, 403, { ok: false, message: '服务未就绪。' }); }
    if (!loopback(req.socket?.remoteAddress) || req.headers.host !== authority.host ||
        peer?.principal?.kind !== 'owner') {
      return send(res, 403, { ok: false, message: '仅本机已登录的 DSHM 所有者可操作。' });
    }
    if (req.method === 'GET') {
      const job = req.url.includes('action=progress') ? jobs.get(new URL(req.url, authority).searchParams.get('csrf')) : undefined;
      return send(res, 200, {
        ok: true, token: token(peer),
        progress: job ? job.task.state() : null,
        hasJob: Boolean(job),
        done: job ? job.done : false,
        result: job && job.done ? job.result : null,
      });
    }
    if (req.method !== 'POST') return send(res, 405, { ok: false, message: '请求方式不受支持。' });
    if (req.headers.origin !== authority.origin) return send(res, 403, { ok: false, message: '仅接收同源请求。' });
    const csrf = req.headers['x-dshm-mirror-csrf'];
    if (typeof csrf !== 'string' || csrf.length !== 64 || csrf !== token(peer)) {
      return send(res, 403, { ok: false, message: '请求验证已失效，请刷新页面。' });
    }
    // 上传是二进制流，必须在 JSON 解析之前处理，否则会被当成坏 JSON 拒绝。
    if (req.headers['x-dshm-mirror-upload'] === '1') {
      const length = req.headers['content-length'] ?? '';
      if (!/^\d{1,11}$/u.test(length) || Number(length) > uploadLimit) {
        return send(res, 400, { ok: false, message: '请选择完整的 .dshmbak（最多 8 GiB）。' });
      }
      const roots = await resolveOutputRoots({ profile: profile() });
      const directory = await import('./backup.mjs').then(m => m.ensureChildDir(roots.download ?? roots.home, roots.backup));
      const received = await receiveArchive({ req, directory, signal: peer.signal });
      return send(res, 201, { ok: true, ...received });
    }
    // 进度查询走 POST（与业务请求同一通道），不受 GET 路径/代理影响。
    let early;
    try { early = await readJson(req); } catch { return send(res, 400, { ok: false, message: '请求内容无效。' }); }
    if (early?.action === 'progress') {
      const job = jobs.get(csrf);
      return send(res, 200, {
        ok: true, token: token(peer),
        progress: job ? job.task.state() : null,
        hasJob: Boolean(job),
        done: job ? job.done : false,
        result: job && job.done ? job.result : null,
      });
    }
    if (busy) return send(res, 409, { ok: false, message: '已有任务在运行，请稍后再试。' });
    busy = true;
    try {
      const body = early;
      if (body.action === 'backup') {
        return send(res, 202, start('backup', csrf, peer, (task, signal) => engine.backup({
          profile: profile(), password: body.password, signal,
          onProgress: (done, total, phase) => {
            const state = task.state();
            if (total > 0 && total !== state.total) task.begin(total, { phase: phase ?? '写入', unit: 'files' });
            else if (phase && phase !== state.phase) task.begin(state.total, { phase, unit: 'files' });
            task.set(done);
          },
        })));
      }
      if (body.action === 'restore') {
        const roots = await resolveOutputRoots({ profile: profile() });
        const source = `${roots.backup}/${body.file}`;
        return send(res, 202, start('restore', csrf, peer, (task, signal) => engine.restore({
          profile: profile(), source, password: body.password, expectedArchiveId: body.archiveId, signal,
          onProgress: (done, total, phase) => {
            const state = task.state();
            if (total > 0 && total !== state.total) task.begin(total, { phase: phase ?? '写回', unit: 'files' });
            else if (phase && phase !== state.phase) task.begin(state.total, { phase, unit: 'files' });
            task.set(done);
          },
        })));
      }
      return send(res, 400, { ok: false, message: '不支持的操作。' });
    } finally {
      busy = false;
    }
  };
  ctx.effect(() => webServer.register({ kind: 'exact', path: route, auth: 'required', handler }));
}