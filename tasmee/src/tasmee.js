/**
 * Tasmee for the web: the C engine (../../c) as WebAssembly, behind the same small API the
 * Python package has. No dependencies; runs in a browser, a worker and Node.
 *
 *     import { Tasmee } from "tasmee";
 *     const tasmee = await Tasmee.load();
 *     const checker = tasmee.checker(1);                  // al-Fatiha, every ayah
 *     if (checker.feed(samples)) show(checker.ayahs);     // 16 kHz mono Float32Array, as it arrives
 *     checker.end();
 *
 * The engine takes about 30 ms of every 640 ms of audio, on the thread that feeds it: in a
 * page, run it in a worker (live.js does, with the microphone).
 */

export const RATE = 16000;
/** The engine counts its rules in 100 ms chunks, as a microphone delivers them. */
export const CHUNK = RATE / 10;
/**
 * A whole recording is given a second of silence first: one cut right at the first sound gives
 * the voice gate no room noise to measure (a microphone always does).
 */
export const LEAD_SECONDS = 1;

const STATUS = ["pending", "current", "correct", "harakat", "wrong"];
const REASON = [null, "vowel", "madd", "ghunnah", "qalqalah"];
const KIND = ["partial", "final", "level", "error"];
const LOCATE = ["found", "listening", "ambiguous", "gave-up"];

// The structures of c/include/tasmee.h as wasm32 lays them out; src/glue.c pins every offset.
const EVENT_BYTES = 24, AYAH_BYTES = 16, WORD_BYTES = 20, LOCATE_BYTES = 20;

const isNode = typeof process !== "undefined" && !!process.versions?.node && typeof window === "undefined" &&
  typeof importScripts === "undefined";

/** The bytes of a URL, a path (Node), a Response or a buffer. */
async function bytesOf(source) {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  if (typeof Response !== "undefined" && source instanceof Response) {
    if (!source.ok) throw new Error(`${source.url}: HTTP ${source.status}`);
    return new Uint8Array(await source.arrayBuffer());
  }
  const remote = /^(https?|blob|data):/i.test(String(source));
  if (isNode && !remote) {
    const { readFile } = await import("node:fs/promises");
    return new Uint8Array(await readFile(source));     // a path or a file: URL
  }
  return bytesOf(await fetch(source));
}

const packaged = (name) => new URL("../dist/" + name, import.meta.url);

/** Any audio the API takes, as float samples. */
function floats(audio) {
  if (audio instanceof Float32Array) return audio;
  if (audio instanceof Int16Array) {
    const out = new Float32Array(audio.length);
    for (let i = 0; i < audio.length; i++) out[i] = audio[i] / 32768;
    return out;
  }
  if (Array.isArray(audio) || audio instanceof Float64Array) return Float32Array.from(audio);
  throw new TypeError("audio must be a Float32Array (-1..1) or an Int16Array, 16 kHz mono");
}

/**
 * The samples of a 16 kHz mono 16-bit WAV file. Anything else is refused: the model hears
 * 16 kHz only (ffmpeg -i in -ar 16000 -ac 1 -c:a pcm_s16le out.wav).
 */
export function decodeWav(file) {
  const b = file instanceof Uint8Array ? file : new Uint8Array(file);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (at) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
  if (b.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let format = null;
  for (let at = 12; at + 8 <= b.length;) {
    const id = tag(at), size = v.getUint32(at + 4, true);
    if (id === "fmt " && at + 24 <= b.length) {
      format = { code: v.getUint16(at + 8, true), channels: v.getUint16(at + 10, true),
                 rate: v.getUint32(at + 12, true), bits: v.getUint16(at + 22, true) };
    } else if (id === "data") {
      if (!format) throw new Error("WAV: no format before the data");
      // 0xFFFE is the extensible format; its sample type sits further in, PCM in every file met.
      if ((format.code !== 1 && format.code !== 0xFFFE) || format.rate !== RATE || format.channels !== 1 || format.bits !== 16) {
        throw new Error(`need 16 kHz mono 16-bit WAV, got ${format.rate} Hz, ${format.channels} channel(s), ${format.bits}-bit`);
      }
      const n = Math.min(size, b.length - at - 8) >> 1;
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = v.getInt16(at + 8 + 2 * i, true) / 32768;
      return out;
    }
    at += 8 + size + (size & 1);
  }
  throw new Error("WAV: no data chunk");
}

/** The module's memory and the few conversions everything below shares. */
class Native {
  constructor(instance) {
    this.x = instance.exports;
    this.memory = this.x.memory;
    this.x._initialize?.();
    this.out = this.x.malloc(64);           // where a call writes what it returns by pointer
    this.audio = 0;                         // a buffer for samples on their way in
    this.audioCap = 0;
  }

  // Memory can grow in any call, and a view from before does not see it: always ask again.
  get u8() { return new Uint8Array(this.memory.buffer); }
  get i32() { return new Int32Array(this.memory.buffer); }
  get u32() { return new Uint32Array(this.memory.buffer); }
  get f32() { return new Float32Array(this.memory.buffer); }

  alloc(bytes) {
    const p = this.x.malloc(Math.max(bytes, 1));
    if (!p) throw new Error("tasmee: out of memory");
    return p;
  }

  /** A string as code points in the module's memory: [pointer, count]. Free the pointer. */
  cps(text) {
    const points = Array.from(String(text), (c) => c.codePointAt(0));
    const p = this.alloc(4 * points.length);
    this.u32.set(points, p >> 2);
    return [p, points.length];
  }

  str(p, n) {
    if (!p || n <= 0) return "";
    const points = this.u32.subarray(p >> 2, (p >> 2) + n);
    let out = "";
    for (let i = 0; i < n; i += 4096) out += String.fromCodePoint(...points.subarray(i, i + 4096));
    return out;
  }

  /** A NUL-terminated ASCII string of the library's own (an error, a name). */
  cstr(p) {
    if (!p) return "";
    const u8 = this.u8;
    let end = p;
    while (u8[end]) end++;
    return String.fromCharCode(...u8.subarray(p, end));
  }

  /** Copies samples in; the pointer is good until the next call of this. */
  samples(f, at, n) {
    if (n > this.audioCap) {
      if (this.audio) this.x.free(this.audio);
      this.audioCap = Math.max(n, 4 * CHUNK);
      this.audio = this.alloc(4 * this.audioCap);
    }
    this.f32.set(at === 0 && n === f.length ? f : f.subarray(at, at + n), this.audio >> 2);
    return this.audio;
  }
}

// Frees what a dropped object still holds in the module. free() is the way; this is the net.
const dropped = typeof FinalizationRegistry === "undefined" ? null :
  new FinalizationRegistry(({ owner, free, p }) => { if (!owner.closed) free(p); });

class Handle {
  constructor(owner, p, free) {
    this._owner = owner;
    this._n = owner._native;
    this._p = p;
    this._free = free;
    dropped?.register(this, { owner, free, p }, this);
  }

  /** Release the native side now. The object is unusable afterwards. */
  free() {
    if (!this._p) return;
    dropped?.unregister(this);
    if (!this._owner.closed) this._free(this._p);
    this._p = 0;
  }

  _live() {
    if (!this._p || this._owner.closed) throw new Error("tasmee: used after free()");
    return this._p;
  }
}

/**
 * A recitation of ayat first..last of a sura, graded as it is heard. Feed audio as it arrives
 * and finish with end(); ayahs is the session as it stands, done is true once every ayah is
 * complete. hear() grades a transcript in the phoneme script instead of audio.
 */
export class Checker extends Handle {
  constructor(owner, sura, first, last, lastWords) {
    const n = owner._native;
    const p = n.x.tsm_checker_new(owner._model, owner._table, sura, first, last ?? 0);
    if (!p) throw new RangeError(`no ayat ${sura}:${first}${last ? "-" + last : "..."} in the span table`);
    super(owner, p, n.x.tsm_checker_free);
    this.sura = sura;
    this._ayahs = null;
    this._expected = this._session((a, w) => {
      const at = n.x.tsm_checker_expected(p, a, w, n.out);
      return n.str(at, n.i32[n.out >> 2]);
    });
    if (lastWords) {
      // The mushaf text of each ayah's last word: read only to know that it ends in a ta
      // marbuta, which is stopped on with a ha.
      this._expected.forEach((ayah, a) => {
        const [text, count] = n.cps(lastWords(ayah.number, ayah.words.length - 1) ?? "");
        n.x.tsm_checker_set_last_word(p, a, text, count);
        n.x.free(text);
      });
    }
  }

  /** Audio as it arrives, any amount: 16 kHz mono. Returns whether the session changed. */
  feed(audio) {
    const p = this._live(), f = floats(audio);
    return this._changed(this._n.x.tsm_checker_feed(p, this._n.samples(f, 0, f.length), f.length));
  }

  /** The audio is over: the open take is finished and judged. */
  end() {
    return this._changed(this._n.x.tsm_checker_end(this._live()));
  }

  /** Grade a transcript (a partial or a final) as the audio's text would be graded. */
  hear(phonemes, final = true) {
    const p = this._live(), [text, count] = this._n.cps(phonemes);
    const changed = this._n.x.tsm_checker_hear(p, text, count, final ? 1 : 0);
    this._n.x.free(text);
    return this._changed(changed);
  }

  /** The session as it stands: a fresh array whenever it changed. */
  get ayahs() {
    if (!this._ayahs) {
      const n = this._n, i32 = n.i32, u8 = n.u8, u32 = n.u32;
      this._ayahs = this._session((a, w, word) => {
        const status = i32[word >> 2];
        return {
          index: w,
          expected: this._expected[a].words[w],
          status: STATUS[status],
          reason: status === 3 ? REASON[i32[(word + 4) >> 2]] ?? null : null,
          heard: n.str(u32[(word + 12) >> 2], i32[(word + 16) >> 2]),
          excluded: u8[word + 8] !== 0,
        };
      });
    }
    return this._ayahs;
  }

  /** Every ayah is complete: nothing fed after this is heard. */
  get done() { return this._n.x.tsm_checker_done(this._live()) !== 0; }

  /** The index, in ayahs, of the ayah the reciter is on. */
  get currentAyah() { return this._n.x.tsm_checker_current_ayah(this._live()); }

  /** "", "mic-silent" (ten seconds of near-silence from the start) or "engine-crashed". */
  get error() { return this._n.cstr(this._n.x.tsm_checker_error(this._live())); }

  /** The latest level 0..1 and whether the gate hears a voice: for a meter. */
  get level() {
    const n = this._n, level = n.x.tsm_checker_level(this._live(), n.out);
    return { level, speech: n.u8[n.out] !== 0 };
  }

  _changed(changed) {
    if (changed) this._ayahs = null;
    return changed !== 0;
  }

  /** The session's ayahs, each word made by word(ayah index, word index, its address). */
  _session(word) {
    const n = this._n, s = n.x.tsm_checker_session(this._p);
    const ayahs = n.u32[s >> 2], count = n.i32[(s + 4) >> 2];
    const out = [];
    for (let a = 0; a < count; a++) {
      const at = ayahs + AYAH_BYTES * a;
      const number = n.i32[at >> 2], complete = n.u8[at + 4] !== 0;
      const words = n.u32[(at + 8) >> 2], nWords = n.i32[(at + 12) >> 2];
      const list = [];
      for (let w = 0; w < nWords; w++) list.push(word(a, w, words + WORD_BYTES * w));
      out.push({ number, complete, words: list });
    }
    return out;
  }
}

/**
 * The model and its take rules over a stream of audio. A take opens on the first audio and
 * ends after about a second of quiet once the model has stopped writing; its text then
 * arrives as a final. While it is open every change arrives as a cumulative partial.
 */
export class Recognizer extends Handle {
  constructor(owner) {
    if (!owner._model) throw new Error("tasmee: loaded without the model");
    const n = owner._native, p = n.x.tsm_engine_new(owner._model);
    if (!p) throw new Error("tasmee: out of memory");
    super(owner, p, n.x.tsm_engine_free);
    this._left = new Float32Array(0);
    this._event = n.alloc(EVENT_BYTES);
  }

  free() {
    if (this._p && !this._owner.closed) this._n.x.free(this._event);
    super.free();
  }

  /** Any amount of audio; the engine is given it 100 ms at a time. */
  feed(audio) {
    const p = this._live(), f = floats(audio), events = [];
    let samples = f;
    if (this._left.length) {
      samples = new Float32Array(this._left.length + f.length);
      samples.set(this._left);
      samples.set(f, this._left.length);
    }
    let at = 0;
    for (; samples.length - at >= CHUNK; at += CHUNK) {
      this._n.x.tsm_engine_feed(p, this._n.samples(samples, at, CHUNK), CHUNK);
      this._poll(events);
    }
    this._left = samples.slice(at);
    return events;
  }

  /** The audio is over: the open take, if any, is finished as a final. */
  end() {
    const p = this._live(), events = [];
    if (this._left.length) {
      this._n.x.tsm_engine_feed(p, this._n.samples(this._left, 0, this._left.length), this._left.length);
      this._left = new Float32Array(0);
      this._poll(events);
    }
    this._n.x.tsm_engine_end(p);
    this._poll(events);
    return events;
  }

  /** The reciter moved on to the next ayah: the take is cut at its next pause. */
  resetAyah() { this._n.x.tsm_engine_reset_ayah(this._live()); }

  _poll(events) {
    const n = this._n, e = this._event;
    while (n.x.tsm_engine_poll(this._p, e)) {
      const kind = KIND[n.i32[e >> 2]];
      if (kind === "partial" || kind === "final") events.push({ kind, text: n.str(n.u32[(e + 4) >> 2], n.i32[(e + 8) >> 2]) });
      else if (kind === "level") events.push({ kind, level: n.f32[(e + 12) >> 2], speech: n.u8[e + 16] !== 0 });
      else events.push({ kind, reason: n.cstr(n.u32[(e + 20) >> 2]) });
    }
  }
}

/** Finds where in the mushaf a recitation is, from what has been heard of it. */
export class Locator extends Handle {
  constructor(owner) {
    const n = owner._native, p = n.x.tsm_locator_from_table(owner._table);
    if (!p) throw new Error("tasmee: out of memory");
    super(owner, p, n.x.tsm_locator_free);
  }

  /**
   * Search with everything heard so far, in the phoneme script (whitespace ignored). It reads
   * the whole mushaf: tens of milliseconds, so not on a page's main thread.
   */
  locate(heard) {
    const n = this._n, p = this._live(), [text, count] = n.cps(heard);
    const r = n.alloc(LOCATE_BYTES);
    n.x.tsm_locator_locate(r, p, text, count);
    const i32 = n.i32, kind = LOCATE[i32[r >> 2]];
    const out = kind !== "found" ? { kind } :
      { kind, sura: i32[(r + 4) >> 2], ayah: i32[(r + 8) >> 2], word: i32[(r + 12) >> 2], heardStart: i32[(r + 16) >> 2] };
    n.x.free(r);
    n.x.free(text);
    return out;
  }
}

export class Tasmee {
  /**
   * Loads the engine, the model (25 MB) and the span table (1.8 MB). Each of wasm, wasmNoSimd,
   * model and spans is a URL, a path (Node), a Response or the bytes; by default the files this
   * package carries in dist/. model: null loads no model: such an instance grades transcripts
   * (Checker.hear) and locates, and cannot hear audio.
   */
  static async load(options = {}) {
    let wasm = await bytesOf(options.wasm ?? packaged("tasmee.wasm"));
    // A browser from before WebAssembly SIMD cannot compile the first; the second is the same
    // code without it, and gives the same bits.
    if (!WebAssembly.validate(wasm)) wasm = await bytesOf(options.wasmNoSimd ?? packaged("tasmee-nosimd.wasm"));
    const { instance } = await WebAssembly.instantiate(wasm, { env: { emscripten_notify_memory_growth() {} } });
    const n = new Native(instance);

    let model = 0, modelData = 0;
    if (options.model !== null) {
      const bytes = await bytesOf(options.model ?? packaged("model.tsm"));
      modelData = n.alloc(bytes.length);
      n.u8.set(bytes, modelData);
      n.u32[n.out >> 2] = 0;
      model = n.x.tsm_model_from_memory(modelData, bytes.length, 0, n.out);     // 0: it reads our copy in place
      if (!model) throw new Error("model.tsm: " + (n.cstr(n.u32[n.out >> 2]) || "cannot load the model"));
    }
    const json = await bytesOf(options.spans ?? packaged("word_spans.json"));
    const text = n.alloc(json.length);
    n.u8.set(json, text);
    const table = n.x.tsm_table_parse(text, json.length);
    n.x.free(text);
    if (!table) throw new Error("word_spans.json is damaged");
    return new Tasmee(n, model, modelData, table);
  }

  constructor(native, model, modelData, table) {
    this._native = native;
    this._model = model;
    this._modelData = modelData;
    this._table = table;
    this.closed = false;
    /** The library's version, e.g. "0.4.7". */
    this.version = native.cstr(native.x.tsm_version());
    /** The kernels this build runs: "simd128" or "portable". */
    this.kernels = native.cstr(native.x.tsm_kernels());
    /** Ayat in the span table. */
    this.ayat = native.x.tsm_table_size(table);
  }

  /**
   * A checker for ayat first..last of a sura (last omitted: to the end of the sura).
   * lastWords(ayah number, word index) may give the mushaf text of an ayah's last word.
   */
  checker(sura, first = 1, last = 0, { lastWords } = {}) {
    this._live();
    return new Checker(this, sura, first, last, lastWords);
  }

  recognizer() {
    this._live();
    return new Recognizer(this);
  }

  locator() {
    this._live();
    return new Locator(this);
  }

  /** Grade a whole recording of ayat first..last. For audio as it arrives, use a checker. */
  check(audio, sura, first = 1, last = 0, options) {
    const c = this.checker(sura, first, last, options);
    try {
      c.feed(new Float32Array(RATE * LEAD_SECONDS));
      c.feed(audio);
      c.end();
      return c.ayahs;
    } finally {
      c.free();
    }
  }

  /** Every take heard in a whole recording, in the phoneme script. */
  transcribe(audio) {
    const r = this.recognizer();
    try {
      const events = [...r.feed(new Float32Array(RATE * LEAD_SECONDS)), ...r.feed(audio), ...r.end()];
      return events.filter((e) => e.kind === "final").map((e) => e.text);
    } finally {
      r.free();
    }
  }

  /** Phoneme script as readable Arabic. */
  readable(phonemes) {
    const n = this._live(), [text, count] = n.cps(phonemes);
    const buf = n.alloc(12);
    n.u32.fill(0, buf >> 2, (buf >> 2) + 3);
    n.x.tsm_text_readable(text, count, buf);
    const out = n.str(n.u32[buf >> 2], n.i32[(buf + 4) >> 2]);
    n.x.tsm_buf_free(buf);
    n.x.free(buf);
    n.x.free(text);
    return out;
  }

  /** Release the model and the table. Every checker and recognizer made from this dies with it. */
  free() {
    if (this.closed) return;
    this.closed = true;
    const x = this._native.x;
    x.tsm_table_free(this._table);
    if (this._model) x.tsm_model_free(this._model);
    if (this._modelData) x.free(this._modelData);
  }

  _live() {
    if (this.closed) throw new Error("tasmee: used after free()");
    return this._native;
  }
}
