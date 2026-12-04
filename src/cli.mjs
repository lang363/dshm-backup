#!/usr/bin/env node
import { isAbsolute } from 'node:path';
import { createArchive, inspectArchive, restoreArchive } from './archive.mjs';
import { buildMetadata, collectBackup, runtimeVersion } from './backup.mjs';

const usage = `DSHM 本地备份（所有参数路径为绝对路径）
  inventory HOME [PACKAGE_ROOT ...]
  create HOME NEW_ARCHIVE [PACKAGE_ROOT ...]  # 先关掉 DSHM；从标准输入接收一行口令
  inspect ARCHIVE                             # 从标准输入接收一行口令
  restore ARCHIVE NEW_DIR ARCHIVE_ID [PATH ...] # 仅解到新目录；从标准输入接收一行口令`;

function absolute(value) {
  if (!value || !isAbsolute(value)) throw new Error('需要绝对文件系统路径');
  return value;
}

async function readPassword() {
  if (process.stdin.isTTY) throw new Error('请从非终端标准输入提供一行口令，不要把口令写进命令行或历史');
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
      if ((total += chunk.length) > 1030) throw new Error('口令输入过长');
    }
    const bytes = Buffer.concat(chunks);
    try {
      const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes).replace(/\r?\n$/, '');
      if (!text || /[\r\n\u0000]/.test(text)) throw new Error('需要一行非空口令');
      return text;
    } finally { bytes.fill(0); }
  } finally { for (const chunk of chunks) chunk.fill(0); }
}

async function main([action, ...args]) {
  if (!action || action === '--help') { console.log(usage); return; }
  if (action === 'inventory') {
    const [home, ...pluginRoots] = args.map(absolute);
    const plan = await collectBackup({home, pluginRoots});
    console.log(JSON.stringify(buildMetadata(plan), null, 2));
    return;
  }
  if (action === 'create') {
    const [home, target, ...pluginRoots] = args.map(absolute);
    if (!target) throw new Error(usage);
    const password = await readPassword();
    if ([...password].length < 12) throw new Error('新备份请使用至少 12 个字符的口令');
    const plan = await collectBackup({home, pluginRoots});
    if (!plan.files.length) throw new Error('没有可归档的文件');
    const archive = await createArchive({target, password, files: plan.files, metadata: buildMetadata(plan)});
    console.log(JSON.stringify({archiveId: archive.archiveId, files: archive.files.length, coverage: plan.report}, null, 2));
    return;
  }
  if (action === 'inspect' && args.length === 1) {
    const archive = await inspectArchive({source:absolute(args[0]), password:await readPassword()});
    console.log(JSON.stringify(archive, null, 2));
    return;
  }
  if (action === 'restore' && args.length >= 3) {
    const [input, output, expectedArchiveId, ...paths] = args;
    const source = absolute(input);
    const target = absolute(output);
    if (!/^[a-f0-9]{64}$/.test(expectedArchiveId)) throw new Error('请先检查备份并复制该次检查的 archiveId');
    const password = await readPassword();
    const checked = await inspectArchive({source, password});
    if (checked.archiveId !== expectedArchiveId || checked.metadata?.kind !== 'dshm-backup' || checked.metadata?.dsh !== runtimeVersion) throw new Error('预览不匹配，或备份属于其他 DSH 版本');
    const result = await restoreArchive({source, password, target, expectedArchiveId, select:paths.length ? paths : undefined});
    console.log(JSON.stringify({archiveId: result.archiveId, target: result.target, files: result.restored.length}, null, 2));
    return;
  }
  throw new Error(usage);
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
