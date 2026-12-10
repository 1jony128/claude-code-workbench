import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SpeechBuffer, appendPhrase, insertSpeech } from '../ui/speech-buffer.mjs';

const frame = new Float32Array(1600);
function frames(buffer, count, rms) {
  for (let i = 0; i < count; i++) buffer.push(frame, rms);
}

test('does not schedule inference for silence or an isolated loud frame', () => {
  const buffer = new SpeechBuffer();
  frames(buffer, 100, 0);
  frames(buffer, 1, .16);
  frames(buffer, 15, 0);
  buffer.finish();
  assert.equal(buffer.next(), null);
});

test('emits evolving snapshots of one phrase, then commits it at a speech pause', () => {
  const buffer = new SpeechBuffer();
  frames(buffer, 7, .05);
  assert.equal(buffer.next(), null);
  frames(buffer, 1, .09);
  const first = buffer.next();
  assert.equal(first.final, false);
  assert.equal(buffer.next(), null);
  frames(buffer, 16, .13);
  const second = buffer.next();
  assert.equal(second.phrase, first.phrase);
  assert.ok(second.samples.byteLength > first.samples.byteLength);
  frames(buffer, 6, 0);
  const finish = buffer.next();
  assert.equal(finish.final, true);
  assert.equal(finish.phrase, first.phrase);
  assert.equal(buffer.next(), null);
});

test('retains a segment spoken immediately before the stop action', () => {
  const buffer = new SpeechBuffer();
  frames(buffer, 6, .12);
  buffer.finish();
  assert.equal(buffer.next().final, true);
  assert.equal(buffer.next(), null);
});

test('bounds continuous speech snapshots and marks their overlapping boundary', () => {
  const buffer = new SpeechBuffer();
  frames(buffer, 69, .09);
  assert.equal(buffer.next().samples.byteLength, 6 * 16000 * 4);
  frames(buffer, 10, .09);
  const next = buffer.next();
  assert.equal(next.overlap, true);
  assert.equal(next.phrase, 1);
  assert.equal(appendPhrase('Проверь этот проект.', 'Этот проект уже работает.', true), 'Проверь этот проект уже работает.');
});

test('inserts revised text without dropping existing draft words or punctuation', () => {
  assert.equal(insertSpeech('Проверь сейчас.', 7, 'этот проект'), 'Проверь этот проект сейчас.');
  assert.equal(insertSpeech('Проверь.', 7, 'сборку'), 'Проверь сборку.');
  assert.equal(insertSpeech('Не менять', 3, ''), 'Не менять');
});

test('retains a short voiced tail after the forced split without committing overlap alone', () => {
  const b = new SpeechBuffer();
  frames(b, 60, .12);
  for (const value of [.25, .75]) b.push(new Float32Array(1600).fill(value), .12);
  b.finish();
  assert.equal(b.next().final, true);
  const tail = b.next();
  assert.equal(tail.final, true);
  assert.equal(new Float32Array(tail.samples).at(-1), .75);
  assert.equal(b.next(), null);
  const exact = new SpeechBuffer();
  frames(exact, 60, .12);
  exact.finish();
  assert.equal(exact.next().final, true);
  assert.equal(exact.next(), null);
  assert.equal(appendPhrase('Он сказал да.', 'Да, потом ушёл.', true), 'Он сказал да, потом ушёл.');
});
