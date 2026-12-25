// The engine in a worker: a page's main thread never waits for the model. live.js is the
// other end; the messages are its private protocol.
import { Tasmee } from "./tasmee.js";
import { Follower } from "./follow.js"; // added: follows the reciter back to an earlier place

let tasmee = null;
const checkers = new Map();
let spansUrl = null; // word_spans.json, as the follower needs it to resume at a word he went back to
let spansTable = null;

async function spans() {
  if (!spansTable && spansUrl) {
    try { spansTable = await (await fetch(spansUrl)).json() } catch { spansTable = null } // no table: restart at the ayah only
  }
  return spansTable
}

function state(id, c, changed) {
  const { level, speech } = c.level;
  postMessage({
    type: "state", id, changed, ayahs: changed ? c.ayahs : undefined, currentAyah: c.currentAyah,
    done: c.done, error: c.error, level, speech,
  });
}

async function handle(m) {
  switch (m.type) {
    case "load":
      tasmee = await Tasmee.load(m.options);
      spansUrl = m.options?.files?.spans ?? null;
      postMessage({ type: "loaded", version: tasmee.version, kernels: tasmee.kernels });
      break;
    case "open": {
      const table = m.follow ? await spans() : null;
      const c = m.follow ? new Follower(tasmee, m.sura, m.first, m.last, m.follow === 'fast' ? { unsure: false, maybe: false } : undefined, table) : tasmee.checker(m.sura, m.first, m.last);
      if (m.keepOpen) c.keepOpen = true; // the app ends the passage itself (red words left at the end)
      checkers.set(m.id, c);
      state(m.id, c, true);
      break;
    }
    case "feed": {
      const c = checkers.get(m.id);
      if (c) state(m.id, c, c.feed(m.samples));
      break;
    }
    case "end": {
      const c = checkers.get(m.id);
      if (c) state(m.id, c, c.end());
      postMessage({ type: "ended", id: m.id });
      break;
    }
    case "hear": {
      const c = checkers.get(m.id);
      if (c) state(m.id, c, c.hear(m.phonemes, m.final));
      break;
    }
    case "close":
      checkers.get(m.id)?.free();
      checkers.delete(m.id);
      break;
  }
}

// One at a time, in the order they came: "load" waits for the network and the rest must not overtake it.
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(() => handle(data)).catch((e) => {
    postMessage({ type: "failed", id: data.id, during: data.type, message: String(e?.message ?? e) });
  });
};
