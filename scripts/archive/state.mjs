// Backs up and restores the archive's settings, so a replaced cloud machine picks up where it left off.
//
//   backup <stageDir>   writes <stageDir>/line-assistant-state.json (config, rosters, Drive map, reply style) → {path, sha256, previous}
//   saved <driveId>     remember the uploaded backup's Drive id (the next backup reports it as `previous` to trash)
//   restore <file>      checks the file's own checksum, then writes the settings and the capture's autostart.sh
//
// The backup goes to the user's own Drive, never to the repo. It carries names and ids, not review text.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HOME, REPO, readJson, writeJson } from "./lib.mjs";

const files = { config: "config.json", rosters: "rosters.json", map: "drive-map.json", last: "collect-last.json", deadlines: "deadlines.json", style: "style.json" };
const sum = (body) => createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
const [cmd, arg] = process.argv.slice(2);
const fail = (msg) => { console.log(JSON.stringify({ ok: false, error: msg })); process.exit(1); };

function autostart() {
  const file = path.join(HOME, "autostart.sh");
  const q = (s) => `'${s.replace(/'/g, "'\\''")}'`;
  fs.writeFileSync(file, `#!/bin/sh\n# Started by scripts/cloud-start.sh once LINE is signed in.\numask 077\n# No exec: scripts/cloud-start.sh finds this shell by its path to avoid starting a second copy.\nwhile true; do node ${q(path.join(REPO, "scripts/archive/capture.mjs"))}; sleep 60; done\n`, { mode: 0o700 });
  fs.chmodSync(file, 0o700);
}

if (cmd === "backup" && arg) {
  const body = Object.fromEntries(Object.entries(files).map(([k, f]) => [k, readJson(path.join(HOME, f), {})]));
  if (!body.config.chatKeyword) fail("nothing to back up: config.json is missing");
  fs.mkdirSync(arg, { recursive: true, mode: 0o700 });
  const out = path.join(arg, "line-assistant-state.json");
  fs.writeFileSync(out, JSON.stringify({ sum: sum(body), body }), { mode: 0o600 });
  console.log(JSON.stringify({ path: out, sha256: createHash("sha256").update(fs.readFileSync(out)).digest("hex"), previous: readJson(path.join(HOME, "backup.json"), {}).id ?? null }));
} else if (cmd === "saved" && arg) {
  writeJson(path.join(HOME, "backup.json"), { id: arg, at: new Date().toISOString() });
} else if (cmd === "restore" && arg) {
  // Drive's text view escapes markdown characters (\[ \] \_ \*); a copy taken from there is accepted as is.
  let data = null;
  try { data = JSON.parse(fs.readFileSync(arg, "utf8").trim().replace(/\\([[\]_*])/g, "$1")); } catch { /* reported below */ }
  if (!data?.body || data.sum !== sum(data.body)) fail("checksum mismatch: the file was not copied exactly");
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  for (const [k, f] of Object.entries(files)) writeJson(path.join(HOME, f), data.body[k] ?? {});
  autostart();
  console.log(JSON.stringify({ ok: true, products: Object.keys(data.body.map.products ?? {}).length, rosters: Object.keys(data.body.rosters).length }));
} else if (cmd === "autostart") {
  autostart();
} else {
  console.error("usage: backup <stageDir> | saved <driveId> | restore <file> | autostart");
  process.exit(2);
}
