// 07 間違えやすい型番の候補（PX6-K・ocr_model_1209.md「辞書での正規化」3〜4）。ブラウザでも bun/node でも動く純関数。
// 候補を出すだけ：価格は扱わず、利用者が選ぶまで確定にしない。候補は配布データ（idx.model）にある型番だけ。
// 学習＝（読んだ型番→選んだ型番）の回数を端末内に持つだけ。個人情報なし・外部送信なし。

// 読んだ文字→本当の文字。L→1・G→6 は片方向だけ（小文字の l・G を数字と読み違える型・PX36。逆の 1→L・6→G は足さない＝1→I・6 はそのまま）
export const MISREAD = Object.freeze({ O: "0", 0: "O", I: "1", 1: "I", S: "5", 5: "S", B: "8", 8: "B", Z: "2", 2: "Z", L: "1", G: "6" });
export const REASON_LABEL = Object.freeze({ misread: "読み間違えやすい文字（O/0 など）の違い", digit: "同じシリーズで数字1桁の違い", edit1: "1文字の違い", prefix: "末尾（色・容量などの記号）が欠けている可能性", learned: "前に選び直した組" });
// 頭が一致（12-14 Muse 指摘 J）：読んだ型番が見つからない時だけ使う。末尾が1〜4文字足りない登録型番を候補にする
export const PREFIX_MIN = 4, PREFIX_MAX_EXTRA = 4;
export function isPrefixOf(read, key) { return read.length >= PREFIX_MIN && key.length > read.length && key.length - read.length <= PREFIX_MAX_EXTRA && key.startsWith(read); }

// 編集距離（挿入・削除・置換）。上限 cap を超えたら cap+1 を返して打ち切る
export function editDistance(a, b, cap = 3) {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]; let min = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < min) min = cur[j];
    }
    if (min > cap) return cap + 1;
    prev = cur;
  }
  return prev[b.length];
}

// 2つの照合キーの近さ。近くなければ null。{reason, dist}
export function closeness(a, b) {
  if (!a || !b || a === b) return null;
  if (a.length === b.length) {
    const diff = [];
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff.push(i);
    if (diff.length && diff.every((i) => MISREAD[a[i]] === b[i])) return { reason: "misread", dist: diff.length };
    if (diff.length === 1 && /\d/.test(a[diff[0]]) && /\d/.test(b[diff[0]]) && /^[A-Z]+/.test(a) && /^[A-Z]+/.test(b)) return { reason: "digit", dist: 1 };
  }
  const d = editDistance(a, b, 1);
  return d === 1 ? { reason: "edit1", dist: 1 } : null;
}

export const learnKey = (read, chosen) => read + ">" + chosen;

// idx：pricecore.buildIndex の結果（idx.model＝型番キー→商品id[]）。learned：{ "読み>選び": 回数 }
// 返り値：最大 max 件 [{key, ids, reason, dist, learned}]。選び直しの回数が多いものを先に、次に近さ（misread→digit→edit1）、型番順。
// opts.prefix＝true で「頭が一致」も候補にする（見つからない時だけ渡す）
export function confusableCandidates(idx, readKey, learned = {}, max = 3, opts = {}) {
  if (!idx || !idx.model || !readKey) return [];
  const RANK = { misread: 0, digit: 1, prefix: 2, edit1: 3 };
  const out = [];
  for (const [key, ids] of idx.model) {
    if (key === readKey || !ids || !ids.length) continue;
    const c = closeness(readKey, key) || (opts.prefix && isPrefixOf(readKey, key) ? { reason: "prefix", dist: key.length - readKey.length } : null), n = Number(learned[learnKey(readKey, key)]) || 0;
    if (!c && !n) continue;   // 近くなくても、利用者が前に選び直した組なら出す（配布データにある物だけ）
    out.push({ key, ids: ids.slice(), reason: c ? c.reason : "learned", dist: c ? c.dist : 9, learned: n });
  }
  out.sort((x, y) => y.learned - x.learned || (RANK[x.reason] ?? 4) - (RANK[y.reason] ?? 4) || x.dist - y.dist || (x.key < y.key ? -1 : 1));
  return out.slice(0, max);
}

// 学習の記録（純関数）：古い順に捨てて最大 cap 組
export function recordPick(learned, readKey, chosenKey, cap = 300) {
  const next = { ...(learned || {}) };
  if (!readKey || !chosenKey || readKey === chosenKey) return next;
  const k = learnKey(readKey, chosenKey), n = (Number(next[k]) || 0) + 1;
  delete next[k]; next[k] = n;   // 末尾へ移す＝新しい物ほど後ろ
  const keys = Object.keys(next);
  for (const old of keys.slice(0, Math.max(0, keys.length - cap))) delete next[old];
  return next;
}
