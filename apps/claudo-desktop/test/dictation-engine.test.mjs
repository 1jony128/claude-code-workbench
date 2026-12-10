import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMacDictationWorker, encodeDictationWav, recognizeWindowsDictation, runWhisperCli } from '../dictation-engine.mjs';

test('Whisper receives a finite mono 16 kHz WAV with non-finite samples sanitized', () => {
  const pcm = new Float32Array([0, NaN, 0.25, Infinity, -0.5]);
  const wav = encodeDictationWav(pcm.buffer);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), pcm.length * 2);
  assert.equal(wav.readInt16LE(46), 0);
  assert.ok(wav.readInt16LE(48) > 0);
  assert.ok(wav.readInt16LE(52) < 0);
});

test('Windows dictation uses stdin and stdout without forwarding provider credentials', { timeout: 5000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claudo-voice-test-'));
  const child = join(dir, 'fixture.mjs');
  const previous = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-fixture';
  try {
    await writeFile(child, `
      import assert from 'node:assert/strict';
      import { realpathSync } from 'node:fs';
      assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
      assert.equal(realpathSync(process.cwd()), realpathSync(${JSON.stringify(dir)}));
      const args = process.argv.slice(2);
      assert.equal(args[args.indexOf('-m') + 1], 'whisper.bin');
      assert.equal(args[args.indexOf('--vad-model') + 1], 'vad.bin');
      assert.equal(args[args.indexOf('-f') + 1], '-');
      assert.equal(args[args.indexOf('-of') + 1], '-');
      assert.equal(args[args.indexOf('-bs') + 1], '5');
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      const wav = Buffer.concat(chunks);
      assert.equal(wav.toString('ascii', 36, 40), 'data');
      console.log('Проверка локального распознавания');
    `);
    const samples = new Float32Array([0, 0.3, 0]);
    const paths = ['whisper.bin', 'vad.bin'].map((name) => join(dir, name));
    const text = await runWhisperCli(process.execPath, paths, samples.buffer, true,
      new AbortController().signal, [child]);
    assert.equal(text, 'Проверка локального распознавания');
    const cancelling = new AbortController();
    const pending = runWhisperCli(process.execPath, paths, samples.buffer, false, cancelling.signal, [child]);
    cancelling.abort();
    await assert.rejects(pending, /остановлена/);
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('macOS worker timeout replays the same final PCM exactly once in a new local process', { timeout: 5000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-dictation-retry-'));
  const child = join(dir, 'worker.mjs');
  const trace = join(dir, 'frames');
  const controller = new AbortController();
  try {
    await writeFile(child, String.raw`
      import { appendFileSync, existsSync } from 'node:fs';
      const trace = ${JSON.stringify(trace)};
      const recovered = existsSync(trace);
      const signal = Buffer.alloc(8);
      process.stdout.write(signal);
      let bytes = Buffer.alloc(0);
      for await (const chunk of process.stdin) {
        bytes = Buffer.concat([bytes, chunk]);
        if (bytes.length < 8 || bytes.length < 8 + bytes.readUInt32LE(0) * 4) continue;
        appendFileSync(trace, bytes.toString('hex') + '\n');
        if (recovered) {
          const text = Buffer.from('Запись восстановлена');
          signal.writeUInt32LE(text.length, 4);
          process.stdout.write(Buffer.concat([signal, text]));
        }
        bytes = Buffer.alloc(0);
      }
    `);
    const worker = createMacDictationWorker(process.execPath, [], controller.signal, {
      executableArgs: [child], finalTimeout: 350,
    });
    const samples = new Float32Array([0.25, 0.125, -0.5]);
    assert.equal(await worker.recognize(samples.buffer, true), 'Запись восстановлена');
    const sent = (await readFile(trace, 'utf8')).trim().split('\n');
    assert.equal(sent.length, 2);
    assert.equal(sent[0], sent[1]);
    assert.equal(sent[0].slice(16), Buffer.from(samples.buffer).toString('hex'));
  } finally {
    controller.abort();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Windows speech recognition retries one failed final with the same WAV', { timeout: 5000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-windows-retry-'));
  const child = join(dir, 'cli.mjs');
  const trace = join(dir, 'attempts');
  try {
    await writeFile(child, String.raw`
      import { appendFileSync, existsSync } from 'node:fs';
      import { createHash } from 'node:crypto';
      const trace = ${JSON.stringify(trace)};
      const recovered = existsSync(trace);
      const hash = createHash('sha256');
      for await (const chunk of process.stdin) hash.update(chunk);
      appendFileSync(trace, hash.digest('hex') + '\n');
      if (!recovered) process.exitCode = 1;
      else console.log('Локальный повтор завершён');
    `);
    const samples = new Float32Array([0.25, 0.125, -0.5]).buffer;
    const paths = ['whisper.bin', 'vad.bin'].map((name) => join(dir, name));
    const text = await recognizeWindowsDictation(process.execPath, paths, samples, true, new AbortController().signal, [child]);
    assert.equal(text, 'Локальный повтор завершён');
    const attempts = (await readFile(trace, 'utf8')).trim().split('\n');
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0], attempts[1]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
