/**
 * A microphone's rate to the model's 16 kHz, as a stream: a windowed-sinc low-pass sampled
 * where each output sample falls. Only used when the browser will not open the microphone at
 * 16 kHz itself (mic.js asks for that first).
 */

/** Zero crossings of the sinc on each side: about 80 dB of stopband with the window below. */
const ZEROS = 16;
/** Phases kept when the two rates share no small ratio; the error is far below 16 bits. */
const MAX_PHASES = 1024;

const gcd = (a, b) => (b ? gcd(b, a % b) : a);

export class Resampler {
  constructor(from, to = 16000) {
    if (!(from > 0) || !(to > 0)) throw new RangeError("Resampler: rates must be positive");
    from = Math.round(from);
    const g = gcd(from, to);
    this.num = from / g;                    // output k sits at input k * num / den
    this.den = to / g;
    // Cut a little under the lower Nyquist, in cycles per input sample.
    const cutoff = 0.46 * Math.min(from, to) / from;
    this.half = Math.ceil(ZEROS / (2 * cutoff));
    this.taps = 2 * this.half;
    this.phases = Math.min(this.den, MAX_PHASES);
    this.table = new Float32Array(this.phases * this.taps);
    for (let p = 0; p < this.phases; p++) {
      const frac = p / this.phases;
      let sum = 0;
      for (let j = 0; j < this.taps; j++) {
        const x = j - this.half + 1 - frac;                 // input samples from the output's place
        const t = Math.PI * 2 * cutoff * x;
        const sinc = t === 0 ? 1 : Math.sin(t) / t;
        const w = x / this.half;                            // -1..1 across the kernel
        // Blackman: small enough side lobes that what folds back is under the noise of 16 bits.
        const window = Math.abs(w) >= 1 ? 0 : 0.42 + 0.5 * Math.cos(Math.PI * w) + 0.08 * Math.cos(2 * Math.PI * w);
        sum += this.table[p * this.taps + j] = 2 * cutoff * sinc * window;
      }
      for (let j = 0; j < this.taps; j++) this.table[p * this.taps + j] /= sum;     // a level stays a level
    }
    // What has been given and not yet left behind, after half - 1 samples of silence before
    // the first: buf[0] is input sample `at - half + 1` for the next output's whole part `at`.
    this.buf = new Float32Array(this.half - 1);
    this.rem = 0;                           // the next output's place past buf's start, in den-ths
  }

  /** Any amount of input; returns what it yields at the output rate (maybe nothing yet). */
  process(input) {
    const { taps, den, num, phases, table } = this;
    const buf = new Float32Array(this.buf.length + input.length);
    buf.set(this.buf);
    buf.set(input, this.buf.length);
    const out = new Float32Array(Math.max(0, Math.ceil((buf.length - taps + 1) * den / num) + 1));
    let n = 0, at = 0, rem = this.rem;
    while (at + taps <= buf.length) {
      const row = (den === phases ? rem : Math.floor(rem * phases / den)) * taps;
      let v = 0;
      for (let j = 0; j < taps; j++) v += buf[at + j] * table[row + j];
      out[n++] = v;
      rem += num;
      at += Math.floor(rem / den);
      rem %= den;
    }
    this.buf = buf.slice(at);               // at <= buf.length: a step is far shorter than the kernel
    this.rem = rem;
    return out.subarray(0, n);
  }

  /** The input is over: what the last samples still yield. */
  flush() {
    return this.process(new Float32Array(this.half));
  }
}
