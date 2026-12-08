import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, cpSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { buildDictation } from './build-dictation.mjs';

if (process.platform !== 'darwin') throw new Error('Build the macOS app on macOS.');
const require = createRequire(import.meta.url);
const { build, Platform, Arch } = require('electron-builder');
const arch = process.arch === 'arm64' ? Arch.arm64 : Arch.x64;
const source = fileURLToPath(new URL('.', import.meta.url));
const output = join(source, 'dist');
const icon = join(output, 'icon.png');
mkdirSync(output, { recursive: true });
execFileSync('/usr/bin/sips', ['-s', 'format', 'png', '-z', '1024', '1024', join(source, 'icon.svg'), '--out', icon]);

// Stage outside the Bun workspace so the builder cannot collect unrelated dependencies.
import { buildWorkbench } from './build-workbench.mjs';

const worker = await buildDictation();
const workbench = buildWorkbench();
const staging = mkdtempSync(join(tmpdir(), 'claudo-mac-build-'));
try {
  const runtime = ['main.mjs', 'cli.mjs', 'ssh-provider.mjs', 'ssh-turn-transport.mjs', 'windows-ssh-turn.mjs', 'windows-pdf.mjs', 'windows-ssh-command.mjs', 'windows-ssh-mcp.mjs', 'windows-mcp-oauth.mjs', 'windows-stdio-mcp.mjs', 'windows-process-job.mjs', 'ssh-gateway-server.mjs', 'ssh-skills.mjs', 'ssh-instructions.mjs', 'attachment-snapshot.mjs', 'dictation-engine.mjs', 'outgoing-queue.mjs', 'plugin-catalog.mjs', 'workspace-data.mjs', 'workspace-native.mjs', 'project-preview.mjs', 'project-comparison.mjs', 'preview-discovery.mjs', 'html-preview.mjs', 'media-preview.mjs', 'preload.cjs'];
  for (const item of ['package.json', ...runtime, 'ui']) {
    cpSync(join(source, item), join(staging, item), { recursive: true });
  }
  await build({
    projectDir: staging,
    targets: Platform.MAC.createTarget('dir', arch),
    publish: 'never',
    config: {
      appId: 'io.github.1jony128.code-workbench',
      productName: 'Code Workbench',
      electronVersion: require('electron/package.json').version,
      npmRebuild: false,
      directories: { output },
      files: [...runtime, 'ui/**/*'],
      extraResources: [{ from: worker, to: 'claudo-dictation' }, { from: workbench, to: 'workbench-assets' }],
      mac: { extendInfo: { CFBundleDisplayName: 'Code Workbench', NSMicrophoneUsageDescription: 'Code Workbench использует микрофон для распознавания речи на вашем Mac.' }, icon, identity: '-', category: 'public.app-category.developer-tools', notarize: false, hardenedRuntime: false },
    },
  });
} finally {
  rmSync(staging, { recursive: true, force: true });
}
