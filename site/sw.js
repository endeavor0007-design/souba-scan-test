// 07 スキャン画面の電波なし対応。画面の部品を手元に置き、配布データは「ネット優先・取れなければ手元」。
const VER = "v28";                       // 部品を直したらここを上げる（古いキャッシュは activate で消す）
const CACHE = "souba-scan-" + VER;
// 配布を別ドメイン（R2 等）に置くときだけ、その origin を1つ足す（例 "https://dist.example.com"）。scan.js の DIST_MAIN・
// scan.html の connect-src と同じ値にする（release-check が確かめる）。空＝同じ配信元だけ
const DIST_HOSTS = [];
const SHELL = ["scan.html", "scan.js", "pricecore.mjs", "page.css", "offline.js", "distdiff.mjs", "devshard.mjs", "salesimport.mjs", "confusable.mjs", "ledger.mjs", "ledger-ui.js", "ocrkey.mjs", "scan.webmanifest", "scan-icon-192.png", "scan-icon-512.png"];   // scan.html が読む物は全部入れる（1つでも欠けると電波なしで scan.js の import ごと止まる・12-10 PX6-T）。scan.js に import を足したらここにも足して VER を上げる
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(SHELL.map((u) => c.add(new Request(u, { cache: "reload" })).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith("souba-scan-") && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const r = e.request, u = new URL(r.url);
  const cross = u.origin !== location.origin;
  if (r.method !== "GET" || (cross && !DIST_HOSTS.includes(u.origin))) return;
  const isDist = /\/(dist|dist-sample)\//.test(u.pathname);
  const isShell = !cross && SHELL.some((s) => u.pathname.endsWith("/" + s));   // 部品は同じ配信元だけ
  if (!isDist && !isShell) return;      // 他のページは触らない
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    try {
      const res = await fetch(r);       // ネット優先（manifest・部品とも）
      if (res && res.ok) c.put(r, res.clone());
      return res;
    } catch (_) {
      const hit = await c.match(r, { ignoreSearch: true });
      if (hit) return hit;
      throw _;
    }
  })());
});
