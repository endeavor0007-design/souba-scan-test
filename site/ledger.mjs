// 07 古物台帳の端末内保存まわり（保存の要求・CSV書き出し・促し・亡失の案内）。個人情報は端末内だけ。送信する処理は持たない。
// 12-09 ledger_storage_1209.md／schema_draft §2.3。12-10 PX7 で1件の書き込み（validateEntry・addEntry・入力欄）を追加。
export const LEDGER_COLS = [
  ["id", "番号"], ["date", "取引年月日"], ["kind", "区分"], ["item", "品目"], ["qty", "数量"], ["feature", "特徴"], ["price_yen", "金額(円)"],
  ["name", "相手方の氏名"], ["address", "住所"], ["job", "職業"], ["age", "年齢"], ["id_check", "本人確認の方法"],
];
export const EXPORT_NUDGE_DAYS = 30;
export const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;   // 端末の日付（UTC だと日本の朝9時前に前日になる）
export const KINDS = ["買取", "古物市場で買い", "交換", "委託"];
export const ID_CHECKS = ["身分証の確認", "署名文書", "電子署名", "その他（規則の措置）"];
export const EXEMPT_YEN = 10000;
// 額を問わず対象の品目（規則16条）。品目名の語で見る＝目安（要確認）
const ALWAYS = /書籍|本|コミック|漫画|ゲーム|CD|DVD|ブルーレイ|バイク|原付|二輪|エアコン|室外|電線|グレーチング/;
export function exemptHint(item, price, kind) {
  const p = Number(price);
  if (!isFinite(p) || p >= EXEMPT_YEN) return null;
  if (ALWAYS.test(String(item || ""))) return "1万円未満でも、この品目は額を問わず記録が必要です（書籍・ゲーム・CD/DVD・バイク等）。";
  if (kind === "古物市場で買い") return "1万円未満ですが、古物市場での買いは免除の条文が見つからないため、記録しておくのが安全です。";
  return "1万円未満の買取は、法律上は確認・記録が免除されます（記録しても構いません）。";
}
// 1件の検証。戻り＝{ok, errors[], entry}。個人情報は端末内の保存だけに使う
export function validateEntry(f, now = new Date()) {
  const errors = [], t = (k) => String((f && f[k]) ?? "").trim();
  const date = t("date") || localDate(now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isFinite(Date.parse(date))) errors.push("取引年月日を日付で入れてください");
  if (!KINDS.includes(t("kind"))) errors.push("区分を選んでください");
  if (!t("item")) errors.push("品目を入れてください");
  const qty = Number(t("qty") || 1); if (!Number.isInteger(qty) || qty < 1) errors.push("数量は1以上の整数で入れてください");
  const price = Number(t("price_yen")); if (t("price_yen") === "" || !Number.isInteger(price) || price < 0) errors.push("金額は0以上の整数（円）で入れてください");
  for (const [k, n] of [["name", "氏名"], ["address", "住所"], ["job", "職業"]]) if (!t(k)) errors.push(`相手方の${n}を入れてください`);
  const age = Number(t("age")); if (t("age") === "" || !Number.isInteger(age) || age < 0 || age > 130) errors.push("年齢は0〜130の整数で入れてください");
  if (!ID_CHECKS.includes(t("id_check"))) errors.push("本人確認の方法を選んでください");
  if (errors.length) return { ok: false, errors };
  return { ok: true, errors, entry: { date, kind: t("kind"), item: t("item"), qty, feature: t("feature"), price_yen: price, name: t("name"), address: t("address"), job: t("job"), age, id_check: t("id_check"), created_at: now.toISOString() } };
}
const KEY_LAST = "souba-ledger-last-export";

// セルを CSV にする。= + - @ で始まる文字は Excel が式と読むので、先頭に ' を付ける（数値の列は除く）
export function csvCell(v, numeric) {
  let s = String(v ?? "");
  if (!(numeric && /^-?\d+(\.\d+)?$/.test(s)) && /^'?[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
// UTF-8 BOM つき・改行 CRLF（Excel でそのまま開ける）
export function ledgerToCsv(rows) {
  const head = LEDGER_COLS.map((c) => csvCell(c[1])).join(",");
  const body = (rows || []).map((r) => LEDGER_COLS.map(([k]) => csvCell(r[k], k === "price_yen" || k === "qty" || k === "age")).join(","));
  return "﻿" + [head, ...body].join("\r\n") + "\r\n";
}
export function exportFileName(today) { return `kobutsu-daicho_${today}.csv`; }

// ---- CSV 取り込み（端末の買い替え・origin の移し替えの保険。端末の中だけで処理し、送らない） ----
export const LEDGER_IMPORT_LIMITS = { maxBytes: 5 * 1024 * 1024, maxRows: 200000, maxTotal: 100000 };   // maxTotal＝端末内の総件数の上限（既存＋取り込み）
// 重複判定のキー（date・kind・item・qty・price_yen・name・address が全部同じなら同じ取引とみなす）
export function entryKey(e) {
  const g = (k) => String((e && e[k]) ?? "").trim();
  return [g("date"), g("kind"), g("item"), String(Number(g("qty") || 1)), g("price_yen") === "" ? "" : String(Number(g("price_yen"))), g("name"), g("address")].join("\u0001");
}
// CSV 文字列を [{line, cells}] に分ける（引用符・""・セル内改行・CRLF/LF・BOM）。line は行の開始行番号（見出し＝1）
function parseCsvRows(text) {
  const rows = []; let cells = [], cur = "", q = false, line = 1, start = 1, any = false, qLine = 0;
  const endRow = () => { cells.push(cur); rows.push({ line: start, cells }); cells = []; cur = ""; any = false; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else { if (c === "\n") line++; cur += c; }
    } else if (c === '"') { q = true; qLine = line; any = true; }
    else if (c === ",") { cells.push(cur); cur = ""; any = true; }
    else if (c === "\r" || c === "\n") { if (c === "\r" && text[i + 1] === "\n") i++; endRow(); line++; start = line; }
    else { cur += c; any = true; }
  }
  if (q) { rows.unclosed = qLine; return rows; }
  if (any || cur !== "" || cells.length) endRow();
  return rows;
}
const REQUIRED_COLS = ["date", "kind", "item", "price_yen", "name", "address", "job", "age", "id_check"];
// 戻り＝{ok, entries[], errors[{line, msgs}], skipped, error?}。existing＝既存の台帳（重複 skip 用）
export function ledgerFromCsv(text, existing = [], now = new Date()) {
  const out = { ok: false, entries: [], errors: [], skipped: 0 };
  text = String(text ?? "");
  if (new TextEncoder().encode(text).length > LEDGER_IMPORT_LIMITS.maxBytes) { out.error = "too_large"; return out; }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const all = parseCsvRows(text);
  if (all.unclosed) { out.error = "unclosed_quote"; out.line = all.unclosed; return out; }
  const rows = all.filter((r) => !(r.cells.length === 1 && r.cells[0] === ""));
  if (rows.length - 1 > LEDGER_IMPORT_LIMITS.maxRows) { out.error = "too_many_rows"; return out; }
  if (!rows.length) { out.error = "empty"; return out; }
  const unq = (v) => (/^'(?='?[=+\-@\t\r])/.test(v) ? v.slice(1) : v);
  const idx = {}; rows[0].cells.forEach((h, i) => { const col = LEDGER_COLS.find(([, n]) => n === unq(h).trim()); if (col && !(col[0] in idx)) idx[col[0]] = i; });
  if (!Object.keys(idx).length || rows[0].cells.some((h) => h.includes("\uFFFD"))) { out.error = "bad_encoding"; return out; }
  const missing = REQUIRED_COLS.filter((k) => !(k in idx));
  if (missing.length) { out.error = "missing_cols"; out.missing = missing.map((k) => LEDGER_COLS.find(([c]) => c === k)[1]); return out; }
  const have = new Map(); for (const e of existing || []) { const k = entryKey(e); have.set(k, (have.get(k) || 0) + 1); }
  const num = (v) => String(v).normalize("NFKC").replace(/[,¥円\s]/g, "");
  const dt = (v) => { const m = String(v).normalize("NFKC").trim().match(/^(\d{4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})$/); return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : v; };
  for (const r of rows.slice(1)) {
    const f = {}; for (const [k] of LEDGER_COLS) if (k !== "id" && k in idx) f[k] = unq(r.cells[idx[k]] ?? "");
    for (const k of ["price_yen", "qty", "age"]) if (k in f) f[k] = num(f[k]);
    if ("date" in f) f.date = dt(f.date);
    const v = validateEntry(f, now);
    if (!v.ok) { out.errors.push({ line: r.line, msgs: v.errors }); continue; }
    const key = entryKey(v.entry), n = have.get(key) || 0;
    if (n > 0) { have.set(key, n - 1); out.skipped++; continue; }
    out.entries.push(v.entry);
  }
  if ((existing || []).length + out.entries.length > LEDGER_IMPORT_LIMITS.maxTotal) { out.error = "too_many_total"; out.entries = []; return out; }   // 合計が上限を超えるなら全部断る（一部だけ入れない）
  out.ok = true; return out;
}

// 最後の書き出しからの日数。記録なし＝null
export function daysSince(iso, now = Date.now()) {
  const t = Date.parse(iso || ""); if (!isFinite(t)) return null;
  return Math.max(0, Math.floor((now - t) / 86400000));
}
// 促しの1行。台帳が空なら出さない（null）
export function nudgeText(count, lastIso, now = Date.now(), limit = EXPORT_NUDGE_DAYS) {
  if (!count) return null;
  const d = daysSince(lastIso, now);
  if (d === null) return "まだ書き出していません。台帳は端末の中だけにあります。CSVで書き出して保管してください。";
  return d >= limit ? `最後の書き出しから${d}日たちました。CSVで書き出して保管してください。` : null;
}
export const PERSIST_TEXT = {
  granted: "この端末は、台帳を消えにくい形で保存します。",
  denied: "定期的にCSVで書き出して保管してください（この端末では、保存が消えないことを保証できません）。",
  unsupported: "定期的にCSVで書き出して保管してください（この端末では、保存が消えないことを保証できません）。",
};
export const LOSS_TEXT = "この台帳を古物営業法の帳簿として使っている場合、端末の故障・紛失・データ消去で台帳が壊れたり、なくなったりしたときは、古物営業法18条2項により、直ちに営業所を管轄する警察署長へ届け出る必要があります。書き出したCSVがあれば、記録の控えになります。";

// 保存の要求。結果は granted／denied／unsupported
export async function requestPersist(storage = globalThis.navigator && navigator.storage) {
  try {
    if (!storage || !storage.persist) return "unsupported";
    if (storage.persisted && (await storage.persisted())) return "granted";
    return (await storage.persist()) ? "granted" : "denied";
  } catch { return "unsupported"; }
}

// 台帳の保存（別の IndexedDB。配布データ souba-scan とは分ける）
function idb() {
  return new Promise((ok, ng) => {
    const r = indexedDB.open("souba-ledger", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("entries", { keyPath: "id", autoIncrement: true });
    r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error);
  });
}
export async function addEntry(f, now = new Date()) {
  const v = validateEntry(f, now); if (!v.ok) return v;
  const db = await idb();
  const id = await new Promise((ok, ng) => { const q = db.transaction("entries", "readwrite").objectStore("entries").add(v.entry); q.onsuccess = () => ok(q.result); q.onerror = () => ng(q.error); });
  return { ...v, id };
}
export async function listEntries() {
  try {
    const db = await idb();
    return await new Promise((ok) => { const q = db.transaction("entries").objectStore("entries").getAll(); q.onsuccess = () => ok(q.result || []); q.onerror = () => ok([]); });
  } catch { return []; }
}
// 1つの readwrite トランザクションでまとめて追加。戻り＝追加した件数
export async function importEntries(entries) {
  if (!entries || !entries.length) return 0;
  const db = await idb();
  return await new Promise((ok, ng) => {
    const tx = db.transaction("entries", "readwrite"), st = tx.objectStore("entries");
    for (const e of entries) st.add(e);
    tx.oncomplete = () => ok(entries.length); tx.onerror = () => ng(tx.error); tx.onabort = () => ng(tx.error);
  });
}
const getLast = () => { try { return localStorage.getItem(KEY_LAST); } catch { return null; } };
const setLast = (v) => { try { localStorage.setItem(KEY_LAST, v); } catch {} };

// 画面。root の中に作る（scan.html は <div id="ledgerBox"> と script だけ足す）
export async function mountLedger(root) {
  const el = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  root.textContent = "";
  const h = el("h2", "", "台帳（この端末の中だけ）");
  const pst = el("p", "src"), cnt = el("p", "src"), nud = el("p", "why"); nud.setAttribute("role", "status");
  const btn = el("button", "wide", "台帳をCSVで書き出す"); btn.id = "ledgerCsv";
  const det = el("details", "small"); det.append(el("summary", "", "台帳をなくしたとき"), el("p", "small", LOSS_TEXT));
  const form = el("details", "small"); form.id = "ledgerForm"; form.append(el("summary", "", "取引を1件記録する"));
  const inp = {};
  const field = (k, label, type, opts) => {
    const l = el("label", "", label + "　"); const i = opts ? el("select") : el("input"); if (opts) { i.append(new Option("選ぶ", "")); opts.forEach((o) => i.append(new Option(o, o))); } else i.type = type || "text";
    i.name = k; i.id = "lg_" + k; if (k === "age" || k === "qty" || k === "price_yen") i.inputMode = "numeric"; inp[k] = i; l.append(i); const d = el("div"); d.append(l); form.append(d);
  };
  field("date", "取引年月日", "date"); field("kind", "区分", "", KINDS); field("item", "品目"); field("qty", "数量"); field("feature", "特徴");
  field("price_yen", "金額(円)"); field("name", "相手方の氏名"); field("address", "住所"); field("job", "職業"); field("age", "年齢"); field("id_check", "本人確認の方法", "", ID_CHECKS);
  inp.date.value = localDate(); inp.qty.value = "1";
  const hint = el("p", "why"), msg = el("p", "why"); msg.setAttribute("role", "status"); hint.id = "ledgerHint"; msg.id = "ledgerMsg";
  const save = el("button", "wide", "この端末に記録する"); save.id = "ledgerSave"; save.type = "button";
  form.append(hint, save, msg, el("p", "small", "入れた個人情報はこの端末の中だけに保存し、外へは送りません。"));
  const upHint = () => { hint.textContent = exemptHint(inp.item.value, inp.price_yen.value, inp.kind.value) || ""; };
  ["item", "price_yen", "kind"].forEach((k) => inp[k].addEventListener("input", upHint));
  const imp = el("details", "small"); imp.id = "ledgerImport"; imp.append(el("summary", "", "CSV から取り込む"));
  const file = el("input"); file.type = "file"; file.accept = ".csv"; file.id = "ledgerFile";
  const ibtn = el("button", "wide", "CSV から取り込む"); ibtn.id = "ledgerImportBtn"; ibtn.type = "button";
  const imsg = el("p", "why"); imsg.setAttribute("role", "status"); imsg.id = "ledgerImportMsg";
  imp.append(el("p", "small", "この画面で書き出したCSVを読み込みます。端末の中だけで処理し、外へは送りません。同じ内容の行は飛ばします。"), file, ibtn, imsg);
  root.append(h, pst, cnt, nud, form, btn, imp, det);
  const refresh = async () => {
    const rows = await listEntries();
    cnt.textContent = `記録 ${rows.length} 件`;
    const n = nudgeText(rows.length, getLast()); nud.textContent = n || ""; nud.hidden = !n;
    return rows;
  };
  save.onclick = async () => {
    const f = {}; for (const k in inp) f[k] = inp[k].value;
    const r = await addEntry(f).catch(() => ({ ok: false, errors: ["保存できませんでした（この端末の保存領域が使えません）"] }));
    if (!r.ok) { msg.textContent = r.errors.join(" / "); return; }
    msg.textContent = `記録しました（番号 ${r.id}）。`; for (const k of ["item", "feature", "price_yen", "name", "address", "job", "age"]) inp[k].value = ""; upHint(); await refresh();
  };
  ibtn.onclick = async () => {
    const f = file.files && file.files[0]; if (!f) { imsg.textContent = "CSVファイルを選んでください。"; return; }
    try {
      if (f.size > LEDGER_IMPORT_LIMITS.maxBytes) { imsg.textContent = "ファイルが大きすぎます（5MBまで）。"; return; }
      ibtn.disabled = true; file.disabled = true;
      const r = ledgerFromCsv(await f.text(), await listEntries());
      if (!r.ok) { imsg.textContent = r.error === "bad_encoding" ? "文字コードが UTF-8 ではありません。Excel なら『CSV UTF-8』で保存し直してください。" : r.error === "unclosed_quote" ? `取り込めません。${r.line}行目の " が閉じていません。` : r.error === "missing_cols" ? `取り込めません。必須の列がありません：${r.missing.join("、")}` : r.error === "too_many_rows" ? "取り込めません。行数が多すぎます（20万行まで）。" : r.error === "too_many_total" ? "台帳の件数が上限（10万件）を超えるため取り込めません" : r.error === "empty" ? "取り込めません。中身がありません。" : "取り込めません。ファイルが大きすぎます（5MBまで）。"; return; }
      const n = await importEntries(r.entries);
      const eh = r.errors.slice(0, 5).map((x) => `${x.line}行目：${x.msgs.join("・")}`).join(" / ");
      imsg.textContent = `${n}件 取り込み・重複${r.skipped}件 飛ばし・誤り${r.errors.length}件` + (eh ? `（${eh}${r.errors.length > 5 ? " ほか" : ""}）` : "");
      await refresh();
    } catch { imsg.textContent = "取り込めませんでした（読み込みか保存に失敗しました）。"; }
    finally { ibtn.disabled = false; file.disabled = false; }
  };
  pst.textContent = PERSIST_TEXT[await requestPersist()];
  await refresh();
  btn.onclick = async () => {
    const rows = await listEntries(); const now = new Date();
    const blob = new Blob([ledgerToCsv(rows)], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = exportFileName(now.toISOString().slice(0, 10));
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    setLast(now.toISOString()); await refresh();
  };
}
