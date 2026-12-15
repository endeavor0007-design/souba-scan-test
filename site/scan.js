// 07 価格表示システム：スキャンの実画面（PX2-C）
// 流れ：配布ファイル → IndexedDB → メモリの索引 → 読み取り（バーコード／入力）→ 特定 → 判定の表示。
// 時間ログ（integration_1209.md §2）：s1 取り込み・s2 特定・s3 照会・s4 表示。合計は1秒以内が目標。
// まだ作らない物：計算欄への自動の受け渡し（オーナーの答え待ち）・iOS の WASM 読取（12-12 の実機の後）・型番OCR のカメラ読取（12-18〜19・貼り付けの入口は PX38 で先に）。
import { applyDiff, manifestExpired, normalizeKeys, verifyWithKeys, startupStale, distTrusted, maxVer, lsFloor, rollbackFloor } from "./distdiff.mjs";
import { buildIndex, identify, effectiveRow, CONDITION_LABEL, REASON_TEXT, COMPLETENESS } from "./pricecore.mjs";
import { importSales, ownSaleStats, IMPORT_LIMITS } from "./salesimport.mjs";
import { csvCell } from "./ledger.mjs";
import { confusableCandidates, recordPick, REASON_LABEL } from "./confusable.mjs";
import { pasteCandidates, isDoubtful } from "./ocrkey.mjs";
import { toDeviceShards, toDistShards, mergeShards, queryPlan, shardsMissing, encodeModelBuckets, decodeModels, modelBucket, DEV_SHARDS } from "./devshard.mjs";

const $ = (id) => document.getElementById(id);
const qs = new URLSearchParams(location.search);
// 配布の住所は同じ配信元の決まった場所だけ（decisions §1-4）。URL から任意の住所は受け取らない
// （他人の作った ?dist= のリンクで偽の相場が端末に残るのを防ぐ・12-09 自動の点検の指摘）。
// 本番の取得先。R2 など別ドメインに移すときは "https://<ホスト>/dist/" にし、同じ origin を scan.html の connect-src と
// sw.js の DIST_HOSTS にだけ足す（ワイルドカード不可・release-check が3か所の一致を確かめる・security_1213 軽6）
const DIST_MAIN = "dist/";
const DIST_CHOICES = { main: DIST_MAIN, sample: "../mock/dist-sample/" };
const DIST = new URL(DIST_CHOICES[qs.get("dist")] || DIST_CHOICES.main, location.href).href;
const STALE_DAYS = 30;
// 配布データの検証用の公開鍵（ECDSA P-256 の JWK）。null＝未登録＝署名を確かめない見本の動き。
// 登録はオーナー本人：{ "kty":"EC","crv":"P-256","x":"…","y":"…","kid":"k1" } を貼る（秘密鍵の d は貼らない。kid は将来の鍵の差し替え用の名前）。
// 2本目への差し替え用に、kid 付きの鍵の配列でも良い：[ {…,"kid":"k1"}, {…,"kid":"k2"} ]（1本だけの形も可）。
const DIST_PUBLIC_KEY_JWK = null;
const DIST_KEYS = normalizeKeys(DIST_PUBLIC_KEY_JWK), KEYED = DIST_KEYS.length > 0;
// 鍵が無いのに本番の配布を受け取らない（fail-open 防止・security_1213 重大1）。見本（?dist=sample）だけ鍵なしを許す
const TRUSTED = distTrusted(DIST_KEYS, qs.get("dist") === "sample");
const todayStr = () => new Date().toISOString().slice(0, 10);
let verifyFailed = false, staleStopped = false;
// 端末の保存（12-11 PX10・decisions §7）：見出し dev_head（版・件数）＋型番の別索引 dev_m00〜dev_m99（model_key のハッシュで100個・各1つの文字列）＋ JAN 末尾2桁の100シャード dev_s00〜dev_s99。
// 読み取りのたびに、該当シャードだけ読んで小さい索引（idx）を作る。起動時に本体は読まない。
let idx = null, meta = null, cacheState = "miss", ready = null;   // idx＝直近の照会で作った小さい索引／ready＝旧形式からの変換中の約束
let count = 0, modelsFull = null, bucketCache = new Map(), mem = null;   // count＝商品数（見出しの値）／modelsFull＝型番→シャード番号（全部そろった時だけ）・bucketCache＝読んだバケット／mem＝IndexedDB に保存できないときのメモリ上の控え

// ---------- IndexedDB（失敗しても画面は動かす） ----------
function idb() {
  return new Promise((ok, ng) => {
    const r = indexedDB.open("souba-scan", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error);
  });
}
async function kvGet(k) { try { const db = await idb(); return await new Promise((ok) => { const q = db.transaction("kv").objectStore("kv").get(k); q.onsuccess = () => ok(q.result); q.onerror = () => ok(undefined); }); } catch { return undefined; } }
async function kvSet(k, v) { try { const db = await idb(); await new Promise((ok, ng) => { const t = db.transaction("kv", "readwrite"); t.objectStore("kv").put(v, k); t.oncomplete = ok; t.onerror = () => ng(t.error); }); } catch (e) { console.warn("保存できませんでした", e); } }

// 複数のキーを1つの取引で書く（途中で止まっても半端な状態を残さない）
async function kvTx(puts, dels) {
  try {
    const db = await idb();
    await new Promise((ok, ng) => { const t = db.transaction("kv", "readwrite"), st = t.objectStore("kv"); for (const [k, v] of puts) st.put(v, k); for (const k of dels) st.delete(k); t.oncomplete = ok; t.onerror = () => ng(t.error); t.onabort = () => ng(t.error); });
    return true;
  } catch (e) { console.warn("保存できませんでした", e); return false; }
}

async function sha256hex(text) {
  if (!crypto.subtle) return null;   // http の検証用ページでは確かめられない
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// manifest.json の文字列と manifest.sig（base64）を公開鍵で確かめる。通れば true
async function verifyManifest(text, sigB64) {
  if (!crypto.subtle || !sigB64) return false;
  let kid; try { kid = JSON.parse(text).kid; } catch { return false; }   // manifest に kid があればその鍵で、無ければ同梱の鍵を順に
  let sig; try { sig = Uint8Array.from(atob(sigB64.trim()), (c) => c.charCodeAt(0)); } catch { return false; }
  return verifyWithKeys(DIST_KEYS, kid, async (jwk) => {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, new TextEncoder().encode(text));
  });
}

function sampleBand() { if (meta && meta.sample) $("band").textContent = "開発中｜見本データ（架空の商品）です"; }
function ageDays(d) { return Math.floor((Date.now() - Date.parse(d)) / 86400000); }
function showData() {
  if (!TRUSTED) { $("dataInfo").textContent = "データを検証できません（検証用の鍵が未設定のため、配布データは受け取りません）。"; return; }
  if (verifyFailed) { $("dataInfo").textContent = "データを確かめられませんでした。保存せず、前のデータで動きます。"; return; }
  if (!meta) { $("dataInfo").textContent = "データがまだありません。電波のある所で「データを更新」を押してください。"; return; }
  const n = count || (meta.shards || []).reduce((x, y) => x + (y.products || 0), 0), a = ageDays(meta.built_on);
  $("dataInfo").textContent = `版 ${meta.ver}・${meta.built_on} 作成（${a}日前）・商品 ${n.toLocaleString()} 件` + (a > STALE_DAYS ? "。データが古いため、相場は確定として扱わず参考にしてください" : "")
    + ((staleStopped || startupStale(meta, todayStr(), KEYED)) ? `。データ更新が止まっています（最終更新日 ${meta.built_on}）` : "");
}

// ---------- 端末シャードの読み書き ----------
const pad2 = (n) => String(n).padStart(2, "0");
const skey = (nn) => "dev_s" + nn;
async function getShard(nn) { if (mem) return mem.shards.get(nn) || null; return (await kvGet(skey(nn))) || null; }
// 型番→シャード番号。引くときはバケット1つだけ読む。全部（近い型番の探索用）は getModels
async function getModelNs(key) {
  if (modelsFull) return modelsFull.get(key) || [];
  const nn = modelBucket(key);
  if (!bucketCache.has(nn)) bucketCache.set(nn, decodeModels(await kvGet("dev_m" + nn)));
  return bucketCache.get(nn).get(key) || [];
}
async function getModels() {
  if (modelsFull) return modelsFull;
  const all = new Map(), parts = await Promise.all(Array.from({ length: DEV_SHARDS }, (_, i) => kvGet("dev_m" + pad2(i))));
  for (const t of parts) for (const [k, v] of decodeModels(t)) all.set(k, v);
  return (modelsFull = all);
}
// 入力に必要なシャードだけ読んで小さい索引を作る（JAN＝1シャード／型番＝別索引で引いたシャード）
async function loadIndexFor(raw) {
  const plan = queryPlan(raw); let list = [], wanted = [];
  if (plan.kind === "jan") { wanted = [plan.shard]; list = [await getShard(plan.shard)]; }
  else if (plan.kind === "model") { wanted = await getModelNs(plan.key); list = await Promise.all(wanted.map(getShard)); }
  const ix = buildIndex([mergeShards(list)]);
  ix.missing = !mem && shardsMissing(devPresent, wanted, list);   // メモリの控え経路は欠けないので判定しない
  return ix;
}
let devPresent = null;   // 保存したシャード番号の一覧（dev_head.present）。古い保存では null＝判定しない
async function loadAllDevice() { const m = new Map(); for (let i = 0; i < DEV_SHARDS; i++) { const s = await getShard(pad2(i)); if (s) m.set(pad2(i), s); } return m; }
// 保存。old（Map）を渡すと、中身が変わったシャードだけ書き直す。見出し・型番の索引・消えたシャードの削除も同じ取引。旧形式のキーもここで消す
async function saveDevice(dev, info, old) {
  const puts = [["dev_head", { fmt: 2, src: info.src, manifest: info.manifest, verified: !!info.verified, count: dev.count, present: [...dev.shards.keys()].sort() }], ...[...encodeModelBuckets(dev.models)].map(([b, t]) => ["dev_m" + b, t])];
  const dels = ["dist", "dist_head"];
  const mb = encodeModelBuckets(dev.models);
  for (let i = 0; i < DEV_SHARDS; i++) if (!mb.has(pad2(i))) dels.push("dev_m" + pad2(i));
  for (let i = 0; i < DEV_SHARDS; i++) {
    const nn = pad2(i), sh = dev.shards.get(nn);
    if (!sh) { dels.push(skey(nn)); continue; }
    const o = old && old.get(nn);
    if (o && JSON.stringify(o) === JSON.stringify(sh)) continue;
    puts.push([skey(nn), sh]);
  }
  const ok = await kvTx(puts, dels);
  if (ok) devPresent = [...dev.shards.keys()].sort();
  return ok;
}

function markReady() { performance.mark("souba-index-ready"); }   // 速さの実測（tools/check_scan_speed.py）が読む印
async function loadLocal() {
  const head = await kvGet("dev_head");
  if (!TRUSTED) { markReady(); sampleBand(); showData(); return; }   // 鍵が無い本番は保存済みも使わない
  if (head && head.fmt === 2 && head.manifest && head.src === DIST && !(KEYED && !head.verified)) {
    devPresent = Array.isArray(head.present) ? head.present : null;
    meta = head.manifest; rememberVer(meta.ver); count = head.count || 0; cacheState = ageDays(meta.built_on) > STALE_DAYS ? "stale" : "hit";
    markReady(); sampleBand(); showData();
    return;
  }
  // 新形式が無い：旧形式（dist キー）の端末は初回に変換して移す
  let saved = await kvGet("dist");
  if (saved && saved.src !== DIST) saved = undefined;   // 取得元が違う保存は使わない（次の更新で上書き）
  if (saved && KEYED && !saved.verified) saved = undefined;   // 公開鍵の登録前に保存した物は確かめていないので使わない
  if (saved && saved.manifest && saved.shards) {
    meta = saved.manifest; rememberVer(meta.ver); cacheState = ageDays(meta.built_on) > STALE_DAYS ? "stale" : "hit";
    const dev = toDeviceShards(saved.shards); count = dev.count; modelsFull = dev.models; bucketCache.clear(); mem = dev;   // 変換が終わるまでは控えから読む
    ready = saveDevice(dev, { src: saved.src, manifest: saved.manifest, verified: saved.verified }, null)
      .then((ok) => { if (ok) mem = null; }).catch(() => {}).finally(() => { ready = null; markReady(); });
    sampleBand(); showData();
    return;
  }
  markReady(); sampleBand(); showData();
}

// 差分（from→to）を手元の版に当てる。manifest は署名済み（検証は呼び出し側）で、差分の sha256 と当てた後の各シャードの sha256 も manifest と照合する。
// 手元の版が from と違う（版が飛んだ）・保存が無い・検査に1つでも失敗したら null を返し、呼び出し側が全体を取り直す（途中の状態は見せない）
async function tryDiff(m) {
  try {
    const d = m.diff;
    if (!d || !meta || d.from !== meta.ver || d.to !== m.ver || m.ver <= meta.ver) return null;
    const old = await loadAllDevice();   // 端末の100シャード → 配布の形（16個）に戻して差分を当てる
    if (!old.size) return null;
    const text = await (await fetch(DIST + d.name, { cache: "no-cache" })).text();
    const h = await sha256hex(text);
    if (!h || h !== d.sha256) return null;
    const next = applyDiff(toDistShards([...old.values()]), JSON.parse(text));
    if (d.from !== JSON.parse(text).from || JSON.parse(text).to !== m.ver) return null;
    for (let i = 0; i < m.shards.length; i++) {
      if ((await sha256hex(JSON.stringify(next[i]))) !== m.shards[i].sha256) return null;
    }
    return { next, old };
  } catch { return null; }
}

function lsRaw() { try { return localStorage.getItem("souba-scan-lastver"); } catch { return null; } }
function lsVer() { return lsFloor(lsRaw(), todayStr()); }   // あり得ない大きさの控えは捨てる
function rememberVer(v) { try { const n = maxVer(v, lsVer()); if (n !== null) localStorage.setItem("souba-scan-lastver", String(n)); } catch {} }
async function update(force) {
  if (!navigator.onLine && !force) return;
  if (ready) await ready;   // 端末内の索引ができてから（差分は手元の版に当てるため）
  if (!TRUSTED) { verifyFailed = true; console.warn("更新できませんでした", new Error("検証用の鍵が未設定")); showData(); return; }   // manifest を取りに行かない
  try {
    verifyFailed = false; staleStopped = false;
    const mtext = await (await fetch(DIST + "manifest.json", { cache: "no-cache" })).text();
    if (KEYED) {
      const sig = await fetch(DIST + "manifest.sig", { cache: "no-cache" }).then((r) => (r.ok ? r.text() : ""), () => "");
      if (!(await verifyManifest(mtext, sig))) { verifyFailed = true; throw new Error("署名が合いません"); }
    }
    const m = JSON.parse(mtext);
    const floor = rollbackFloor(meta && meta.ver, lsRaw(), todayStr());   // IndexedDB の版と localStorage の控え（今日＋2日超は捨てる）の大きい方で巻き戻しを止める
    if (!Number.isInteger(m.ver) || m.ver < 1) throw new Error("版が読めません");   // 数でない版は巻き戻し検査をすり抜けるため受け取らない
    if (floor !== null && m.ver < floor) throw new Error("古い版は使いません");   // 巻き戻し防止
    if (manifestExpired(m, todayStr(), KEYED)) { staleStopped = true; throw new Error("期限切れの配布は受け取りません"); }   // 保存せず前の版で動く（表示は showData の「止まっています」）
    if (meta && m.ver === meta.ver && !force) { showData(); return; }
    const dr = await tryDiff(m);   // 差分で追える時だけ。失敗・飛んだ版・手元が無い時は null＝全体を取り直す
    let shards = dr && dr.next, old = dr ? dr.old : null;
    if (!shards) {
      shards = [];
      for (const s of m.shards) {
        const text = await (await fetch(DIST + s.name, { cache: "no-cache" })).text();
        const h = await sha256hex(text);
        if (KEYED && (!h || h !== s.sha256)) { verifyFailed = true; throw new Error("確かめられません: " + s.name); }
        if (h && h !== s.sha256) throw new Error("中身が manifest と合いません: " + s.name);   // 合わなければ捨てて前の版を使う
        shards.push(JSON.parse(text));
      }
    }
    const dev = toDeviceShards(shards);
    rememberVer(m.ver);
    meta = m; count = dev.count; modelsFull = dev.models; bucketCache.clear(); cacheState = "hit"; idx = null;
    mem = dev;   // 保存が終わるまで（失敗したときは居るあいだ）はメモリの控えから読む
    if (await saveDevice(dev, { src: DIST, manifest: m, verified: KEYED }, old)) mem = null;
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    sampleBand();
  } catch (e) {
    console.warn("更新できませんでした", e);
    showData();
    if (force) $("dataInfo").textContent = "更新できませんでした（前のデータで動きます）。";   // showData の後に書く＝上書きされない（12-11 tester 軽4）
    return;
  }
  showData();
}

// ---------- 表示 ----------
const yen = (n) => Math.round(n).toLocaleString("ja-JP") + "円";
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

const COLOR_JA = { BK: "黒", WH: "白", RD: "赤", BL: "青", GR: "緑", YL: "黄", PK: "ピンク", SL: "シルバー", GY: "グレー", GD: "ゴールド", NV: "ネイビー", BR: "茶" };
const colorLabel = (code) => (COLOR_JA[code.toUpperCase()] ? `${COLOR_JA[code.toUpperCase()]}（${code}）` : `色コード ${code}`);
// variant（schema の variant_key：color=BK／cap=256 等。色=BK の日本語キーも可）を分ける・訳すのはここだけ（12-13 PX23：分割の重複をまとめた）
const VKEY_JA = { color: "色", "色": "色", cap: "容量", capacity: "容量", "容量": "容量", gen: "世代", "世代": "世代", region: "地域", "地域": "地域", size: "サイズ", set: "セット", "セット": "セット" };
const REGION_JA = { JP: "国内版", JPN: "国内版", US: "海外版（米国）", EU: "海外版（欧州）", INTL: "海外版", GL: "海外版" };
function splitVariant(v) {
  if (typeof v !== "string" || v === "-") return { color: "", rest: [] };
  let color = ""; const rest = [];
  for (const x of v.split(/[;,&]/).map((s) => s.trim()).filter(Boolean)) {
    const i = x.indexOf("="); const k = i > 0 ? x.slice(0, i).trim() : ""; const val = i > 0 ? x.slice(i + 1).trim() : x;
    const ja = VKEY_JA[k.toLowerCase()] || VKEY_JA[k];
    if (ja === "色" && val && !color) { color = val; continue; }
    if (ja === "地域") rest.push(REGION_JA[val.toUpperCase()] || "地域 " + val);
    else if (ja && val) rest.push(`${ja} ${val}`);
    else rest.push(x);   // 知らないキーはそのまま（隠さない）
  }
  return { color, rest };
}
// 候補ボタン用：色も含めて日本語に
function variantLabel(v) {
  const { color, rest } = splitVariant(v);
  return (color ? ["色 " + colorLabel(color)] : []).concat(rest).join("・");
}
function condBlock(r0, selected, ctx) {
  const e = effectiveRow(r0, ctx), r = { ...r0, v: e.v, why: e.why };
  const box = el("div", "cond" + (selected ? " sel" : ""));
  box.appendChild(el("p", "lbl", "状態：" + (CONDITION_LABEL[r.cond] || r.cond) + "・" + COMPLETENESS[r.cp || ""]));
  if (r.v === "f") {   // 件数不足（12-16 オーナー承認）：価格・日付・件数は出さない
    box.appendChild(el("span", "pill p-u", "件数不足"));
    box.appendChild(el("p", "why", REASON_TEXT.share_few));
    box.appendChild(el("p", "src", "根拠：同じ商品の実売 5件未満"));
    return box;
  }
  if (r.v === "c") {
    box.appendChild(el("span", "pill p-c", "確定"));
    box.appendChild(el("p", "lbl", "実売の相場（買う値段ではありません）"));
    box.appendChild(el("p", "big", yen(r.med)));
    box.appendChild(el("p", "src", `売れた値段の多くは ${yen(r.q1)}〜${yen(r.q3)}`));
  } else {
    box.appendChild(el("span", "pill p-l", e.label));
    box.appendChild(el("p", "range", `${yen(r.q1)}〜${yen(r.q3)}`));
    box.appendChild(el("p", "why", "確定ではありません。買値の根拠にしないでください"));   // 12-13 tester 重3：警告を幅の直下に・目立つ形で
    box.appendChild(el("p", "small", "参考の幅＝実際に売れた値段の多くが入る範囲です"));
    box.appendChild(el("p", "why", REASON_TEXT[r.why] || "件数が少ないため参考です"));
  }
  const extra = [];
  if (r.lw) extra.push("90日で足りないため180日まで広げた");
  if (r.ex) extra.push(`外れた値段 ${r.ex} 件を除いた`);
  if (r.cap) extra.push(`同じ出品者は2件までに制限（${r.cap} 件を除いた）`);
  box.appendChild(el("p", "src", `根拠：同じ商品の実売 ${r.n} 件（売った人 ${r.s} 人）・${r.from}〜${r.last}` + (extra.length ? "。" + extra.join("・") : "")));
  return box;
}

function render(found, pid) {
  const res = $("res"); res.innerHTML = ""; res.hidden = false;
  // 12-13 tester 重2：入力の誤り（番号を確認）とデータ欠け（データ不足）で札を分ける
  if (found.error) { res.appendChild(el("span", "pill p-u", "番号を確認")); res.appendChild(el("p", "why", REASON_TEXT[found.error])); return { verdict: "unknown", n: 0 }; }
  if (!pid) {
    if (found.ids.length === 0) {
      res.appendChild(el("span", "pill p-u", "不明"));
      res.appendChild(el("p", "meta", (found.kind === "jan" ? "JAN " : "型番 ") + found.key));
      res.appendChild(el("p", "why", REASON_TEXT.not_found));
      if (found.digitsOnly) res.appendChild(el("p", "why", "数字だけなので型番として探しました（JAN は8・12・13桁です。JAN を読んだのなら読み直してください）"));   // PX47② tester：JAN の読み落としと区別できるように（12-15 3時 tester：12桁も JAN・店頭で読めるよう why の大きさ）
      return { verdict: "unknown", n: 0 };
    }
    // 2件以上：色・容量などで別の商品＝選んでもらう（自動で確定しない）。型番からは1件でもメーカーを確かめて押してもらう（K）
    const one = found.ids.length === 1;
    res.appendChild(el("span", "pill p-u", one ? "メーカーを確かめてください" : "選んでください"));
    res.appendChild(el("p", "why", found.kind === "jan" ? REASON_TEXT.ambiguous
      : one ? "型番だけで調べました。同じ型番でもメーカーが違えば別の商品です。実物のメーカー名が同じなら押してください（違えば相場は出せません）"
      : "型番だけでは色・容量・メーカーなどが決まりません。どれか選んでください"));
    for (const id of found.ids) {
      const p = idx.prod.get(id); const b = el("button", "choice", `${p.maker ? p.maker + "｜" : ""}${p.name}（${p.model}${variantLabel(p.variant) ? "・" + variantLabel(p.variant) : ""}）`);   // メーカー名を先頭に（12-14 Muse 指摘 A）
      b.onclick = () => run(found.key, "choice", performance.now(), id);
      res.appendChild(b);
    }
    return { verdict: "unknown", n: 0, choosing: true };
  }
  const p = idx.prod.get(pid);
  // 最上段：引いた商品の名前・型番・色（データにある物だけ）。確定は止めず、上に足すだけ（B27）
  const idb = el("div", "idbox"); idb.id = "idbox";
  if (p.name) idb.appendChild(el("p", "idname", p.name));
  const { color: colorCode, rest } = splitVariant(p.variant);
  const restVariant = rest.join("・");
  const colorText = colorCode ? colorLabel(colorCode) : "";
  if (p.model && colorText) idb.appendChild(el("p", "idline", `型番 ${p.model}　色 ${colorText}`));
  else if (p.model) { idb.appendChild(el("p", "idline", `型番 ${p.model}`)); idb.appendChild(el("p", "idline", "色：データなし（実物で確認）")); }
  else if (colorText) { idb.appendChild(el("p", "idline", `色 ${colorText}`)); idb.appendChild(el("p", "idline", "型番：データなし（実物で確認）")); }
  else idb.appendChild(el("p", "idline", "型番・色がデータにありません。実物で確認してください"));
  idb.appendChild(el("p", "idnote", "実物の型番・色・付属品が同じか確かめてください。違えば相場も違います。"));
  res.appendChild(idb);
  res.appendChild(el("p", "meta", `${p.maker}${restVariant ? "｜" + restVariant : ""}${p.jans.length ? "｜JAN " + p.jans.join("・") : ""}`));
  const rows = (idx.sum.get(pid) || []).slice();
  const sel = $("cond").value, csel = $("comp") ? $("comp").value : "";
  // 選んだ状態・付属品のそろい具合に合う行（12-14 Muse 指摘 I：そろい具合ごとに別の集計）
  const hit = (r) => (!sel || r.cond === sel) && (!csel || (r.cp || "") === csel);
  const CP_ORDER = { full: 0, body: 1, "": 2 };
  rows.sort((a, b) => (hit(b) - hit(a)) || (CP_ORDER[a.cp || ""] - CP_ORDER[b.cp || ""]));
  const selText = [sel ? CONDITION_LABEL[sel] : "", csel ? COMPLETENESS[csel] : ""].filter(Boolean).join("・");
  if (!rows.length || ((sel || csel) && !rows.some(hit))) {
    const u = el("div", "cond sel");
    u.appendChild(el("span", "pill p-u", "不明"));
    u.appendChild(el("p", "why", (selText ? `「${selText}」の` : "") + REASON_TEXT.records_few));
    res.appendChild(u);
  }
  const ctx = { kind: found.kind, key: found.key, stale: ageDays(meta.built_on) > STALE_DAYS };
  if ((sel || csel) && !rows.some(hit)) {
    // 選んだ状態・そろい具合の記録が無い：別の区分は大きな金額・「確定」にせず、折りたたみの参考だけ（取り違え防止）
    const d = el("details", "others"); d.appendChild(el("summary", null, "別の状態・付属品の記録（参考・この区分の相場ではありません）"));
    for (const r of rows) d.appendChild(el("p", "src", r.v === "f" ? `${CONDITION_LABEL[r.cond] || r.cond}・${COMPLETENESS[r.cp || ""]}：件数不足（実売 5件未満）` : `${CONDITION_LABEL[r.cond] || r.cond}・${COMPLETENESS[r.cp || ""]}：${yen(r.q1)}〜${yen(r.q3)}（実売 ${r.n} 件）`));
    res.appendChild(d);
  } else for (const r of rows) res.appendChild(condBlock(r, (sel || csel) ? hit(r) : false, ctx));
  if (cacheState === "stale") res.appendChild(el("p", "why", `データが ${ageDays(meta.built_on)} 日前のものです。今の相場と違うことがあります。`));
  res.appendChild(el("p", "small", "買取額の目安は、相場を見てご自身で「買取額の目安を計算する」に入れてください。"));
  const top = rows.find(hit);
  const tv = top ? effectiveRow(top, ctx).v : "";
  const unique = rows.filter(hit).length === 1;   // 付属品のそろい具合を選ばず複数の区分が当たる時は、計算欄へ渡さない（I）
  if (top && tv === "f") return { verdict: "count_few", n: "", price: "", unique };
  return top ? { verdict: tv === "c" ? "confirmed" : "low_count", n: top.n, price: tv === "c" ? top.med : "", unique } : { verdict: "unknown", n: 0 };
}

// ---------- 時間ログ ----------
const LOG_KEY = "souba-scan-timelog";
// read_code＝カメラで読んだ番号そのもの（12-14 PX-R③：見本に無い番号などの原因を追うため。列は末尾に足した）
const COLS = ["run_id", "item_id", "device", "route", "light", "net", "cache_state", "cache_ver", "t_s1_ms", "t_s2_ms", "t_s3_ms", "t_s4_ms", "t_total_ms",
  "identified_id", "expected_id", "verdict", "expected_verdict", "price_shown", "price_truth", "n_obs", "error_type", "note", "read_code"];
const runId = new Date().toISOString().slice(0, 10).replace(/-/g, "") + "-" + Math.random().toString(36).slice(2, 6);
function logs() { try { return JSON.parse(localStorage.getItem(LOG_KEY) || "[]"); } catch { return []; } }
function addLog(row) { const a = logs(); a.push(row); try { localStorage.setItem(LOG_KEY, JSON.stringify(a.slice(-3000))); } catch {} logInfo(); }
function logInfo() { const a = logs(); $("logInfo").textContent = `記録 ${a.length} 件` + (a.length ? `（最後の合計 ${a[a.length - 1].t_total_ms} ms）` : ""); }
function device() { const u = navigator.userAgent; return /iPhone|iPad/.test(u) ? "iOS" : /Android/.test(u) ? "Android" : /Mac/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : "other"; }
const nextFrame2 = () => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));

// t0＝取り込みの開始、t1＝文字列が確定した時刻（カメラは「その文字列を返したフレームの処理の開始」を t0 にする）
// 入力欄を残したまま、結果の頭から200px 以上が画面内に入るように少しだけ下げる（入力欄が画面外に出ない範囲で・PX46④）
function keepResInView() {
  const r = $("res").getBoundingClientRect(), c = $("code").getBoundingClientRect(), over = r.top - (innerHeight - 200);
  if (over > 0) window.scrollBy(0, Math.max(0, Math.min(over, c.top - 4)));
}
async function run(raw, route, t0, chosenId, t1, note) {
  try { localStorage.removeItem("souba-calc-source"); } catch {}   // 前の品の値を残さない
  if (!String(raw ?? "").trim()) { $("res").hidden = false; $("res").textContent = "JAN か型番を入力してください。"; try { $("code").focus(); } catch {} return; }
  if (ready) await ready;
  if (!meta) { $("res").hidden = false; $("res").textContent = "データがまだありません。電波のある所で「データを更新」を押してください。"; return; }
  t1 = t1 ?? performance.now();
  idx = await loadIndexFor(raw);   // 該当シャードだけ読む
  if (idx.missing) {
    const res = $("res"); res.innerHTML = ""; res.hidden = false;
    res.appendChild(el("span", "pill p-u", "データ不足"));
    res.appendChild(el("p", "why", "この端末のデータの一部が読めませんでした（相場は出していません）。電波のある所で「データを更新」を押してください"));
    try { $("res").scrollIntoView({ block: "start" }); } catch {}
    await nextFrame2();
    const t4m = performance.now(), rm = (x) => Math.round(x);
    addLog({ run_id: runId, item_id: $("item").value.trim(), device: device(), route, light: $("light").value, net: navigator.onLine ? "online" : "offline",
      cache_state: cacheState, cache_ver: meta ? meta.ver : "", t_s1_ms: rm(t1 - t0), t_s2_ms: rm(t4m - t1), t_s3_ms: 0, t_s4_ms: 0, t_total_ms: rm(t4m - t0),
      identified_id: "", expected_id: "", verdict: "unknown", expected_verdict: "", price_shown: "", price_truth: "", n_obs: 0, error_type: "", note: [note, "shard_missing"].filter(Boolean).join(" ") });
    return;
  }
  const found = identify(idx, raw);
  // 型番からの照会は1件でも自動で選ばない＝メーカー名を見せて1回押してもらう（12-14 Muse 指摘 K）。JAN は今のまま
  const pid = chosenId ?? (found.ids.length === 1 && found.kind === "jan" ? found.ids[0] : null);
  const t2 = performance.now();
  // s3 の照会と s4 の描画は render の中で続けて行う。照会の時間を分けて測る
  const rowsReady = pid ? (idx.sum.get(pid) || []).length : 0;
  const t3 = performance.now();
  const out = render(found, pid);
  const ownSt = appendOwn(found, pid);
  appendCalc(pid, out, found, ownSt);
  // 手入力・バーコードリーダー（キーボード型）は入力欄を残して次の品をすぐ読めるように（12-11 tester 重1）
  // 手入力・リーダーは入力欄の行を先頭へ（入力欄のすぐ下に結果が出る位置。入力欄を残して次の品をすぐ読める）。単発のカメラ読み取りは下の else で #res へ（PX46④）
  if (route === "manual") { try { $("code").parentElement.scrollIntoView({ block: "start" }); keepResInView(); $("code").focus({ preventScroll: true }); $("code").select(); } catch {} }
  else if (route === "barcode" && scanning) { camSummary(out, found, pid); try { $("cam").scrollIntoView({ block: "nearest" }); } catch {} }   // 連続読み取り中はカメラから目を離させない＝要点だけ枠の下に出す（PX-R①）。枠の下の要点が見える位置まで（見えていれば動かさない）
  else { try { $("res").scrollIntoView({ block: "start" }); } catch {} }
  await nextFrame2();
  const t4 = performance.now();
  await appendConfusable(found);   // 近い型番の探索は最初の結果を出した後（時間ログの外）
  if (out.choosing) return;   // 選ぶ画面は計測しない（選んだ後の1回を計測する）
  const r = (x) => Math.round(x);
  addLog({ run_id: runId, item_id: $("item").value.trim(), device: device(), route, light: $("light").value, net: navigator.onLine ? "online" : "offline",
    cache_state: cacheState, cache_ver: meta ? meta.ver : "", t_s1_ms: r(t1 - t0), t_s2_ms: r(t2 - t1), t_s3_ms: r(t3 - t2), t_s4_ms: r(t4 - t3), t_total_ms: r(t4 - t0),
    identified_id: pid ?? "", expected_id: "", verdict: out.verdict, expected_verdict: "", price_shown: out.price ?? "", price_truth: "", n_obs: out.n,
    error_type: "", note: [note, pid && !rowsReady ? "no_summary" : "", found.error || ""].filter(Boolean).join(" "), read_code: route === "barcode" ? String(raw) : "" });
}

$("csv").onclick = () => {
  const text = COLS.join(",") + "\n" + logs().map((o) => COLS.map((c) => csvCell(o[c], typeof o[c] === "number")).join(",")).join("\n") + "\n";
  const a = el("a"); a.href = URL.createObjectURL(new Blob(["﻿" + text], { type: "text/csv" })); a.download = `timelog_${runId}.csv`; a.click();
};
$("clr").onclick = () => { if (confirm("計測の記録を消します。よろしいですか？")) { localStorage.removeItem(LOG_KEY); logInfo(); } };

// ---------- 入力 ----------
$("go").onclick = () => { const t0 = performance.now(); run($("code").value, "manual", t0); };
$("code").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("go").click(); } });
$("upd").onclick = () => update(true);
// 型番の札の文字を貼り付けて探す（PX38）：候補を出すだけ。押した候補で調べる（自動で確定しない）
$("ocrGo").onclick = () => {
  const box = $("ocrRes"); box.innerHTML = "";
  const cands = pasteCandidates($("ocrText").value);
  if (!cands.length) { box.appendChild(el("p", "src", "型番らしい文字が見つかりませんでした。型番だけを上の欄に手で入力してください。")); return; }
  box.appendChild(el("p", "src", "型番の候補（形が型番らしい順）。押す前に、実物の札と1文字ずつ同じか目で確かめてください（0 と O、1 と I の違いに注意）。"));
  for (const c of cands) {
    const b = el("button", "choice", c.model + (c.maker ? "｜" + c.maker : ""));
    b.appendChild(el("span", "src", isDoubtful(c) ? "　読み違いの可能性あり" : "　形が型番らしい"));
    b.title = c.evidence;
    b.onclick = () => { $("code").value = c.model; $("ocrText").value = ""; box.innerHTML = ""; run(c.model, "ocr_paste", performance.now()); };   // 貼った文字（製造番号を含みうる）は次の品に残さない
    box.appendChild(b);
  }
};
// iPad 用：数字キー⇔文字キーの切り替え（選んだ方を覚える）
(function kbd() {
  const c = $("code"), b = $("kbd"); let m = "text";
  try { if (localStorage.getItem("souba-scan-kbd") === "numeric") m = "numeric"; } catch {}
  const apply = () => { c.setAttribute("inputmode", m); b.textContent = m === "numeric" ? "文字キーにする" : "数字キーにする"; };
  apply();
  b.onclick = () => { m = m === "numeric" ? "text" : "numeric"; try { localStorage.setItem("souba-scan-kbd", m); } catch {} apply(); c.blur(); c.focus(); };
})();

// ---------- カメラ（BarcodeDetector がある端末だけ。iOS の WASM 読取は 12-12 の実機の後に足す） ----------
let stream = null, detector = null, scanning = false;
// カメラが使えない端末：大ボタンを隠し、入力欄を最上部へ
function noCamera(msg) { $("camBtn").hidden = true; $("camNote").textContent = msg; $("camNote").before($("inputCard")); }
async function setupCamera() {
  const ok = "BarcodeDetector" in window && navigator.mediaDevices && navigator.mediaDevices.getUserMedia;
  if (!ok) { noCamera("この端末のブラウザでは、カメラでの読み取りをまだ用意できていません。JAN か型番を入力してください。"); return; }
  try {
    const fmts = await BarcodeDetector.getSupportedFormats();
    const want = ["ean_13", "ean_8", "upc_a"].filter((f) => fmts.includes(f));
    if (!want.length) throw new Error("no ean");
    detector = new BarcodeDetector({ formats: want });
  } catch { noCamera("この端末ではバーコードの読み取りに対応していません。JAN か型番を入力してください。"); }
}
// 連続読み取り（12-14 PX-R・オーナー承認）：
// ① 読んだ後もカメラを止めない。同じ番号は、枠から外れて 1 秒たつまで数え直さない（映り続けても記録は1回）
// ② ピントを合わせ続ける指定（対応する端末だけ）・画面中央の枠（と少しの余白）の中だけを読む
// 時間ログの note：mode=cont first=1（カメラを開いて最初の1件）／aim_ms＝最初の1件はカメラが映ってから、2件目からは前の番号が枠から外れてから、読めた枠の処理が始まるまで／warm_ms＝カメラを頼んでから映るまで（最初の1件だけ）
const SAME_GONE_MS = 1000;
let roiOn = true, roiCv = null, camState = null;
function roiSource(v) {
  if (!roiOn || !v.videoWidth) return v;
  const vw = v.videoWidth, vh = v.videoHeight, er = v.getBoundingClientRect(), fe = document.querySelector("#cam .frame");
  if (!fe || !er.width) return v;
  const fr = fe.getBoundingClientRect();
  const s = Math.max(er.width / vw, er.height / vh), ox = (er.width - vw * s) / 2, oy = (er.height - vh * s) / 2;
  const mx = fr.width * 0.08, my = fr.height * 0.25;   // 枠より少し広く読む（枠の端にかかったバーコードを逃さない）
  let x = (fr.left - er.left - mx - ox) / s, y = (fr.top - er.top - my - oy) / s, w = (fr.width + 2 * mx) / s, h = (fr.height + 2 * my) / s;
  x = Math.max(0, x); y = Math.max(0, y); w = Math.min(vw - x, w); h = Math.min(vh - y, h);
  if (w < 40 || h < 20) return v;
  roiCv = roiCv || document.createElement("canvas");
  const W = Math.round(w), H = Math.round(h);
  if (roiCv.width !== W || roiCv.height !== H) { roiCv.width = W; roiCv.height = H; }
  roiCv.getContext("2d", { willReadFrequently: true }).drawImage(v, x, y, w, h, 0, 0, W, H);
  return roiCv;
}
async function keepFocus(track) {
  try {
    const c = track.getCapabilities ? track.getCapabilities() : {};
    if (c && Array.isArray(c.focusMode) && c.focusMode.includes("continuous")) { await track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }); return "continuous"; }
  } catch {}
  return "none";
}
function camSummary(out, found, pid) {
  const m = $("camMsg"); if (!m) return;
  const p = pid ? idx.prod.get(pid) : null, name = p ? p.name : "";
  let s;
  if (found.error) s = "番号を確認してください";
  else if (!pid) s = found.ids.length ? "選んでください（下の結果を見てください）" : "不明：記録のない商品です";
  else if (out.verdict === "confirmed" && out.price && out.unique) s = `確定 ${yen(out.price)}｜${name}`;
  else if (out.verdict === "confirmed") s = `確定｜${name}（状態・付属品で相場が違います：下を見てください）`;
  else if (out.verdict === "low_count") s = `参考の幅｜${name}（下を見てください）`;
  else if (out.verdict === "count_few") s = `件数不足｜${name}（実売 5件未満）`;
  else s = `不明｜${name}`;
  m.textContent = s; m.classList.add("hit");
}
async function startCam() {
  if (scanning) return stopCam();
  const tReq = performance.now();
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
  } catch { $("camNote").textContent = "カメラを使えませんでした（許可を確かめてください）。JAN か型番を入力できます。"; return; }
  const gone = () => document.visibilityState === "hidden";   // 許可待ち・起動中に画面を離れたら点けたままにしない（PX46 tester）
  if (gone()) return stopCam();
  const focus = await keepFocus(stream.getVideoTracks()[0]);
  const v = $("video"); v.srcObject = stream; await v.play();
  if (gone()) return stopCam();
  $("cam").hidden = false; $("camBtn").textContent = "カメラを止める"; scanning = true;
  const m = $("camMsg"); if (m) { m.textContent = "バーコードを枠に入れてください（続けて読めます）"; m.classList.remove("hit"); }
  const camStart = performance.now();
  const st = camState = { warm: Math.round(camStart - tReq), first: true, aimFrom: camStart, frames: 0, lastCode: "", lastSeen: 0, goneAt: null };
  const loop = async () => {
    if (!scanning || camState !== st) return;
    const t0 = performance.now(); st.frames++;
    try {
      let codes;
      try { codes = await detector.detect(roiSource(v)); }
      catch (e) { if (roiOn) { roiOn = false; codes = await detector.detect(v); } else throw e; }   // 切り抜きで読めない端末は全体を読む
      const hit = codes.find((c) => /^\d+$/.test(c.rawValue));   // 桁数の検査は identify（8・12・13 以外は読み直し）
      if (!hit) { if (st.lastCode && st.goneAt === null) st.goneAt = t0; }
      else if (hit.rawValue === st.lastCode && (st.goneAt === null || t0 - st.goneAt < SAME_GONE_MS)) { st.goneAt = null; st.lastSeen = t0; }   // 同じ品が映り続けている
      else {
        const t1 = performance.now();
        const aimFrom = st.first ? st.aimFrom : (st.goneAt ?? st.lastSeen);
        const note = `mode=cont first=${st.first ? 1 : 0} aim_ms=${Math.round(t0 - aimFrom)} frames=${st.frames} roi=${roiOn ? 1 : 0} focus=${focus}` + (st.first ? ` warm_ms=${st.warm}` : "");
        st.first = false; st.lastCode = hit.rawValue; st.lastSeen = t0; st.goneAt = null; st.frames = 0;
        $("code").value = hit.rawValue;
        if (navigator.vibrate) navigator.vibrate(30);
        await run(hit.rawValue, "barcode", t0, undefined, t1, note);
      }
    } catch {}
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}
function stopCam() {
  scanning = false; camState = null; $("cam").hidden = true; $("camBtn").textContent = "カメラで読み取る";
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
}
// 画面を離れる・隠れるときはカメラとループを止める（戻っても自動では再開しない＝ボタンで再開・PX46④）
const camOff = () => { if (scanning || stream) stopCam(); };
window.addEventListener("pagehide", camOff);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") camOff(); });
$("camBtn").onclick = startCam;

// ---------- 本人の販売記録（端末内だけ・外へ送らない）：CSV → importSales → IndexedDB の "own_sales" → 照会の「あなたの実売」 ----------
let ownSales = [];
const REJ_LABEL = { no_model: "JAN も型番もない（商品名だけ）", not_sold: "取引が成立していない", bad_date: "販売日を読めない", future_date: "販売日が未来", no_price: "売値がない", bad_price: "売値がおかしい", bad_amount: "手数料・送料がおかしい", bad_qty: "数量を読めない", bad_jan: "JAN が正しくない", price_too_high: "売値が上限（1億円）を超えている", too_long_field: "1つの欄が長すぎる" };
const IMPORT_ERR = { empty: "データの行がありません", no_header: "見出しの行を見つけられません", no_date_column: "販売日の列を見つけられません", too_large: "ファイルが大きすぎます（5MB まで）", too_many_rows: "行が多すぎます（5万行まで）", too_many_total: "端末内の販売記録が多くなりすぎます（合計20万件まで）。取り込みませんでした" };
async function loadOwn() { const a = await kvGet("own_sales"); ownSales = Array.isArray(a) ? a : []; ownInfo(); }
function ownInfo() { $("ownInfo").textContent = ownSales.length ? `端末内の販売記録 ${ownSales.length} 件` : "販売記録はまだありません"; }
async function importOwnFile(file) {
  const box = $("ownRes"); box.hidden = false; box.textContent = "";
  if (file.size > IMPORT_LIMITS.maxBytes) { box.textContent = "取り込めませんでした：" + IMPORT_ERR.too_large; return; }
  const r = importSales(await file.text(), { channel: $("ownCh").value || undefined, existingKeys: ownSales.map((o) => o.dedupe_key), existingCount: ownSales.length });
  if (r.error) { box.textContent = "取り込めませんでした：" + (IMPORT_ERR[r.error] || r.error); return; }
  ownSales = ownSales.concat(r.observations);   // 個人情報の列は importSales が読み捨て済み。観測だけを保存する
  if (r.observations.length) await kvSet("own_sales", ownSales);
  const by = {}; for (const x of r.rejected) by[x.code] = (by[x.code] || 0) + 1;
  box.appendChild(el("p", "lbl", `取り込んだ ${r.observations.length} 件`));
  const ex = r.rejected.length + r.duplicates;
  box.appendChild(el("p", "src", `除外 ${ex} 件` + (ex ? "：" + [...Object.entries(by).map(([c, n]) => `${REJ_LABEL[c] || c} ${n}`), ...(r.duplicates ? [`取り込み済み ${r.duplicates}`] : [])].join("・") : "")));
  box.appendChild(el("p", "src", `氏名・住所などの列 ${r.columns.droppedPii} 個は読み捨てました（端末の外へは送りません）`));
  ownInfo();
}
$("ownFile").onchange = async (e) => { const f = e.target.files[0]; if (f) await importOwnFile(f); e.target.value = ""; };
// 照会の結果の下に足す。配布データの確定とは別枠（「あなたの実売」）。商品が決まった時と、配布に無いが記録のある時だけ
function appendOwn(found, pid) {
  if (!ownSales.length || found.error || (!pid && found.ids.length)) return null;
  const p = pid ? idx.prod.get(pid) : null;
  const target = p ? { jans: p.jans, model_key: p.variant === "-" ? p.model_key : undefined }
    : found.kind === "jan" ? { jan: found.key } : { model_key: found.key };
  const st = ownSaleStats(ownSales, target, $("cond").value);
  if (!st) return null;
  const b = el("div", "cond");
  b.appendChild(el("p", "lbl", "あなたの実売（端末内の記録）"));
  if (st.med != null) b.appendChild(el("p", "big", yen(st.med)));
  b.appendChild(el("p", "src", `記録 ${st.n} 件・${yen(st.min)}〜${yen(st.max)}・最後 ${st.last}` + (st.med == null ? "（3件以上で中央値を出します）" : "")));
  $("res").appendChild(b);
  return st;
}

// ---------- 間違えやすい商品（PX6-K・端末内 localStorage だけ・候補を出すだけで確定しない） ----------
const CONF_KEY = "souba-scan-confusable";
function confLearned() { try { const o = JSON.parse(localStorage.getItem(CONF_KEY) || "{}"); return o && typeof o === "object" ? o : {}; } catch { return {}; } }
// 買取額の計算ページへのリンク。押した時だけ、同じ端末の localStorage に「入力元」の数字を置く（外へ送らない・URL に価格は載せない）
function appendCalc(pid, out, found, ownSt) {
  if (!pid) return;
  const a = el("a", "btnlink", "買取額の目安を計算する"); a.href = "kaitori-keisan.html"; a.id = "calcLink";
  const info = { v: 1, ts: Date.now() }, hasSel = !!$("cond").value;   // 状態を選んでいない時は別状態の値が混ざるので渡さない
  if (hasSel && out && out.unique && out.verdict === "confirmed" && out.price) info.conf = { med: out.price, n: out.n, key: found && found.key, kind: found && found.kind };
  if (hasSel && ownSt && ownSt.med != null) info.own = { med: ownSt.med, n: ownSt.n };
  a.addEventListener("click", () => { try { if (info.conf || info.own) localStorage.setItem("souba-calc-source", JSON.stringify(info)); else localStorage.removeItem("souba-calc-source"); } catch {} });
  $("res").appendChild(a);
}
async function appendConfusable(found) {
  if (found.error || found.kind !== "model" || !found.key) return;
  const none = !found.ids.length;   // 見つからない時だけ「頭が一致」も足して最大5件（12-14 Muse 指摘 J）。押すまで相場は出さない
  const cands = confusableCandidates({ model: await getModels() }, found.key, confLearned(), none ? 5 : 3, { prefix: none });   // 型番の別索引だけで近い型番を探す
  if (!cands.length) return;
  const items = [];
  for (const c of cands) {   // 候補の型番だけ、そのシャードを読んで商品を引く
    const sub = buildIndex([mergeShards(await Promise.all(c.ids.map(getShard)))]), ids = sub.model.get(c.key) || [];
    if (ids.length) items.push({ c, ids, p: sub.prod.get(ids[0]) });
  }
  if (!items.length) return;
  const box = el("div", "cond conf"); box.id = "conf";
  box.appendChild(el("p", "lbl", "間違えやすい商品（型番が近い・別の商品です）"));
  box.appendChild(el("p", "src", "読み取りが違っていたときだけ選び直してください。選ぶまで、この商品の相場は出しません。"));
  for (const { c, ids, p } of items) {
    const b = el("button", "choice", `${p.model}｜${p.maker ? p.maker + "｜" : ""}${p.name}${ids.length > 1 ? `（ほか ${ids.length - 1} 件）` : ""}`);
    b.title = REASON_LABEL[c.reason] + (c.learned ? `（選び直し ${c.learned} 回）` : "");
    b.appendChild(el("span", "src", "　" + REASON_LABEL[c.reason]));
    b.onclick = () => {
      try { localStorage.setItem(CONF_KEY, JSON.stringify(recordPick(confLearned(), found.key, c.key))); } catch {}
      $("code").value = p.model; run(p.model, "confusable", performance.now(), ids.length === 1 ? ids[0] : undefined);   // メーカーを見て押した＝もう一度は聞かない
    };
    box.appendChild(b);
  }
  $("res").appendChild(box);
}

// ---------- 起動 ----------
loadOwn();
logInfo();
setupCamera();
await loadLocal();
update(false);
