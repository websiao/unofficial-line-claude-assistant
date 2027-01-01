#!/usr/bin/env node
// 給 Claude（或任何腳本）用的非互動介面：透過正在執行的服務查聊天室、讀訊息、發訊息、監看新訊息。
// 與網頁走同一個 /ws 與同樣的安全檢查（先 GET / 取瀏覽器 cookie），不直接碰 session.json。
// 不送已讀回報：用這個工具讀訊息，對方不會看到「已讀」。
//
//   node scripts/agent.mjs chats [關鍵字]              列出聊天室（id、種類、未讀、名稱），依最近活動排序
//   node scripts/agent.mjs history <chatId> [筆數]     讀最近的訊息（預設 20、最多 1000，每頁 100 往前翻），舊到新
//   node scripts/agent.mjs members <chatId> [關鍵字]    群組現在的成員（不只發過言的人）：userId 與 LINE 顯示的名稱，給 send --mention 用
//   node scripts/agent.mjs send <chatId> --file <草稿檔> [--reply <messageId>] [--mention <成員 id>] --preview
//                                                     發送前的預覽：聊天室、種類、被回覆的訊息與草稿全文，外加確認碼；不送出、不刪檔
//   node scripts/agent.mjs send <chatId> --file <草稿檔> [--reply <messageId>] [--mention <成員 id>] --confirm <確認碼>
//                                                     發送：聊天室、回覆對象與全文必須和產生確認碼的預覽完全相同，否則拒絕。
//                                                     草稿檔內容原樣送出（只去掉結尾一個換行），不經命令列，shell 不會展開草稿內容
//   node scripts/agent.mjs media <mediaId> <存檔路徑>     下載收到的照片／影片／檔案（history 的 mediaId），只能存到暫存資料夾
//   node scripts/agent.mjs photos <chatId> <messageId> <存檔資料夾>
//                                                     群組相簿或記事本通知（history 的 type: POSTNOTIFICATION）裡的照片，存成
//                                                     photo1.jpg…（只能存到暫存資料夾）；記事本另外印出全文
//   node scripts/agent.mjs batch --file <名單檔> --preview  同一範本多個聊天室：編號預覽與確認碼；不送出
//   node scripts/agent.mjs batch --confirm <確認碼> [--only 1-15] [--skip 7]  送出使用者指定的編號，每則間隔 10～20 秒
//   node scripts/agent.mjs watch [--important]         持續輸出別人傳來的新訊息，一則一行；--important 只輸出私訊、@ 自己與 @全體
//   node scripts/agent.mjs status                      LINE 是否已登入、帳號名稱、聊天室數
//   node scripts/agent.mjs login <qr.png>              QR 登入：把 QR code 存成圖片（給手機掃），有 PIN 時印出，登入完成後結束
//
// 輸出是一行一筆的 JSON，方便程式處理；錯誤印在標準錯誤，結束碼非 0。
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { request } from "node:http";
import { WebSocket } from "ws";
import QRCode from "qrcode";
import { loadConfig } from "../dist/config.js";

// The QR image is a login credential while it is valid: keep every file this script writes private.
process.umask(0o077);

// Paths on the command line are relative to where this was run from; config.yaml is always the project's own.
const invokedFrom = process.cwd();
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
const argPath = (path) => resolve(invokedFrom, path);

const WAIT_MS = 15_000;
const MAX_HISTORY = 1000; // a chat's last 1000 messages at most: 10 pages of LINE's 100
const WILDCARD = { "0.0.0.0": "127.0.0.1", "::": "::1" };

function fail(message) {
  console.error(`錯誤：${message}`);
  process.exit(1);
}

function authority(host, port) {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

function fetchCookie(connectHost, hostHeader, port) {
  return new Promise((resolve, reject) => {
    const req = request({ host: connectHost, port, path: "/", headers: { Host: hostHeader }, timeout: WAIT_MS }, (response) => {
      response.resume();
      const cookie = response.headers["set-cookie"]?.[0]?.split(";")[0];
      if (response.statusCode === 200 && cookie) resolve(cookie);
      else reject(new Error(`服務拒絕了連線（${hostHeader}）：設定的位址或連接埠可能不是這個服務。`));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => reject(new Error(`連不上服務（http://${hostHeader}）。請先執行 ${process.env.CLAUDE_CODE_REMOTE === "true" ? "sh scripts/cloud-start.sh" : "./linejs.sh start（它在前景常駐：請使用者在另一個終端機執行，不要在這裡跑）"}。`)));
    req.end();
  });
}

/** Opens /ws and resolves once the account is signed in, with every frame so far and a way to wait for more. */
async function connect(server, { allowSignedOut = false } = {}) {
  const connectHost = WILDCARD[server.host] ?? server.host;
  const hostHeader = server.host in WILDCARD ? `localhost:${server.port}` : authority(server.host, server.port);
  const cookie = await fetchCookie(connectHost, hostHeader, server.port);
  const socket = new WebSocket(`ws://${authority(connectHost, server.port)}/ws`, { headers: { Host: hostHeader, Origin: `http://${hostHeader}`, Cookie: cookie } });
  const listeners = new Set();
  const state = { profile: undefined, channels: [], closed: false, listen: undefined };
  socket.on("message", (data) => {
    let frame;
    try { frame = JSON.parse(data.toString()); } catch { return; }
    if (frame.type === "auth:ready") state.profile = frame.profile;
    if (frame.type === "status") state.listen = frame.state;
    if (frame.type === "channels") state.channels = frame.channels;
    if (frame.type === "channel") {
      const index = state.channels.findIndex((channel) => channel.channelId === frame.channel.channelId);
      if (index >= 0) state.channels[index] = frame.channel; else state.channels.push(frame.channel);
    }
    for (const listener of listeners) listener(frame);
  });
  socket.on("close", () => {
    state.closed = true;
    for (const listener of listeners) listener({ type: "__closed" });
  });
  socket.on("error", () => {});
  const until = (match, ms = WAIT_MS) => new Promise((resolve, reject) => {
    if (state.closed) { reject(new Error("與服務的連線中斷。")); return; }
    const timer = setTimeout(() => { listeners.delete(listener); reject(new Error("等待服務回應逾時。")); }, ms);
    const listener = (frame) => {
      if (frame.type === "__closed") { clearTimeout(timer); listeners.delete(listener); reject(new Error("與服務的連線中斷。")); return; }
      if (frame.type === "error" && match.requestId && frame.requestId === match.requestId) {
        clearTimeout(timer); listeners.delete(listener); reject(Object.assign(new Error(`${frame.code}：${frame.message}`), { code: frame.code })); return;
      }
      if (match(frame)) { clearTimeout(timer); listeners.delete(listener); resolve(frame); }
    };
    listeners.add(listener);
  });
  // "restoring" comes first after a restart; wait for where it lands.
  // "authenticating" means a QR login (maybe one we were stopped in the middle of) is still running on the service.
  const readyOrIdle = until((frame) => frame.type === "auth:ready" || (frame.type === "auth:state" && ["idle", "error", "authenticating"].includes(frame.state)), 60_000);
  readyOrIdle.catch(() => {}); // awaited below; if the socket never opens, its rejection must not crash the process
  try {
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("unexpected-response", () => reject(new Error("服務拒絕了 WebSocket 連線。")));
      socket.once("error", () => reject(new Error("連不上服務的 WebSocket。")));
    });
  } catch (error) {
    socket.terminate();
    throw error;
  }
  const first = await readyOrIdle;
  state.signedIn = first.type === "auth:ready";
  state.loggingIn = first.type === "auth:state" && first.state === "authenticating";
  if (state.loggingIn && !allowSignedOut) throw new Error("服務正在進行 QR 登入（可能是上一個沒完成的 login），約 3 分鐘內結束；結束後再試。");
  if (!state.signedIn && !allowSignedOut) throw new Error("LINE 尚未登入。先執行 node scripts/agent.mjs login <qr.png>，把 QR code 給使用者用手機掃。");
  // Right after sign-in the list can still be empty while LINE answers; wait a little for a real one (an account may have none).
  if (state.signedIn && state.channels.length === 0) await until((frame) => frame.type === "channels" && frame.channels.length > 0, 15_000).catch(() => {});
  if (state.closed) throw new Error("與服務的連線中斷。"); // closed while waiting: callers must not work on a dead connection
  return {
    state,
    send: (frame) => {
      // ws drops a frame sent on a closing socket without a word: refuse, so nothing is taken for sent that never left.
      if (socket.readyState !== WebSocket.OPEN) throw Object.assign(new Error("與服務的連線中斷。"), { code: "NOT_CONNECTED" });
      socket.send(JSON.stringify(frame));
    },
    until,
    onFrame: (listener) => listeners.add(listener),
    close: () => socket.close(),
  };
}

let sequence = 0;
const requestId = () => `agent-${process.pid}-${++sequence}`;

/** One line per message: what a reader needs to understand and answer it. */
function messageLine(message, channelName, me) {
  return {
    chatId: message.channelId,
    chat: channelName,
    ...(kindOf.get(message.channelId) ? { kind: kindOf.get(message.channelId) } : {}),
    messageId: message.messageId,
    at: new Date(message.createdAt).toISOString(),
    from: message.senderName,
    senderId: message.senderId,
    ...(message.text !== undefined ? { text: message.text } : { type: message.contentType }),
    ...(message.mediaId ? { mediaId: message.mediaId } : {}),
    ...(message.replyTo ? { replyTo: message.replyTo } : {}),
    ...(message.mentions?.length ? { mentions: message.mentions.length } : {}),
    ...(me && message.mentions?.some((mention) => mention.userId === me) ? { mentionsMe: true } : {}),
    ...(message.mentions?.some((mention) => !mention.userId) ? { mentionsAll: true } : {}),
    ...(message.unsent ? { unsent: true } : {}),
    ...(message.decryptFailed ? { decryptFailed: true } : {}),
  };
}

// The id this account has in a chat: its mid, except in OpenChat, where members see it as a member id ("p…").
const memberIds = new Map();
// Chat kinds by id, kept current from the service so each message line can say whether it is a private chat.
const kindOf = new Map();
function myIdIn(connection, chatId) {
  const me = connection.state.profile?.userId;
  if (connection.state.channels.find((channel) => channel.channelId === chatId)?.kind !== "square") return Promise.resolve(me);
  if (!memberIds.has(chatId)) {
    const id = requestId();
    const waiting = connection.until(Object.assign((frame) => frame.type === "chat:membership" && frame.requestId === id, { requestId: id }), 30_000);
    connection.send({ type: "chat:membership:get", requestId: id, chatId });
    // A failed lookup (rate limit, LINE hiccup) is not remembered: the next message asks again.
    memberIds.set(chatId, waiting.then((frame) => frame.memberId, () => { memberIds.delete(chatId); return undefined; }));
  }
  return memberIds.get(chatId);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Rejects once `ms` pass (never less than 1 ms), so a slow step cannot run a command past its time budget. */
function within(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("逾時")), Math.max(1, ms)))]);
}

/**
 * Looks a few times through the chat's latest messages for one this account sent with exactly this text.
 * Everything, reconnecting included, ends by `deadline`; with the connection and reply check before it, a send can take a few minutes at worst, hence the 300-second Bash timeout in CLAUDE.md.
 */
async function findSent(conn, chatId, text, since, deadline) {
  for (const delay of [2_000, 5_000, 10_000]) {
    await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
    if (Date.now() >= deadline) break;
    try {
      // The send may have failed because the connection dropped: look through a fresh one.
      if (conn.state.closed) conn = await within(connect(config.server), deadline - Date.now());
      const me = await within(myIdIn(conn, chatId), Math.min(5_000, deadline - Date.now())).catch(() => undefined);
      const id = requestId();
      const waiting = conn.until(Object.assign((frame) => frame.type === "history" && frame.requestId === id, { requestId: id }), Math.max(1, Math.min(10_000, deadline - Date.now())));
      conn.send({ type: "history:fetch", requestId: id, chatId, limit: 10 });
      const page = await waiting;
      const hit = page.messages.find((message) => (message.senderId === me || message.senderId === conn.state.profile?.userId)
        && message.text === text && message.createdAt >= since - 5_000);
      if (hit) return hit;
    } catch {}
  }
  return undefined;
}

// A QR image is a login credential while valid: never write through an existing file or link, and keep it 0600.
function clearPath(file) {
  try { lstatSync(file); unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
}

// One preview, one send: a confirmation code works once, and only with the random secret its preview stored privately.
const confirmDir = join(tmpdir(), `line-assistant-confirm-${process.getuid?.() ?? "user"}`);
function privateConfirmDir() {
  try { mkdirSync(confirmDir, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
  const info = lstatSync(confirmDir);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid()) || (process.platform !== "win32" && info.mode & 0o077)) fail(`${confirmDir} 不是自己私有的資料夾，拒絕使用。`);
  // Previews nobody confirmed: forget them after a day.
  for (const name of readdirSync(confirmDir)) {
    try { if (Date.now() - statSync(join(confirmDir, name)).mtimeMs > 86_400_000) unlinkSync(join(confirmDir, name)); } catch {}
  }
  return confirmDir;
}
const BATCH_MAX = 20;
const MEDIA_MAX_BYTES = 200 * 1024 * 1024;
const BATCH_GAP_MS = 10_000; // 10–20 s between messages of a batch
const contentOf = (chatId, replyTo, text, mention) => JSON.stringify([chatId, replyTo ?? null, text, mention ?? null]);
function issueConfirm(chatId, replyTo, text, mention) {
  const secret = randomBytes(32).toString("hex");
  const code = createHmac("sha256", secret).update(contentOf(chatId, replyTo, text, mention)).digest("hex").slice(0, 16);
  writeFileSync(join(privateConfirmDir(), code), secret, { mode: 0o600, flag: "wx" });
  return code;
}
/** True only for a code a preview issued for exactly this content; the code is used up either way. */
function redeemConfirm(code, chatId, replyTo, text, mention) {
  if (!/^[0-9a-f]{16}$/.test(code)) return false;
  const file = join(privateConfirmDir(), code);
  let secret;
  try { secret = readFileSync(file, "utf8"); } catch { return false; }
  try { unlinkSync(file); } catch {}
  return createHmac("sha256", secret).update(contentOf(chatId, replyTo, text, mention)).digest("hex").slice(0, 16) === code;
}

/** Reads a draft that must be our own private file in the temp folder; with `consume`, deletes it after reading. */
function readDraft(draft, { consume }) {
  let real;
  try { real = realpathSync(argPath(draft)); } catch (error) { fail(`讀不到草稿檔：${error.message}`); }
  // Drafts live in the temp folder; refusing anything else keeps a misled call from sending session.json or config.yaml.
  const temps = [...new Set(["/tmp", tmpdir()].map((dir) => { try { return realpathSync(dir); } catch { return dir; } }))];
  if (!temps.some((dir) => real.startsWith(dir + sep))) fail(`草稿檔要放在暫存資料夾（${temps.join("、")}）底下。`);
  // In a shared /tmp another user could pre-create the file and read or swap the draft: only our own, unshared file counts.
  const info = statSync(real);
  if (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid()) || (process.platform !== "win32" && info.mode & 0o002)) fail("草稿檔必須是自己擁有、其他人不能寫入、沒有其他連結的一般檔案。");
  let text;
  try { text = readFileSync(real, "utf8").replace(/\r?\n$/, ""); } catch (error) { fail(`讀不到草稿檔：${error.message}`); }
  // Read once, then gone: a later send can never pick up this draft by mistake.
  if (consume) { try { unlinkSync(real); } catch {} }
  if (!text.trim()) fail("草稿檔是空的。");
  return text;
}

/** Everyone else now in a group chat, from LINE's member list; this connection may then tag any of them. */
async function fetchMembers(conn, chatId) {
  const id = requestId();
  const waiting = conn.until(Object.assign((frame) => frame.type === "chat:members" && frame.requestId === id, { requestId: id }), 60_000);
  conn.send({ type: "chat:members:get", requestId: id, chatId });
  return (await waiting).members;
}

/**
 * The one member a draft tags: someone who spoke in this chat's last 100 messages, or else someone on the group's
 * current member list (asked on this same connection, which is what lets the service tag them). The draft must
 * hold "@" + the name LINE shows for them. Fails (nothing sent) otherwise.
 */
async function resolveMention(conn, chatId, userId, text) {
  const id = requestId();
  const waiting = conn.until(Object.assign((frame) => frame.type === "history" && frame.requestId === id, { requestId: id }), 60_000);
  conn.send({ type: "history:fetch", requestId: id, chatId, limit: 100 });
  const spoke = (await waiting).messages.filter((message) => message.senderId === userId && message.senderName).at(-1);
  let name = spoke?.senderName;
  if (!name) {
    let members;
    try { members = await fetchMembers(conn, chatId); } catch (error) { return { error: `要 tag 的成員 ${userId} 在最近 100 則裡沒有發過言，也讀不到群組成員名單（${error.message}），無法 tag。` }; }
    name = members.find((member) => member.userId === userId)?.displayName;
    if (!name) return { error: `要 tag 的成員 ${userId} 不在這個聊天室的成員名單裡，無法 tag。` };
  }
  const start = text.indexOf(`@${name}`);
  if (start < 0) return { error: `草稿裡要有「@${name}」（和 LINE 顯示的名稱一模一樣），才能 tag 這位成員。` };
  return { userId, name, start, end: start + 1 + name.length };
}

/**
 * Sends one text and reports { sent: true | false | "unknown", ... }. A send the service refused is certainly not sent;
 * one it lost track of is looked for among the latest messages before anyone thinks of sending it again.
 */
async function deliver(conn, chatId, text, replyTo, mentions, chat) {
  const result = { chatId, chat, ...(replyTo ? { replyTo } : {}), ...(mentions ? { mention: mentions[0].userId } : {}), text };
  const id = requestId();
  const waiting = conn.until(Object.assign((frame) => frame.type === "sent" && frame.requestId === id, { requestId: id }), 30_000);
  waiting.catch(() => {});
  try { conn.send({ type: "message:send", requestId: id, chatId, text, ...(replyTo ? { replyTo } : {}), ...(mentions ? { mentions } : {}) }); } catch (error) {
    return { sent: false, ...result, error: error.message, note: "與服務的連線在送出前就中斷，訊息沒有送出。告訴使用者，稍後從預覽重來" };
  }
  const startedAt = Date.now();
  const deadline = startedAt + 100_000; // checking for the message ends within 100 s of sending it
  let sent;
  try { sent = await waiting; } catch (error) {
    if (["INVALID_REQUEST", "UNKNOWN_CHAT", "RATE_LIMITED", "UPLOAD_EXPIRED"].includes(error.code)) {
      return { sent: false, ...result, error: error.message, note: "服務在送出前就拒絕了，訊息沒有送出。告訴使用者原因" };
    }
    const found = await findSent(conn, chatId, text, startedAt, deadline);
    if (found) return { sent: true, ...result, messageId: found.messageId, note: `${error.message} 但已在最近訊息中確認送出` };
    return { sent: "unknown", ...result, error: error.message, note: "最近訊息裡沒找到這則：可能沒送出，也可能還在途中。不要自行重送；告訴使用者，由他決定" };
  }
  return { sent: true, ...result, messageId: sent.messageId };
}

/** Splits `--name value` options (and bare `--flag`s) from positional arguments. */
function parseOptions(list, valued, flags) {
  const options = {};
  const positional = [];
  for (let index = 0; index < list.length; index++) {
    const arg = list[index];
    if (valued.includes(arg)) {
      const value = list[++index];
      if (!value || value.startsWith("--")) fail(`${arg} 後面要接值。`);
      options[arg.slice(2)] = value;
    } else if (flags.includes(arg)) options[arg.slice(2)] = true;
    else if (arg.startsWith("--")) fail(`不認得的選項 ${arg}。`);
    else positional.push(arg);
  }
  return { options, positional };
}

function nameOf(state, chatId) {
  return state.channels.find((channel) => channel.channelId === chatId)?.name ?? chatId;
}

function requireChat(state, chatId) {
  if (!chatId) fail("缺少 chatId（先用 chats 查）。");
  if (!state.channels.some((channel) => channel.channelId === chatId)) fail(`找不到聊天室 ${chatId}（先用 chats 查）。`);
}

/**
 * A chat's last `limit` messages (up to MAX_HISTORY), oldest first. LINE answers at most 100 a page,
 * so this walks back page by page from the oldest one's cursor; `stop` ends the walk early once a page
 * holds what the caller looks for. Every page also puts its messages in the service's memory.
 */
async function recentMessages(conn, chatId, limit, { stop, timeout = 60_000 } = {}) {
  const messages = [];
  const seen = new Set();
  let before;
  while (messages.length < limit) {
    const id = requestId();
    const waiting = conn.until(Object.assign((frame) => frame.type === "history" && frame.requestId === id, { requestId: id }), timeout);
    conn.send({ type: "history:fetch", requestId: id, chatId, limit: Math.min(100, limit - messages.length), ...(before ? { before } : {}) });
    const page = await waiting;
    const fresh = page.messages.filter((message) => !seen.has(message.messageId));
    for (const message of fresh) seen.add(message.messageId);
    messages.unshift(...fresh);
    if (stop?.(fresh) || !page.hasMore || !page.cursor || !fresh.length) break;
    before = page.cursor;
    await sleep(150); // the service allows 10 history requests a second per connection
  }
  return messages.slice(-limit);
}

/** Files this script downloads go only under the temp folder; `folder` means the path itself must be a folder there. */
function inTempFolder(path, folder = false) {
  const temps = [...new Set(["/tmp", tmpdir()].map((dir) => { try { return realpathSync(dir); } catch { return dir; } }))];
  let real;
  try { real = realpathSync(path); } catch (error) { fail(`存檔資料夾不存在：${error.message}`); }
  if (folder && !statSync(real).isDirectory()) fail(`${path} 不是資料夾。`);
  if (!temps.some((dir) => real === dir || real.startsWith(dir + sep))) fail(`存檔路徑要在暫存資料夾（${temps.join("、")}）底下。`);
}

/** One /media/ item through the service (browser cookie, same checks as the page), written privately to `target`. */
async function downloadMedia(mediaId, target) {
  const connectHost = WILDCARD[config.server.host] ?? config.server.host;
  const hostHeader = config.server.host in WILDCARD ? `localhost:${config.server.port}` : authority(config.server.host, config.server.port);
  const cookie = await fetchCookie(connectHost, hostHeader, config.server.port);
  const { status, mime, bytes } = await new Promise((done, reject) => {
    const req = request({ host: connectHost, port: config.server.port, path: `/media/${mediaId}`, headers: { Host: hostHeader, Cookie: cookie }, timeout: 60_000 }, (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => { size += chunk.length; if (size > MEDIA_MAX_BYTES) req.destroy(new Error("檔案太大")); else chunks.push(chunk); });
      response.on("end", () => done({ status: response.statusCode, mime: response.headers["content-type"], bytes: Buffer.concat(chunks) }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  }).catch((error) => fail(`下載失敗：${error.message}`));
  if (status !== 200) throw new Error(`下載失敗（HTTP ${status}）：訊息可能太舊或已收回；先用 history 讀到這則再試。`);
  writeFileSync(target, bytes, { mode: 0o600, flag: "wx" });
  return { mime, bytes };
}

const [command, ...args] = process.argv.slice(2);
if (!["chats", "history", "members", "media", "photos", "send", "batch", "watch", "status", "login"].includes(command)) {
  console.error("用法：node scripts/agent.mjs chats [關鍵字] | history <chatId> [筆數] | members <chatId> [關鍵字] | media <mediaId> <存檔路徑> | photos <chatId> <messageId> <存檔資料夾> | send <chatId> --file <草稿檔> [--reply <messageId>] [--mention <成員 id>] (--preview | --confirm <確認碼>) | batch --file <名單檔> --preview | batch --confirm <確認碼> [--only 1-15] [--skip 7] | watch [--important] | status | login <qr.png>");
  process.exit(2);
}

let config;
try { config = await loadConfig(root); } catch { fail("無法讀取 config.yaml。"); }
let connection;
try { connection = await connect(config.server, { allowSignedOut: ["status", "login", "watch"].includes(command) }); } catch (error) { fail(error.message); }
const { state } = connection;
const refreshKinds = () => { for (const channel of state.channels) kindOf.set(channel.channelId, channel.kind); };
refreshKinds();
connection.onFrame((frame) => { if (frame.type === "channels" || frame.type === "channel") refreshKinds(); });

try {
  if (command === "status") {
    console.log(JSON.stringify({
      signedIn: state.signedIn, ...(state.loggingIn ? { loggingIn: true } : {}),
      ...(state.profile ? { name: state.profile.displayName } : {}), chats: state.channels.length,
      ...(state.signedIn && state.listen ? { lineConnection: state.listen } : {}),
    }));
  } else if (command === "login") {
    if (!args[0]) fail("缺少 QR 圖片的輸出路徑，例如 login /tmp/line-qr.png。");
    const file = argPath(args[0]);
    // Stopped from outside (Monitor, TaskStop, Ctrl+C): the image must not outlive this process either.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => { clearPath(file); process.exit(1); });
    if (state.signedIn) {
      console.log(JSON.stringify({ signedIn: true, name: state.profile?.displayName, note: "已經登入，不需要掃碼" }));
    } else if (state.loggingIn) {
      fail("服務上一個 QR 登入還在進行（例如上次 login 被中途停掉），約 3 分鐘後結束；之後再執行 login。");
    } else {
      connection.onFrame((frame) => {
        if (frame.type === "auth:qr") {
          clearPath(file);
          void QRCode.toFile(file, frame.url, { width: 480, margin: 2 }).then(() => {
            chmodSync(file, 0o600);
            console.log(JSON.stringify({ qr: file, note: "請用手機 LINE 掃描；約 3 分鐘內有效" }));
          }, (error) => fail(`無法寫入 QR 圖片：${error.message}`));
        }
        if (frame.type === "auth:pin") console.log(JSON.stringify({ pin: frame.code, note: "請在手機 LINE 輸入這個 PIN" }));
      });
      connection.send({ type: "auth:start" });
      const ready = await connection.until((frame) => frame.type === "auth:ready" || (frame.type === "auth:state" && frame.state === "error")
        || (frame.type === "error" && frame.code === "LOGIN_UNAVAILABLE"), 300_000)
        .catch((error) => { clearPath(file); fail(`${error.message} QR 圖片已刪除；問使用者要不要重新執行 login。`); });
      // The image is useless once login ends either way, and a credential until then: remove it now.
      clearPath(file);
      if (ready.type === "error") fail("服務目前無法開始登入（可能有另一個登入正在進行），約 3 分鐘後再試。");
      if (ready.type !== "auth:ready") fail("登入失敗或逾時，QR 圖片已刪除；問使用者要不要重新執行 login。");
      console.log(JSON.stringify({ signedIn: true, name: ready.profile.displayName, note: "QR 圖片已刪除" }));
    }
  } else if (command === "chats") {
    const keyword = args.join(" ").trim().toLowerCase();
    const list = state.channels
      .filter((channel) => !keyword || channel.name.toLowerCase().includes(keyword))
      .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0));
    for (const channel of list) {
      console.log(JSON.stringify({
        chatId: channel.channelId, kind: channel.kind, name: channel.name,
        ...(channel.unreadCount ? { unread: channel.unreadCount } : {}),
        ...(channel.lastMessageAt ? { lastAt: new Date(channel.lastMessageAt).toISOString() } : {}),
        ...(channel.lastMessage ? { last: channel.lastMessage.text?.slice(0, 60) ?? channel.lastMessage.contentType } : {}),
      }));
    }
  } else if (command === "history") {
    const [chatId, count] = args;
    requireChat(state, chatId);
    const limit = Math.min(MAX_HISTORY, Math.max(1, Number.parseInt(count ?? "20", 10) || 20));
    const messages = await recentMessages(connection, chatId, limit);
    const name = nameOf(state, chatId);
    const me = await myIdIn(connection, chatId);
    for (const message of messages.slice(-limit)) console.log(JSON.stringify(messageLine(message, name, me)));
  } else if (command === "members") {
    // Everyone else now in a group chat (not only who has spoken), to find the id for send --mention.
    const [chatId, ...words] = args;
    requireChat(state, chatId);
    const keyword = words.join(" ").trim().toLowerCase();
    let members;
    try { members = await fetchMembers(connection, chatId); } catch (error) { fail(error.code === "CHAT_MEMBERS_UNSUPPORTED" ? "只有群組可以列出成員。" : `讀不到成員名單：${error.message}`); }
    const chat = nameOf(state, chatId);
    for (const member of members) {
      if (keyword && !member.displayName.toLowerCase().includes(keyword)) continue;
      console.log(JSON.stringify({ chatId, chat, userId: member.userId, name: member.displayName }));
    }
  } else if (command === "media") {
    // A received photo, video or file, by the mediaId `history` shows; saved only under the temp folder, private.
    const [mediaId, out, ...extra] = args;
    if (!mediaId || !out || extra.length || !/^(msg|file)-[A-Za-z0-9_-]{1,200}$/.test(mediaId)) fail("用法：media <mediaId（history 輸出的 msg-… 或 file-…）> <存檔路徑>");
    const target = resolve(argPath(out));
    inTempFolder(dirname(target));
    let mime, bytes;
    try { ({ mime, bytes } = await downloadMedia(mediaId, target)); } catch (error) { fail(error.code ? `無法寫入 ${target}：${error.message}` : error.message); }
    console.log(JSON.stringify({ saved: target, mime, bytes: bytes.length }));
  } else if (command === "photos") {
    // The photos behind an album or note notification in a group, saved privately under the temp folder.
    const [chatId, messageId, out, ...extra] = args;
    if (!chatId || !messageId || !out || extra.length || !/^\d{1,24}$/.test(messageId)) fail("用法：photos <chatId> <messageId（history 裡 type 為 POSTNOTIFICATION 的那則）> <存檔資料夾>");
    const folder = resolve(argPath(out));
    inTempFolder(folder, true);
    requireChat(state, chatId);
    // The service only answers for notifications it has shown: read back to the message first.
    const isTarget = (message) => message.messageId === messageId;
    const found = (await recentMessages(connection, chatId, MAX_HISTORY, { stop: (page) => page.some(isTarget) })).find(isTarget);
    if (!found) fail(`這則訊息不在這個聊天室最近 ${MAX_HISTORY} 則裡。`);
    if (found.contentType !== "POSTNOTIFICATION") fail("這則不是相簿或記事本通知（history 的 type 要是 POSTNOTIFICATION）。");
    const id = requestId();
    const waiting = connection.until(Object.assign((frame) => frame.type === "post:photos" && frame.requestId === id, { requestId: id }), 90_000);
    connection.send({ type: "post:photos:get", requestId: id, chatId, messageId });
    let post;
    try { post = await waiting; } catch (error) { fail(error.code === "POST_PHOTOS_UNSUPPORTED" ? "這則不是群組的相簿或記事本通知（或是分享的 VOOM 貼文），沒有可下載的照片。" : `讀不到照片：${error.message}`); }
    let saved = 0;
    for (const [index, photo] of post.photos.entries()) {
      const n = index + 1;
      try {
        const temp = join(folder, `photo${n}.part`);
        const { mime, bytes } = await downloadMedia(photo.mediaId, temp);
        const file = join(folder, `photo${n}${mime === "image/png" ? ".png" : mime === "image/gif" ? ".gif" : ".jpg"}`);
        try { lstatSync(file); unlinkSync(temp); throw new Error(`${file} 已經存在`); } catch (error) { if (error.code !== "ENOENT") throw error; }
        renameSync(temp, file);
        saved++;
        console.log(JSON.stringify({ n, saved: file, mime, bytes: bytes.length, ...(photo.width ? { width: photo.width, height: photo.height } : {}) }));
      } catch (error) {
        console.log(JSON.stringify({ n, saved: false, error: error.message }));
      }
    }
    console.log(JSON.stringify({ done: true, chatId, chat: nameOf(state, chatId), messageId, from: found.senderName, at: new Date(found.createdAt).toISOString(), kind: post.kind, photos: post.photos.length, saved, ...(post.text !== undefined ? { text: post.text } : {}) }));
  } else if (command === "send") {
    const { options, positional } = parseOptions(args, ["--file", "--reply", "--mention", "--confirm"], ["--preview"]);
    const [chatId, ...extra] = positional;
    const replyTo = options.reply;
    const mentionId = options.mention;
    // The text comes only from a file, never from the command line, so no shell ever parses the draft.
    if (!chatId || extra.length || !options.file || (options.preview ? options.confirm : !options.confirm)) {
      fail("用法：send <chatId> --file <草稿檔> [--reply <messageId>] [--mention <成員 id>] --preview，使用者確認後再用 --confirm <確認碼> 送出。");
    }
    if (options.preview) {
      const text = readDraft(options.file, { consume: false });
      requireChat(state, chatId);
      if (text.length > config.limits.textMaxLength) fail(`草稿有 ${text.length} 字，超過上限 ${config.limits.textMaxLength}；請縮短。`);
      let replied;
      if (replyTo) {
        const isTarget = (message) => message.messageId === replyTo;
        const found = (await recentMessages(connection, chatId, MAX_HISTORY, { stop: (page) => page.some(isTarget) })).find(isTarget);
        if (!found) fail(`在這個聊天室最近 ${MAX_HISTORY} 則裡找不到要回覆的訊息 ${replyTo}。`);
        replied = { messageId: replyTo, from: found.senderName, text: found.text?.slice(0, 80) ?? found.contentType };
      }
      let mention;
      if (mentionId) {
        if (kindOf.get(chatId) === "user") fail("一對一聊天不能 tag。");
        mention = await resolveMention(connection, chatId, mentionId, text);
        if (mention.error) fail(mention.error);
      }
      console.log(JSON.stringify({
        preview: true, chat: nameOf(state, chatId), kind: kindOf.get(chatId), chatId,
        ...(replied ? { replyTo: replied } : {}), ...(mention ? { mention: { userId: mention.userId, name: mention.name } } : {}),
        text, confirm: issueConfirm(chatId, replyTo, text, mentionId),
        note: "把 chat、kind、replyTo、mention 與 text 原樣給使用者確認；確認後用同樣的參數加 --confirm <confirm> 送出（不要加 --preview）",
      }));
    } else {
      requireChat(state, chatId); // before using up the draft and code, so an unknown chat can be retried as is
      const text = readDraft(options.file, { consume: true });
      if (!redeemConfirm(options.confirm, chatId, replyTo, text, mentionId)) fail("確認碼無效：已經用過，或聊天室、回覆對象、tag 對象、草稿內容和預覽時不同。草稿檔已刪除，重新寫草稿並 --preview 給使用者確認。");
      if (replyTo) {
        // The service replies only to messages it holds in memory, and a restart (VM resume) empties it: show it the chat again.
        const isTarget = (message) => message.messageId === replyTo;
        let recent;
        try { recent = await recentMessages(connection, chatId, MAX_HISTORY, { stop: (page) => page.some(isTarget), timeout: 30_000 }); } catch (error) {
          console.log(JSON.stringify({ sent: false, chatId, chat: nameOf(state, chatId), replyTo, text, error: error.message, note: "送出前重讀聊天室失敗，沒有送出。告訴使用者，稍後從預覽重來" }));
          process.exit(1);
        }
        if (!recent.some(isTarget)) {
          console.log(JSON.stringify({ sent: false, chatId, chat: nameOf(state, chatId), replyTo, text, note: `要回覆的訊息已不在這個聊天室最近 ${MAX_HISTORY} 則裡，沒有送出。告訴使用者，問要不要改成不回覆直接送` }));
          process.exit(1);
        }
      }
      let mentions;
      if (mentionId) {
        // Read the chat again: the service tags only members it has seen speak or just listed for this connection,
        // and a restart empties its memory.
        let mention;
        try { mention = await resolveMention(connection, chatId, mentionId, text); } catch (error) { mention = { error: error.message }; }
        if (mention.error) {
          console.log(JSON.stringify({ sent: false, chatId, chat: nameOf(state, chatId), mention: mentionId, text, error: mention.error, note: "送出前無法確認 tag 對象，沒有送出。告訴使用者，稍後從預覽重來" }));
          process.exit(1);
        }
        mentions = [{ userId: mention.userId, start: mention.start, end: mention.end }];
      }
      const outcome = await deliver(connection, chatId, text, replyTo, mentions, nameOf(state, chatId));
      console.log(JSON.stringify(outcome));
      process.exit(outcome.sent === true ? 0 : 1);
    }
  } else if (command === "batch") {
    // Many chats, one template: a numbered preview, then the user picks which numbers go out.
    const { options, positional } = parseOptions(args, ["--file", "--confirm", "--only", "--skip"], ["--preview"]);
    if (positional.length || (options.preview ? !options.file || options.confirm : !options.confirm)) {
      fail("用法：batch --file <名單檔> --preview，使用者確認編號後 batch --confirm <確認碼> [--only 1-15] [--skip 7,9]。");
    }
    if (options.preview) {
      let plan;
      try { plan = JSON.parse(readDraft(options.file, { consume: true })); } catch (error) { fail(`名單檔不是有效的 JSON：${error.message}`); }
      const { template, tag, targets, skipPrefix } = plan ?? {};
      if (skipPrefix !== undefined && (typeof skipPrefix !== "string" || !skipPrefix)) fail("skipPrefix 要是非空字串。");
      if (typeof template !== "string" || !template.trim() || !Array.isArray(targets) || targets.length === 0) fail("名單檔要有 template（文字）與 targets（陣列）。");
      if (targets.length > BATCH_MAX) fail(`一批最多 ${BATCH_MAX} 個聊天室，請分批。`);
      const items = [];
      for (const [index, target] of targets.entries()) {
        const { chatId, full = "", given = "", title = "" } = target ?? {};
        const n = index + 1;
        if (typeof chatId !== "string" || !state.channels.some((channel) => channel.channelId === chatId)) { items.push({ n, chatId, error: "找不到這個聊天室" }); continue; }
        let text = template.replaceAll("{名字}", given).replaceAll("{全名}", full).replaceAll("{職稱}", title).replace(/\r?\n$/, "");
        let mention;
        let tagNote;
        if (tag && kindOf.get(chatId) !== "user") {
          // The member to tag: someone else who spoke recently (not the user's own team, named by skipPrefix), preferring the one whose name holds the target's.
          const id = requestId();
          const waiting = connection.until(Object.assign((frame) => frame.type === "history" && frame.requestId === id, { requestId: id }), 60_000);
          connection.send({ type: "history:fetch", requestId: id, chatId, limit: 100 });
          const me = state.profile?.userId;
          const speakers = new Map();
          for (const message of (await waiting).messages) {
            if (message.senderId && message.senderId !== me && message.senderName && !(skipPrefix && message.senderName.startsWith(skipPrefix))) speakers.set(message.senderId, message.senderName);
          }
          const named = [...speakers].filter(([, name]) => full && name.includes(full));
          const pick = named.length === 1 ? named[0] : speakers.size === 1 ? [...speakers][0] : undefined;
          if (pick) { mention = { userId: pick[0], name: pick[1] }; text = `@${pick[1]} ${text}`; }
          else tagNote = speakers.size === 0 ? "最近沒有醫事人員發言，無法 tag" : `有 ${speakers.size} 位可能的對象，無法確定要 tag 誰`;
        }
        if (text.length > config.limits.textMaxLength) { items.push({ n, chatId, chat: nameOf(state, chatId), error: "訊息太長" }); continue; }
        items.push({ n, chatId, chat: nameOf(state, chatId), kind: kindOf.get(chatId), ...(mention ? { mention } : {}), ...(tagNote ? { tagNote } : {}), text });
      }
      const code = randomBytes(8).toString("hex");
      writeFileSync(join(privateConfirmDir(), `batch-${code}`), JSON.stringify(items.filter((item) => !item.error)), { mode: 0o600, flag: "wx" });
      for (const item of items) console.log(JSON.stringify(item));
      console.log(JSON.stringify({ preview: true, items: items.length, ready: items.filter((item) => !item.error).length, confirm: code, note: "把每一則的 n、chat、mention／tagNote、text 原樣給使用者看；使用者明確指定要送的編號後用 --confirm <confirm> [--only …] [--skip …] 送出" }));
    } else {
      if (!/^[0-9a-f]{16}$/.test(options.confirm)) fail("確認碼格式不對。");
      const file = join(privateConfirmDir(), `batch-${options.confirm}`);
      let items;
      try { items = JSON.parse(readFileSync(file, "utf8")); } catch { fail("確認碼無效或已經用過：重新 batch --preview 給使用者確認。"); }
      try { unlinkSync(file); } catch {}
      const numbers = (spec) => new Set(String(spec).split(/[,，、\s]+/).filter(Boolean).flatMap((part) => {
        const range = /^(\d+)(?:-(\d+))?$/.exec(part);
        if (!range) fail(`看不懂編號「${part}」。`);
        const from = Number(range[1]), to = Number(range[2] ?? range[1]);
        return Array.from({ length: Math.max(0, to - from + 1) }, (_, offset) => from + offset);
      }));
      const only = options.only ? numbers(options.only) : undefined;
      const skip = options.skip ? numbers(options.skip) : new Set();
      const chosen = items.filter((item) => (!only || only.has(item.n)) && !skip.has(item.n));
      if (chosen.length === 0) fail("沒有選到任何一則。");
      for (const [index, item] of chosen.entries()) {
        if (index > 0) await sleep(BATCH_GAP_MS + Math.floor(Math.random() * BATCH_GAP_MS)); // paced, so LINE does not see a burst
        let mentions;
        if (item.mention) {
          let mention;
          try { mention = await resolveMention(connection, item.chatId, item.mention.userId, item.text); } catch (error) { mention = { error: error.message }; }
          if (mention.error) { console.log(JSON.stringify({ n: item.n, sent: false, chat: item.chat, text: item.text, error: mention.error, note: "送出前無法確認 tag 對象，這則沒有送出" })); continue; }
          mentions = [{ userId: mention.userId, start: mention.start, end: mention.end }];
        }
        const outcome = await deliver(connection, item.chatId, item.text, undefined, mentions, item.chat);
        console.log(JSON.stringify({ n: item.n, ...outcome }));
        if (outcome.sent === "unknown") {
          console.log(JSON.stringify({ stopped: true, remaining: chosen.slice(index + 1).map((rest) => rest.n), note: "有一則不確定是否送出，其餘先停下、沒有送出；告訴使用者，由他決定" }));
          process.exit(1);
        }
      }
    }
  } else if (command === "watch") {
    // Runs until stopped: when the service restarts (update, VM resume) it reconnects by itself.
    const { options } = parseOptions(args, [], ["--important"]);
    let current = connection;
    // On stdout as well, so whatever relays the watch to Claude shows why it stopped or what LINE is doing.
    const announce = (conn, extra) => {
      if (!conn.state.signedIn) {
        console.log(JSON.stringify({ signedIn: false, ...(conn.state.loggingIn ? { loggingIn: true } : {}), ...extra, note: conn.state.loggingIn ? "服務正在進行 QR 登入，約 3 分鐘後用 status 查，登入後再監看" : "LINE 已登出：照 CLAUDE.md〈QR 登入〉重新登入後再監看" }));
        process.exit(1);
      }
      const lineConnection = conn.state.listen && conn.state.listen !== "listening" ? { lineConnection: conn.state.listen } : {};
      if (extra || lineConnection.lineConnection) console.log(JSON.stringify({ ...extra, ...lineConnection }));
    };
    announce(current);
    for (;;) {
      console.error(`監看中：${current.state.profile?.displayName ?? ""}（Ctrl+C 結束）`);
      await new Promise((closed) => {
        let queue = Promise.resolve(); // keeps lines in arrival order while an OpenChat member id is looked up
        current.onFrame((frame) => {
          if (frame.type === "__closed") { closed(); return; }
          // LINE itself dropping (e.g. logged out by a newer session) leaves the service up but silent: say so.
          // Through the same queue as messages, so lines come out in the order the service sent them.
          const say = (line) => { queue = queue.then(() => console.log(JSON.stringify(line))); };
          if (frame.type === "status") { say({ lineConnection: frame.state, at: new Date().toISOString() }); return; }
          if (frame.type === "auth:state" && frame.state !== "ready") { say({ signedIn: false, state: frame.state, note: "LINE 已登出：照 CLAUDE.md〈QR 登入〉重新登入" }); return; }
          if (frame.type !== "message") return;
          const { message } = frame;
          const conn = current;
          queue = queue.then(async () => {
            // A slow OpenChat member lookup must not hold up every other chat's messages for long.
            const me = await within(myIdIn(conn, message.channelId), 5_000).catch(() => undefined);
            // Own messages (sent here, on the phone or by a bot) are not news.
            if (message.senderId === me || message.senderId === conn.state.profile?.userId) return;
            const line = messageLine(message, nameOf(conn.state, message.channelId), me);
            // Important = private chats and messages that mention this account or everyone.
            if (options.important && line.kind !== "user" && !line.mentionsMe && !line.mentionsAll) return;
            console.log(JSON.stringify(line));
          });
        });
        if (current.state.closed) closed(); // closed before the listener was there
      });
      console.error("與服務的連線中斷，重新連線中…");
      memberIds.clear();
      for (let attempt = 1; ; attempt++) {
        await sleep(Math.min(30_000, attempt * 3_000));
        try { current = await connect(config.server, { allowSignedOut: true }); break; } catch (error) { console.error(`重新連線失敗（${error.message}），稍後再試。`); }
      }
      announce(current, { reconnected: true, at: new Date().toISOString(), note: "中斷期間的新訊息不會補送；需要時用 history 查" });
      for (const channel of current.state.channels) kindOf.set(channel.channelId, channel.kind);
      current.onFrame((frame) => { if (frame.type === "channels" || frame.type === "channel") for (const channel of current.state.channels) kindOf.set(channel.channelId, channel.kind); });
    }
  }
} catch (error) {
  fail(error.message);
} finally {
  if (command !== "watch") connection.close();
}
