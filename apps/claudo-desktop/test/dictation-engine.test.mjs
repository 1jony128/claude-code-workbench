import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeDictationWav, runWhisperCli } from '../dictation-engine.mjs';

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
