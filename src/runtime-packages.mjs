import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runtimeVersion } from './backup.mjs';

const supported = new Set(['@deepseek-ai/dsh-session-format-catalog','@deepseek-ai/dsh-attachment-local']);

/** Only trusted, installed DSH packages can provide validation and attachment codecs. */
export async function runtimePackage(name, installAnchor) {
  if (!supported.has(name)) return undefined;
  const anchors = typeof installAnchor === 'string' && isAbsolute(installAnchor)
    ? [installAnchor,import.meta.url] : [import.meta.url];
  for (const anchor of anchors) {
    try {
      // An active core provider may not also be hoisted into this third-party
      // plugin's dependency directory. Prefer the profile's trusted core anchor.
      const require = createRequire(anchor);
      const manifest = require(`${name}/package.json`);
      if (manifest.name !== name || manifest.version !== runtimeVersion) continue;
      return await import(pathToFileURL(require.resolve(name)).href);
    } catch { /* Fail closed if the matching runtime package cannot load. */ }
  }
}
