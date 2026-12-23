// The audio thread's side of mic.js: hands the microphone's samples over, 50 ms at a time.
// A file of its own because an AudioWorklet module is loaded by URL.
class TasmeeMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(Math.max(128, Math.round(sampleRate / 20 / 128) * 128));
    this.n = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      this.block.set(channel, this.n);          // a render quantum is 128 frames, and so is the block's unit
      this.n += channel.length;
      if (this.n >= this.block.length) {
        const full = this.block;
        this.block = new Float32Array(full.length);
        this.n = 0;
        this.port.postMessage(full, [full.buffer]);
      }
    }
    return true;
  }
}

registerProcessor("tasmee-mic", TasmeeMic);
