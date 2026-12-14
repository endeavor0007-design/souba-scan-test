// 07 販売記録の取り込み（利用者本人の販売CSV → 価格観測の配列）。端末内で動く・依存は pricecore.mjs だけ。
// 決まり：売値の根拠は JAN か 型番が決まった実売だけ。名前だけの行は rejected（no_model）＝pending_note 行き。
// 買い手の名前・住所などの列は読み捨てる（出力にも rejected にも含めない）。出力は共有可否 private_local 固定。
import { normJan, modelKey } from "./pricecore.mjs";

// 取り込みの上限（超えたら理由つきで弾く）。価格は現実的な上限 1 億円
export const IMPORT_LIMITS = { maxBytes: 5 * 1024 * 1024, maxRows: 50000, maxFieldLen: 2000, maxYen: 100000000,
  maxTotal: 200000 };   // 端末内の総件数の上限：1回5万行×4回分。端末の保存容量と一覧の重さを守る（12-13 security 軽6）

// ---- CSV/TSV 読み（引用符・改行入り・BOM・CRLF・区切りの自動判定） ----
export function parseCsv(text) {
  const s = String(text ?? "").replace(/^﻿/, "");
  const first = s.split(/\r?\n/, 1)[0] || "";
  const delim = (first.match(/\t/g) || []).length > (first.match(/,/g) || []).length ? "\t" : ",";
  const rows = [];
  let row = [], f = "", q = false, any = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c;
    } else if (c === '"') { q = true; any = true; }
    else if (c === delim) { row.push(f); f = ""; any = true; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      if (any || f !== "" || row.length) { row.push(f); rows.push(row); }
      row = []; f = ""; any = false;
    } else { f += c; any = true; }
  }
  if (any || f !== "" || row.length) { row.push(f); rows.push(row); }
  return rows;
}

// ---- 列名の揺れ ----
const normHead = (h) => String(h ?? "").normalize("NFKC").toLowerCase().replace(/[\s_\-・()（）\[\]*＊:：]/g, "");
const ALIASES = {
  sold_on: ["売れた日", "販売日", "購入日", "注文日", "注文日時", "取引日", "取引完了日", "終了日", "落札日", "売却日", "約定日", "日付", "date", "solddate", "orderdate", "paymentdate", "支払日"],
  title: ["商品名", "品名", "タイトル", "商品タイトル", "名称", "item", "title", "itemname", "productname"],
  price: ["売値", "商品価格", "販売価格", "価格", "落札価格", "落札金額", "売却価格", "単価", "price", "soldprice", "売上金額"],
  fee: ["手数料", "販売手数料", "システム利用料", "決済手数料", "fee", "fees"],
  shipping: ["送料", "配送料", "発送料", "shipping", "shippingcost"],
  qty: ["数量", "個数", "qty", "quantity", "販売数"],
  jan: ["jan", "janコード", "jan/upc", "バーコード", "ean", "gtin", "upc", "商品コード"],
  model: ["型番", "品番", "モデル", "モデル番号", "mpn", "model", "modelnumber", "sku", "商品番号"],
  maker: ["メーカー", "ブランド", "maker", "brand", "manufacturer"],
  condition: ["状態", "商品の状態", "コンディション", "condition"],
  channel: ["販路", "チャネル", "サイト", "channel", "出品先"],
  order_id: ["注文番号", "注文id", "取引id", "取引番号", "オーダーid", "orderid", "order", "商品id", "管理番号"],
  status: ["ステータス", "取引状況", "注文状況", "状況", "status"],
};
const ALIAS_MAP = new Map();
const PRIORITY = new Map();
for (const [k, arr] of Object.entries(ALIASES)) {
  arr.forEach((a, i) => { const n = normHead(a); if (!ALIAS_MAP.has(n)) { ALIAS_MAP.set(n, k); PRIORITY.set(n, i); } });
}

// 個人情報の列（見つかったら無視・出力しない）。商品名などの「名」は除く
const PII_WORDS = ["氏名", "名前", "購入者", "買い手", "落札者", "受取人", "届け先", "お届け", "住所", "郵便", "電話", "tel", "メール", "mail", "都道府県", "市区町村", "番地", "建物", "ユーザー", "ニックネーム", "address", "phone", "zip", "postal", "buyer", "customer"];
const isPiiHead = (n) => !/商品|品名|item|product|title|タイトル/.test(n) && PII_WORDS.some((w) => n.includes(w));

export function mapHeaders(headers) {
  const col = {}, pri = {}, pii = [], ignored = [];
  headers.forEach((h, i) => {
    const n = normHead(h);
    if (isPiiHead(n)) { pii.push(i); return; }
    const k = ALIAS_MAP.get(n);
    if (!k) { ignored.push(i); return; }
    if (col[k] === undefined || PRIORITY.get(n) < pri[k]) { col[k] = i; pri[k] = PRIORITY.get(n); }
  });
  return { col, pii, ignored };
}

// ---- 値の読み ----
export function parseDate(raw) {
  const s = String(raw ?? "").normalize("NFKC").trim();
  const m = s.match(/(\d{4})\s*[\/\-.年]\s*(\d{1,2})\s*[\/\-.月]\s*(\d{1,2})/);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
// 空なら null・読めなければ NaN
export function parseYen(raw) {
  if (raw == null) return null;
  const s = String(raw).normalize("NFKC").replace(/[¥￥円,\s]/g, "");
  if (s === "") return null;
  if (!/^-?\d+(\.\d+)?$/.test(s) || s.length > 15) return NaN;   // 桁数の上限（1e300 など）
  return Math.round(+s);
}
// 順番が大事（「未使用に近い」は「未使用」より先・「やや傷や汚れあり」は「新品」系より先）
const COND_RULES = [
  [/未開封/, "new_sealed"],
  [/ジャンク|故障|部品取り|動作不良|全体的に状態が悪い|junk|for parts/i, "junk"],
  [/未使用に近い|ほぼ新品|美品|目立った傷や汚れなし|like new/i, "mint"],
  [/やや傷や汚れあり|傷や汚れあり|使用感あり|傷あり|^可$|acceptable|fair/i, "fair"],
  [/新品|未使用|^new$/i, "new"],
  [/良|good|中古/i, "good"],
];
export function parseCondition(raw) {
  const s = String(raw ?? "").normalize("NFKC").trim();
  if (!s) return null;
  for (const [re, v] of COND_RULES) if (re.test(s)) return v;
  return null;
}
const CHANNEL_RULES = [
  [/メルカリ\s*shops|mercari[\s_]*shops/i, "mercari_shops"],
  [/メルカリ|mercari/i, "mercari"],
  [/yahoo.*フリマ|paypayフリマ/i, "yahoo_flea"],
  [/ヤフオク|yahoo.*(auction|オークション)/i, "yahoo_auction"],
  [/ラクマ|rakuma/i, "rakuma"],
  [/base/i, "base"],
  [/amazon|アマゾン/i, "amazon"],
  [/店頭|実店舗/, "store"],
  [/自社|自前|台帳|ledger/i, "own_ledger"],
];
export function parseChannel(raw) {
  const s = String(raw ?? "").normalize("NFKC").trim();
  if (!s) return null;
  for (const [re, v] of CHANNEL_RULES) if (re.test(s)) return v;
  return "other";
}
const CANCEL_RE = /キャンセル|返品|返金|取消|取り消し|未払い|不成立|出品中|発送前|支払待ち|cancel|refund|return/i;
const COMPLETE_RE = /完了|発送済|受取評価|取引終了|落札|支払済|入金済|complete|shipped|paid|delivered/i;

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16).padStart(8, "0");
}

// ---- 本体 ----
// text：CSV 全文。opts：{channel（列が無いときの既定・利用者が選ぶ）, today:'YYYY-MM-DD', existingKeys:Iterable（取り込み済みの dedupe_key）}
// 返り値：{observations, rejected:[{line,code,reason,title?}], duplicates, channel, columns:{mapped,droppedPii,ignored}, error?}
export function importSales(text, opts = {}) {
  const today = opts.today || new Date().toISOString().slice(0, 10);
  const out0 = { observations: [], rejected: [], duplicates: 0, channel: null, columns: { mapped: [], droppedPii: 0, ignored: 0 } };
  if (new TextEncoder().encode(String(text ?? "")).length > IMPORT_LIMITS.maxBytes) { out0.error = "too_large"; return out0; }
  const rows = parseCsv(text);
  if (rows.length > IMPORT_LIMITS.maxRows + 1) { out0.error = "too_many_rows"; return out0; }
  const out = { observations: [], rejected: [], duplicates: 0, channel: null, columns: { mapped: [], droppedPii: 0, ignored: 0 } };
  if (rows.length < 2) { out.error = "empty"; return out; }
  // 見出し行：先頭の数行のうち、価格と日付/商品名の列が見つかる最初の行（説明行つきの CSV 対策）
  let hi = -1, map = null;
  for (let i = 0; i < Math.min(rows.length, 6); i++) {
    const m = mapHeaders(rows[i]);
    if (m.col.price !== undefined && (m.col.sold_on !== undefined || m.col.title !== undefined)) { hi = i; map = m; break; }
  }
  if (hi < 0) { out.error = "no_header"; return out; }
  const { col } = map;
  out.columns = { mapped: Object.keys(col), droppedPii: map.pii.length, ignored: map.ignored.length };
  if (col.sold_on === undefined) { out.error = "no_date_column"; return out; }
  const headRaw = rows[hi].map(normHead).join("|");
  const defCh = opts.channel || (headRaw.includes("手数料率") && headRaw.includes("売上金額") ? "mercari_shops" : null);
  out.channel = defCh;
  const seen = new Set(opts.existingKeys || []);
  const get = (r, k) => (col[k] === undefined ? "" : String(r[col[k]] ?? "").trim());

  for (let i = hi + 1; i < rows.length; i++) {
    const r = rows[i], line = i + 1;
    if (r.every((x) => !String(x).trim())) continue;
    const title = get(r, "title").slice(0, 80);
    const rej = (code, reason) => out.rejected.push({ line, code, reason, ...(title ? { title } : {}) });

    if (r.some((x) => String(x).length > IMPORT_LIMITS.maxFieldLen)) { rej("too_long_field", "1つの欄が長すぎます"); continue; }
    const st = get(r, "status");
    if (st && CANCEL_RE.test(st) && !COMPLETE_RE.test(st)) { rej("not_sold", `取引が成立していません（${st}）`); continue; }
    const sold_on = parseDate(get(r, "sold_on"));
    if (!sold_on) { rej("bad_date", "販売日を読めません"); continue; }
    if (sold_on > today) { rej("future_date", "販売日が未来です"); continue; }
    const price = parseYen(get(r, "price"));
    if (price === null) { rej("no_price", "売値がありません"); continue; }
    if (!Number.isFinite(price) || price <= 0) { rej("bad_price", "売値を読めないか 0 円以下です"); continue; }
    if (price > IMPORT_LIMITS.maxYen) { rej("price_too_high", "売値が上限（1億円）を超えています"); continue; }
    const fee = parseYen(get(r, "fee")), ship = parseYen(get(r, "shipping"));
    if (Number.isNaN(fee) || Number.isNaN(ship) || (fee ?? 0) < 0 || (ship ?? 0) < 0 || (fee ?? 0) > price || (ship ?? 0) > IMPORT_LIMITS.maxYen) {
      rej("bad_amount", "手数料か送料の値がおかしいです"); continue;
    }
    let qty = 1;
    const qraw = get(r, "qty");
    if (qraw) { qty = parseYen(qraw); if (!Number.isInteger(qty) || qty < 1 || qty > 999) { rej("bad_qty", "数量を読めません"); continue; } }

    // 商品の特定：JAN 列（商品コード列は JAN の形のときだけ JAN・それ以外は型番として使う）
    let jan = null, modelRaw = get(r, "model");
    const janRaw = get(r, "jan");
    if (janRaw) {
      const digits = janRaw.normalize("NFKC").replace(/[\s\-]/g, "");
      if (/^\d+$/.test(digits) && [8, 12, 13].includes(digits.length)) {
        jan = normJan(digits);
        if (!jan) { rej("bad_jan", "JAN の最後の1桁の検査に合いません"); continue; }
      } else if (/^\d{9,}$/.test(digits) && !modelRaw) {
        rej("bad_jan", "JAN の桁数が正しくありません"); continue;
      } else if (!modelRaw) modelRaw = janRaw;
    }
    const mkey = modelKey(modelRaw);
    if (!jan && !mkey) { rej("no_model", "JAN も型番もありません（商品名だけでは売値の根拠にしません）"); continue; }

    const channel = parseChannel(get(r, "channel")) || defCh || "other";
    const cond = parseCondition(get(r, "condition"));
    const orderId = get(r, "order_id");
    const dedupe_key = orderId ? `o:${channel}:${orderId}` : `h:${hash([channel, sold_on, price, jan || mkey, title, qty].join("|"))}`;
    if (seen.has(dedupe_key)) { out.duplicates++; continue; }
    seen.add(dedupe_key);

    out.observations.push({
      jan, model_key: mkey || null, model_raw: modelRaw || null, maker: get(r, "maker") || null,
      title_raw: title || null,
      sold_on, price_yen: price, fee_yen: fee, shipping_yen: ship, qty,
      condition: cond, channel, source_type: "own_sale", share_scope: "private_local",
      evidence_ref: orderId ? orderId.slice(-6) : null, dedupe_key,
    });
  }
  if ((opts.existingCount || 0) + out.observations.length > IMPORT_LIMITS.maxTotal) { out.error = "too_many_total"; out.observations = []; return out; }   // 合計が上限を超えるなら全部断る（一部だけ入れない）
  return out;
}

// ---- 本人の実売の集計（scan の照会用・端末内だけ） ----
// obs：保存済みの own_sale の配列。target：{jan?, jans?:[], model_key?}。model_key は variant の無い商品か型番入力のときだけ渡す。
// cond：状態の指定（空なら全部）。返り値：{n, med|null, min, max, last, prices} ／ 0件は null。中央値は3件以上だけ（calc_link §）
export function ownSaleStats(obs, target = {}, cond = "") {
  const jans = new Set([...(target.jans || []), ...(target.jan ? [target.jan] : [])]);
  const rows = (obs || []).filter((o) => o && o.source_type === "own_sale" && (!cond || o.condition === cond) &&
    ((o.jan && jans.has(o.jan)) || (target.model_key && o.model_key === target.model_key)));
  if (!rows.length) return null;
  const p = rows.map((o) => o.price_yen).sort((a, b) => a - b), m = p.length >> 1;
  const med = p.length >= 3 ? (p.length % 2 ? p[m] : Math.round((p[m - 1] + p[m]) / 2)) : null;
  return { n: rows.length, med, min: p[0], max: p[p.length - 1], last: rows.map((o) => o.sold_on).sort().pop(), prices: p };
}
