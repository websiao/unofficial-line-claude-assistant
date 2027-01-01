// Shared logic for the review archive (scripts/archive/*.mjs). Pure functions plus small file helpers.
// Nothing here names a chat, a person or a team: those come from the user's config outside the repo
// (~/.line-assistant/config.json), because anything from LINE must never be committed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HOME = process.env.LINE_ASSISTANT_HOME || path.join(os.homedir(), ".line-assistant");
export const STORE = process.env.ARCHIVE_DIR || "/tmp/line-archive";
export const CAPTURE = process.env.CAPTURE_DIR || "/tmp/line-capture";
export const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
export const config = () => readJson(path.join(HOME, "config.json"), {});
export const rosters = () => readJson(path.join(HOME, "rosters.json"), {});

const HOUR = 3600e3;
const ms = (x) => Date.parse(x.at);
const compact = (t) => (t ?? "").replace(/\s/g, "");
const isLong = (x) => compact(x.text).length >= 40;
const isPhoto = (x) => x.mediaId && /IMAGE|VIDEO/.test(x.type ?? "");

export function grams(t) {
  const g = new Set();
  const c = t.replace(/[【】\s]/g, "");
  for (let i = 0; i + 1 < c.length; i++) g.add(c.slice(i, i + 2));
  return g;
}

// The user wants whole-number scores: 4.5 → 5, 3.9 → 4, 3.4 → 3 (half rounds up).
export function roundRating(r) {
  const n = Number(r);
  return r === "" || r == null || !Number.isFinite(n) ? "" : String(Math.round(n));
}

export function ratingOf(t) {
  const m = /(?:評分|分數|星數|星星數)[^0-9★⭐]{0,6}(\d(?:\.\d)?)/.exec(t) ?? /(\d(?:\.\d)?)\s*(?:分|顆星|\/\s*5)/.exec(t);
  if (m) return roundRating(m[1]);
  if (/^\s*五\s*分/.test(t)) return "5";
  const stars = (t.match(/[★⭐]/g) ?? []).length;
  return stars ? String(Math.min(stars, 5)) : "";
}

// Photos belong to the sender's next long text within 3 h (photos, then the review);
// failing that, to the previous one within 12 h (the review, then photos later).
export function photosOf(m, msgs) {
  const mine = msgs.filter((x) => x.senderId === m.senderId);
  return mine.filter(isPhoto).filter((p) => {
    const next = mine.find((x) => isLong(x) && ms(x) > ms(p) && ms(x) - ms(p) <= 3 * HOUR);
    if (next) return next === m;
    return mine.filter((x) => isLong(x) && ms(x) <= ms(p) && ms(p) - ms(x) <= 12 * HOUR).at(-1) === m;
  });
}

// A rating sent as its own short message (「5分」) by the same person, the nearest one within 30 min.
export function ratingNear(m, msgs) {
  const near = msgs.filter((x) => x !== m && x.senderId === m.senderId && x.text && x.text.length <= 20 && Math.abs(ms(x) - ms(m)) <= 0.5 * HOUR)
    .sort((a, b) => Math.abs(ms(a) - ms(m)) - Math.abs(ms(b) - ms(m)));
  for (const x of near) { const r = ratingOf(x.text); if (r) return r; }
  return "";
}

// cfg: { teamPrefix, skipBrackets: [...] }, list: rosters.json, names: extra known real names.
export function reviewTools(cfg, list = {}, names = []) {
  const team = cfg.teamPrefix ? new RegExp(`^${cfg.teamPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i") : null;
  const isTeam = (from) => !!team && team.test(from ?? "");
  const known = [...new Set([...names, ...Object.values(list).flatMap((r) => r.people.map((p) => p[1]))])];
  // The real name: the longest known name inside the display name, else the display name minus its title prefix.
  const realName = (from) => known.filter((n) => from.includes(n)).sort((a, b) => b.length - a.length)[0]
    ?? (from.replace(/^[^-]*-/, "").replace(/[-A-Za-z(（].*$/, "") || from);
  const skip = (cfg.skipBrackets ?? []).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const bracket = (t) => (t.match(/【[^】]{1,40}】[^\s，,。！!：:（(]{0,30}/g) ?? []).map((x) => x.trim())
    .filter((x) => !(skip && new RegExp(`^【(${skip})`).test(x)) && !/^【\d+月/.test(x) && /^【[^】，,、 ]{1,12}】/.test(x));
  // Wording of a product's core name (no brackets, counts, 體驗組).
  const core = (k) => k.replace(/[【】]/g, "").replace(/\d+\s*[入包盒罐瓶].*$/, "").replace(/體驗.*$/, "");
  const about = (text, k) => [...grams(core(k))].some((g) => text.includes(g));
  const rosterProducts = (name) => Object.keys(list).filter((k) => list[k].people.some((p) => p[1] === name));

  const score = (text, k) => [...grams(core(k))].filter((g) => text.includes(g)).length;
  // The roster product a review is clearly about: the only roster the person is on, if the text names it at all;
// else, among the person's own rosters (any roster, more strictly, for someone
  // on none), the one sharing the most wording with the text, and only when no other roster ties it.
  function rosterMatch(text, name) {
    const mine = rosterProducts(name);
    if (mine.length === 1 && score(text, mine[0]) >= 1) return mine[0];
    const pool = mine.length ? mine : Object.keys(list);
    const min = mine.length ? 2 : 3;
    const s = pool.map((k) => [k, score(text, k)]).filter(([, n]) => n >= min).sort((a, b) => b[1] - a[1]);
    return s.length && (s.length === 1 || s[0][1] > s[1][1]) ? s[0][0] : null;
  }
  // [product, sure]: sure only when the review's own wording names it.
  function guessProduct(review, msgs, at) {
    const ours = [...new Set(msgs.filter((x) => x.text && isTeam(x.from)).flatMap((x) => bracket(x.text)))];
    let best, top = 1;
    for (const p of ours) { const n = [...grams(p)].filter((g) => review.includes(g)).length; if (n > top) { best = p; top = n; } }
    if (best) return [best, true];
    const own = bracket(review)[0];
    if (own) return [own, true];
    // Else the product our team last told this chat was due or shipped, before the review: a guess.
    const before = msgs.filter((x) => x.text && isTeam(x.from) && ms(x) <= Date.parse(at) && bracket(x.text).length);
    const told = before.filter((x) => /心得繳交/.test(x.text)).at(-1) ?? before.filter((x) => /錄取|寄出|出貨|已寄|體驗品|體驗產品/.test(x.text)).at(-1);
    return told ? [bracket(told.text)[0], false] : ["未分類", false];
  }
  // { product, sure }: a clear roster match first, else the guess.
  function classify(review, msgs, at, name) {
    const r = rosterMatch(review, name);
    if (r) return { product: r, sure: true };
    const [product, sure] = guessProduct(review, msgs, at);
    return { product, sure };
  }
  const productOf = (review, msgs, at, name) => classify(review, msgs, at, name).product;
  // Not a review, most likely: from someone on no roster, with a link, an @-mention up front, or promotion wording.
  const PROMO = /https?:\/\/|健賞成績|短影音|reels|發布|轉發|團購|優惠|下單|報告/i;
  const suspect = (text, name) => !rosterProducts(name).length && (PROMO.test(text) || /^@/.test(text.trim()));
  const INVITE = /新品報名|想報名|我要報名|總幹事又來|推播一下|案件[A-ZＡ-Ｚ]\b|案件[A-ZＡ-Ｚ][^a-z]|特別邀約|有興趣\+1/;
  const REVIEW = /推薦星星|星星數|心得|★|⭐|評分|分數|體驗產品|\d(?:\.\d)?\s*(?:分|顆星)|[1-5]\s*\/\s*5/;
  // Review posts in msgs (oldest first): a long text from someone outside the team that reads like a review
  // and comes with photos — or, from someone on a roster, is about that product (photos optional).
  function reviews(msgs, done = new Set()) {
    const out = [];
    for (const m of msgs) {
      if (!m.text || isTeam(m.from) || done.has(m.messageId) || !isLong(m)) continue;
      const name = realName(m.from ?? "");
      const onRoster = rosterProducts(name).some((k) => about(m.text, k));
      const rating = ratingOf(m.text) || ratingNear(m, msgs);
      if (INVITE.test(m.text)) continue; // a forwarded invitation or a sign-up, not a review
      if (!REVIEW.test(m.text) && !onRoster && !rating) continue;
      // A note carries its own photos; album uploads are photo messages like any other.
      const photos = m.notePhotos?.length ? m.notePhotos : photosOf(m, msgs);
      if (!photos.length && !onRoster) continue; // text alone is a question, a quoted invitation or a repeat
      const { product, sure } = classify(m.text, msgs, m.at, name);
      out.push({ m, name, photos, rating, product, sure, suspect: suspect(m.text, name) });
    }
    return out;
  }
  return { isTeam, realName, bracket, about, score, rosterProducts, rosterMatch, classify, productOf, suspect, reviews };
}

// A product's deadline from the team's 教戰守則 post: 【健賞團教戰守則-【品牌】產品】 … `01/06(三)` 前應協助繳交.
export function deadlineOf(text) {
  const m = (text ?? "").match(/教戰守則\s*[-－]\s*(【[^】]+】[^】\n]*?)】[\s\S]*?`?(\d{1,2}\/\d{1,2}(?:\s*[（(][^)）]{1,2}[)）])?)`?\s*前/);
  return m ? [m[1].trim(), m[2].replace(/\s/g, "")] : null;
}

// Drive photo name, as the team's folders have it: line_oa_chat_YYMMDD_HHMMSS_group_N (Taipei time of the first photo).
export function photoTitle(firstAt, i, ext) {
  const d = new Date(Date.parse(firstAt) + 8 * HOUR).toISOString();
  return `line_oa_chat_${d.slice(2, 4)}${d.slice(5, 7)}${d.slice(8, 10)}_${d.slice(11, 13)}${d.slice(14, 16)}${d.slice(17, 19)}_group_${i}${ext}`;
}

// The product sheet: header, then the roster in its order (未交 until filled), then anyone else who posted.
// filled: { name: [name, text, rating, note] }.
export function sheetRows(product, roster, filled) {
  const names = roster.map((p) => p[1]);
  const extra = Object.keys(filled).filter((n) => !names.includes(n));
  const total = names.length || extra.length;
  return [
    ["", "", "", "體驗產品", product],
    ["", "", "", "心得截稿日", "", `${total}位`],
    ["姓名", "心得", "評分", "備註"],
    ...names.map((n) => filled[n] ?? [n, "", "", "未交"]),
    ...extra.map((n) => filled[n]),
  ];
}
export const csvOf = (rows) => rows.map((r) => r.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
