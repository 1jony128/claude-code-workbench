import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWorkbench } from './build-workbench.mjs';
import { buildWindowsDictation } from './build-windows-dictation.mjs';

const require = createRequire(import.meta.url);
const { build, Platform, Arch } = require('electron-builder');
const arch = process.argv[2] ?? 'x64';
if (process.argv.length > 3 || !['x64', 'arm64'].includes(arch)) throw new Error('Usage: npm run package:win -- [x64|arm64]');
const source = fileURLToPath(new URL('.', import.meta.url));
const staging = mkdtempSync(join(tmpdir(), 'claudo-win-build-'));
const runtime = ['main.mjs', 'cli.mjs', 'ssh-provider.mjs', 'ssh-turn-transport.mjs', 'windows-ssh-turn.mjs', 'windows-pdf.mjs', 'windows-ssh-command.mjs', 'windows-ssh-mcp.mjs', 'windows-mcp-oauth.mjs', 'windows-stdio-mcp.mjs', 'windows-process-job.mjs', 'ssh-gateway-server.mjs', 'ssh-skills.mjs', 'ssh-instructions.mjs', 'attachment-snapshot.mjs', 'dictation-engine.mjs', 'outgoing-queue.mjs', 'plugin-catalog.mjs', 'workspace-data.mjs', 'workspace-native.mjs', 'project-preview.mjs', 'project-comparison.mjs', 'preview-discovery.mjs', 'html-preview.mjs', 'media-preview.mjs', 'preload.cjs'];
try {
  const workbench = buildWorkbench({ platform: 'win32', arch, directory: join(staging, 'workbench-assets') });
  const dictation = await buildWindowsDictation(arch, staging);
  for (const item of ['package.json', ...runtime, 'ui']) {
    cpSync(join(source, item), join(staging, item), { recursive: true });
  }
  await build({
    projectDir: staging,
    targets: Platform.WINDOWS.createTarget('zip', Arch[arch]),
    publish: 'never',
    config: {
      appId: 'io.github.1jony128.code-workbench',
      productName: 'Code Workbench',
      artifactName: 'Code-Workbench-${version}-windows-${arch}.${ext}',
      electronVersion: require('electron/package.json').version,
      npmRebuild: false,
      directories: { output: join(source, 'dist') },
      files: [...runtime, 'ui/**/*'],
      extraFiles: [{ from: source, to: '.', filter: [
        'Verify-Windows.cmd', 'qa-windows-portable.mjs', 'test/windows-ssh-turn.test.mjs', 'test/windows-stdio-mcp.test.mjs',
      ] }],
      extraResources: [{ from: workbench, to: 'workbench-assets' }, { from: dictation, to: 'windows-dictation' }],
      win: { signAndEditExecutable: false },
    },
  });
} finally {
  rmSync(staging, { recursive: true, force: true });
}
