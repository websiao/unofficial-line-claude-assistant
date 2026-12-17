// Archives review posts (text, rating, the sender's photos) from the user's collaboration chats into $ARCHIVE_DIR.
//
//   node scripts/archive/collect.mjs [--days N] [chatId...]
//
// With no chat ids: every chat whose name contains config.chatKeyword and was active since a day before the last
// successful run (at least N days, default 2; at most 14, about as far back as LINE keeps history for this device),
// plus every chat the background capture recorded in that time. Messages come from `agent.mjs history` merged with
// the capture ($CAPTURE_DIR/<chatId>.jsonl), so reviews pushed out of LINE's short history are still found; photos
// the capture already saved are used as they are. Prints one JSON line per new post, then a summary line.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CAPTURE, HOME, REPO, STORE, config, deadlineOf, readJson, reviewTools, rosters, writeJson } from "./lib.mjs";

const args = process.argv.slice(2);
const days = args[0] === "--days" ? Number(args.splice(0, 2)[1]) : 2;
const cfg = config();
if (!cfg.chatKeyword && !args.length) { console.error("config.chatKeyword is not set (see docs/archive.md)"); process.exit(2); }
const agent = (...a) => execFileSync("node", [path.join(REPO, "scripts/agent.mjs"), ...a], { cwd: REPO, encoding: "utf8", maxBuffer: 64 << 20 });
const lines = (s) => s.trim().split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
// A missed day must not leave a gap: reach back to a day before the last full scan.
const lastFile = path.join(HOME, "collect-last.json");
const last = Date.parse(readJson(lastFile, {}).at ?? "") || 0;
const since = args.length ? 0 : Math.max(Date.now() - 14 * 864e5, Math.min(Date.now() - days * 864e5, last ? last - 864e5 : Infinity));
const fullScan = !args.length;

let chatIds = args;
if (!chatIds.length) {
  const active = lines(agent("chats", cfg.chatKeyword)).filter((c) => c.lastAt && Date.parse(c.lastAt) >= since).map((c) => c.chatId);
  const captured = fs.existsSync(CAPTURE) ? fs.readdirSync(CAPTURE).filter((f) => f.endsWith(".jsonl") && fs.statSync(path.join(CAPTURE, f)).mtimeMs >= since).map((f) => f.slice(0, -6)) : [];
  chatIds = [...new Set([...active, ...captured])];
}

const tools = reviewTools(cfg, rosters());
const tw = (iso) => new Date(Date.parse(iso) + 8 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
const safe = (s) => s.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40);
fs.mkdirSync(STORE, { recursive: true, mode: 0o700 });
const index = path.join(STORE, "index.jsonl");
const done = new Set(lines(fs.existsSync(index) ? fs.readFileSync(index, "utf8") : "").map((r) => r.messageId));
let found = 0;
// Deadlines from the team's 教戰守則 posts: { product: [date, at] }, the latest post winning.
const deadFile = path.join(HOME, "deadlines.json");
const deadlines = readJson(deadFile, {});
const started = Date.now();
const failedChats = [];
for (const chatId of chatIds) {
  let msgs;
  try { msgs = lines(agent("history", chatId, "100")); } catch { failedChats.push(chatId); console.log(JSON.stringify({ chatId, error: "history failed" })); continue; }
  const capFile = path.join(CAPTURE, `${chatId}.jsonl`);
  if (fs.existsSync(capFile)) {
    const seen = new Set(msgs.map((m) => m.messageId));
    msgs = [...msgs, ...lines(fs.readFileSync(capFile, "utf8")).filter((m) => m.messageId && !seen.has(m.messageId) && seen.add(m.messageId))]
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
  for (const x of msgs) {
    const d = tools.isTeam(x.from) && deadlineOf(x.text);
    if (d && !(deadlines[d[0]]?.[1] >= x.at)) deadlines[d[0]] = [d[1], x.at];
  }
  for (const { m, name, photos, rating, product, sure, suspect } of tools.reviews(msgs, done)) {
    const dir = path.join(STORE, `${tw(m.at).slice(0, 10)}_${safe(m.from)}_${m.messageId.slice(-6)}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const meta = { name, from: m.from, chat: m.chat, at: m.at, product, sure, suspect, rating, text: m.text, photos: [] };
    for (const [i, p] of photos.entries()) {
      const dest = path.join(dir, `photo${i + 1}`);
      const cached = fs.existsSync(path.join(CAPTURE, "media")) && fs.readdirSync(path.join(CAPTURE, "media")).find((f) => f.startsWith(`${p.mediaId}.`));
      try {
        let ext;
        if (cached) { ext = path.extname(cached); fs.copyFileSync(path.join(CAPTURE, "media", cached), dest + ext); }
        else {
          const r = JSON.parse(agent("media", p.mediaId, dest));
          ext = (r.mime || "").includes("png") ? ".png" : (r.mime || "").includes("mp4") ? ".mp4" : ".jpg";
          fs.renameSync(dest, dest + ext);
        }
        fs.chmodSync(dest + ext, 0o600);
        meta.photos.push({ file: `photo${i + 1}${ext}`, at: p.at });
      } catch { /* reported below as saved < photos */ }
    }
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta), { mode: 0o600 });
    fs.appendFileSync(index, JSON.stringify({ messageId: m.messageId, chatId, at: m.at, dir: path.basename(dir) }) + "\n", { mode: 0o600 });
    done.add(m.messageId);
    console.log(JSON.stringify({ name, product, ...(sure ? {} : { guessed: true }), ...(suspect ? { suspect: true } : {}), photos: photos.length, saved: meta.photos.length, dir: path.basename(dir) }));
    found++;
  }
}
writeJson(deadFile, deadlines);
if (fullScan && !failedChats.length) writeJson(lastFile, { at: new Date(started).toISOString() });
console.log(JSON.stringify({ done: true, scanned: chatIds.length, newPosts: found, since: new Date(since).toISOString(), ...(failedChats.length ? { failedChats: failedChats.length } : {}) }));
