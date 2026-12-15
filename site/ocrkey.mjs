// 07 OCR の文字から「型番の候補」を拾い、照合キーにする（model_formats_1209.md の書式・ocr_model_1209.md の補正）。
// ブラウザでも bun/node でも動く純関数。自動確定はしない（候補と点数を返すだけ）。
// 入力：lines＝[{text, conf}] か文字列の配列（conf は 0〜1 または 0〜100。無ければ 1）、hint＝{maker}（任意・"Canon" "ソニー" など）
// 出力：[{model, maker, key, evidence, score, fixes}]（点数の高い順）。key は pricecore.modelKey。
// 個体番号（シリアル・デートコード・カード番号）は候補に入れない。
import { modelKey } from "./pricecore.mjs";

// ---- 取り違えの表（期待する文字 → 読み違えやすい文字） ----
const LOOK = { O: "0Q", 0: "OQ", I: "1L|!", 1: "IL|!", L: "1I|", S: "5", 5: "S", B: "8", 8: "B", Z: "2", 2: "Z", G: "6", 6: "G" };
const TO_DIGIT = { O: "0", Q: "0", I: "1", L: "1", "|": "1", "!": "1", S: "5", B: "8", Z: "2", G: "6" };
const TO_ROMAN = { 1: "I", L: "I", "|": "I", "!": "I" };
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\\-\/]/g, "\\$&");
// 固定の文字列を「読み違えも許す」正規表現に（NIKKOR → N[I1L|!]KK[O0Q]R）
const looseRe = (lit) => [...lit].map((ch) => /[A-Z0-9]/.test(ch) ? `[${ch}${esc(LOOK[ch] || "")}]` : esc(ch)).join("");

// ---- 書式の部品 ----
const L = (a, b = a) => ({ t: "L", a, b });    // 英字（取り違えは直さない）
const D = (a, b = a, greedy = false) => ({ t: "D", a, b, greedy });    // 数字（O→0 など読み違えを直す）
const R = (a, b = a) => ({ t: "R", a, b });    // ローマ数字 I V X（1・l → I）
const S = { t: "S" };                          // 空白かハイフン（省略可）
const H = { t: "H" };                          // 書式の固定ハイフン（落ちても読む＝補正1回）
const P = { t: "P" };                          // 小数点（, も可）
const C = (cls) => ({ t: "C", cls });          // 文字クラスそのまま（直さない）
const A = (...alts) => ({ t: "A", alts, res: alts.map((a) => new RegExp(`^${looseRe(a)}$`)) });   // 選択肢（読み違えは直す＝NIKK0R→NIKKOR）
const N = (cls) => ({ t: "N", cls });          // 数字1文字（クラス内の英字は数字に直す＝補正1回）
const O = (...parts) => ({ t: "O", parts });   // 省略可の塊

function compile(parts) {
  const kinds = [];
  const walk = (ps) => ps.map((p) => {
    if (typeof p === "string") {
      kinds.push({ t: "lit", e: p });
      return `(${looseRe(p)})`;
    }
    if (p.t === "O") return `(?:${walk(p.parts)})?`;
    kinds.push(p);
    switch (p.t) {
      case "L": return `([A-Z]{${p.a},${p.b}})`;
      case "D": return `([0-9OQIL|!SBZG]{${p.a},${p.b}}${p.greedy ? "" : "?"})`;
      case "R": return `([IVX1L|!]{${p.a},${p.b}}?)`;
      case "S": return `([ \\-]?)`;
      case "H": return `(-?)`;
      case "P": return `([.,])`;
      case "C": case "N": return `(${p.cls})`;
      case "A": return `(${p.alts.map(looseRe).join("|")})`;
    }
  }).join("");
  const src = walk(parts);
  return { re: new RegExp(`(?<![A-Z0-9])${src}(?![A-Z0-9])`, "g"), kinds };
}

// 1つの塊を書式に照らして直す → {text, repairs:["O→0",…]}
function repair(m, kinds) {
  let out = "", fixes = [];
  kinds.forEach((k, i) => {
    const v = m[i + 1];
    if (v == null) return;
    if (k.t === "lit") {
      for (let j = 0; j < v.length; j++) if (v[j] !== k.e[j]) fixes.push(`${v[j]}→${k.e[j]}`);
      out += k.e;
    } else if (k.t === "D") {
      for (const ch of v) { const r = TO_DIGIT[ch]; if (r) { fixes.push(`${ch}→${r}`); out += r; } else out += ch; }
    } else if (k.t === "R") {
      for (const ch of v) { const r = TO_ROMAN[ch]; if (r) { fixes.push(`${ch}→${r}`); out += r; } else out += ch; }
    } else if (k.t === "A") {
      const i2 = k.res.findIndex((r) => r.test(v));
      const e = i2 >= 0 ? k.alts[i2] : v;
      for (let j = 0; j < v.length; j++) if (v[j] !== e[j]) fixes.push(`${v[j]}→${e[j]}`);
      out += e;
    } else if (k.t === "H") { out += "-"; if (v !== "-") fixes.push("-補完"); }
    else if (k.t === "N") { const r = TO_DIGIT[v]; if (r) { fixes.push(`${v}→${r}`); out += r; } else out += v; }
    else if (k.t === "P") out += ".";
    else out += v;
  });
  return { text: out.replace(/\s+/g, " ").trim(), repairs: fixes };
}

// ---- 型番の書式（model_formats_1209.md §1-2・eval_set_1209.md） ----
// need：メーカーの手がかり（hint か周りの文字）が無いと候補にしない。base：書式の特定度（0〜1）
const mmLens = (prefix, tail) => [...prefix, D(1, 3), O("-", D(2, 3)), O("MM"), S, "F", O("/"), D(1, 2), O(P, D(1)), O("-", D(1, 2), O(P, D(1))), ...tail];
const PATTERNS = [
  // ソニー
  { id: "sony_ilce", maker: "sony", base: 0.9, parts: ["ILCE", H, D(1, 4), L(0, 2), D(0, 1)] },
  { id: "sony_dsc", maker: "sony", base: 0.85, parts: ["DSC", H, L(1, 3), D(2, 4, true), L(0, 2), D(0, 1)] },
  { id: "sony_sel", maker: "sony", base: 0.85, parts: ["SEL", D(2, 4), L(0, 3), D(0, 3), L(0, 2), D(0, 1)] },
  { id: "sony_zv", maker: "sony", base: 0.7, parts: ["ZV", H, L(1, 2), D(1, 2), L(0, 2)] },
  // キヤノン
  { id: "canon_eos", maker: "canon", base: 0.85, parts: ["EOS", S, L(0, 1), D(1, 3), L(0, 2), O(S, "MARK", S, R(1, 4))] },
  { id: "canon_lens", maker: "canon", base: 0.85, parts: mmLens([A("EF-S", "EF", "RF-S", "RF")], [O(S, C("L")), O(S, "IS"), O(S, R(1, 3)), O(S, A("NANO USM", "USM", "STM"))]) },
  { id: "canon_ixy", maker: "canon", base: 0.8, parts: ["IXY", S, D(2, 4), L(0, 1)] },
  // ニコン
  { id: "nikon_lens", maker: "nikon", base: 0.85, parts: mmLens([A("AF-S NIKKOR", "AF-P NIKKOR", "NIKKOR Z", "Z NIKKOR", "AF-S", "AF-P", "NIKKOR"), S], [O(S, C("[GE]")), O(S, "ED"), O(S, "VR")]) },
  { id: "nikon_z", maker: "nikon", base: 0.7, need: true, parts: [C("Z"), S, D(1, 2), O(R(1, 3))] },
  { id: "nikon_d", maker: "nikon", base: 0.7, need: true, parts: [C("D"), D(3, 4), O(C("X"))] },
  // 富士フイルム
  { id: "fuji_x", maker: "fuji", base: 0.75, parts: [C("X"), "-", L(1, 3), D(1, 2), L(0, 2)] },
  { id: "fuji_x100", maker: "fuji", base: 0.8, parts: [C("X"), D(3), L(0, 2)] },
  { id: "fuji_gfx", maker: "fuji", base: 0.85, parts: ["GFX", D(2, 3), L(0, 2)] },
  // オリンパス／OM SYSTEM
  { id: "olympus_em", maker: "olympus", base: 0.8, parts: ["E", "-", C("M"), D(1, 2), O(S, "MARK", S, R(1, 4))] },
  { id: "olympus_om", maker: "olympus", base: 0.65, need: true, parts: ["OM", S, D(1, 2)] },
  // パナソニック
  { id: "pana_body", maker: "panasonic", base: 0.85, parts: [A("DC", "DMC"), H, L(1, 2), D(1, 3), L(0, 2), D(0, 1)] },
  { id: "pana_lens", maker: "panasonic", base: 0.85, parts: [C("[HS]"), "-", L(1, 3), D(4, 6), O(C("E"))] },
  // タムロン・ライカ・リコー（型式が短く他と紛れる＝メーカーの手がかりが要る）
  { id: "tamron_code", maker: "tamron", base: 0.8, need: true, parts: [C("[A-F]"), D(3)] },
  { id: "leica_order", maker: "leica", base: 0.6, need: true, parts: [D(5)] },
  { id: "leica_body", maker: "leica", base: 0.7, need: true, parts: [C("M"), D(2), O("-", C("P"))] },
  { id: "ricoh_gr", maker: "ricoh", base: 0.8, need: true, parts: ["GR", S, R(1, 4), O(C("X"))] },
  // ブランドバッグ（品番だけ。デートコード・シリアルは入れない）
  { id: "lv_code", maker: "lv", base: 0.8, parts: [C("[MNP]"), D(5)] },
  { id: "prada_code", maker: "prada", base: 0.75, parts: [N("[12IL]"), L(2), D(3), L(0, 1)] },
  { id: "gucci_style", maker: "gucci", base: 0.5, need: true, parts: [D(6)] },
  // 汎用（ゲーム機・時計・家電など。ハイフン区切りの型番）
  { id: "lens_spec", maker: null, base: 0.4, parts: mmLens([], [O(S, "DG"), O(S, "DN"), O(S, "ART")]).slice(0) , lens: true },
  // ラベル付きの短い型番（Model A2342）と、ラベルなしの英字4＋数字3（SBDC101）。前者は MODEL/TYPE/型番/品番 の直後だけ（PX44②）
  { id: "model_a1d4", maker: null, base: 0.5, labeled: true, parts: [L(1), D(4)] },
  { id: "generic_l4d3", maker: null, base: 0.45, parts: [L(4), D(3)] },
  { id: "generic_hyphen", maker: null, base: 0.6, generic: true, parts: [L(2, 5), "-", O(L(1), "-"), C("[A-Z0-9]{3,8}"), O("-", C("[A-Z0-9]{1,4}"))] },
].map((p) => ({ ...p, ...compile(p.parts) }));

// ---- メーカーの手がかり ----
const MAKER_WORDS = {
  canon: /CANON|キヤノン|キャノン/, nikon: /NIKON|NIKKOR|ニコン/, sony: /SONY|ソニー/, fuji: /FUJIFILM|FUJI|富士フイルム|富士フィルム/,
  olympus: /OLYMPUS|OM SYSTEM|ZUIKO|オリンパス/, panasonic: /PANASONIC|LUMIX|パナソニック/, sigma: /SIGMA|シグマ/, tamron: /TAMRON|タムロン/,
  leica: /LEICA|ライカ/, ricoh: /RICOH|PENTAX|リコー/, lv: /LOUIS ?VUITTON|VUITTON|ヴィトン|ビトン/, gucci: /GUCCI|グッチ/, prada: /PRADA|プラダ/,
};
const MAKER_NAME = { canon: "Canon", nikon: "Nikon", sony: "Sony", fuji: "Fujifilm", olympus: "Olympus/OM SYSTEM", panasonic: "Panasonic", sigma: "Sigma", tamron: "Tamron", leica: "Leica", ricoh: "Ricoh", lv: "Louis Vuitton", gucci: "Gucci", prada: "Prada" };
const makersIn = (s) => new Set(Object.entries(MAKER_WORDS).filter(([, re]) => re.test(s)).map(([k]) => k));

// 個体番号のラベル（この語より後ろの文字は候補にしない）
const SERIAL_LABEL = /SERIAL|S\/N|\bSN\b|\bSER\.|DATE ?CODE|MADE IN|\bLOT\b|\bIMEI\b|CARD|製造番号|シリアル|刻印|№/;
const NO_SERIAL = /(?<!(?:MODEL|TYPE|型番|品番) ?[:：]? ?)\bNO\.? ?\d[\d\-]*/g;   // 「No. 2034567」＝製造番号。この数字の部分だけ空白にし、同じ行の型番は残す（PX44④）
const MODEL_LABEL = /(?:MODEL|TYPE|型番|品番) ?(?:NO\.?)? ?[:：]? ?$/;   // 「MODEL: 」の直後＝メーカー語が無くても型番として拾う（点は下げる）
// 規格・認証・電源の表記（PX43）：この語より後ろは、間に MODEL/TYPE などのラベルが無い限り型番にしない（FCC ID: BCG-E1234・INPUT: DC-12V・JIS-C8303）
const SPEC_LABEL = /\bFCC ?ID\b|\bIC ?:|\b(?:INPUT|OUTPUT)\b|\b(?:JIS|IEC|ISO)\b[- ]?[A-Z]?[- ]?\d/;
const SPEC_TEXT = /^(?:DC|AC)-\d[\d.\-]*(?:V|A|MA|W|HZ)?$/;   // DC-12V・AC-100-240V（電圧の表記。DC-S5M2 のような型番は英字で始まるので落とさない）
const LABEL_ONLY = /^(?:MODEL|TYPE|型番|品番|型式|形式)(?: ?NO\.?)? ?[:：]?$/;   // ラベルだけの行（値は次の行）
// 画面で「読み違いの可能性」を出す条件：点が 0.45 未満、または文字の直しが1つ以上（PX45⑦：直しが1か所でも印を付ける。直しの無い正解の典型 0.51〜0.81 には付けない）
// 直しの数は c.fixes（文字の置き換え「X→Y」の数）。元の行の文字（「型番→D7500」の矢印など）は数えない（PX41）
const fixCount = (c) => (Number.isFinite(c?.fixes) ? c.fixes : ((String(c?.evidence ?? "").match(/\/補正 ([^「」]*)$/) || [, ""])[1].match(/→/g) || []).length);
export const isDoubtful = (c) => c.score < 0.45 || fixCount(c) >= 1;

// 文字の正規化：全角→半角・大文字・ハイフン類の統一・空白の圧縮
export function normalizeLine(raw) {
  return String(raw ?? "").normalize("NFKC").toUpperCase()
    .replace(/[‐-―−ーｰ_~]/g, "-").replace(/\s+/g, " ").trim()
    // レンズの明るさの比率表記「1:4」「1 : 1.8」（mm の直後）は F 値＝F/4・F/1.8 にする。そのままだと型番の書式に合わず候補が消える（PX45⑤）
    .replace(/(\d ?MM) ?1 ?: ?(?=\d)/g, "$1 F/")
    // ハイフンの片側だけの空白は OCR の字間の読み違い＝詰める（AF- S・CFI -1200A01・HEG -S）。両側に空白の「 - 」は区切りなので残す（PX37）
    .replace(/([A-Z0-9])- (?=[A-Z0-9])/g, "$1-").replace(/([A-Z0-9]) -(?=[A-Z0-9])/g, "$1-")
    // 型番の語頭・ハイフン直後の縦線は数字の 1 の読み違い＝I にする（|BA104・CFI-|200A01・-|JF。後段の読み間違い候補で 1 に届く）。語の途中や「 | 」の区切りは触らない（PX37）
    .replace(/(^|[^A-Z0-9|])\|(?=[A-Z0-9])/g, "$1I");
}

const confOf = (c) => (c == null || Number.isNaN(+c) ? 1 : (+c > 1 ? Math.min(+c / 100, 1) : Math.max(+c, 0)));

export function extractModelCandidates(lines, hint = {}, opts = {}) {
  const minScore = opts.minScore ?? 0.25;
  const items = (lines || []).map((l) => (typeof l === "string" ? { text: l } : l || {}));
  const texts = items.map((l) => normalizeLine(l.text));
  const ctxText = texts.join(" \n ");
  // ラベルだけの行の次の行（空行は飛ばす）には「MODEL: 」を前に付けて読む＝ラベルと値が改行で分かれた札（PX43）
  const labelPrefix = new Set();
  for (let i = 0, prev = -1; i < texts.length; i++) {
    if (!texts[i]) continue;
    if (prev >= 0 && LABEL_ONLY.test(texts[prev]) && !LABEL_ONLY.test(texts[i])) labelPrefix.add(i);
    prev = i;
  }
  const hintSet = makersIn(normalizeLine(hint?.maker));
  const ctxSet = makersIn(ctxText);
  const best = [];   // 行ごとの候補（重なりは点の高い方）

  texts.forEach((t0, li) => {
    if (!t0) return;
    const t1 = labelPrefix.has(li) ? "MODEL: " + t0 : t0;
    const t = t1.replace(NO_SERIAL, (x) => " ".repeat(x.length));
    const cut = t.search(SERIAL_LABEL);
    const specAt = t.search(SPEC_LABEL);
    const lineCands = [];
    // 走査：s＝調べる文字列、toOrig＝s の位置→元の行の位置、join＝詰めた位置（これをまたぐ候補だけ使う）、extra＝足す補正
    const scan = (s, pats, toOrig, join, extra) => {
      for (const p of pats) {
        p.re.lastIndex = 0;
        let m;
        while ((m = p.re.exec(s)) !== null) {
          if (m[0] === "") { p.re.lastIndex++; continue; }
          const start = m.index, end = start + m[0].length;
          if (join !== -1 && !([].concat(join).some((j) => start <= j - 1 && end > j))) continue;   // 詰めた空白をまたがない＝元の行と同じ候補
          const oStart = toOrig(start), oEnd = toOrig(end - 1) + 1;
          if (/^[.,]\d/.test(s.slice(end))) continue;                    // 小数の途中で切れた（F/1.8G → F/1）＝出さない
          if (cut >= 0 && oStart >= cut) continue;                       // 個体番号のラベルより後ろ
          const { text, repairs } = repair(m, p.kinds);
          if (extra) repairs.push(extra);
          if (!text) continue;
          if (SPEC_TEXT.test(text)) continue;                            // 電圧の表記
          if (specAt >= 0 && oStart >= specAt && !/MODEL|TYPE|型番|品番/.test(t.slice(specAt, oStart))) continue;   // 規格・認証・電源のラベルより後ろ
          if (p.generic && !/\d/.test(text) && text.split("-").length < 3) continue;   // 数字なしは 3 区切り（HEG-S-KAAAA 型）だけ
          if (p.generic && /^(?:MADE|MODEL|TYPE|SERIAL|INPUT|OUTPUT|NON|ANTI|SELF|WI|E|X|T)-/.test(text)) continue;   // MADE-IN-JAPAN などの文
          if (p.labeled && !MODEL_LABEL.test(t.slice(0, oStart))) continue;   // ラベルの直後だけ
          if (/^\d{6,}$/.test(text) && p.maker !== "gucci") continue;    // 数字だけの長い列＝個体番号
          if (/^[A-Z]{2}\d{4}$/.test(text)) continue;                    // デートコード（英字2＋数字4）
          // メーカーの手がかり
          let f;
          if (!p.maker) f = 0.85;
          else if (hintSet.has(p.maker)) f = 1;
          else if (ctxSet.has(p.maker)) f = 0.95;
          else if (p.need && !(!/^\d+$/.test(text) && MODEL_LABEL.test(t.slice(0, oStart)))) continue;
          else if (p.need) f = 0.8;
          else f = (hintSet.size || ctxSet.size) && !(p.maker === "sigma") ? 0.4 : 0.9;
          const c = confOf(items[li].conf);
          const score = Math.round(Math.min(1, p.base * f * (0.5 + 0.5 * c) * Math.pow(0.85, repairs.length)) * 100) / 100;
          if (score < minScore) continue;
          const maker = p.maker ? MAKER_NAME[p.maker] : (hintSet.size === 1 ? MAKER_NAME[[...hintSet][0]] : (ctxSet.size === 1 ? MAKER_NAME[[...ctxSet][0]] : null));
          const ev = `行${li + 1}「${items[li].text}」/${p.id}` + (repairs.length ? `/補正 ${repairs.join(" ")}` : "") + (p.maker ? (hintSet.has(p.maker) ? "/メーカー指定一致" : ctxSet.has(p.maker) ? "/文中にメーカー名" : "/メーカー手がかりなし") : "");
          lineCands.push({ model: text, maker, key: modelKey(text), evidence: ev, score, fixes: repairs.filter((r) => r.includes("→")).length, _s: oStart, _e: oEnd });
        }
      }
    };
    scan(t, PATTERNS, (x) => x, -1, null);
    // 英数字の間の空白を1つだけ詰めた行も試す（ILC E-7M4・SEL 2470GM）。汎用書式は誤検出が増えるので使わない
    const specific = PATTERNS.filter((p) => !p.generic && !p.lens);
    for (let i = 1; i < t.length - 1; i++) {
      if (t[i] !== " " || !/[A-Z0-9-]/.test(t[i - 1]) || !/[A-Z0-9-]/.test(t[i + 1])) continue;
      scan(t.slice(0, i) + t.slice(i + 1), specific, (x) => (x < i ? x : x + 1), i, "空白詰め");
    }
    // 空白が2〜4つ入った行（AF- S NIKKOR 風・CF I- 1200A01）：英数字の間の空白を全部詰めた行も試す。詰めた所のどれかをまたぐ候補だけ（PX37）
    const gaps = [];
    for (let i = 1; i < t.length - 1; i++) if (t[i] === " " && /[A-Z0-9-]/.test(t[i - 1]) && /[A-Z0-9-]/.test(t[i + 1])) gaps.push(i);
    if (gaps.length >= 2 && gaps.length <= 4) {
      let s2 = "", map = [], joins = [];
      for (let i = 0; i < t.length; i++) { if (gaps.includes(i)) { joins.push(s2.length); continue; } map.push(i); s2 += t[i]; }
      scan(s2, specific, (x) => map[x], joins, "空白詰め");
    }
    // 同じ行で重なる候補は点が高い方（同点は長い方）を残す
    lineCands.sort((a, b) => b.score - a.score || (b._e - b._s) - (a._e - a._s));
    const kept = [];
    for (const c of lineCands) if (!kept.some((k) => c._s < k._e && k._s < c._e)) kept.push(c);
    best.push(...kept);
  });

  // 照合キーが同じなら最高点だけ
  const byKey = new Map();
  for (const c of best) {
    const o = byKey.get(c.key);
    if (!o || c.score > o.score) byKey.set(c.key, c);
  }
  return [...byKey.values()].sort((a, b) => b.score - a.score)
    .map(({ _s, _e, ...c }) => c);
}

// 貼り付けの入口（PX38）：スマホ標準の文字認識（iPhone のテキスト認識表示・Google レンズ）でコピーした文字から候補を出す。
// 重さの上限＝2000字・60行・1行200字（超えた分は読まない）。自動確定はしない＝上位 max 件を返すだけ。
export const PASTE_LIMITS = Object.freeze({ chars: 2000, lines: 60, lineChars: 200, max: 5 });
export function pasteCandidates(text, hint = {}) {
  const lines = String(text ?? "").slice(0, PASTE_LIMITS.chars).split(/\r\n|\r|\n/)
    .map((l) => l.slice(0, PASTE_LIMITS.lineChars)).filter((l) => l.trim()).slice(0, PASTE_LIMITS.lines);
  if (!lines.length) return [];
  return extractModelCandidates(lines, hint).slice(0, PASTE_LIMITS.max);
}
