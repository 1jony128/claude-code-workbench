import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { run } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const inspect = args.length === 2 && args[0] === '--inspect';
if (args.length && !inspect) throw new Error('Usage: qa-windows-portable.mjs [--inspect <Windows resources directory>]');
if (!process.versions.electron || (!inspect && process.platform !== 'win32')) {
  console.error('Use the bundled Windows application through Verify-Windows.cmd.');
  process.exitCode = 1;
} else {
  await checkPortable();
}

async function checkPortable() {
  const resources = inspect ? resolve(args[1]) : join(dirname(process.execPath), 'resources');
  const archive = join(resources, 'app.asar');
  let temp;
  const failures = [];
  const step = async (label, check) => {
    try { await check(); console.log('PASS ' + label); return true; }
    catch { failures.push(label); console.log('FAIL ' + label); return false; }
  };
  console.log('Claude Windows SSH checks — ' + (inspect ? 'archive inspection only' : process.arch));
  try {
    temp = await mkdtemp(join(tmpdir(), 'claudo-portable-check-'));
    const staged = await step('packaged application modules', async () => {
      const files = (await readdir(archive)).filter((name) => /^[\w-]+\.mjs$/.test(name));
      if (!files.includes('dictation-engine.mjs') || !files.includes('windows-ssh-turn.mjs') || !files.includes('windows-stdio-mcp.mjs')) {
        throw new Error('Missing application modules');
      }
      await Promise.all(files.map(async (name) => writeFile(join(temp, name), await readFile(join(archive, name)))));
    });
    if (!staged) {
      console.log('SKIP native checks: unpack the entire application ZIP and retry.');
    } else {
      const { DictationEngine, dictationAssets } = await import(pathToFileURL(join(temp, 'dictation-engine.mjs')).href);
      const dictation = join(resources, 'windows-dictation');
      await step('bundled Whisper executable is present', async () => {
        const info = await stat(join(dictation, 'whisper-cli.exe'));
        if (!info.isFile() || !info.size) throw new Error();
      });
      await step('bundled Whisper model checksums', async () => {
        for (const { name, size, sha } of dictationAssets) {
          const path = join(dictation, name);
          if ((await stat(path)).size !== size) throw new Error();
          const hash = createHash('sha256');
          for await (const chunk of createReadStream(path)) hash.update(chunk);
          if (hash.digest('hex') !== sha) throw new Error();
        }
      });
      if (!inspect) {
        await step('Windows OpenSSH executable', async () => {
          const ssh = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
          const { stdout, stderr } = await execute(ssh, ['-V'], { windowsHide: true, timeout: 5000 });
          if (!/OpenSSH_for_Windows/i.test(stdout + stderr)) throw new Error();
        });
        await step('native Whisper starts and processes offline audio', async () => {
          const engine = new DictationEngine(temp, join(dictation, 'whisper-cli.exe'), { windows: true });
          const id = randomUUID();
          try {
            await engine.begin(id);
            await engine.ready(id);
            const resolved = await engine.recognize({ id, samples: new Float32Array(2 * 16000).buffer, final: true });
            if (resolved !== '') throw new Error();
          } finally { engine.cancel(id); }
        });
      }
      const testDir = join(temp, 'test');
      const names = ['windows-ssh-turn.test.mjs', 'windows-stdio-mcp.test.mjs'];
      await mkdir(testDir);
      await Promise.all(names.map(async (name) => writeFile(join(testDir, name), await readFile(join(here, 'test', name)))));
      const cases = inspect ? new Map([
        ['Windows SSH publishes an incremental UTF-8 reply before completion', 'packaged streaming client (fixture)'],
        ['Windows SSH connector discovery is local and every call is separately approved', 'packaged HTTP MCP client (fixture)'],
      ]) : new Map([
        ['Windows PowerShell runs in the project, preserves Cyrillic and can be stopped', 'native PowerShell, UTF-8 and Stop'],
        ['Native Windows launcher preserves arguments, UTF-8 and local connector permissions', 'native Windows stdio MCP'],
        ['native Windows SSH renders only the requested pages from the approved PDF', 'native Windows PDF page rendering'],
      ]);
      const verified = new Set();
      const tests = run({ files: names.map((name) => join(testDir, name)), isolation: 'none',
        testNamePatterns: [...cases.keys()].map((name) => new RegExp('^' + name + '$')) });
      for await (const event of tests) {
        const label = cases.get(event.data?.name);
        if (event.type === 'test:pass' && label && !event.data.skip && !event.data.todo) verified.add(event.data.name);
        if (event.type === 'test:fail' && process.env.CODE_WORKBENCH_QA_VERBOSE === '1') {
          const error = event.data.details?.error;
          console.error(error?.cause?.stack ?? error?.stack ?? event.data.name);
        }
      }
      for (const [name, label] of cases) {
        if (!verified.has(name)) failures.push(label);
        console.log((verified.has(name) ? 'PASS ' : 'FAIL ') + label);
      }
    }
    if (inspect) console.log('SKIP all native Windows checks in archive inspection mode.');
    else console.log('MANUAL physical microphone and authenticated SSH chat are not checked by this offline tool.');
  } catch {
    failures.push('test setup');
    console.log(temp
      ? 'FAIL test setup: unpack the entire application ZIP and retry.'
      : 'FAIL test setup: the Windows temporary directory is unavailable.');
  } finally { if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined); }
  if (failures.length) process.exitCode = 1;
}
