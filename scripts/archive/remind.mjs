// Prepares a reminder batch for everyone on a product's roster who has not posted a review yet.
//
//   node scripts/archive/remind.mjs <product> [batchFile]
//
// Finds each person's collaboration chat (name contains config.chatKeyword and the person's name) and writes a
// plan for `agent.mjs batch --file <batchFile> --preview` (default /tmp/line-batch.json, mode 600). Sends nothing:
// the batch preview and the user's numbered confirmation still decide what goes out.
// Template: config.remindTemplate, where {產品} is the product; {名字}/{全名}/{職稱} are filled by batch.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HOME, REPO, config, readJson, rosters } from "./lib.mjs";

const [product, out = "/tmp/line-batch.json"] = process.argv.slice(2);
const cfg = config();
const roster = rosters()[product]?.people;
if (!product || !roster) { console.error(`usage: remind <product>  (products with a roster: ${Object.keys(rosters()).join("、") || "none"})`); process.exit(2); }
if (!cfg.chatKeyword) { console.error("config.chatKeyword is not set"); process.exit(2); }
const submitted = new Set(readJson(path.join(HOME, "drive-map.json"), { products: {} }).products[product]?.submitted ?? []);
const template = (cfg.remindTemplate ?? "{名字}您好～提醒您 {產品} 的心得還沒收到喔！麻煩在群組分享心得、評分（1～5分）和照片，謝謝您🙏").replaceAll("{產品}", product);
const chats = (q) => execFileSync("node", [path.join(REPO, "scripts/agent.mjs"), "chats", q], { cwd: REPO, encoding: "utf8", maxBuffer: 64 << 20 })
  .trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => (c.name ?? "").includes(cfg.chatKeyword) && c.chatId);

const targets = [], missing = [], several = [];
for (const [title, name] of roster) {
  if (submitted.has(name)) continue;
  const found = chats(name).filter((c) => c.name.includes(name));
  if (!found.length) { missing.push(name); continue; }
  if (found.length > 1) several.push(name); // most recent first: use that one, and say so
  targets.push({ chatId: found[0].chatId, full: name, given: name.length >= 3 ? name.slice(1) : name, title });
}
if (targets.length > 20) { console.error(`${targets.length} people: batch takes at most 20 — send in two rounds`); }
fs.rmSync(out, { force: true });
fs.writeFileSync(out, JSON.stringify({ template, tag: true, skipPrefix: cfg.teamPrefix ?? "", targets: targets.slice(0, 20) }), { mode: 0o600, flag: "wx" });
console.log(JSON.stringify({ file: out, product, pending: targets.length + missing.length, planned: Math.min(targets.length, 20), notFound: missing, severalChats: several, later: targets.slice(20).map((t) => t.full) }));
