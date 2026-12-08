import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { buildDictation } from './build-dictation.mjs';

import { buildWorkbench } from './build-workbench.mjs';

await buildDictation();
buildWorkbench();
const require = createRequire(import.meta.url);
const electron = process.env.CLAUDO_ELECTRON_BINARY || require('electron');
const child = spawn(electron, [...process.argv.slice(2), fileURLToPath(new URL('.', import.meta.url))], { stdio: 'inherit' });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
child.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
child.on('exit', (code) => { process.exitCode = code ?? 1; });
