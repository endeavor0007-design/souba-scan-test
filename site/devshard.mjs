// 07 端末の保存形式（12-11 決定 decisions_1209 §7）：配布シャード（16個・id%16）→ 端末シャード（100個・JAN 末尾2桁）。
// 配布・署名・差分の形式は変えない。端末で「配布の形 ⇄ 端末の形」を変換するだけの純関数（Node 依存なし・端末とテストで同じ物）。
// 置き場所の決め：
//  ・JAN あり：シャード番号＝13桁にそろえた JAN の jan.slice(10,12)＝チェックデジットを除く本体の末尾2桁。8桁（GTIN-8）は normJan が先頭ゼロ埋めで13桁にするので同じ式で決まる。
//  ・複数 JAN の商品：各 JAN のシャードに複製（JAN から引くと必ずその JAN のシャードに居る）。型番の索引の「本籍」は番号の一番小さいシャード。
//  ・JAN なしの商品：id % 100 のシャード（連番でも偏らず、100個のまま。型番の索引だけが入口）。
//  ・同一 JAN に複数商品：同じシャードに集まる（「選んでください」の動きは変わらない）。
import { normJan, modelKey } from "./pricecore.mjs";
import { SHARDS as DIST_SHARDS, sortShard } from "./distdiff.mjs";

export const DEV_SHARDS = 100;
const pad2 = (n) => String(n).padStart(2, "0");

// 13桁の JAN → "00"〜"99"。13桁でなければ normJan で直し、それでも駄目なら null
export function shardOfJan(j) {
  let s = String(j == null ? "" : j);
  if (!/^\d{13}$/.test(s)) s = normJan(s) || "";
  return s ? s.slice(10, 12) : null;
}
// 商品が置かれるシャード番号の配列（重複なし・昇順）。JAN なしは id % 100 の1つ
export function placementOf(p) {
  const ks = [...new Set((p.jans || []).map(shardOfJan).filter((k) => k != null))].sort();
  if (ks.length) return ks;
  const n = Math.abs(Math.trunc(Number(p.id))) % DEV_SHARDS;
  return [pad2(Number.isFinite(n) ? n : 0)];
}

// 配布シャード（配列）→ { shards: Map(番号→{products,summaries}), models: Map(model_key→[本籍シャード番号…]), count }
export function toDeviceShards(distShards) {
  const sums = new Map();
  for (const sh of distShards) for (const r of sh.summaries || []) { const a = sums.get(r.pid); a ? a.push(r) : sums.set(r.pid, [r]); }
  const out = new Map(), models = new Map(), seen = new Set();
  const g = (k) => { let s = out.get(k); if (!s) out.set(k, (s = { products: [], summaries: [] })); return s; };
  for (const sh of distShards) for (const p of sh.products || []) {
    if (seen.has(p.id)) continue; seen.add(p.id);
    const at = placementOf(p);
    for (const k of at) { const s = g(k); s.products.push(p); for (const r of sums.get(p.id) || []) s.summaries.push(r); }
    if (p.model_key) { const a = models.get(p.model_key) || []; if (!a.includes(at[0])) a.push(at[0]); models.set(p.model_key, a); }
  }
  for (const [k, s] of out) out.set(k, sortShard(s));
  for (const a of models.values()) a.sort();
  return { shards: out, models, count: seen.size };
}

// 端末シャード（配列かイテラブル）→ 重複を除いた1つの { products, summaries }（複製された商品は1件にする）
export function mergeShards(list) {
  const products = [], summaries = [], pk = new Set(), sk = new Set();
  for (const sh of list) {
    if (!sh) continue;
    for (const p of sh.products || []) if (!pk.has(p.id)) { pk.add(p.id); products.push(p); }
    for (const r of sh.summaries || []) { const k = r.pid + "|" + r.cond + "|" + (r.cp || ""); if (!sk.has(k)) { sk.add(k); summaries.push(r); } }
  }
  return { products, summaries };
}

// 端末シャード全部 → 配布の形（16個）。差分（applyDiff）を当てるため。並びは build と同じ
export function toDistShards(list) {
  const m = mergeShards(list), out = Array.from({ length: DIST_SHARDS }, () => ({ products: [], summaries: [] }));
  for (const p of m.products) out[p.id % DIST_SHARDS].products.push(p);
  for (const r of m.summaries) out[r.pid % DIST_SHARDS].summaries.push(r);
  return out.map(sortShard);
}

// 入力 → どこを読めばよいか（identify と同じ振り分け）。{kind:"jan",shard} | {kind:"model",key} | {kind:"none"}
export function queryPlan(raw) {
  const s = String(raw || "").normalize("NFKC").trim();
  if (/^[\d\s\-]+$/.test(s)) {
    const d = s.replace(/[\s\-]/g, "");
    if ([8, 12, 13].includes(d.length)) { const j = normJan(d); return j ? { kind: "jan", shard: shardOfJan(j) } : { kind: "none" }; }
    if (d.length && d.length <= 7) return { kind: "model", key: modelKey(d) };   // 7桁以下の数字だけは型番の候補（pricecore.identify と同じ）
    if (d.length) return { kind: "none" };
  }
  const k = modelKey(s);
  return k ? { kind: "model", key: k } : { kind: "none" };
}

// 型番の別索引：model_key の FNV-1a ハッシュ % 100 の「バケット」100個に分けて保存する（引くときは1つだけ読む・30万でも1つ約3000行）
export function modelBucket(key) {
  let h = 0x811c9dc5;
  const b = new TextEncoder().encode(String(key));
  for (let i = 0; i < b.length; i++) { h ^= b[i]; h = Math.imul(h, 0x01000193) >>> 0; }
  return pad2(h % DEV_SHARDS);
}
// 別索引 ⇄ 文字列（1つの文字列で保存すると IndexedDB の読出しが速い）
export function encodeModels(models) { const a = []; for (const [k, v] of models) a.push(k + "\t" + v.join(",")); return a.join("\n"); }
export function encodeModelBuckets(models) {   // → Map(バケット番号→文字列)。空のバケットは入れない
  const by = new Map();
  for (const [k, v] of models) { const b = modelBucket(k); let m = by.get(b); if (!m) by.set(b, (m = new Map())); m.set(k, v); }
  return new Map([...by].map(([b, m]) => [b, encodeModels(m)]));
}
export function decodeModels(text) {
  const m = new Map();
  if (!text) return m;
  for (const line of String(text).split("\n")) { const i = line.indexOf("\t"); if (i > 0) m.set(line.slice(0, i), line.slice(i + 1).split(",")); }
  return m;
}

// 保存した番号の一覧 present があるのに、読む番号のシャードが null なら「欠けている」。present が無い（古い保存）は判定しない
export function shardsMissing(present, wanted, loaded) {
  if (!Array.isArray(present)) return false;
  return wanted.some((n, i) => present.includes(n) && !loaded[i]);
}
