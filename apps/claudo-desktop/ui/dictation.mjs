import { SpeechBuffer, appendPhrase, insertSpeech, sampleRate } from './speech-buffer.mjs';
import { icon } from './view.mjs';

const states = {
  idle: ['Диктовать', ''],
  opening: ['Отменить запуск диктовки', 'Включаю микрофон…'],
  recording: ['Остановить диктовку и оставить текст в черновике', 'Слушаю…'],
  processing: ['Завершаю распознавание', 'Распознаю…'],
  retry: ['Повторить локальное распознавание', 'Запись сохранена до закрытия диктовки. Нажмите, чтобы повторить.'],
};

export function createDictation({ invoke, button, editor, meter, status, onChange, onError, beforeStart }) {
  const bars = Array.from({ length: 16 }, () => document.createElement('span'));
  meter.append(...bars);
  const history = Array(bars.length).fill(0);
  let phase = 'idle';
  let session;

  function show(next) {
    phase = next;
    const [label, message] = states[next];
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(next === 'recording'));
    button.dataset.phase = next;
    button.replaceChildren(icon(next === 'idle' || next === 'retry' ? 'mic' : 'stop'));
    meter.hidden = next !== 'recording';
    editor.readOnly = next !== 'idle';
    status.textContent = message;
    onChange(message);
  }

  function level(rms) {
    history.shift();
    history.push(Math.min(1, Math.max(0, (rms - 0.003) * 5)));
    for (let i = 0; i < bars.length; i++) {
      const height = Math.min(1, .12 + Math.sqrt(history[i]) * .88);
      bars[i].style.setProperty('--amplitude', String(height));
    }
  }

  function disposeCapture(item) {
    clearTimeout(item.limit);
    clearTimeout(item.flushTimer);
    item.stream?.getTracks().forEach((track) => track.stop());
    item.node?.disconnect();
    if (item.node) item.node.port.onmessage = null;
    if (item.audio && item.audio.state !== 'closed') void item.audio.close().catch(() => {});
    item.stream = item.audio = item.node = null;
  }

  function end(item, keepText, completed = false) {
    if (session !== item) return;
    session = undefined;
    disposeCapture(item);
    if (item.id) void invoke('dictationCancel', item.id).catch(() => {});
    editor.value = keepText ? insertSpeech(item.draft, item.at, item.display || '') : item.draft;
    show('idle');
    if (keepText) {
      editor.focus();
      const inserted = editor.value.length - item.draft.length;
      editor.setSelectionRange(item.at + inserted, item.at + inserted);
    }
    item.resolveFinish?.(completed);
  }

  function fail(item, error) {
    if (session !== item) return;
    end(item, Boolean(item.stable || item.partial));
    const denied = ['NotAllowedError', 'NotReadableError', 'NotFoundError'].includes(error.name);
    onError(denied ? 'Микрофон недоступен. Проверьте подключение и разрешение для приложения в системных настройках.' : error.message);
  }

  async function pump(item) {
    if (item.busy || session !== item || phase === 'retry') return;
    const next = item.pendingFinal ?? item.buffer.next();
    if (!next) {
      if (item.finished) {
        const hasText = Boolean(item.stable);
        end(item, hasText, hasText);
        if (!hasText) onError('Речь не распознана. Проверьте микрофон и попробуйте ещё раз.');
      }
      return;
    }
    item.busy = true;
    try {
      const request = { id: item.id, samples: next.samples, final: next.final };
      let text = await invoke('dictationRecognize', request);
      if (session !== item) return;
      if (next.final) {
        if (!text && (item.stable || (item.partial && item.partialPhrase === next.phrase))) {
          text = await invoke('dictationRecognize', request);
          if (session !== item) return;
          if (!text) throw new Error('An empty final cannot confirm the rest of the draft');
        }
        item.pendingFinal = undefined;
        item.stable = appendPhrase(item.stable, text, next.overlap);
        item.partial = '';
        item.partialPhrase = undefined;
      } else if (text) {
        item.partial = text;
        item.partialPhrase = next.phrase;
      }
      item.display = next.final ? item.stable : appendPhrase(item.stable, item.partial, next.overlap);
      editor.value = insertSpeech(item.draft, item.at, item.display);
    } catch {
      if (session !== item) return;
      if (next.final) {
        item.pendingFinal = next;
        show('retry');
        requestFlush(item);
        item.resolveFinish?.(false);
        onError('Аудио осталось в памяти. Нажмите микрофон, чтобы повторить, или Esc, чтобы оставить распознанный текст.');
      }
    } finally {
      item.busy = false;
      if (session === item && phase !== 'retry') void pump(item);
    }
  }

  function finalize(item) {
    if (session !== item || item.finished) return;
    item.finished = true;
    disposeCapture(item);
    item.buffer.finish();
    if (phase !== 'retry') void pump(item);
  }

  function requestFlush(item) {
    if (item.finished || item.flushTimer !== undefined) return;
    item.flushTimer = setTimeout(() => finalize(item), 200);
    item.node.port.postMessage('flush');
  }

  function finish(retryRequested = false) {
    const item = session;
    if (phase === 'processing') return item.completion;
    if (!item || (phase !== 'recording' && !(phase === 'retry' && retryRequested && item.finished))) return Promise.resolve(false);
    const retry = phase === 'retry';
    item.completion = new Promise((resolve) => { item.resolveFinish = resolve; });
    show('processing');
    if (retry) {
      void pump(item);
      return item.completion;
    }
    requestFlush(item);
    return item.completion;
  }

  async function start() {
    if (session || !beforeStart()) return;
    const item = { id: crypto.randomUUID(), draft: editor.value, at: editor.selectionEnd ?? editor.value.length,
      buffer: new SpeechBuffer(), stable: '', partial: '', busy: false, finished: false };
    session = item;
    history.fill(0);
    level(0);
    show('opening');
    try {
      await invoke('dictationStart', item.id);
      if (session !== item) return;
      if (!navigator.mediaDevices) throw new Error('Запись с микрофона недоступна.');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: {
        channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
      }, video: false });
      if (session !== item) { stream.getTracks().forEach((track) => track.stop()); return; }
      item.stream = stream;
      const audio = item.audio = new AudioContext({ sampleRate });
      if (audio.sampleRate !== sampleRate) throw new Error('Не удалось настроить микрофон на 16 кГц.');
      await audio.audioWorklet.addModule('./capture-worklet.mjs');
      if (session !== item) return;
      const source = audio.createMediaStreamSource(stream);
      const node = item.node = new AudioWorkletNode(audio, 'claudo-mic');
      const mute = audio.createGain();
      mute.gain.value = 0;
      source.connect(node).connect(mute).connect(audio.destination);
      node.port.onmessage = ({ data }) => {
        if (session !== item) return;
        if (!data) { finalize(item); return; }
        level(data.rms);
        item.buffer.push(data.samples, data.rms);
        void pump(item);
      };
      stream.getAudioTracks()[0]?.addEventListener('ended', () => {
        if (session !== item) return;
        if (phase === 'opening') fail(item, new Error('Микрофон отключился.'));
        else finish();
      }, { once: true });
      await audio.resume();
      if (session !== item) return;
      item.limit = setTimeout(finish, 120_000);
      show('recording');
    } catch (error) { fail(item, error); }
  }

  button.addEventListener('click', () => {
    if (phase === 'idle') void start();
    else if (phase === 'opening') end(session, false);
    else if (phase === 'recording') finish();
    else if (phase === 'retry') void finish(true);
  });

  return {
    get active() { return phase !== 'idle'; },
    get canFinish() { return phase === 'recording' || phase === 'processing'; },
    get originalDraft() { return session?.draft ?? ''; },
    get placeholder() { return states[phase][1]; },
    finish,
    cancel({ keepRecognized = false } = {}) {
      if (session) end(session, keepRecognized && phase === 'retry' && Boolean(session.display));
    },
  };
}
