import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deadlineOf, photoTitle, ratingOf, reviewTools, sheetRows } from "../scripts/archive/lib.mjs";

const cfg = { teamPrefix: "TEAM", skipBrackets: ["活動"] };
const PRODUCT = "【好物】原味雞湯5入體驗組";
const roster = { [PRODUCT]: { source: "f", people: [["營養師", "王小明"], ["護理師", "陳大華"], ["藥師", "林一二"]] } };
let n = 0;
const at = (min) => new Date(Date.UTC(2026, 0, 1, 0, 0) + min * 60e3).toISOString();
const text = (from, min, t, senderId = from) => ({ messageId: String(++n), from, senderId, at: at(min), text: t });
const photo = (from, min, senderId = from) => ({ messageId: String(++n), from, senderId, at: at(min), type: "IMAGE", mediaId: `msg-${n}` });
const LONG = "這次喝了這款雞湯，味道清爽不油膩，加熱後香氣很足，早上喝一包精神很好，推薦給忙碌的人。";

test("finds reviews and the photos that belong to them", () => {
  const { reviews } = reviewTools(cfg, roster);
  const msgs = [
    photo("營養師-王小明", 0), photo("營養師-王小明", 1),
    text("營養師-王小明", 60, `評分：5 ${LONG}`),                    // photos an hour before the text
    text("護理師-陳大華", 100, `原味雞湯 ${LONG}`), photo("護理師-陳大華", 500), // photos hours later, no rating word
    text("護理師-陳大華", 101, "5分"),
    text("藥師-林一二", 200, "請問心得要寫多少字呢？"),                   // a question, not a review
    text("TEAM-小幫手", 210, `【好物】原味雞湯 心得繳交提醒 ${LONG}`),      // our own team
  ];
  const found = reviews(msgs);
  assert.deepEqual(found.map((r) => [r.name, r.photos.length, r.rating, r.product]), [
    ["王小明", 2, "5", PRODUCT],
    ["陳大華", 1, "5", PRODUCT],
  ]);
  assert.deepEqual(reviews(msgs, new Set(found.map((r) => r.m.messageId))), [], "already archived posts are skipped");
});

test("a roster member's review counts without photos, an outsider's text alone does not", () => {
  const { reviews } = reviewTools(cfg, roster);
  const found = reviews([text("藥師-林一二", 0, `雞湯${LONG}`), text("路人-張三", 5, `心得：${LONG}`)]);
  assert.deepEqual(found.map((r) => [r.name, r.photos.length]), [["林一二", 0]]);
});

test("back-to-back reviews of two products keep their own photos and ratings", () => {
  const { reviews } = reviewTools(cfg, roster);
  const msgs = [
    photo("營養師-王小明", 0), photo("營養師-王小明", 0),
    text("營養師-王小明", 20, `【精華液】\n${LONG.replace("雞湯", "精華")}`), text("營養師-王小明", 20, "4.8分"),
    photo("營養師-王小明", 21),
    text("營養師-王小明", 26, `【好物】原味雞湯 ${LONG}`), text("營養師-王小明", 27, "五分"),
  ];
  const found = reviews(msgs);
  assert.deepEqual(found.map((r) => [r.product, r.photos.length, r.rating]), [["【精華液】", 2, "5"], [PRODUCT, 1, "5"]]);
});

test("ratings, photo names and the sheet layout", () => {
  assert.equal(ratingOf("5/5 很好喝"), "5");
  assert.equal(ratingOf("推薦星星數：⭐⭐⭐⭐"), "4");
  assert.equal(ratingOf("沒有分數"), "");
  assert.equal(ratingOf("評分：3.9"), "4");
  assert.equal(ratingOf("整體評分 3.4/5"), "3");
  assert.equal(ratingOf("4.5顆星"), "5");
  assert.equal(photoTitle("2026-12-07T15:06:49Z", 2, ".jpg"), "line_oa_chat_261207_230649_group_2.jpg");
  const rows = sheetRows(PRODUCT, roster[PRODUCT].people, { 陳大華: ["陳大華", "好", "5", "已交照片"], 張三: ["張三", "讚", "4", "缺照片"] });
  assert.deepEqual(rows.slice(0, 3), [["", "", "", "體驗產品", PRODUCT], ["", "", "", "心得截稿日", "", "3位"], ["姓名", "心得", "評分", "備註"]]);
  assert.deepEqual(rows.slice(3).map((r) => [r[0], r[3]]), [["王小明", "未交"], ["陳大華", "已交照片"], ["林一二", "未交"], ["張三", "缺照片"]]);
});

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "archive-test-"));
  const env = { ...process.env, LINE_ASSISTANT_HOME: path.join(dir, "home"), ARCHIVE_DIR: path.join(dir, "store") };
  fs.mkdirSync(env.LINE_ASSISTANT_HOME); fs.mkdirSync(env.ARCHIVE_DIR);
  fs.writeFileSync(path.join(env.LINE_ASSISTANT_HOME, "rosters.json"), JSON.stringify(roster));
  fs.writeFileSync(path.join(env.LINE_ASSISTANT_HOME, "config.json"), JSON.stringify({ ...cfg, chatKeyword: "合作" }));
  const run = (script, ...a) => execFileSync("node", [`scripts/archive/${script}.mjs`, ...a], { env, encoding: "utf8" });
  const post = (dir2, name, photos = 1) => {
    const d = path.join(env.ARCHIVE_DIR, dir2);
    fs.mkdirSync(d);
    for (let i = 1; i <= photos; i++) fs.writeFileSync(path.join(d, `photo${i}.jpg`), `img${i}`);
    fs.writeFileSync(path.join(d, "meta.json"), JSON.stringify({ name, product: PRODUCT, rating: "5", text: `${name}的心得`, at: at(0), photos: Array.from({ length: photos }, (_, i) => ({ file: `photo${i + 1}.jpg`, at: at(1) })) }));
  };
  return { dir, env, run, post, stage: path.join(dir, "stage") };
}

test("drive plan: a new sheet lists the whole roster; an existing one only gets the new rows", () => {
  const s = sandbox();
  s.post("a", "陳大華", 2);
  let [p] = JSON.parse(s.run("drive-plan", "plan", s.stage));
  assert.equal(p.sheet, null);
  assert.equal(p.total, "3位");
  assert.deepEqual(p.people.map((x) => [x.name, x.photos.length, x.onRoster]), [["陳大華", 2, true]]);
  assert.match(fs.readFileSync(p.csv.path, "utf8"), /"王小明","","","未交"\n"陳大華","陳大華的心得","5","已交照片"\n"林一二","","","未交"$/);

  s.run("drive-plan", "set-sheet", PRODUCT, "sheet1", "7");
  s.run("drive-plan", "done", "a");
  s.post("b", "陳大華");             // a second post by the same person is not uploaded again
  s.post("c", "張三");               // not on the roster: goes below it
  [p] = JSON.parse(s.run("drive-plan", "plan", s.stage));
  assert.deepEqual(p.people.map((x) => [x.name, x.onRoster]), [["張三", false]]);
  assert.deepEqual(p.pasteRows, [2, 7]);
  const lines = fs.readFileSync(p.csv.path, "utf8").split("\n");
  assert.equal(lines.length, 7);
  assert.equal(lines[3], "", "rows already in the sheet are left out");
  assert.equal(lines[6], '"張三","張三的心得","5","已交照片"');

  s.run("drive-plan", "hold", "c");
  assert.deepEqual(JSON.parse(s.run("drive-plan", "plan", s.stage)), [], "held posts are never planned");
  fs.rmSync(s.dir, { recursive: true });
});

test("state backup restores exactly, and refuses a mistyped copy", () => {
  const s = sandbox();
  s.run("drive-plan", "set-folder", PRODUCT, "folder1");
  const backup = JSON.parse(s.run("state", "backup", s.stage));
  const copy = fs.readFileSync(backup.path, "utf8");
  fs.rmSync(s.env.LINE_ASSISTANT_HOME, { recursive: true });
  fs.writeFileSync(path.join(s.dir, "bad.json"), copy.replace("folder1", "folderl"));
  assert.throws(() => s.run("state", "restore", path.join(s.dir, "bad.json")), (e) => /checksum mismatch/.test(e.stdout));
  fs.writeFileSync(path.join(s.dir, "good.json"), copy.replace(/[[\]_]/g, "\\$&")); // as Drive's text view shows it
  assert.deepEqual(JSON.parse(s.run("state", "restore", path.join(s.dir, "good.json"))), { ok: true, products: 1, rosters: 1 });
  const home = s.env.LINE_ASSISTANT_HOME;
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "drive-map.json"))).products[PRODUCT].folder, "folder1");
  assert.equal(fs.statSync(path.join(home, "autostart.sh")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(home, "config.json")).mode & 0o777, 0o600);
  fs.rmSync(s.dir, { recursive: true });
});

test("drive plan: products without a roster wait for the user; a post with photos beats a text-only repeat", () => {
  const s = sandbox();
  s.post("a", "王小明", 0);
  s.post("b", "王小明", 2);
  const other = path.join(s.env.ARCHIVE_DIR, "c");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "meta.json"), JSON.stringify({ name: "張三", product: "【別款】", rating: "4", text: "讚", at: at(0), photos: [] }));
  let plan = JSON.parse(s.run("drive-plan", "plan", s.stage));
  assert.deepEqual(plan[0].people.map((x) => [x.dir, x.photos.length]), [["b", 2]]);
  assert.deepEqual(plan[1], { waiting: { "【別款】": [{ dir: "c", name: "張三", photos: 0 }] } });
  s.run("drive-plan", "allow", "【別款】");
  plan = JSON.parse(s.run("drive-plan", "plan", s.stage));
  assert.deepEqual(plan.map((p) => [p.product, p.noRoster]), [[PRODUCT, false], ["【別款】", true]]);
  fs.rmSync(s.dir, { recursive: true });
});

test("someone on several rosters: the review's wording picks the product; a team-told product is only a guess", () => {
  const list = {
    "【甲牌】海藻鈣顆粒": { source: "x", people: [["營養師", "王小明"]] },
    "【乙牌】舒緩潔膚乳": { source: "y", people: [["營養師", "王小明"]] },
  };
  const { classify } = reviewTools(cfg, list);
  assert.deepEqual(classify(`這款潔膚乳很溫和，舒緩又不緊繃。${LONG}`, [], at(0), "王小明"), { product: "【乙牌】舒緩潔膚乳", sure: true });
  const msgs = [text("TEAM-小幫手", 0, "【丙牌】原料 體驗品已寄出")];
  assert.deepEqual(classify(LONG, msgs, at(5), "李四"), { product: "【丙牌】原料", sure: false });
});

test("posts that look like promotion from someone on no roster are marked", () => {
  const { suspect } = reviewTools(cfg, roster);
  assert.equal(suspect(`看完整健賞成績 https://example.com ${LONG}`, "李四"), true);
  assert.equal(suspect(`@某人 短影音已確認OK ${LONG}`, "李四"), true);
  assert.equal(suspect(`評分 5 ${LONG}`, "李四"), false);
  assert.equal(suspect(`https://example.com ${LONG}`, "王小明"), false, "someone on a roster is never suspected");
});

test("deadlines come from the team's 教戰守則 post", () => {
  assert.deepEqual(deadlineOf("@某人 【健賞團教戰守則-【甲牌】海藻鈣顆粒】\n提醒：\n`01/06(三)` 前應協助繳交：健賞體驗心得、評分、照片"), ["【甲牌】海藻鈣顆粒", "01/06(三)"]);
  assert.equal(deadlineOf("【健賞團-中獎通知】體驗產品已寄出"), null);
});

test("drive plan: re-matches posts to rosters added later, holds guesses and suspects, fills the deadline", () => {
  const s = sandbox();
  const put = (d, m) => { fs.mkdirSync(path.join(s.env.ARCHIVE_DIR, d)); fs.writeFileSync(path.join(s.env.ARCHIVE_DIR, d, "meta.json"), JSON.stringify({ rating: "5", at: at(0), photos: [], ...m })); };
  put("a", { name: "王小明", product: "【別款】原料", sure: false, text: `原味雞湯很好喝 ${LONG}` });
  put("b", { name: "李四", product: "【別款】原料", sure: false, text: LONG });
  put("c", { name: "趙五", product: "【別款】原料", suspect: true, text: LONG });
  fs.writeFileSync(path.join(s.env.LINE_ASSISTANT_HOME, "deadlines.json"), JSON.stringify({ "【好物】原味雞湯": ["01/06(三)", at(0)] }));
  let plan = JSON.parse(s.run("drive-plan", "plan", s.stage));
  assert.deepEqual(plan[0].people.map((x) => [x.name, x.was]), [["王小明", "【別款】原料"]]);
  assert.match(fs.readFileSync(plan[0].csv.path, "utf8").split("\n")[1], /"心得截稿日","01\/06\(三\)","3位"/);
  assert.deepEqual(plan[1].waiting, {
    "【別款】原料": [{ dir: "b", name: "李四", photos: 0 }],
    "疑似非心得": [{ dir: "c", name: "趙五", photos: 0, product: "【別款】原料" }],
  });
  s.run("drive-plan", "confirm", "b", PRODUCT);
  s.run("drive-plan", "confirm", "c", PRODUCT);
  plan = JSON.parse(s.run("drive-plan", "plan", s.stage));
  assert.deepEqual(plan[0].people.map((x) => x.name), ["王小明", "李四", "趙五"]);
  fs.rmSync(s.dir, { recursive: true });
});

test("forwarded invitations and sign-ups are never reviews, even from someone on the roster", () => {
  const { reviews } = reviewTools(cfg, roster);
  const msgs = [
    text("營養師-王小明", 0, `各位醫友大家好 總幹事又來幫忙大家推播一下 原味雞湯 ${LONG}`),
    text("護理師-陳大華", 10, `想報名【好物】原味雞湯的體驗 ${LONG}`),
    text("藥師-林一二", 30, `原味雞湯 評分 4.5 ${LONG}`),
  ];
  assert.deepEqual(reviews(msgs).map((r) => [r.name, r.rating]), [["林一二", "5"]]);
});
