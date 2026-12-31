// Upload plan for archived reviews not yet on Drive, in the team's format:
// product folder → one folder per person (photos only) + one Google Sheet per product.
//
//   plan <stageDir>                       JSON plan; photos and sheet CSVs are copied into stageDir
//   done <dir>...                         mark posts uploaded
//   hold <dir>...                         never upload these posts (the user said no)
//   set-folder <product> <id>  |  set-person <product> <name> <id>  |  set-sheet <product> <id> <tabId>
//   roster-add <product> <fileId> <專科別:姓名,...>   |   rosters
//   allow <product>                       upload a product that has no roster (the user confirmed it)
//   skip <product>                        never upload or list any post of this product (the user said so)
//   confirm <dir> [product]               the user checked this post: it is a review (of product, if given)
//
// Before planning, a post whose product has no roster or was only guessed is matched again against the rosters
// as they are now (a roster may have come after the post); a clear match moves it and is shown as `was`.
// Not planned, listed under `waiting` for the user instead: products without a roster (allow), posts whose
// product is 未分類 or only guessed (`guessed: true`), and posts that look like no review (under 疑似非心得);
// `confirm`, `hold` or `skip` settles them.
//
// State lives in $LINE_ASSISTANT_HOME (default ~/.line-assistant): drive-map.json, rosters.json.
// It holds Drive ids and names, never review text, so the daily backup stays small; a person counts as
// uploaded once their name is in the product's `submitted`, which also prevents duplicates after a restore.
// stageDir must be the session scratchpad: the Drive connector only uploads file references from there.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HOME, STORE, config, csvOf, grams, photoTitle, readJson, reviewTools, roundRating, sheetRows, writeJson } from "./lib.mjs";

const mapFile = path.join(HOME, "drive-map.json");
const rosterFile = path.join(HOME, "rosters.json");
const map = readJson(mapFile, { products: {}, held: [] });
map.held ??= [];
map.allowed ??= [];
map.skipped ??= [];
const rosters = readJson(rosterFile, {});
const deadlines = readJson(path.join(HOME, "deadlines.json"), {});
const tools = reviewTools(config(), rosters);
// A product's deadline: its own entry, else the 教戰守則 title sharing the most wording with it (at least 3 pairs).
function deadline(product) {
  if (deadlines[product]) return deadlines[product][0];
  const g = grams(product.replace(/體驗.*$/, ""));
  const s = Object.entries(deadlines).map(([k, v]) => [v[0], [...grams(k)].filter((x) => g.has(x)).length]).sort((a, b) => b[1] - a[1]);
  return s[0]?.[1] >= 3 ? s[0][0] : "";
}
const prod = (name) => {
  const p = (map.products[name] ??= {});
  p.people ??= {}; p.submitted ??= []; p.rows ??= {}; p.folder ??= null; p.sheet ??= null; p.tab ??= null;
  return p;
};
const meta = (dir) => JSON.parse(fs.readFileSync(path.join(STORE, dir, "meta.json"), "utf8"));
const saveMeta = (dir, m) => fs.writeFileSync(path.join(STORE, dir, "meta.json"), JSON.stringify(m), { mode: 0o600 });
const posts = () => (fs.existsSync(STORE) ? fs.readdirSync(STORE).sort() : []).filter((d) => fs.existsSync(path.join(STORE, d, "meta.json")));
const sha = (f) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const roster = (product) => rosters[product]?.people ?? [];
const fail = (msg) => { console.error(msg); process.exit(2); };
const [cmd, ...args] = process.argv.slice(2);

// Sheet row of a person: roster order from row 4, anyone else after the roster (remembered).
function rowOf(product, name) {
  const r = roster(product).findIndex((p) => p[1] === name);
  if (r >= 0) return 4 + r;
  const p = prod(product);
  return (p.rows[name] ??= Math.max(3 + roster(product).length, ...Object.values(p.rows)) + 1);
}
const isDone = (m) => map.skipped.includes(m.product) || map.products[m.product]?.submitted?.includes(m.name) || map.held.some(([k, n]) => k === m.product && n === m.name);

switch (cmd) {
  case "set-folder": prod(args[0]).folder = args[1]; break;
  case "allow": if (!map.allowed.includes(args[0])) map.allowed.push(args[0]); break;
  case "skip": if (!map.skipped.includes(args[0])) map.skipped.push(args[0]); break;
  case "confirm": {
    const m = meta(args[0] ?? fail("usage: confirm <dir> [product]"));
    if (args[1]) m.product = args[1];
    Object.assign(m, { sure: true, suspect: false });
    saveMeta(args[0], m);
    console.log(JSON.stringify({ dir: args[0], product: m.product }));
    break;
  }
  case "set-person": prod(args[0]).people[args[1]] = args[2]; break;
  case "set-sheet": Object.assign(prod(args[0]), { sheet: args[1], tab: Number(args[2]) }); break;
  case "done":
  case "hold":
    for (const d of args) {
      const m = meta(d);
      if (cmd === "hold") { if (!isDone(m)) map.held.push([m.product, m.name]); continue; }
      const p = prod(m.product);
      if (!p.submitted.includes(m.name)) p.submitted.push(m.name);
      rowOf(m.product, m.name);
    }
    break;
  case "roster-add": {
    if (args.length < 3) fail("usage: roster-add <product> <fileId> <專科別:姓名,...>");
    // Names and specialties only — the source sheet's addresses and phones are never stored.
    rosters[args[0]] = { source: args[1], people: args[2].split(/[,，]/).map((x) => x.trim()).filter(Boolean).map((x) => (x.includes(":") ? x.split(":").slice(0, 2) : ["", x])) };
    writeJson(rosterFile, rosters);
    console.log(JSON.stringify({ product: args[0], people: rosters[args[0]].people.length }));
    process.exit(0);
  }
  case "rosters":
    console.log(JSON.stringify(Object.fromEntries(Object.entries(rosters).map(([k, v]) => [k, v.source]))));
    process.exit(0);
  case "plan": {
    const stage = args[0] ?? fail("usage: plan <stageDir>");
    fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
    const products = {};
    const waiting = {};
    for (const dir of posts()) {
      const m = meta(dir);
      let was;
      if (!roster(m.product).length || m.sure === false) {
        const r = tools.rosterMatch(m.text ?? "", m.name);
        if (r && r !== m.product) { was = m.product; m.product = r; m.sure = true; saveMeta(dir, m); }
        else if (r) { m.sure = true; saveMeta(dir, m); }
      }
      if (isDone(m)) continue;
      const wait = (key, extra) => (waiting[key] ??= []).push({ dir, name: m.name, from: m.from, photos: m.photos.length, ...extra });
      if (m.suspect) { wait("疑似非心得", { product: m.product }); continue; }
      if (m.product === "未分類" || (!roster(m.product).length && !map.allowed.includes(m.product))) { wait(m.product); continue; }
      if (m.sure === false) { wait(m.product, { guessed: true }); continue; }
      const known = map.products[m.product];
      const p = (products[m.product] ??= { product: m.product, folder: known?.folder ?? null, sheet: known?.sheet ?? null, tab: known?.tab ?? null, noRoster: !roster(m.product).length, people: [], fill: {} });
      // One review per person and product: the first with photos wins over a text-only repeat.
      const prev = p.people.find((x) => x.name === m.name);
      if (prev && (prev.photos.length || !m.photos.length)) continue;
      if (prev) p.people.splice(p.people.indexOf(prev), 1);
      const first = m.photos[0]?.at ?? m.at;
      const photos = m.photos.map((ph, i) => {
        const title = photoTitle(first, i, path.extname(ph.file));
        const staged = path.join(stage, `${dir}__${title}`);
        fs.copyFileSync(path.join(STORE, dir, ph.file), staged);
        fs.chmodSync(staged, 0o600);
        return { title, path: staged, sha256: sha(staged), mime: ph.file.endsWith(".png") ? "image/png" : ph.file.endsWith(".mp4") ? "video/mp4" : "image/jpeg" };
      });
      p.people.push({ dir, name: m.name, ...(was ? { was } : {}), onRoster: roster(m.product).some((r) => r[1] === m.name), folder: known?.people?.[m.name] ?? null, photos });
      p.fill[m.name] = [m.name, m.text, roundRating(m.rating), photos.length ? "已交照片" : "缺照片"];
    }
    const out = Object.values(products).map(({ fill, ...p }) => {
      // A new sheet gets every row. An existing one gets only the header's 「N位」 row and the new people's rows,
      // pasted from a temporary sheet, so rows already there (and their text) are never sent again.
      const base = sheetRows(p.product, roster(p.product), {});
      const extras = new Set([...(map.products[p.product]?.submitted ?? []), ...Object.keys(fill)].filter((n) => !roster(p.product).some((r) => r[1] === n)));
      base[1][4] = deadline(p.product);
      base[1][5] = `${roster(p.product).length || extras.size}位`;
      const grid = p.sheet ? [[], base[1]] : base.slice(0, 3 + roster(p.product).length);
      for (const [n, row] of Object.entries(fill)) grid[rowOf(p.product, n) - 1] = row;
      const file = path.join(stage, `sheet-${createHash("sha1").update(p.product).digest("hex").slice(0, 8)}.csv`);
      fs.writeFileSync(file, csvOf(Array.from(grid, (r) => r ?? [])), { mode: 0o600 });
      const pasteRows = [2, ...Object.keys(fill).map((n) => rowOf(p.product, n))];
      return { ...p, total: base[1][5], csv: { path: file, sha256: sha(file) }, ...(p.sheet ? { pasteRows } : {}) };
    });
    writeJson(mapFile, map);
    console.log(JSON.stringify(Object.keys(waiting).length ? [...out, { waiting }] : out));
    process.exit(0);
  }
  default:
    fail("usage: plan <stageDir> | done <dir>... | hold <dir>... | allow <product> | skip <product> | confirm <dir> [product] | set-folder | set-person | set-sheet | roster-add | rosters");
}
writeJson(mapFile, map);
