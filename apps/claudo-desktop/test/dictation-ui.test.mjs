import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createDictation } from '../ui/dictation.mjs';

for (const scenario of ['stop', 'live', 'empty']) test({
  stop: 'a failed final does not send the draft and keeps the original recording for retry',
  live: 'a live recognition failure still flushes the microphone tail into the retry queue',
  empty: 'an empty short final is retried and does not send the preceding phrase alone',
}[scenario], async (t) => {
  const liveFailure = scenario === 'live';
  const emptyFinal = scenario === 'empty';
  class Element extends EventTarget {
    dataset = {};
    style = { setProperty() {} };
    namespaceURI = 'http://www.w3.org/2000/svg';
    value = '';
    append() {}
    setAttribute() {}
    replaceChildren() {}
    focus() {}
    setSelectionRange() {}
  }
  let node;
  const track = Object.assign(new EventTarget(), { stop() {} });
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const globals = {
    document: { createElement: () => new Element(), createElementNS: () => new Element() },
    navigator: { mediaDevices: { getUserMedia: async () => stream } },
    AudioContext: class {
      sampleRate = 16000;
      audioWorklet = { addModule: async () => {} };
      createGain() { return { gain: {}, connect() {} }; }
      createMediaStreamSource() { return { connect: (target) => target }; }
      async close() {}
      async resume() {}
    },
    AudioWorkletNode: class {
      constructor() {
        node = this;
        this.port = { postMessage: () => queueMicrotask(() => {
          if (liveFailure) this.port.onmessage({ data: { rms: 0.05, samples: new Float32Array(400).fill(.99) } });
          this.port.onmessage({ data: null });
        }) };
      }
      connect(target) { return target; }
      disconnect() {}
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : Reflect.deleteProperty(globalThis, name));
  }
  const button = new Element();
  const editor = new Element();
  editor.value = 'Начало';
  const diagnostics = [];
  const attempts = [];
  const dictation = createDictation({
    button, editor, meter: new Element(), status: new Element(), beforeStart: () => true,
    onChange() {}, onError: (message) => diagnostics.push(message),
    async invoke(action, request) {
      if (action !== 'dictationRecognize' || !request.final) return '';
      attempts.push(new Uint8Array(request.samples).slice());
      if (emptyFinal) return attempts.length === 1 ? 'первая фраза' : '';
      if (attempts.length === 1) throw new Error('Both worker attempts failed');
      return attempts.length === 2 ? 'и продолжение' : 'и конец';
    },
  });
  t.after(() => dictation.cancel());
  button.dispatchEvent(new Event('click'));
  for (let i = 0; i < 10 && button.dataset.phase !== 'recording'; i++) await setImmediate();
  assert.equal(button.dataset.phase, 'recording');
  if (emptyFinal) {
    for (let i = 0; i < 13; i++) node.port.onmessage({
      data: { rms: i < 7 ? 0.05 : 0, samples: new Float32Array(1600) },
    });
    for (let i = 0; i < 10 && !editor.value.includes('первая фраза'); i++) await setImmediate();
    assert.equal(editor.value, 'Начало первая фраза');
  }
  for (let i = 1; i <= (liveFailure ? 60 : emptyFinal ? 5 : 7); i++) node.port.onmessage({
    data: { rms: 0.05, samples: new Float32Array(1600).fill(.25) },
  });
  if (liveFailure) {
    for (let i = 0; i < 10 && button.dataset.phase !== 'retry'; i++) await setImmediate();
  } else assert.equal(await dictation.finish(), false);
  assert.equal(button.dataset.phase, 'retry');
  assert.match(diagnostics[0], /осталось в памяти/);
  assert.equal(await dictation.finish(), false, 'Send must not silently retry or send an incomplete message');
  if (emptyFinal) {
    assert.equal(attempts.length, 3);
    assert.deepEqual(attempts[1], attempts[2]);
    dictation.cancel({ keepRecognized: true });
    assert.equal(editor.value, 'Начало первая фраза');
    return;
  }
  button.dispatchEvent(new Event('click'));
  for (let i = 0; i < 10 && dictation.active; i++) await setImmediate();
  assert.equal(dictation.active, false);
  assert.equal(editor.value, liveFailure ? 'Начало и продолжение и конец' : 'Начало и продолжение');
  assert.equal(attempts.length, liveFailure ? 3 : 2);
  assert.deepEqual(attempts[0], attempts[1]);
  if (liveFailure) assert.equal(new Float32Array(attempts[2].buffer).at(-1), Math.fround(.99));
});
