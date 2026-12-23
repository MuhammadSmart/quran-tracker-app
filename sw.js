// Opens offline: the page comes from the network when there is one, else from the cache; files with a hash in
// their name come from the cache first. Only this app's own files are cached (never Google or Anthropic calls).
const CACHE = 'tasmee-v1'

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE)
    const res = await fetch('./', { cache: 'no-cache' })
    const html = await res.clone().text()
    await cache.put('./', res)
    // The page's own scripts and styles, so the first visit is enough to open offline later.
    const urls = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !/^(https?:|data:)/.test(u))
    await cache.addAll([...new Set(urls)])
    self.skipWaiting()
  })())
})

self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put('./', copy)) }
      return res
    }).catch(() => caches.match('./')))
    return
  }
  e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)) }
    return res
  })))
})
