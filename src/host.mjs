import { isAbsolute } from 'node:path';
import { collectBackup } from './backup.mjs';
import { createBackupSettingsHandler, settingsApiRoute } from './settings-api.mjs';
import { createReinstallService } from './reinstall.mjs';
import { createAttachmentRecovery } from './restore-attachments.mjs';
import { runtimePackage } from './runtime-packages.mjs';

export const name = 'dshm-backup';
// Cordis treats every inject key as a required service name. Optional services use ctx.get().
export const inject = ['webServer'];

function send(res, status, payload) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin'}).end(JSON.stringify(payload));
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
}
