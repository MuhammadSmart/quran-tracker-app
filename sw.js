// Opens offline: the page comes from the network when there is one, else from the cache; other files come from
// the cache first. Only this app's own files are cached (never Google or Anthropic calls).
// The listening engine is cached too, so recitation works offline, but the network comes first for it.
// A new version is picked up on the next open, with no reinstall; a page already open keeps running as it is.
const CACHE = 'tasmee-v27'
const FONTS = 'tasmee-fonts' // the mushaf page fonts, saved as each page is first opened; kept across versions
// The model (tasmee/model.tsm) is not here: lib/tasmee.js keeps it after the first recitation.
const ENGINE = ['tasmee.wasm', 'tasmee-nosimd.wasm', 'word_spans.json', ...['live', 'mic', 'mic-worklet', 'worker', 'tasmee', 'follow', 'resample'].map((f) => `src/${f}.js`)]
  .map((f) => new URL(`tasmee/${f}`, location.href).href)

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE)
    const res = await fetch('./', { cache: 'no-cache' })
    const html = await res.clone().text()
    await cache.put('./', res)
    // The page's scripts and styles, the fonts and pictures they name, and the Quran index loaded later.
    const urls = new Set([...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !/^(https?:|data:)/.test(u)))
    for (const u of [...urls].filter((u) => /\.(css|js)$/.test(u))) {
      const base = new URL(u, location.href), text = await (await fetch(base)).text()
      for (const m of text.matchAll(/url\(([^)'"]+)\)/g)) urls.add(new URL(m[1], base).href)
      for (const m of text.matchAll(/quran-index-[\w-]+\.js/g)) urls.add(new URL(m[0], base).href)
    }
    await cache.addAll([...urls, ...ENGINE.map((u) => new Request(u, { cache: 'no-cache' }))]) // these names have no hash: skip the 10-minute cache
    self.skipWaiting()
  })())
})

self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== CACHE && k !== FONTS && !k.startsWith('tasmee-model')) await caches.delete(k) // the model and page fonts are kept
  await self.clients.claim()
})()))

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return
  if (new URL(req.url).pathname.includes('/tasmee/')) { // fresh from the network; the saved engine only without it. Model and demo page: not ours.
    if (ENGINE.includes(req.url)) e.respondWith(fetch(req).catch(() => caches.match(req)))
    return
  }
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req, { cache: 'no-cache' }).then((res) => { // past GitHub Pages' 10-minute cache
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put('./', copy)) }
      return res
    }).catch(() => caches.match('./')))
    return
  }
  e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(req.url.includes('/fonts/qcf2/') ? FONTS : CACHE).then((c) => c.put(req, copy)) }
    return res
  })))
})
