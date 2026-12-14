// 07 配布の差分の適用（端末とテストで同じ物を使う・Node 依存なし）。
// 差分の形: { from, to, products:{ upsert:[行], delete:[id] }, summaries:{ upsert:[行], delete:[{pid,cond}] } }
// 行は置き換え（冪等）。結果の並びは build と同じ（商品は id 順・集計は pid,cond 順）なので、シャードの sha256 とそのまま照合できる。
export const SHARDS = 16;
const sumKey = (s) => s.pid + "|" + s.cond + "|" + (s.cp || "");   // 付属品のそろい具合も区分（12-14）
export function sortShard(sh) {
  return { products: sh.products.slice().sort((a, b) => a.id - b.id),
    summaries: sh.summaries.slice().sort((a, b) => a.pid - b.pid || (a.cond < b.cond ? -1 : a.cond > b.cond ? 1 : 0) || ((a.cp || "") < (b.cp || "") ? -1 : (a.cp || "") > (b.cp || "") ? 1 : 0)) };
}
export function applyDiff(shards, diff) {
  if (!diff || !Array.isArray(shards) || shards.length !== SHARDS) throw new Error("差分を当てられない形です");
  const prods = new Map(), sums = new Map();
  for (const sh of shards) { for (const p of sh.products) prods.set(p.id, p); for (const s of sh.summaries) sums.set(sumKey(s), s); }
  for (const id of diff.products.delete) prods.delete(id);
  for (const p of diff.products.upsert) prods.set(p.id, p);
  for (const k of diff.summaries.delete) sums.delete(sumKey(k));
  for (const s of diff.summaries.upsert) sums.set(sumKey(s), s);
  const out = Array.from({ length: SHARDS }, () => ({ products: [], summaries: [] }));
  for (const p of prods.values()) out[p.id % SHARDS].products.push(p);
  for (const s of sums.values()) out[s.pid % SHARDS].summaries.push(s);
  return out.map(sortShard);
}

// 新しく取った manifest の期限切れ判定（decisions_1209 表#7①）。true＝受け取らない
// expires が無い古い manifest は、公開鍵が設定されていない見本ビルド（keyed=false）のときだけ許す。today は YYYY-MM-DD（端末の今日）
export function manifestExpired(m, today, keyed) {
  if (!m || !m.expires) return !!keyed;
  return String(m.expires) < today;
}

// 公開鍵の登録欄は「1本（JWK）」でも「kid 付きの配列」でも良い。空・null は鍵なし（見本ビルド・keyed=false）
// 配布データを受け取ってよいか（fail-open 防止）。鍵があれば可・鍵が無いのは見本（?dist=sample）だけ可
export function distTrusted(keys, isSample) { return (Array.isArray(keys) && keys.length > 0) || !!isSample; }
export function normalizeKeys(x) { return !x ? [] : Array.isArray(x) ? x.filter(Boolean) : [x]; }
// 署名を試す鍵の候補：manifest に kid があればその kid の鍵だけ（無ければ空＝拒否）。kid が無ければ同梱の鍵を順に全部
export function candidateKeys(keys, kid) {
  const ks = normalizeKeys(keys);
  return kid ? ks.filter((k) => k && k.kid === kid) : ks;
}
// verifyOne(jwk) は署名が通れば true を返す非同期関数。どれかで通れば true
export async function verifyWithKeys(keys, kid, verifyOne) {
  for (const k of candidateKeys(keys, kid)) { try { if (await verifyOne(k)) return true; } catch { /* 次の鍵へ */ } }
  return false;
}
// 起動時：端末に保存済みの版の manifest が期限切れか（「データ更新が止まっています」を出すか）。判定そのものは止めない
export function startupStale(savedManifest, today, keyed) {
  return !!savedManifest && manifestExpired(savedManifest, today, keyed);
}

// 巻き戻し防止の「最後に受け取った版」：IndexedDB と localStorage の控えの大きい方（数でないものは無視）
// 版の上限の目安＝今日から2日後の YYYYMMDD（時計のずれの余裕だけ・再点検で31日→2日）（build_dist の既定の版は作った日の YYYYMMDD・それより大きい版は作らない）
export function plausibleVerMax(today) { const d = new Date(today + "T00:00:00Z"); if (isNaN(d)) return null; d.setUTCDate(d.getUTCDate() + 2); return Number(d.toISOString().slice(0, 10).replace(/-/g, "")); }
// localStorage の控え（同じ origin なら書き換えられる）を読むとき、あり得ない大きさの値は捨てる
export function lsFloor(raw, today) { const n = maxVer(raw); const cap = plausibleVerMax(today); return n !== null && cap !== null && n <= cap ? n : null; }
// 巻き戻し防止の床：IndexedDB の版と、上限で切った localStorage の控えの大きい方（保存に失敗して IndexedDB だけ古い時も床を下げない・控えの巨大値は lsFloor が捨てる）
export function rollbackFloor(metaVer, lsRaw, today) { return maxVer(metaVer, lsFloor(lsRaw, today)); }
export function maxVer(...vs) { let r = null; for (const v of vs) { const n = typeof v === "number" || (typeof v === "string" && v.trim() !== "") ? Number(v) : NaN; if (Number.isFinite(n) && (r === null || n > r)) r = n; } return r; }
