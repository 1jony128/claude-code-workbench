export const sampleRate = 16000;
const preroll = 0.3 * sampleRate;
const minSpeech = 0.25 * sampleRate;
const phraseGap = 0.6 * sampleRate;
const firstPartial = 0.8 * sampleRate;
const partialStep = 1.6 * sampleRate;
const maxPhrase = 6 * sampleRate;
const overlapSamples = 0.6 * sampleRate;

function concat(frames) {
  const samples = new Float32Array(frames.reduce((size, frame) => size + frame.length, 0));
  let offset = 0;
  for (const frame of frames) { samples.set(frame, offset); offset += frame.length; }
  return samples;
}

export class SpeechBuffer {
  #frames = [];
  #finals = [];
  #samples = 0;
  #voiced = 0;
  #quiet = 0;
  #prevPartial = 0;
  #overlap = false;
  #phrase = 0;

  push(frame, rms) {
    // A lower bound on activity keeps silence out of the inference queue.
    // Silero decides which audio contains actual speech in the native worker.
    const voice = rms >= 0.008;
    this.#frames.push(frame);
    this.#samples += frame.length;
    if (voice) { this.#voiced += frame.length; this.#quiet = 0; }
    else this.#quiet += frame.length;
    if (!this.#voiced) {
      while (this.#samples - this.#frames[0].length >= preroll) this.#samples -= this.#frames.shift().length;
    } else if (this.#quiet >= phraseGap || this.#samples >= maxPhrase) {
      this.#finalize(this.#quiet < phraseGap);
    }
  }

  #finalize(keepOverlap) {
    // New speech after a forced split is a continuation, even if its tail is short.
    const voiced = this.#voiced >= minSpeech || (this.#overlap && this.#voiced > 0);
    if (voiced) this.#finals.push({
      phrase: this.#phrase, overlap: this.#overlap, final: true, samples: concat(this.#frames).buffer,
    });
    this.#frames = keepOverlap && voiced ? this.#frames.slice(-6) : this.#frames.slice(-3);
    this.#samples = this.#frames.reduce((size, frame) => size + frame.length, 0);
    this.#voiced = this.#quiet = this.#prevPartial = 0;
    if (keepOverlap && voiced) {
      while (this.#frames.length > 1 && this.#samples > overlapSamples) this.#samples -= this.#frames.shift().length;
    }
    this.#overlap = keepOverlap && voiced;
    if (voiced) this.#phrase++;
  }

  next() {
    const final = this.#finals.shift();
    if (final) return final;
    if (this.#voiced < minSpeech || this.#samples - this.#prevPartial < (this.#prevPartial ? partialStep : firstPartial)) return null;
    this.#prevPartial = this.#samples;
    return { phrase: this.#phrase, overlap: this.#overlap, final: false, samples: concat(this.#frames).buffer };
  }

  finish() { this.#finalize(false); }
}

function word(token) { return token.toLocaleLowerCase('ru').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''); }

export function appendPhrase(previous, text, overlap = false) {
  if (!previous || !text) return previous || text;
  if (overlap) {
    const left = previous.split(/\s+/u);
    const right = text.split(/\s+/u);
    for (let n = Math.min(4, left.length, right.length); n > 0; --n) {
      const words = right.slice(0, n).map(word);
      if (words.join('').length >= 2 && left.slice(-n).every((part, i) => word(part) === words[i])) {
        text = right.slice(n).join(' ');
        if (text) previous = previous.replace(/[.,!?;:]+$/u, '') + (right[n - 1].match(/[.,!?;:]+$/u)?.[0] ?? '');
        break;
      }
    }
  }
  return text ? previous + ' ' + text : previous;
}

export function insertSpeech(draft, at, text) {
  if (!text) return draft;
  const before = draft.slice(0, at);
  const after = draft.slice(at);
  const leftSpace = before && !/\s$/u.test(before) ? ' ' : '';
  const rightSpace = after && !/^[\s.,!?;:)]/u.test(after) ? ' ' : '';
  return before + leftSpace + text + rightSpace + after;
}
