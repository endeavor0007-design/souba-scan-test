// 07 価格表示システムの共通部品（端末と配布の道具の両方で使う・依存なし）
// 決まり：売値の根拠は同一商品（JAN か メーカー＋正規化型番＋variant が一致）の実売だけ。類似品の相場は使わない。
// 線は decisions_1209.md（確定＝直近90日 n≧5・持ち寄りを含む集計は s≧5・最小／最大は配らない）と schema_draft_1209.md §3。

export const RULES = Object.freeze({
  windowDays: 90,          // まず直近90日
  longWindowDays: 180,     // 90日で n<5 のときだけ広げる（画面に「期間が長い」）
  minN: 5,                 // 確定の件数
  minSellers: 3,           // 確定の出品者の種類（自社・本人の記録だけのとき）
  minSellersPooled: 5,     // 持ち寄りを1件でも含む集計は、確定も参考の幅も s≧5（decisions §2-3）
  minNLow: 2,              // 参考の幅を出す最小件数
  maxSpread: 0.6,          // (Q3−Q1)/中央値 がこれを超えたら確定にしない
  perSellerCap: 2,         // 同一出品者は新しい順に2件まで
  shareMinN: 5,            // 外に出すデータ（配布・連携）で価格・日付を出す最小件数。未満は「件数不足」（12-16 オーナー承認・Muse #12）
});

// 外に出す1行（配布・連携）。n<shareMinN は価格・日付・件数・人数を載せず v:"f"（件数不足）だけ＝少数の個別の成約が逆算されない
// judge の結果 r → 行 or null（出さない）
export function shareRow(r, key, rules = RULES) {
  if (!r || !(r.n >= 1)) return null;
  if (r.n < rules.shareMinN) return { ...key, v: "f" };
  if (r.verdict === "unknown") return null;
  return { ...key, v: r.verdict === "confirmed" ? "c" : "l", why: r.reason || undefined,
    n: r.n, s: r.s, med: r.med, q1: r.q1, q3: r.q3, from: r.from, last: r.last, lw: r.longWindow ? 1 : undefined,
    ex: r.excluded || undefined, cap: r.capped || undefined };
}

// 共有・配布に使ってよい出どころ（許可リスト。external_screen・official は判定に数えない）
export const COUNTED_SOURCES = Object.freeze(["own_sale", "pooled_own"]);

export const CONDITIONS = Object.freeze(["new_sealed", "new", "mint", "good", "fair", "junk"]);
export const CONDITION_LABEL = Object.freeze({
  new_sealed: "新品未開封", new: "新品", mint: "美品", good: "良", fair: "可", junk: "ジャンク",
});

// 付属品のそろい具合（12-14 Muse 指摘 I・オーナー承認）：集計を 商品×状態×そろい具合 に分ける。
// 記録の値：full＝箱・付属品がそろっている／body＝本体のみ／""＝記録なし（混ざっているかもしれない）
export const COMPLETENESS = Object.freeze({ full: "付属品そろい", body: "本体のみ", "": "付属品の記録なし" });
const COMP_IN = { full: "full", complete: "full", "完備": "full", "付属品そろい": "full", "そろっている": "full", "箱付属品あり": "full",
  body: "body", body_only: "body", "本体のみ": "body", "本体だけ": "body" };
export function normComp(raw) {
  const k = String(raw ?? "").normalize("NFKC").trim().replace(/[\s・]/g, "").toLowerCase();
  return COMP_IN[k] ?? COMP_IN[String(raw ?? "").normalize("NFKC").trim().replace(/[\s・]/g, "")] ?? "";
}
export const summaryKey = (s) => s.pid + "|" + s.cond + "|" + (s.cp || "");

// ---- JAN（GTIN-13／8） ----
export function janCheckDigit(body) {
  // body：チェックデジットを除いた12桁（13桁用）。右から奇数位に×3
  let s = 0;
  for (let i = 0; i < body.length; i++) {
    const d = body.charCodeAt(body.length - 1 - i) - 48;
    s += d * (i % 2 === 0 ? 3 : 1);
  }
  return (10 - (s % 10)) % 10;
}

// 入力（全角・空白・ハイフン混じり可）→ 13桁の文字列。形かチェックデジットが合わなければ null
export function normJan(raw) {
  if (raw == null) return null;
  const d = String(raw).normalize("NFKC").replace(/[\s\-]/g, "");
  if (!/^\d+$/.test(d)) return null;
  let j;
  if (d.length === 13) j = d;
  else if (d.length === 8) j = "00000" + d;        // GTIN-8 は先頭ゼロ埋めで13桁にそろえる
  else if (d.length === 12) j = "0" + d;           // UPC-A
  else return null;
  return janCheckDigit(j.slice(0, 12)) === +j[12] ? j : null;
}

// ---- 型番の照合キー（schema_draft §1.3） ----
// NFKC → 大文字 → 空白と記号を除く。0/O・1/I/l は同一視しない（OCR の候補にだけ使う）
export function modelKey(raw) {
  if (raw == null) return "";
  return String(raw).normalize("NFKC").toUpperCase()
    .replace(/[‐-―−ーｰ]/g, "-")
    .replace(/[\s\-_/.()（）\[\]［］・,，]/g, "");
}

// ---- 統計 ----
function quantile(sorted, p) {
  // 線形補間（R type 7）
  if (!sorted.length) return NaN;
  const h = (sorted.length - 1) * p, lo = Math.floor(h), hi = Math.ceil(h);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (h - lo);
}
const roundYen = (x) => Math.round(x / 10) * 10;   // 表示は10円単位

const EMPTY_SELLER = "__empty_seller__";
function daysBetween(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 86400000); }

// 1つの商品・1つの状態区分の観測 → 判定
// obs：[{price_yen, sold_on:'YYYY-MM-DD', seller_key, source_type}]
// 返り値：{verdict:'confirmed'|'low_count'|'unknown', reason, n, s, med, q1, q3, from, last, longWindow, excluded, capped, pooled}
export function judge(obs, today, rules = RULES) {
  const counted = obs.filter((o) => COUNTED_SOURCES.includes(o.source_type)
    && Number.isFinite(+o.price_yen) && +o.price_yen > 0 && o.sold_on && daysBetween(o.sold_on, today) >= 0);
  const pick = (days) => counted.filter((o) => daysBetween(o.sold_on, today) <= days);

  let longWindow = false;
  let rows = pick(rules.windowDays);
  if (rows.length < rules.minN) {
    const wider = pick(rules.longWindowDays);
    if (wider.length > rows.length) { rows = wider; longWindow = true; }
  }

  // 同一出品者は新しい順に perSellerCap 件まで
  rows = rows.slice().sort((a, b) => (a.sold_on < b.sold_on ? 1 : a.sold_on > b.sold_on ? -1 : 0));
  const per = new Map(); let capped = 0; const kept = [];
  for (const o of rows) {
    const k = o.seller_key || EMPTY_SELLER;   // 出品者の印が無い行は全部「1人」にまとめる（s の水増し防止・上限2件も効く）
    const c = per.get(k) || 0;
    if (c >= rules.perSellerCap) { capped++; continue; }
    per.set(k, c + 1); kept.push(o);
  }

  // 外れ値（n<8 は中央値の0.5〜2倍の外・n≧8 は Tukey）。消さずに件数を残す
  let prices = kept.map((o) => +o.price_yen).sort((a, b) => a - b);
  let inRows = kept, excluded = 0;
  if (prices.length >= 3) {
    let lo, hi;
    if (prices.length < 8) { const m = quantile(prices, 0.5); lo = m * 0.5; hi = m * 2; }
    else { const q1 = quantile(prices, 0.25), q3 = quantile(prices, 0.75), iqr = q3 - q1; lo = q1 - 1.5 * iqr; hi = q3 + 1.5 * iqr; }
    inRows = kept.filter((o) => +o.price_yen >= lo && +o.price_yen <= hi);
    excluded = kept.length - inRows.length;
    prices = inRows.map((o) => +o.price_yen).sort((a, b) => a - b);
  }

  const n = prices.length;
  const s = new Set(inRows.map((o) => o.seller_key || EMPTY_SELLER)).size;
  const pooled = inRows.some((o) => o.source_type === "pooled_own");
  const base = { n, s, longWindow, excluded, capped, pooled };
  if (n < rules.minNLow) return { verdict: "unknown", reason: "records_few", ...base };

  const med = quantile(prices, 0.5), q1 = quantile(prices, 0.25), q3 = quantile(prices, 0.75);
  const dates = inRows.map((o) => o.sold_on).sort();
  const stat = { med: roundYen(med), q1: roundYen(q1), q3: roundYen(q3), from: dates[0], last: dates[dates.length - 1] };
  const needS = pooled ? rules.minSellersPooled : rules.minSellers;
  const spread = med > 0 ? (q3 - q1) / med : Infinity;

  if (n >= rules.minN && s >= needS && spread <= rules.maxSpread) return { verdict: "confirmed", reason: "", ...base, ...stat };
  // 持ち寄りを含む幅は s≧5 から（2〜4人分の幅は個人の1件が分かるので出さない）
  if (pooled && s < rules.minSellersPooled) return { verdict: "unknown", reason: "records_few", ...base };
  const reason = n < rules.minN ? "count_low" : s < needS ? "sellers_few" : "spread_wide";
  return { verdict: "low_count", reason, ...base, ...stat };
}

export const REASON_TEXT = Object.freeze({
  records_few: "同じ商品の実売の記録がまだ少ないため、相場を出していません",
  share_few: "実売が5件未満のため、価格と日付は出していません（少ない件数では個別の取引が分かってしまうため）",
  count_low: "実売の件数が少ないため、参考の幅だけを出しています",
  sellers_few: "売った人の数が少ないため、参考の幅だけを出しています",
  spread_wide: "売れた値段のばらつきが大きいため、参考の幅だけを出しています",
  not_found: "この商品はまだ登録がありません。類似品の相場は使わず「不明」とします",
  ambiguous: "同じ番号に複数の商品が当たりました。どれか選んでください",
  model_only: "型番だけで特定したため、確定にしていません。色・容量などが手元の品と同じか確かめてください（JAN で読むと確定を出せます）",
  instore_jan: "このバーコードは店ごとの付番（店内コード）で、別の物を指すことがあります。確定にせず参考にしてください",
  stale_data: "配布データが古い（30日超）ため、確定にせず参考にしています。電波のある所で更新してください",
  bad_digits: "数字の桁数が JAN（8・12・13桁）に合いません。もう一度読み取るか、入力し直してください",
  bad_jan: "JAN の数字が正しくありません（最後の1桁の検査に合いません）。もう一度読み取るか、入力し直してください",
});

// ---- 端末側の索引 ----
// shard：{products:[{id,maker,model,model_key,variant,name,cat,jans:[...]}], summaries:[{pid,cond,v,n,s,med,q1,q3,from,last,lw}]}
export function buildIndex(shards) {
  const prod = new Map(), jan = new Map(), model = new Map(), sum = new Map();
  for (const sh of shards) {
    for (const p of sh.products || []) {
      prod.set(p.id, p);
      for (const j of p.jans || []) { const a = jan.get(j) || []; a.push(p.id); jan.set(j, a); }
      if (p.model_key) { const a = model.get(p.model_key) || []; a.push(p.id); model.set(p.model_key, a); }
    }
    for (const r of sh.summaries || []) { const a = sum.get(r.pid) || []; a.push(r); sum.set(r.pid, a); }
  }
  return { prod, jan, model, sum };
}

// 店内コード（先頭 02・20〜29）。店ごとに別の物を指しうるので確定にしない
export function isInStoreJan(j13) { return /^(02|2\d)/.test(String(j13 || "")); }
export function isStaleDist(builtOn, today, days = 30) { return daysBetween(builtOn, today) > days; }

// 表示用の最終判定。確定(c)でも、根拠が弱い入口（型番だけ・店内コード・古い配布）なら参考の幅(l)へ落とす
// row：{v:'c'|'l', why?} ／ ctx：{kind:'jan'|'model', key, stale, today?} → {v, why, label}
export function effectiveRow(row, ctx = {}) {
  if (row.v === "f") return { v: "f", why: "share_few", label: "件数不足" };
  if (row.v !== "c") return { v: row.v, why: row.why, label: "参考の幅" };
  if (ctx.kind === "model") return { v: "l", why: "model_only", label: "参考の幅" };
  if (ctx.kind === "jan" && isInStoreJan(ctx.key)) return { v: "l", why: "instore_jan", label: "参考の幅" };
  if (ctx.stale) return { v: "l", why: "stale_data", label: "参考（古いデータ）" };
  return { v: "c", why: "", label: "確定" };
}

// 入力（JAN か型番）→ {kind:'jan'|'model', key, ids:[...], error?}
export function identify(idx, raw) {
  const s = String(raw || "").normalize("NFKC").trim();
  if (/^[\d\s\-]+$/.test(s)) {
    const digits = s.replace(/[\s\-]/g, "");
    if ([8, 12, 13].includes(digits.length)) {
      const j = normJan(digits);
      if (!j) return { kind: "jan", key: digits, ids: [], error: "bad_jan" };
      return { kind: "jan", key: j, ids: idx.jan.get(j) || [] };
    }
    if (digits.length && digits.length <= 7) { const k = modelKey(digits); return { kind: "model", key: k, ids: idx.model.get(k) || [], digitsOnly: true }; }   // 7桁以下の数字だけは型番の候補（例 2342・101）。ハイフン入り 12-345 もここ
    if (digits.length) return { kind: "jan", key: digits, ids: [], error: "bad_digits" };   // 9〜11桁・14桁以上は JAN の読み間違いの疑い＝読み直し
  }
  const k = modelKey(s);
  return { kind: "model", key: k, ids: k ? idx.model.get(k) || [] : [] };
}
