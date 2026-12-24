/**
 * A recitation checked live in a page: the microphone, the engine in a worker, and callbacks
 * on the main thread. The web's TasmeeChecker (the Kotlin and Swift packages have the same).
 *
 *     import { LiveChecker } from "tasmee/live";
 *     const checker = await LiveChecker.create({
 *       sura: 1, first: 1, last: 7,
 *       onProgress: (ayahs, currentAyah) => render(ayahs),
 *       onComplete: (ayahs) => ...,
 *       onError: (reason) => ...,       // "mic-unavailable", "mic-silent", "engine-crashed"
 *     });
 *     button.onclick = () => checker.start();      // from a click: browsers require it
 *     ...
 *     checker.stop();        // the last take is finished and graded
 *     checker.release();
 */
import { openMicrophone } from "./mic.js";

const href = (source) => (source instanceof URL ? source.href : source);

let lastId = 0;

export class LiveChecker {
  /**
   * Loads the engine and opens the passage: ayat first..last of sura (last omitted: to the
   * end of the sura). Resolves once it can listen; rejects when the model cannot be loaded
   * or the span table has none of the ayat.
   *
   * options.files: { wasm, wasmNoSimd, model, spans }: where each file is served, when not
   * next to this module (URLs or bytes). options.worker: a Worker already running worker.js,
   * shared by several checkers. options.worklet: where mic-worklet.js is served.
   */
  static async create(options) {
    const checker = new LiveChecker(options);
    try {
      await checker._open();
    } catch (e) {
      checker.release();          // the worker it started is not left running
      throw e;
    }
    return checker;
  }

  constructor(options) {
    this._options = options;
    this._id = ++lastId;
    this._mic = null;
    this._starting = false;
    this._released = false;
    this._waiting = [];
    this._lastError = "";
    /** The session as it stands. */
    this.ayahs = [];
    /** The index, in ayahs, of the ayah the reciter is on. */
    this.currentAyah = 0;
    /** Every ayah is complete. */
    this.done = false;
    /** Filled when the engine has loaded: its version and kernels ("simd128" or "portable"). */
    this.engine = null;
  }

  /** The microphone is open. */
  get isRunning() { return this._mic !== null || this._starting; }

  async _open() {
    const o = this._options;
    this._ownWorker = !o.worker;
    this._worker = o.worker ?? new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    this._listener = ({ data }) => this._message(data);
    this._worker.addEventListener("message", this._listener);
    const crashed = (e) => this._fail(new Error(e.message || "the tasmee worker could not start"));
    this._worker.addEventListener("error", crashed, { once: true });
    if (this._ownWorker) {
      const files = Object.fromEntries(Object.entries(o.files ?? {}).map(([k, v]) => [k, href(v)]));
      this._worker.postMessage({ type: "load", options: files });
      this.engine = await this._reply("loaded");
    }
    this._worker.postMessage({ type: "open", id: this._id, sura: o.sura, first: o.first ?? 1, last: o.last ?? 0, follow: o.follow, keepOpen: o.keepOpen });
    await this._reply("state");
    this._worker.removeEventListener("error", crashed);
  }

  /** Open the microphone and listen. Call it from a click or a key press. */
  async start() {
    if (this._released || this.done || this.isRunning) return;
    this._starting = true;
    try {
      const mic = await openMicrophone((samples) => this.feed(samples), { worklet: this._options.worklet, deviceId: this._options.deviceId });
      if (this._released || !this._starting) return mic.close();       // stopped while the browser asked
      this._mic = mic;
      this._options.onListening?.();
    } catch (e) {
      this._options.onError?.("mic-unavailable", e);
    } finally {
      this._starting = false;
    }
  }

  /** Close the microphone. What was still being heard is finished, graded and reported. */
  stop() {
    this._starting = false;
    const was = this._mic;
    this._mic = null;
    was?.close();
    if (was && !this._released) this._worker.postMessage({ type: "end", id: this._id });
  }

  /** Audio from somewhere other than the microphone: 16 kHz mono Float32Array, any amount. */
  feed(samples) {
    if (this._released || this.done) return;
    this._worker.postMessage({ type: "feed", id: this._id, samples });
  }

  /** The audio fed by hand is over: resolves when the last take has been graded. */
  async end() {
    if (this._released) return this.ayahs;
    this._worker.postMessage({ type: "end", id: this._id });
    await this._reply("ended");
    return this.ayahs;
  }

  /** Grade a transcript in the phoneme script in place of audio. */
  hear(phonemes, final = true) {
    if (!this._released) this._worker.postMessage({ type: "hear", id: this._id, phonemes, final });
  }

  /** Close everything. Nothing is reported afterwards. */
  release() {
    if (this._released) return;
    this.stop();
    this._released = true;
    this._worker.postMessage({ type: "close", id: this._id });
    this._worker.removeEventListener("message", this._listener);
    if (this._ownWorker) this._worker.terminate();
    this._fail(new Error("released"));
  }

  _reply(type) {
    return new Promise((resolve, reject) => this._waiting.push({ type, resolve, reject }));
  }

  _fail(error) {
    for (const w of this._waiting.splice(0)) w.reject(error);
  }

  _message(m) {
    if (this._released || (m.id !== undefined && m.id !== this._id)) return;
    const o = this._options;
    if (m.type === "failed") {
      if (this._waiting.length) return this._fail(new Error(m.message));
      this.stop();
      return o.onError?.("engine-crashed", new Error(m.message));
    }
    if (m.type === "state") {
      if (m.changed) {
        this.ayahs = m.ayahs;
        this.currentAyah = m.currentAyah;
      }
      const opening = this._waiting.some((w) => w.type === "state");
      if (!opening) {
        o.onLevel?.(m.level, m.speech);
        if (m.changed) o.onProgress?.(this.ayahs, this.currentAyah);
        if (m.error !== this._lastError) {
          this._lastError = m.error;
          if (m.error) {
            this.stop();                 // a microphone that hears nothing, or an engine that is gone
            o.onError?.(m.error);
          }
        }
        if (m.done && !this.done) {
          this.done = true;
          this.stop();
          o.onComplete?.(this.ayahs);
        }
      }
    }
    const at = this._waiting.findIndex((w) => w.type === m.type);
    if (at >= 0) this._waiting.splice(at, 1)[0].resolve(m);
  }
}
