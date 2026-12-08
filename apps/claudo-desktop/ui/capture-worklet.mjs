class MicCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Float32Array(sampleRate / 10);
    this.used = 0;
    this.active = true;
    this.port.onmessage = () => {
      this.active = false;
      if (this.used) this.publish(this.frame.slice(0, this.used));
      this.port.postMessage(null);
    };
  }

  publish(frame) {
    let energy = 0;
    for (const sample of frame) energy += sample * sample;
    this.port.postMessage({ samples: frame, rms: Math.sqrt(energy / frame.length) }, [frame.buffer]);
  }

  process(inputs) {
    if (!this.active) return false;
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (let offset = 0; offset < input.length;) {
      const count = Math.min(input.length - offset, this.frame.length - this.used);
      this.frame.set(input.subarray(offset, offset + count), this.used);
      this.used += count;
      offset += count;
      if (this.used === this.frame.length) {
        this.publish(this.frame);
        this.frame = new Float32Array(sampleRate / 10);
        this.used = 0;
      }
    }
    return true;
  }
}

registerProcessor('claudo-mic', MicCapture);
