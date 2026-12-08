import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultDirectory = fileURLToPath(new URL('./dist/workbench-assets', import.meta.url));
const ghostty = fileURLToPath(new URL('../../packages/ui/src/lib/ghostty/', import.meta.url));
const require = createRequire(import.meta.url);

export function buildWorkbench({ platform = process.platform, arch = process.arch, directory = defaultDirectory } = {}) {
  mkdirSync(directory, { recursive: true });
  const builder = `
    const result = await Bun.build({
      entrypoints: [process.argv[1]], target: 'browser', format: 'esm',
      plugins: [{ name: 'standalone-runtime-fetch', setup(build) {
        build.onResolve({ filter: /^@\\/lib\\/runtime-fetch$/ }, () => ({ path: 'fetch', namespace: 'claudo' }));
        build.onLoad({ filter: /.*/, namespace: 'claudo' }, () => ({
          contents: 'export const fetchBypassingRuntimeBridge = (...args) => fetch(...args);', loader: 'js',
        }));
      } }],
    });
    if (!result.success) { console.error(result.logs); process.exit(1); }
    await Bun.write(process.argv[2], await result.outputs[0].text());
  `;
  execFileSync('bun', ['-e', builder, join(ghostty, 'surface.ts'), join(directory, 'terminal.mjs')], { stdio: 'inherit' });
  for (const folder of ['vendor', 'fonts']) {
    cpSync(join(ghostty, folder), join(directory, folder), { recursive: true });
  }
  cpSync(join(ghostty, 'LICENSE-T3CODE'), join(directory, 'LICENSE-T3CODE'));
  const ptySource = dirname(require.resolve('node-pty/package.json'));
  const ptyOutput = join(directory, 'node-pty');
  mkdirSync(ptyOutput, { recursive: true });
  writeFileSync(join(ptyOutput, 'package.json'), readFileSync(join(ptySource, 'package.json')));
  cpSync(join(ptySource, 'LICENSE'), join(ptyOutput, 'LICENSE'));
  cpSync(join(ptySource, 'lib'), join(ptyOutput, 'lib'), { recursive: true });
  const target = platform + '-' + arch;
  cpSync(join(ptySource, 'prebuilds', target), join(ptyOutput, 'prebuilds', target), { recursive: true });
  return directory;
}
