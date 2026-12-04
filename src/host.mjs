import { isAbsolute } from 'node:path';
import { collectBackup } from './backup.mjs';
import { createBackupSettingsHandler, settingsApiRoute } from './settings-api.mjs';

export const name = 'dshm-backup';
// Cordis treats every inject key as a required service name. Optional services use ctx.get().
export const inject = ['webServer'];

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
  const handler = createBackupSettingsHandler({
    getOrigin: () => webServer.getOrigin(),
    getProfile: () => ctx.get('profileContext'),
    collect: options => collectBackup({...options, ...paths, ctx}),
    flush: () => ctx.get('sessionPersistence')?.flush(),
  });
  ctx.effect(() => webServer.register({kind:'exact', path:settingsApiRoute, auth:'required', handler}));
}
