// Background capture (no Claude involved): follows `agent.mjs watch` and keeps
//   - messages of config.marketingChats            → config.marketingLog (default /tmp/line-mkt.jsonl), for the daily digest
//   - messages of chats named with config.chatKeyword → $CAPTURE_DIR/<chatId>.jsonl, and their photos and videos from
//     people outside the team → $CAPTURE_DIR/media/<mediaId>.<ext>, so reviews survive LINE's short history
//   - sign-out / connection notices                → both logs
// Files are mode 600 under /tmp and pruned after config.captureDays (default 45). Restarts watch if it ends.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { CAPTURE, REPO, config, reviewTools } from "./lib.mjs";

const cfg = config();
const mkt = new Set(cfg.marketingChats ?? []);
const mktLog = cfg.marketingLog ?? "/tmp/line-mkt.jsonl";
const keep = (cfg.captureDays ?? 45) * 864e5;
const { isTeam } = reviewTools(cfg);
const mediaDir = path.join(CAPTURE, "media");
fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
const append = (file, line) => fs.appendFileSync(file, line + "\n", { mode: 0o600 });

function prune() {
  for (const dir of [CAPTURE, mediaDir]) for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    try { const s = fs.statSync(p); if (s.isFile() && Date.now() - s.mtimeMs > keep) fs.unlinkSync(p); } catch { /* gone */ }
  }
}

function save(m) {
  if (!m.mediaId || !/IMAGE|VIDEO/.test(m.type ?? "") || isTeam(m.from) || !/^[\w-]+$/.test(m.mediaId)) return;
  const tmp = path.join(mediaDir, `${m.mediaId}.part`);
  execFile("node", [path.join(REPO, "scripts/agent.mjs"), "media", m.mediaId, tmp], { cwd: REPO }, (err, out) => {
    if (err) { fs.rmSync(tmp, { force: true }); return; }
    let mime = "";
    try { mime = JSON.parse(out).mime ?? ""; } catch { /* default jpg */ }
    fs.renameSync(tmp, path.join(mediaDir, m.mediaId + (mime.includes("png") ? ".png" : mime.includes("mp4") ? ".mp4" : ".jpg")));
  });
}

function run() {
  const watch = spawn("node", [path.join(REPO, "scripts/agent.mjs"), "watch"], { cwd: REPO, stdio: ["ignore", "pipe", "ignore"] });
  readline.createInterface({ input: watch.stdout }).on("line", (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (!m.chatId) { if (m.signedIn === false || m.lineConnection) { append(mktLog, line); append(path.join(CAPTURE, "status.jsonl"), line); } return; }
    if (mkt.has(m.chatId)) append(mktLog, line);
    if (cfg.chatKeyword && (m.chat ?? "").includes(cfg.chatKeyword) && /^[\w-]+$/.test(m.chatId)) {
      append(path.join(CAPTURE, `${m.chatId}.jsonl`), line);
      save(m);
    }
  });
  watch.on("exit", () => setTimeout(run, 60_000));
}

prune();
setInterval(prune, 864e5);
run();
