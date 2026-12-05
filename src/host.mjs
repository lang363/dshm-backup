import { isAbsolute } from 'node:path';
import { collectBackup, resolveHome } from './backup.mjs';
import { createBackupSettingsHandler, settingsApiRoute } from './settings-api.mjs';
import { createReinstallService } from './reinstall.mjs';
import { createAttachmentRecovery } from './restore-attachments.mjs';
import { runtimePackage } from './runtime-packages.mjs';
import { createPluginInstaller, listRestoredPlugins } from './plugin-install.mjs';

export const name = 'dshm-backup';
// Cordis treats every inject key as a required service name. Optional services use ctx.get().
export const inject = ['webServer'];

const pluginsRoute = '/dshm-backup/plugins';
const maxBody = 4 * 1024;
const loopback = host => typeof host === 'string' && (host === '::1' ||
  /^(?:::ffff:)?127(?:\.\d{1,3}){3}$/u.test(host));

function send(res, status, payload) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin'}).end(JSON.stringify(payload));
}

async function readSpec(req) {
  const length = req.headers['content-length'];
  if (length !== undefined && (!/^\d{1,5}$/u.test(length) || Number(length) > maxBody)) throw new Error('body too large');
  const chunks = [];
  let size = 0;
  for await (const chunk of (req.iterator?.({destroyOnReturn:false}) ?? req)) {
    size += chunk.length;
    if (size > maxBody) throw new Error('body too large');
    chunks.push(Buffer.from(chunk));
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('invalid json'); }
  if (!value || typeof value.spec !== 'string') throw new Error('invalid json');
  return value.spec;
}

export function apply(ctx, config = {}) {
  const paths = {};
  for (const key of ['pluginRoots', 'workspaceRoots', 'reviewedFiles']) {
    const values = config[key] ?? [];
    if (!Array.isArray(values) || values.length > 128 || values.some(path => typeof path !== 'string' || !isAbsolute(path))) {
      throw new Error(`dshm-backup: ${key} 必须为绝对路径数组（至多 128 个）`);
    }
    paths[key] = [...values];
  }
  const webServer = ctx.webServer;
  // Use release-matched package entries, never code from the restored archive.
  // Keep the backup endpoint available if an older profile lacks the catalog.
  let catalog, attachmentPackage;
  const anchor = ctx.get('profileContext')?.installAnchor;
  void runtimePackage('@deepseek-ai/dsh-session-format-catalog',anchor).then(mod => { catalog = mod?.sessionFormatCatalog; });
  void runtimePackage('@deepseek-ai/dsh-attachment-local',anchor).then(mod => { attachmentPackage = mod; });
  const reinstall = createReinstallService({
    get catalog() { return catalog; },
    getServices: () => ({persistence:ctx.get('sessionPersistence'),registry:ctx.get('workspaceRegistry'),
      projectionCache:ctx.get('sessionProjectionCache'),attachments:ctx.get('attachments')}),
    restoreAttachments: input => createAttachmentRecovery(attachmentPackage)(input),
  });
  const handler = createBackupSettingsHandler({
    reinstall,
    getOrigin: () => webServer.getOrigin(),
    getProfile: () => ctx.get('profileContext'),
    collect: options => collectBackup({...options, ...paths, ctx}),
    flush: () => ctx.get('sessionPersistence')?.flush(),
  });
  ctx.effect(() => webServer.register({kind:'exact', path:settingsApiRoute, auth:'required', handler}));

  // Install a plugin that was preserved by a restore, through DSHM's own
  // install queue. Only npm names and GitHub repositories can be installed
  // that way; local directories and native modules cannot.
  const pluginHandler = async (req, res, peer) => {
    let authority;
    try { authority = new URL(webServer.getOrigin()); } catch { return send(res, 403, {ok:false, message:'备份设置仅限本机。'}); }
    if (!['http:','https:'].includes(authority.protocol) ||
        !(authority.hostname === 'localhost' || authority.hostname === '[::1]' || loopback(authority.hostname)) ||
        !loopback(req.socket?.remoteAddress) || req.headers.host !== authority.host ||
        peer?.principal?.kind !== 'owner' || peer?.signal?.aborted) {
      return send(res, 403, {ok:false, message:'仅本机已登录的 DSHM 所有者可安装插件。'});
    }
    if (req.url !== pluginsRoute) return send(res, 404, {ok:false, message:'请求路径无效。'});
    if (req.method === 'POST' && req.headers.origin !== authority.origin) {
      return send(res, 403, {ok:false, message:'仅接收本机设置页发起的同源请求。'});
    }
    const home = resolveHome(ctx.get('profileContext'));
    if (req.method === 'GET') {
      const plugins = await listRestoredPlugins({home, signal:peer?.signal});
      return send(res, 200, {ok:true, plugins});
    }
    if (req.method !== 'POST') return send(res, 405, {ok:false, message:'请求方式不受支持。'});
    let spec;
    try { spec = await readSpec(req); } catch { return send(res, 400, {ok:false, message:'请求内容无效。'}); }
    const installer = createPluginInstaller({home, timeoutMs:25_000});
    const result = await installer.install({spec, signal:peer?.signal});
    if (result.ok) return send(res, 200, {ok:true, installed:result.installed, restart:true});
    return send(res, result.pending ? 202 : 400, {ok:false, message:result.error});
  };
  ctx.effect(() => webServer.register({kind:'exact', path:pluginsRoute, auth:'required', handler:pluginHandler}));
}
