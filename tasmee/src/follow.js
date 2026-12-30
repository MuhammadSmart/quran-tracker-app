// Follows the reciter back (added for this app; not part of the Tasmee engine). Tasmee's checker reads going back
// to an earlier place mid-passage as going on, and marks the next words wrong while the words it hears are the
// earlier ones. This wraps a checker with the same interface: when the words heard in place of a run of fresh
// wrong words are the passage's own earlier words, it starts a new checker at that ayah and gives it the last few
// seconds of audio again. A word marked wrong and later heard right stays right (corrected), so a repeat clears it.
//
// A checker can only be opened at an ayah, never at a word inside one, so a restart at the ayah's first word is
// only right when he went back to that first word. Going back to the word he slipped on (Dec 25 2026) is now
// handled too: when he says a red word behind his place again, the new checker is first told the ayah's own words
// before that one (the span table's phonemes, prime()) and only then hears the audio from the moment he went back,
// so it judges his correction at the word he went back to instead of reading it as the ayah's opening.
const RATE = 16000
const KEEP = 12 * RATE // audio kept for a restart or a trial
const REPLAY = 6 * RATE // how much of it a new checker hears again
const FRESH = 3 * RATE // only wrong marks this recent can be a going back
const MIN_MATCH = 7 // letters of earlier text that must be heard in the run (about two words)
const UNSURE = 3 * RATE // after the checker's place moved back, fresh wrong marks wait this long before they show
const STUCK = 2.5 * RATE // he speaks but the checker's place hasn't moved this long: it may be ignoring a repeat
const TAIL = 40 // letters of what he just said kept to see which words he is going back to
const BACK_WORDS = 2 // a red word, or the word or two before it, is where a going back may start
const NEAR = 20 // words behind his place a red word can still be gone back to

// Letters only: no harakat, no spaces, one form of alef/ya/ta marbuta, so the heard and the expected compare.
const skel = (s) => s.normalize('NFC').replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0640\s]/g, '').replace(/[أإآٱءؤئ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')

// Longest prefix of text (at least MIN_MATCH long) found anywhere in heard; 0 if none.
function prefixIn(heard, text) {
  let lo = 0
  for (let L = MIN_MATCH; L <= text.length; L++) { if (heard.includes(text.slice(0, L))) lo = L; else break }
  return lo
}

// The first 4+ letters of text found in heard.
const prefixIn4 = (heard, text) => text.length >= 4 && heard.includes(text.slice(0, 4))

// A breath: a run of near-silence this long is a pause the engine cuts its take at, and a word that straddles the cut
// comes back red although he said it. (Measured Dec 26 2026: 4 of 4 such reds on real recitation were the cut's.)
const BREATH = Math.round(0.15 * RATE) // samples
const BREATH_LEVEL = 0.12 // of the loud level of what is around it
const AFTER_BREATH = 1.5 * RATE // a red word this soon after a breath may be the cut's, not his

// Which red words a second listen may clear: only those a breath can explain, and only when the ayah heard again with
// the breaths taken out came out wholly clean. reds: [{key, at}] (at: the sample count when the mark appeared);
// silences: [{at, len}] in the same sample counts; clean: true when the re-heard ayah had no wrong word at all.
export function clearsFromRehear({ reds, silences, clean }) {
  if (!clean) return []
  const out = []
  for (const r of reds) {
    for (const b of silences) {
      const end = b.at + b.len
      if (r.at >= end - 0.1 * RATE && r.at - end <= AFTER_BREATH) { out.push(r.key); break }
    }
  }
  return out
}

export class Follower {
  static hold = { unsure: true, maybe: true } // fresh wrong marks wait while he may be going back
  // hold: whether fresh wrong marks wait while he may be going back. The app turns both off, so «قف» on a real
  // slip is as quick as before (Juz 29 test); the test page, with no «قف», keeps them to show fewer passing marks.
  constructor(tasmee, sura, first = 1, last = 0, hold = Follower.hold, spans = null) {
    // spans: word_spans.json as parsed ({"67:1": {p, cuts}}), so a going back can be resumed at a word. Without it
    // a restart still works, from the ayah's first word only.
    Object.assign(this, { tasmee, sura, first, last, hold, spans })
    this.c = tasmee.checker(sura, first, last)
    this.r = tasmee.recognizer() // what he says, as text: where he went back to (an earlier ayah's start heard again)
    this.said = ''; this.part = ''; this.letters = 0; this.seen = new Set()
    this._heads = null
    this.from = first
    this.frozen = new Map() // ayah number -> words, for ayat before this.from
    this.ring = new Float32Array(KEEP); this.fill = 0
    this.fed = 0 // samples fed in all
    this.wrongAt = {} // word key -> sample count when it turned wrong
    this.fixed = new Set() // word keys marked wrong and later heard right
    this.wasWrong = new Set()
    this.prev = new Map() // every ayah's words as they stood at the last restart
    this.restarts = 0
    this.cursor = -1; this.backAt = -Infinity // where the checker is, and when its place last moved back
    this.skipBefore = null // after a restart found mid-ayah: words before it there were not said again
    this.view = null
    this.spokeAt = this.movedAt = this.quietFrom = -Infinity
    this.slips = new Map() // word key -> what was heard: marked wrong before he went back, so a real slip
    this.hist = [] // [samples fed, checker place] as it moved
    this.starts = [] // where he may have gone back from: after a pause, or where wrong marks began; each tried twice
    this.started = false // two words of the passage have been heard right
    this.ended = false
    this.resumed = new Set() // a going back already followed: the transcript position it was followed at
  }

  get done() { return !this.keepOpen && this.c.done }
  get error() { return this.c.error }
  get level() { return this.c.level }
  get currentAyah() { const n = this.c.ayahs[this.c.currentAyah]?.number; return Math.max(0, this.ayahs.findIndex((y) => y.number === n)) }

  feed(audio) {
    const x = audio instanceof Float32Array ? audio : Float32Array.from(audio, (v) => (audio instanceof Int16Array ? v / 32768 : v))
    this._keep(x)
    this._breaths(x)
    this.fed += x.length
    const was = this.fed - x.length - this.backAt < UNSURE
    let changed = this.c.feed(x)
    let spoke = false // the recognizer heard something in this audio
    for (const ev of this.r.feed(x)) {
      const h = skel(this.tasmee.readable(ev.text))
      if (ev.kind === 'partial') { this.part = h; spoke = true }
      else if (ev.kind === 'final') { this.said = (this.said + h).slice(-120); this.letters += h.length; this.part = ''; spoke = true }
    }
    this._heardStart()
    // The engine stops hearing once every ayah of the passage is complete (its level then reads 0 for good), so its
    // level is no sign that he stopped: the recognizer is. A going back is followed whenever the recognizer hears him,
    // including after the last ayah was reported with red words (his report, Dec 25 2026: nothing he re-read could
    // fix them, because the checker was done and the resume never ran).
    if (spoke && this._resume()) changed = true
    if (this._confirm()) changed = true
    if (changed) {
      this.view = null
      const cur = this._cursor()
      if (cur >= 0 && cur < this.cursor) this.backAt = this.fed
      if (cur >= 0 && cur !== this.cursor) { this.movedAt = this.fed; this.hist.push([this.fed, cur]); if (this.hist.length > 200) this.hist.shift() }
      // he finished an ayah: if he says it again right away (to fix or to remember), the repeat starts about here
      if (cur >= 0 && this.cursor >= 0 && Math.floor(cur / 1000) > Math.floor(this.cursor / 1000)) this._start(this.fed - x.length - 1.5 * RATE, cur)
      if (cur >= 0) this.cursor = cur
      this._look()
    }
    if (this.c.level?.speech) {
      if (this.fed - this.spokeAt >= 0.4 * RATE) this._start(this.onset = this.fed - x.length - 0.3 * RATE) // speech after a pause
      this.spokeAt = this.fed
    }
    if (this._probeAll()) changed = true
    if (this._rehear()) changed = true
    if (was && this.fed - this.backAt >= UNSURE) { this.view = null; changed = true } // held marks show now
    return changed
  }

  end() { const ch = this.c.end(); this._confirm(); this.backAt = -Infinity; this.view = null; this.ended = true; return ch }

  _cursor() {
    let k = 0
    for (const y of this.c.ayahs) for (const w of y.words) { if (w.status === 'current') return y.number * 1000 + w.index; k++ }
    return -1
  }
  hear(p, final = true) { const ch = this.c.hear(p, final); this.view = null; return ch }
  free() { this.c.free(); this.r.free() }

  // The start of an ayah he already passed, heard again: try him there (one probe, for that ayah only).
  _heardStart() {
    if (!this._heads) { // each ayah's opening words, enough to tell it from the other ayat (look-alikes share their first words)
      const all = this.ayahs.map((y) => y.words.map((w) => skel(w.expected)))
      this._heads = {}
      this.ayahs.forEach((y, i) => {
        let p = ''
        for (const w of all[i]) {
          p += w
          if (p.length >= 7 && !all.some((o, j) => j !== i && o.join('').startsWith(p))) { this._heads[y.number] = p; break }
        }
      })
    }
    const tail = (this.said + this.part).slice(-60), base = this.letters + this.part.length - tail.length
    const cur = this.c.ayahs[this.c.currentAyah]?.number ?? this.from
    let best = null
    for (const y of this.ayahs) {
      if (y.number > cur) break
      const p = this._heads[y.number]
      if (!p) continue
      const at = tail.lastIndexOf(p)
      if (at >= 0 && (!best || at > best.at)) best = { n: y.number, at }
    }
    if (!best) return
    const key = `${best.n}:${base + best.at}`
    if (this.seen.has(key)) return
    this.seen.add(key)
    this._start(this.fed - 3 * RATE, undefined, best.n) // where he was when this stretch began
  }

  // How far his own words reach ahead of the checker's place: the recognizer's open take, walked word by word from
  // where the checker is. Display only. The engine judges a word after it has heard it, so without this the page can
  // only move when a verdict lands; with it the words he has just said are shown as being heard (his ask, Dec 25
  // 2026: the ayat appear slower than he recites).
  reached() {
    const text = skel(this.part)
    if (text.length < 2) return -1
    const words = this.c.ayahs.flatMap((y) => y.words)
    let cur = words.findIndex((w) => w.status === 'current')
    if (cur < 0) return -1
    let at = 0, x = cur
    while (x < words.length && at < text.length) {
      const want = skel(words[x].expected)
      let got = 0
      while (got < want.length && at + got < text.length && text[at + got] === want[got]) got++
      if (got < Math.min(2, want.length)) break // not this word: that is as far as he has been heard
      at += got
      x++
      if (got < want.length) break // half a word: he is saying it now
    }
    return x - 1
  }

  // The session: earlier ayat as they stood when he went back, then the current checker's, with corrections kept.
  get ayahs() {
    if (this.view) return this.view
    const now = this.c.ayahs, out = []
    // two, not one: the basmala itself holds a word of some openings («بِٱسْمِ», «ٱلرَّحْمَٰنُ»)
    this.started ||= now.flatMap((y) => y.words).filter((w) => w.status === 'correct' || w.status === 'harakat').length >= 2
    for (const [n, words] of [...this.frozen].sort((a, b) => a[0] - b[0])) out.push({ number: n, complete: true, words })
    const reached = this.reached()
    let flat = -1 // the word's place in the session, counted over every word of it, in order
    for (const y of now) {
      const before = this.prev.get(y.number)
      const words = y.words.map((w, k) => {
        if (w.excluded && before) return before[k]
        const sb = this.skipBefore
        // said before the replay, or before his place in the ayah when the checker was resumed at a word: his own
        // earlier verdicts stand, red or right, whatever the primed checker was told
        if (sb && y.number === sb.n && k < sb.j && before && before[k]) return before[k]
        const key = `${y.number}:${w.index}`
        // Until then, what is heard may be the isti'adha or basmala before the passage: the engine grades them
        // against the first words while they are unfinished. That is not his mistake, so nothing is marked, nothing
        // is drawn, and it does not come back red once he starts (his report, Dec 26 2026: seven words of 2:1-5 stood
        // revealed before he had recited a letter). It is remembered by the text the engine thought it heard, so a
        // later mark on the same word with different words heard is still his and still shows.
        if (w.status === 'wrong' && !this.started && !this.ended) { (this.preStart ??= new Map()).set(key, w.heard ?? ''); return { ...w, status: 'pending', heard: '' } }
        if (w.status === 'wrong' && this.preStart?.get(key) === (w.heard ?? '')) return { ...w, status: 'pending', heard: '' }
        if (w.status === 'correct' || w.status === 'harakat') { (this.okEver ??= new Map()).has(key) || this.okEver.set(key, this.fed) }
        // said right before he went back (and not taken back), now passed over or not reached again: still said
        if ((w.status === 'pending' || (w.status === 'wrong' && !w.heard)) && this.okEver?.has(key) && this.restarts) return { ...w, status: 'correct' }
        // his place just moved back: a fresh wrong mark may be the going back, so it waits a moment
        if (w.status === 'wrong' && w.heard && !this.fixed.has(key) && this.fed - (this.restartAt ?? -Infinity) > RATE && !this.replayWrong?.has(key)) (this.saidWrong ??= {})[key] ??= [this.fed, w.heard] // not from a replay
        if (w.status !== 'wrong') this.replayWrong?.delete(key)
        if (w.status === 'wrong' && !this.fixed.has(key) && ((this.hold.unsure && this.fed - this.backAt < UNSURE && (this.wrongAt[key] ?? this.fed) >= this.backAt - RATE) || (this.hold.maybe && this.maybe?.has(key) && this.fed - (this.wrongAt[key] ?? this.fed) < UNSURE))) { this.wrongAt[key] ??= this.fed; this.wasWrong.add(key); return { ...w, status: 'current', heard: '' } }
        if (w.status === 'wrong') { this.wrongAt[key] ??= this.fed; this.wasWrong.add(key); if (this.fixed.has(key)) return { ...w, status: 'correct', heard: '', corrected: true, slip: this.slips.get(key) } }
        else if (w.status === 'correct' && this.wasWrong.has(key)) {
          // marked wrong, with something heard, before his last pause, and heard right after it: he fixed a real slip
          const sw = this.saidWrong?.[key]
          if (sw && sw[0] < (this.onset ?? -Infinity) - 0.2 * RATE) this.slips.set(key, sw[1])
          this.fixed.add(key); delete this.wrongAt[key]
        }
        else if (w.status !== 'harakat') delete this.wrongAt[key]
        return this.fixed.has(key) ? { ...w, status: w.status === 'harakat' ? 'harakat' : 'correct', corrected: true, slip: this.slips.get(key) } : w
      })
      // Words his own speech has already reached, that the engine has not judged yet: shown as being heard, so the
      // page keeps up with his voice instead of standing still until a verdict lands. Never a judged word.
      for (let k = 0; k < words.length; k++) {
        flat++
        if (flat <= reached && words[k].status === 'pending') words[k] = { ...words[k], status: 'current' }
      }
      if (!this.frozen.has(y.number) || y.number >= this.from) out.push({ ...y, words })
    }
    return (this.view = out.filter((y, i, a) => a.findIndex((z) => z.number === y.number) === i).sort((a, b) => a.number - b.number))
  }

  // A red word that his own words, as the recognizer wrote them, hold in place, together with the word before or after
  // it, was read right: the checker lost its place (false reds on the long ayat of al-Baqarah). The pair must be long
  // enough to mean something and stand only once in the passage, so a slip is never cleared by a look-alike elsewhere.
  _confirm() {
    const words = this.c.ayahs.flatMap((y) => y.words.map((w) => ({ key: `${y.number}:${w.index}`, status: w.status, s: skel(w.expected) })))
    const red = (w) => w.status === 'wrong' && !this.fixed.has(w.key)
    if (!words.some(red)) return false
    const heard = skel(this.said + this.part), all = words.map((w) => w.s).join('')
    let changed = false
    words.forEach((w, i) => {
      if (!red(w)) return
      const pairs = [words[i - 1] && words[i - 1].s + w.s, words[i + 1] && w.s + words[i + 1].s]
      if (!pairs.some((p) => p && p.length >= 6 && heard.includes(p) && all.indexOf(p) === all.lastIndexOf(p))) return
      this.fixed.add(w.key); delete this.wrongAt[w.key]; changed = true
    })
    if (changed) this.view = null
    return changed
  }

  // Long runs of near-silence in what he said, kept with where they ended (in samples fed).
  _breaths(x) {
    if (!this.sils) { this.sils = []; this.quiet = 0; this.loud = 1e-3 }
    const N = 160 // 10 ms
    for (let i = 0; i + N <= x.length; i += N) {
      let s = 0
      for (let k = 0; k < N; k++) s += x[i + k] * x[i + k]
      const rms = Math.sqrt(s / N), at = this.fed + i
      if (rms > this.loud) this.loud = this.loud * 0.995 + rms * 0.005 // a slow ceiling of the loud level
      if (rms < this.loud * BREATH_LEVEL) {
        this.quiet += N
        if (this.quiet === BREATH) this.sils.push({ at: at - BREATH + N, len: BREATH })
        else if (this.quiet > BREATH) this.sils[this.sils.length - 1].len = this.quiet
      } else this.quiet = 0
      if (this.sils.length > 8) this.sils.shift()
    }
  }

  // A second listen, for a red word a breath can explain: the ayah heard again with its breaths taken out. Nothing is
  // cleared unless that pass finds the whole ayah clean, so a real slip (which stays red however it is cut) is kept.
  _rehear() {
    if (!this.sils?.length) return false
    const reds = this._reds().map((r) => ({ key: r.key, at: this.wrongAt[r.key] ?? -Infinity, n: r.n }))
    const near = reds.filter((r) => this.sils.some((b) => r.at >= b.at + b.len - 0.1 * RATE && r.at - (b.at + b.len) <= AFTER_BREATH))
    if (!near.length) return false
    const b = this.sils.filter((v) => near.some((r) => r.at >= v.at + v.len - 0.1 * RATE && r.at - (v.at + v.len) <= AFTER_BREATH)).at(-1)
    if ((this.reheard ??= new Set()).has(b.at)) return false
    this.reheard.add(b.at)
    const n = near.find((r) => this.c.ayahs.some((y) => y.number === r.n))?.n ?? this.c.ayahs[this.c.currentAyah]?.number ?? this.from
    // the audio from a little before the breath to now, with every breath in it taken out
    const start = Math.max(0, this.fill - Math.min(this.fill, this.fed - (b.at - 2 * RATE)))
    const audio = this.ring.slice(start, this.fill)
    const keep = []
    let last = 0
    for (const v of this.sils) {
      const from = v.at - (this.fed - this.fill) - start, to = from + v.len
      if (from > last && from < audio.length) { keep.push(audio.subarray(last, Math.min(from, audio.length))); last = Math.max(last, Math.min(to, audio.length)) }
    }
    keep.push(audio.subarray(last))
    const total = keep.reduce((s, a) => s + a.length, 0)
    if (total < 0.4 * RATE) return false
    const trimmed = new Float32Array(total)
    let o = 0
    for (const a of keep) { trimmed.set(a, o); o += a.length }
    const c = this.tasmee.checker(this.sura, n, this.last)
    for (let i = 0; i < trimmed.length; i += 1600) c.feed(trimmed.subarray(i, i + 1600))
    c.feed(new Float32Array(9600)) // the take closes: the last words are judged
    c.end()
    const y = c.ayahs.find((v) => v.number === n)
    const clean = !!y && !y.words.some((w) => w.status === 'wrong')
    c.free()
    const clear = clearsFromRehear({ reds: near, silences: this.sils, clean })
    if (!clear.length) return false
    for (const key of clear) { this.fixed.add(key); this.wrongAt && delete this.wrongAt[key] }
    this.view = null
    return true
  }

  _keep(x) {
    if (x.length >= KEEP) { this.ring.set(x.subarray(x.length - KEEP)); this.fill = KEEP; return }
    const keep = Math.min(this.fill, KEEP - x.length)
    this.ring.copyWithin(0, this.fill - keep, this.fill)
    this.ring.set(x, keep)
    this.fill = keep + x.length
  }

  // The words behind his place still marked wrong, earliest first: what he may be going back to say again.
  _reds() {
    const cur = this.cursor >= 0 ? this.cursor : this._cursor()
    const all = this.c.ayahs.flatMap((y) => y.words.map((w) => y.number * 1000 + w.index))
    const flat = (p) => all.filter((v) => v < p).length
    const out = []
    for (const y of this.c.ayahs) for (const w of y.words) {
      const key = `${y.number}:${w.index}`
      if (w.status !== 'wrong' || this.fixed.has(key)) continue
      // NEAR counts words: an ayah and a word are packed in one number, so the two are turned into word places first
      if (y.number * 1000 + w.index >= cur || flat(cur) - flat(y.number * 1000 + w.index) > NEAR) continue
      out.push({ n: y.number, j: w.index, key })
    }
    return out
  }

  // He is saying a red word behind his place again (and what follows it): resume the checker there, so his
  // correction is judged at the word he went back to. The sign is that word's own text, or the word or two before
  // it, at the end of what he has just said; a going back is followed once per stretch of speech.
  _resume() {
    const reds = this._reds()
    if (!reds.length) return false
    const tail = skel(this.said + this.part).slice(-TAIL)
    if (tail.length < MIN_MATCH) return false
    const heard = this.letters + this.part.length
    for (const r of reds) {
      const y = this.c.ayahs.find((v) => v.number === r.n)
      if (!y) continue
      for (let j = Math.max(0, r.j - BACK_WORDS); j <= r.j; j++) {
        const head = y.words.slice(j, j + 4).map((w) => skel(w.expected)).join('')
        const need = Math.min(MIN_MATCH, head.length)
        if (!head || tail.length < need) continue
        let hit = 0
        for (let k = Math.min(tail.length, head.length); k >= need; k--) if (tail.endsWith(head.slice(0, k))) { hit = k; break }
        if (!hit) continue
        const key = `${r.n}:${j}:${heard - hit}`
        if (this.resumed.has(key)) continue
        this.resumed.add(key)
        // From where he started saying it again: the pause before it, and never the slip itself.
        const back = Math.max(this.onset ?? -Infinity, (this.wrongAt[r.key] ?? -Infinity) + 0.15 * RATE)
        this._restart(r.n, back, j)
        return true
      }
    }
    return false
  }

  // A run of fresh wrong words whose heard letters are earlier words of the passage: he went back there.
  _look() {
    this.maybe = new Set()
    const ay = this.ayahs // what is shown (earlier ayat included); the run itself is read from the checker as it is
    if (!this.started) return // nothing to go back to yet
    let run = []
    for (const y of this.c.ayahs) for (const w of y.words) {
      const key = `${y.number}:${w.index}`
      if (w.status === 'wrong' && !this.fixed.has(key) && this.fed - (this.wrongAt[key] ?? this.fed) <= FRESH) run.push({ y, w }) // the fresh ones, gaps allowed
    }
    if (!run.length) return
    // The start of an earlier ayah heard in it, too short to be sure yet: hold the marks while more comes.
    const h0 = skel(run.map((r) => r.w.heard).join(''))
    if (h0.length >= 3) for (const y of ay) if (y.number <= run[0].y.number && y.number !== run[0].y.number + 1 && prefixIn4(h0, skel(y.words.slice(0, 3).map((v) => v.expected).join('')))) for (const r of run) this.maybe.add(`${r.y.number}:${r.w.index}`)
    const heard = skel(run.map((r) => r.w.heard).join(''))
    if (heard.length < MIN_MATCH) return
    const at = run[0].y.number, ati = run[0].w.index
    let best = null
    for (const y of ay) {
      if (y.number > at) break
      y.words.forEach((w, j) => {
        if (y.number === at && j >= ati) return
        const text = skel(y.words.slice(j, j + 8).map((v) => v.expected).join('') + (y.number < at ? '' : ''))
        const L = prefixIn(heard, text)
        if (L && (!best || L >= best.L)) best = { n: y.number, j, L }
      })
    }
    if (!best) return
    this._found = best
    // Not a going back if what was expected right there is as close to what was heard (a real slip on similar words).
    const expected = skel(run.map((r) => r.w.expected).join(''))
    if (prefixIn(heard, expected) >= best.L) return
    this._restart(best.n, Math.min(...run.map((r) => this.wrongAt[`${r.y.number}:${r.w.index}`] ?? this.fed)), best.j)
  }

  // He went back and the checker didn't follow (it ignores a repeat, or marks the words after it wrong): a trial
  // checker at an ayah start hears the last seconds; if it hears that start said right, with nothing wrong, follow.
  _start(at, was, n) { this.starts.push({ at, was, n, tries: 0 }); if (this.starts.length > 5) this.starts.shift() }

  _probeAll() {
    if (this.fed - this.spokeAt > RATE / 2) return false
    const fresh = [], old = []
    for (const y of this.c.ayahs) for (const w of y.words) {
      if (w.status !== 'wrong' || this.fixed.has(`${y.number}:${w.index}`)) continue
      ;(this.fed - (this.wrongAt[`${y.number}:${w.index}`] ?? this.fed) <= FRESH ? fresh : old).push(y.number)
    }
    for (const y of this.ayahs) if (y.number < this.from && y.words.some((w) => w.status === 'wrong')) old.push(y.number)
    const cur = this.c.ayahs[this.c.currentAyah]?.number ?? this.from
    const stuck = this.fed - this.movedAt >= STUCK && old.some((n) => n >= cur - 1) // he speaks and the place doesn't move
    if (fresh.length && !this.hadFresh) { // wrong marks began: he may have gone back just before them
      const t0 = Math.min(...Object.values(this.wrongAt).filter((v) => this.fed - v <= FRESH))
      this._start(t0 - 2 * RATE)
    }
    this.hadFresh = fresh.length > 0
    const cand = [cur, cur - 1].filter((n) => n >= this.first)
    for (const st of this.starts) {
      if (!st.n && !fresh.length && !stuck) continue // a heard ayah start is tried as it comes; the rest only on a sign
      if (st.tries >= (st.n ? 3 : 2) || this.fed - st.at < (2.5 + 1.5 * st.tries) * RATE || this.fed - st.at > KEEP) continue
      st.tries++
      // only words he had already passed when this stretch began can be a going back
      const was = st.was ?? this.hist.findLast(([t]) => t <= st.at)?.[1] ?? -1 // an ayah's end: he had finished it
      for (const n of st.n ? [st.n] : cand) {
        const k = this._probe(n, this.fed - st.at)
        if (k && was >= n * 1000 + k) { this._found = null; this.starts = []; this._restart(n, st.at); return true }
      }
    }
    return false
  }

  _probe(n, len) {
    const c = this.tasmee.checker(this.sura, n, this.last), a = this.ring.slice(Math.max(0, this.fill - Math.round(len)), this.fill)
    for (let i = 0; i < a.length; i += 1600) c.feed(a.subarray(i, i + 1600))
    const y = c.ayahs.find((z) => z.number === n), ok = (w) => w && (w.status === 'correct' || w.status === 'harakat')
    let k = 0
    while (ok(y?.words[k])) k++
    const res = k >= Math.min(3, y?.words.length ?? 3) && !y.words.some((w) => w.status === 'wrong') // a slip further on is his to be told
    c.free()
    return res ? k : 0 // how many words from the ayah's start it heard right
  }

  // back: when he went back. A word already marked wrong, with something heard in its place, before then is a slip.
  // atWord: the word of that ayah he went back to (0: the ayah's first word, which the replay itself covers).
  _restart(n, back = this.fed - REPLAY, atWord = 0) {
    back = Math.max(back, this.onset ?? -Infinity) // the last pause before it: marks made before he spoke again stand
    back = Math.max(back, this.fed - KEEP) // what the ring still holds
    const len = this.fed - back
    for (const y of this.c.ayahs) for (const w of y.words) {
      const key = `${y.number}:${w.index}`
      if (y.number >= n && w.status === 'wrong' && w.heard && (this.wrongAt[key] ?? Infinity) < back - 0.2 * RATE) this.slips.set(key, w.heard)
      else if (y.number >= n && this.saidWrong?.[key] && this.saidWrong[key][0] >= Math.min(back, this.fed - len) - 0.2 * RATE) delete this.saidWrong[key] // the going back itself
    }
    this.restartAt = this.fed
    // words credited from the stretch he is now going back over (a look-alike repeat read as the next ayah) were never said
    for (const [key, t] of this.okEver ?? []) if (+key.split(':')[0] >= n && t >= back - 0.5 * RATE) this.okEver.delete(key)
    this.prev = new Map(this.ayahs.map((y) => [y.number, y.words]))
    for (const y of this.ayahs) if (y.number < n) this.frozen.set(y.number, y.words)
    for (const k of [...this.frozen.keys()]) if (k >= n) this.frozen.delete(k)
    for (const k of Object.keys(this.wrongAt)) if (+k.split(':')[0] >= n) delete this.wrongAt[k]
    this.c.free()
    this.c = this.tasmee.checker(this.sura, n, this.last)
    this.from = n
    // words before his place in this ayah are his earlier ones, not what the new checker hears
    const at = atWord || (this._found && this._found.n === n ? this._found.j : 0)
    this.skipBefore = at > 0 ? { n, j: at } : null
    this.backAt = this.fed // what the new checker says first waits a moment too
    this.restarts++
    this.view = null
    this.prime(n, at) // the words he had already said: the checker starts judging at the one he went back to
    const replay = this.ring.slice(Math.max(0, this.fill - Math.round(len)), this.fill)
    for (let i = 0; i < replay.length; i += 1600) this.c.feed(replay.subarray(i, i + 1600))
    this.replayWrong = new Set()
    for (const y of this.c.ayahs) for (const w of y.words) if (w.status === 'wrong') this.replayWrong.add(`${y.number}:${w.index}`)
  }

  // A fresh checker opens at the ayah's first word. The words before his place were said already (he passed them),
  // so they are given to it as heard: the span table's own phonemes for that ayah, up to word j. Nothing is
  // invented: those words are the session's own earlier verdicts, which the session keeps showing as they were.
  prime(n, j) {
    if (!j || !this.spans) return false
    const row = this.spans[`${this.sura}:${n}`]
    if (!row || !row.p || !row.cuts) return false
    let text = ''
    for (let k = 0; k < j; k++) {
      const from = k ? row.cuts[k - 1] : 0, to = row.cuts[k]
      if (to === undefined || to <= from) return false
      text += row.p.slice(from, to)
    }
    if (!text) return false
    this.c.hear(text, true)
    this.view = null
    return true
  }
}

