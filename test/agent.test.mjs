// scripts/agent.mjs against a stand-in service: the paths Claude depends on (preview/confirm sending, deciding whether a
// failed send went out, watching, login cleanup) run end to end through the real script in a child process.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, link, mkdtemp, readFile, rm, stat, symlink, writeFile, access } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WebSocketServer } from "ws";

const repo = resolve(import.meta.dirname, "..");

/** A copy of the script next to its own config.yaml, so tests never touch the project's config. */
async function workspace(t, port) {
  const dir = await mkdtemp(join(tmpdir(), "agent-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(join(repo, "scripts"), join(dir, "scripts"), { recursive: true });
  await symlink(join(repo, "dist"), join(dir, "dist"));
  await symlink(join(repo, "node_modules"), join(dir, "node_modules"));
  const example = await readFile(join(repo, "config.example.yaml"), "utf8");
  await writeFile(join(dir, "config.yaml"), example.replace(/port: 3789/, `port: ${port}`));
  return dir;
}

/**
 * The service side of /ws, scripted per test. `behave(frame, ws, fake)` answers what the script sends; history is
 * whatever is in `fake.messages`.
 */
async function fakeService(t, { auth = "ready", channels = [{ channelId: "c1", kind: "user", name: "Amy" }, { channelId: "g1", kind: "group", name: "Team" }], behave = () => {} } = {}) {
  const fake = {
    upgrades: 0,
    sockets: new Set(),
    received: [],
    messages: [{ messageId: "m0", channelId: "c1", senderId: "u2", senderName: "Amy", text: "hi", createdAt: Date.now() - 60_000 }],
    auth, // what the next connection is told: ready, idle or authenticating
    refuseUpgrade: undefined, // (n) => true to drop the nth upgrade
    onConnect: undefined, // (ws, n) => void
  };
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer((req, res) => { res.setHeader("set-cookie", "s=1; HttpOnly"); res.end("ok"); });
  server.on("upgrade", (req, socket, head) => {
    const n = ++fake.upgrades;
    if (fake.refuseUpgrade?.(n)) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      fake.sockets.add(ws);
      ws.on("close", () => fake.sockets.delete(ws));
      if (fake.auth === "authenticating") { ws.send(JSON.stringify({ type: "auth:state", state: "authenticating" })); }
      else if (fake.auth === "idle") { ws.send(JSON.stringify({ type: "auth:state", state: "idle" })); }
      else {
        ws.send(JSON.stringify({ type: "status", state: "listening" }));
        ws.send(JSON.stringify({ type: "auth:ready", profile: { userId: "u1", displayName: "Me" } }));
        ws.send(JSON.stringify({ type: "channels", channels }));
      }
      fake.onConnect?.(ws, n);
      ws.on("message", (data) => {
        const frame = JSON.parse(data.toString());
        fake.received.push(frame);
        if (behave(frame, ws, fake) === "handled") return;
        if (frame.type === "history:fetch") ws.send(JSON.stringify({ type: "history", requestId: frame.requestId, messages: fake.messages.filter((m) => m.channelId === frame.chatId) }));
        if (frame.type === "message:send") {
          const message = { messageId: `m${fake.messages.length}`, channelId: frame.chatId, senderId: "u1", text: frame.text, createdAt: Date.now() };
          fake.messages.push(message);
          ws.send(JSON.stringify({ type: "sent", requestId: frame.requestId, messageId: message.messageId }));
        }
      });
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { for (const ws of fake.sockets) ws.terminate(); return new Promise((done) => server.close(done)); });
  fake.port = server.address().port;
  fake.sent = () => fake.received.filter((frame) => frame.type === "message:send");
  return fake;
}

function run(dir, args, { timeout = 60_000, stopWhen } = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(dir, "scripts/agent.mjs"), ...args], { cwd: dir, env: { ...process.env, CLAUDE_CODE_REMOTE: "" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stopWhen && stdout.split("\n").filter(Boolean).some((line) => stopWhen(JSON.parse(line)))) child.kill("SIGTERM");
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr, lines: stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)) });
    });
  });
}

async function draft(t, text, mode = 0o600) {
  const dir = await mkdtemp(join(tmpdir(), "agent-draft-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "draft.txt");
  await writeFile(file, text, { mode });
  return file;
}

const exists = (file) => access(file).then(() => true, () => false);

async function setup(t, options) {
  const fake = await fakeService(t, options);
  const dir = await workspace(t, fake.port);
  return { fake, dir };
}

async function preview(t, dir, chatId, text, extra = []) {
  const file = await draft(t, text);
  const result = await run(dir, ["send", chatId, "--file", file, ...extra, "--preview"]);
  assert.equal(result.code, 0, result.stderr);
  return { file, preview: result.lines[0] };
}

const TRICKY = "你好 $(whoami) `id` \"quoted\"\nEOF\nlast line";

test("chats: newest first, with kind, unread and a preview, filtered by keyword", async (t) => {
  const now = Date.now();
  const { dir } = await setup(t, {
    channels: [
      { channelId: "c1", kind: "user", name: "Amy", lastMessageAt: now - 5_000, unreadCount: 2, lastMessage: { text: "see you" } },
      { channelId: "g1", kind: "group", name: "Team", lastMessageAt: now },
      { channelId: "s1", kind: "square", name: "Amy fans", lastMessageAt: now - 60_000, lastMessage: { contentType: "image" } },
    ],
  });
  const all = await run(dir, ["chats"]);
  assert.equal(all.code, 0, all.stderr);
  assert.deepEqual(all.lines.map((line) => line.chatId), ["g1", "c1", "s1"]);
  assert.deepEqual(all.lines[1], { chatId: "c1", kind: "user", name: "Amy", unread: 2, lastAt: new Date(now - 5_000).toISOString(), last: "see you" });
  assert.equal(all.lines[2].last, "image");
  const found = await run(dir, ["chats", "amy"]);
  assert.deepEqual(found.lines.map((line) => line.chatId), ["c1", "s1"]);
});

test("history: oldest first, with what makes a message important, and at most 100", async (t) => {
  const { fake, dir } = await setup(t);
  fake.messages = [
    { messageId: "h1", channelId: "g1", senderId: "u3", senderName: "B", text: "@Me look", mentions: [{ start: 0, end: 3, userId: "u1" }], createdAt: 1 },
    { messageId: "h2", channelId: "g1", senderId: "u3", senderName: "B", text: "@All", mentions: [{ start: 0, end: 4 }], replyTo: "h1", createdAt: 2 },
    { messageId: "h3", channelId: "g1", senderId: "u3", senderName: "B", contentType: "sticker", createdAt: 3 },
  ];
  const result = await run(dir, ["history", "g1", "500"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.lines.map((line) => line.messageId), ["h1", "h2", "h3"]);
  assert.equal(result.lines[0].mentionsMe, true);
  assert.equal(result.lines[0].kind, "group");
  assert.equal(result.lines[1].mentionsAll, true);
  assert.equal(result.lines[1].replyTo, "h1");
  assert.equal(result.lines[2].type, "sticker");
  assert.equal(fake.received.find((frame) => frame.type === "history:fetch").limit, 100);
  assert.equal((await run(dir, ["history", "nope"])).code, 1);
});

test("send: preview shows target and exact text, confirm sends exactly that and deletes the draft", async (t) => {
  const { fake, dir } = await setup(t);
  const { file, preview: shown } = await preview(t, dir, "c1", `${TRICKY}\n`, ["--reply", "m0"]);
  assert.equal(shown.chat, "Amy");
  assert.equal(shown.kind, "user");
  assert.deepEqual(shown.replyTo, { messageId: "m0", from: "Amy", text: "hi" });
  assert.equal(shown.text, TRICKY);
  assert.match(shown.confirm, /^[0-9a-f]{16}$/);
  assert.equal(fake.sent().length, 0, "preview never sends");
  assert.ok(await exists(file), "preview keeps the draft");

  const sent = await run(dir, ["send", "c1", "--file", file, "--reply", "m0", "--confirm", shown.confirm]);
  assert.equal(sent.code, 0, sent.stderr);
  assert.equal(sent.lines[0].sent, true);
  assert.equal(sent.lines[0].text, TRICKY);
  assert.equal(fake.sent().length, 1);
  assert.equal(fake.sent()[0].text, TRICKY);
  assert.equal(fake.sent()[0].replyTo, "m0");
  assert.equal(await exists(file), false, "the draft is gone after sending");
});

test("send: a confirmation code works once, only for what was previewed, and cannot be made up", async (t) => {
  const { fake, dir } = await setup(t);
  const { preview: shown } = await preview(t, dir, "c1", "hello");
  assert.equal((await run(dir, ["send", "c1", "--file", await draft(t, "hello"), "--confirm", shown.confirm])).code, 0);

  const reused = await run(dir, ["send", "c1", "--file", await draft(t, "hello"), "--confirm", shown.confirm]);
  assert.equal(reused.code, 1);
  assert.match(reused.stderr, /確認碼無效/);

  const forged = await run(dir, ["send", "c1", "--file", await draft(t, "hello"), "--confirm", "0123456789abcdef"]);
  assert.equal(forged.code, 1);

  const other = await preview(t, dir, "c1", "hello");
  const changed = await run(dir, ["send", "c1", "--file", await draft(t, "something else"), "--confirm", other.preview.confirm]);
  assert.equal(changed.code, 1);

  const elsewhere = await preview(t, dir, "c1", "hello");
  const wrongChat = await run(dir, ["send", "g1", "--file", await draft(t, "hello"), "--confirm", elsewhere.preview.confirm]);
  assert.equal(wrongChat.code, 1);

  assert.equal(fake.sent().length, 1, "only the first, previewed send went out");
});

test("send: an unknown chat at confirm time keeps the draft and code for a retry", async (t) => {
  const { fake, dir } = await setup(t);
  const { file, preview: shown } = await preview(t, dir, "c1", "hello");
  const wrong = await run(dir, ["send", "nope", "--file", file, "--confirm", shown.confirm]);
  assert.equal(wrong.code, 1);
  assert.equal(await exists(file), true);
  const sent = await run(dir, ["send", "c1", "--file", file, "--confirm", shown.confirm]);
  assert.equal(sent.lines[0].sent, true, sent.stderr);
  assert.equal(fake.sent().length, 1);
});

test("send: a draft the Write tool leaves readable by others (0644) is accepted", async (t) => {
  const { fake, dir } = await setup(t);
  const file = await draft(t, "hello", 0o644);
  const shown = await run(dir, ["send", "c1", "--file", file, "--preview"]);
  assert.equal(shown.code, 0, shown.stderr);
  const sent = await run(dir, ["send", "c1", "--file", file, "--confirm", shown.lines[0].confirm]);
  assert.equal(sent.lines[0].sent, true, sent.stderr);
  assert.equal(fake.sent().length, 1);
});

test("send: dropping the reply after the preview voids the confirmation", async (t) => {
  const { fake, dir } = await setup(t);
  const { file, preview: shown } = await preview(t, dir, "c1", "hello", ["--reply", "m0"]);
  const result = await run(dir, ["send", "c1", "--file", file, "--confirm", shown.confirm]);
  assert.equal(result.code, 1);
  assert.equal(fake.sent().length, 0);
});

test("send: refuses to send without a preview, a draft outside the temp folder, or a shared file", async (t) => {
  const { fake, dir } = await setup(t);
  const noPreview = await run(dir, ["send", "c1", "--file", await draft(t, "x")]);
  assert.equal(noPreview.code, 1);

  const outside = await run(dir, ["send", "c1", "--file", join(repo, "package.json"), "--preview"]);
  assert.equal(outside.code, 1);
  assert.match(outside.stderr, /暫存資料夾/);

  const writable = await draft(t, "x");
  await import("node:fs/promises").then(({ chmod }) => chmod(writable, 0o666));
  if (process.platform !== "win32") {
    const shared = await run(dir, ["send", "c1", "--file", writable, "--preview"]);
    assert.equal(shared.code, 1);
  }

  const original = await draft(t, "x");
  const linked = `${original}.link`;
  await link(original, linked);
  const hardLinked = await run(dir, ["send", "c1", "--file", linked, "--preview"]);
  assert.equal(hardLinked.code, 1);
  assert.match(hardLinked.stderr, /連結/);

  const tooLong = await run(dir, ["send", "c1", "--file", await draft(t, "x".repeat(8001)), "--preview"]);
  assert.equal(tooLong.code, 1);
  assert.match(tooLong.stderr, /超過上限/);

  assert.equal(fake.sent().length, 0);
});

test("send: a refusal before sending is reported as not sent", async (t) => {
  const { dir } = await setup(t, {
    behave: (frame, ws) => {
      if (frame.type !== "message:send") return;
      ws.send(JSON.stringify({ type: "error", requestId: frame.requestId, code: "INVALID_REQUEST", message: "bad" }));
      return "handled";
    },
  });
  const { file, preview: shown } = await preview(t, dir, "c1", "hello");
  const result = await run(dir, ["send", "c1", "--file", file, "--confirm", shown.confirm]);
  assert.equal(result.code, 1);
  assert.equal(result.lines[0].sent, false);
});

test("send: a reported failure that LINE actually took is confirmed as sent from history", async (t) => {
  const { fake, dir } = await setup(t, {
    behave: (frame, ws, service) => {
      if (frame.type !== "message:send") return;
      service.messages.push({ messageId: "late", channelId: frame.chatId, senderId: "u1", text: frame.text, createdAt: Date.now() });
      ws.send(JSON.stringify({ type: "error", requestId: frame.requestId, code: "SEND_FAILED", message: "x" }));
      return "handled";
    },
  });
  const { file, preview: shown } = await preview(t, dir, "c1", "hello");
  const result = await run(dir, ["send", "c1", "--file", file, "--confirm", shown.confirm]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.lines[0].sent, true);
  assert.equal(result.lines[0].messageId, "late");
  assert.equal(fake.sent().length, 1, "never sent twice");
});

test("send: a dropped connection mid-send is checked through a new connection", async (t) => {
  const { fake, dir } = await setup(t, {
    behave: (frame, ws, service) => {
      if (frame.type !== "message:send") return;
      service.messages.push({ messageId: "dropped", channelId: frame.chatId, senderId: "u1", text: frame.text, createdAt: Date.now() });
      ws.close();
      return "handled";
    },
  });
  const { file, preview: shown } = await preview(t, dir, "c1", "hello");
  const result = await run(dir, ["send", "c1", "--file", file, "--confirm", shown.confirm]);
  assert.equal(result.lines[0].sent, true, result.stderr);
  assert.equal(result.lines[0].messageId, "dropped");
  assert.ok(fake.upgrades >= 3, "preview, send, and a fresh connection to check");
});

test("send: a failure with nothing in history is reported as unknown, never as sent", async (t) => {
  const { dir } = await setup(t, {
    behave: (frame, ws) => {
      if (frame.type !== "message:send") return;
      ws.send(JSON.stringify({ type: "error", requestId: frame.requestId, code: "SEND_FAILED", message: "x" }));
      return "handled";
    },
  });
  const { file, preview: shown } = await preview(t, dir, "c1", "hello");
  const result = await run(dir, ["send", "c1", "--file", file, "--confirm", shown.confirm]);
  assert.equal(result.code, 1);
  assert.equal(result.lines[0].sent, "unknown");
});

test("members and send --mention: someone who never spoke is tagged through the group's member list", async (t) => {
  const SILENT = `u${"7".repeat(32)}`;
  const { fake, dir } = await setup(t, {
    behave: (frame, ws) => {
      if (frame.type !== "chat:members:get") return;
      if (frame.chatId === "g1") ws.send(JSON.stringify({ type: "chat:members", requestId: frame.requestId, chatId: "g1", members: [{ userId: SILENT, displayName: "阿靜" }, { userId: `u${"8".repeat(32)}`, displayName: "Bob" }] }));
      else ws.send(JSON.stringify({ type: "error", requestId: frame.requestId, code: "CHAT_MEMBERS_UNSUPPORTED", message: "x" }));
      return "handled";
    },
  });
  const listed = await run(dir, ["members", "g1", "阿"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(listed.lines, [{ chatId: "g1", chat: "Team", userId: SILENT, name: "阿靜" }]);
  const refused = await run(dir, ["members", "c1"]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /只有群組/);

  const { file, preview: shown } = await preview(t, dir, "g1", "@阿靜 測試", ["--mention", SILENT]);
  assert.deepEqual(shown.mention, { userId: SILENT, name: "阿靜" });
  const sent = await run(dir, ["send", "g1", "--file", file, "--mention", SILENT, "--confirm", shown.confirm]);
  assert.equal(sent.code, 0, sent.stderr);
  assert.equal(sent.lines[0].sent, true);
  const frame = fake.sent().at(-1);
  assert.deepEqual(frame.mentions, [{ userId: SILENT, start: 0, end: 3 }]);
  // The member list is asked on the same connection that sends, which is what lets the service accept the tag.
  const sender = fake.received.lastIndexOf(frame);
  assert.ok(fake.received.slice(0, sender).some((other) => other.type === "chat:members:get"));

  const outsider = await draft(t, "@誰 測試");
  const missing = await run(dir, ["send", "g1", "--file", outsider, "--mention", `u${"9".repeat(32)}`, "--preview"]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /不在這個聊天室的成員名單裡/);
});

test("send: a reply whose message the service no longer has is not sent", async (t) => {
  const { fake, dir } = await setup(t);
  const { file, preview: shown } = await preview(t, dir, "c1", "hello", ["--reply", "m0"]);
  fake.messages = fake.messages.filter((message) => message.messageId !== "m0");
  const result = await run(dir, ["send", "c1", "--file", file, "--reply", "m0", "--confirm", shown.confirm]);
  assert.equal(result.code, 1);
  assert.equal(result.lines[0].sent, false);
  assert.equal(fake.sent().length, 0);
});

test("send: if the chat cannot be read again before a reply, nothing is sent and the result says so", async (t) => {
  let historyCalls = 0;
  const { fake, dir } = await setup(t, {
    behave: (frame, ws) => {
      if (frame.type !== "history:fetch" || ++historyCalls === 1) return; // the preview's read works, the one before sending fails
      ws.send(JSON.stringify({ type: "error", requestId: frame.requestId, code: "HISTORY_FAILED", message: "x" }));
      return "handled";
    },
  });
  const { file, preview: shown } = await preview(t, dir, "c1", "hello", ["--reply", "m0"]);
  const result = await run(dir, ["send", "c1", "--file", file, "--reply", "m0", "--confirm", shown.confirm]);
  assert.equal(result.code, 1);
  assert.equal(result.lines[0].sent, false);
  assert.equal(fake.sent().length, 0);
});

test("watch --important: only private chats and mentions, LINE state changes, and a reconnect after a restart", async (t) => {
  const { fake, dir } = await setup(t);
  const push = (ws, message) => ws.send(JSON.stringify({ type: "message", message: { createdAt: Date.now(), senderName: "B", ...message } }));
  fake.refuseUpgrade = (n) => n === 2; // the first reconnect attempt fails, as while a service restarts
  fake.onConnect = (ws, n) => {
    if (n === 1) setTimeout(() => {
      push(ws, { messageId: "a", channelId: "g1", senderId: "u3", text: "group chatter" });
      push(ws, { messageId: "b", channelId: "g1", senderId: "u3", text: "@Me", mentions: [{ start: 0, end: 3, userId: "u1" }] });
      push(ws, { messageId: "c", channelId: "c1", senderId: "u2", text: "direct" });
      push(ws, { messageId: "d", channelId: "c1", senderId: "u1", text: "my own" });
      ws.send(JSON.stringify({ type: "status", state: "reconnecting" }));
      setTimeout(() => ws.close(), 200);
    }, 200);
    if (n === 3) setTimeout(() => {
      push(ws, { messageId: "e", channelId: "g1", senderId: "u3", text: "@All", mentions: [{ start: 0, end: 4 }] });
      ws.send(JSON.stringify({ type: "auth:state", state: "idle" }));
    }, 200);
  };
  const result = await run(dir, ["watch", "--important"], { timeout: 45_000, stopWhen: (line) => line.signedIn === false });
  const seen = result.lines.map((line) => line.messageId ?? (line.reconnected ? "reconnected" : line.lineConnection ?? (line.signedIn === false ? "signedOut" : "?")));
  assert.deepEqual(seen, ["b", "c", "reconnecting", "reconnected", "e", "signedOut"]);
  assert.equal(result.lines.find((line) => line.messageId === "b").mentionsMe, true);
  assert.equal(result.lines.find((line) => line.messageId === "e").mentionsAll, true);
  assert.equal(result.lines.find((line) => line.messageId === "c").kind, "user");
});

test("watch: signed out at the start or after a restart, and LINE already reconnecting, all show on stdout", async (t) => {
  const { fake, dir } = await setup(t);
  fake.onConnect = (ws, n) => {
    if (n === 1) setTimeout(() => { fake.auth = "idle"; ws.close(); }, 300); // the service restarts and comes back signed out
  };
  const restarted = await run(dir, ["watch"], { timeout: 45_000 });
  assert.equal(restarted.code, 1);
  assert.deepEqual(restarted.lines.map((line) => [line.signedIn, line.reconnected]), [[false, true]]);

  const notSignedIn = await run(dir, ["watch"]);
  assert.equal(notSignedIn.code, 1);
  assert.equal(notSignedIn.lines[0].signedIn, false);

  fake.auth = "ready";
  fake.onConnect = (ws) => ws.send(JSON.stringify({ type: "status", state: "reconnecting" }));
  const dropped = await run(dir, ["watch"], { timeout: 45_000, stopWhen: (line) => line.lineConnection });
  assert.equal(dropped.lines[0].lineConnection, "reconnecting");
});

test("watch: a service that drops again while the chat list is still empty is retried, not left hanging", async (t) => {
  const { fake, dir } = await setup(t, { channels: [] });
  fake.onConnect = (ws, n) => {
    if (n === 1) { ws.send(JSON.stringify({ type: "channels", channels: [{ channelId: "c1", kind: "user", name: "Amy" }] })); setTimeout(() => ws.close(), 300); }
    if (n === 2) setTimeout(() => ws.close(), 300); // drops while the reconnect waits for a chat list
  };
  const result = await run(dir, ["watch"], { timeout: 60_000, stopWhen: (line) => line.reconnected });
  assert.ok(fake.upgrades >= 3, `reconnected ${fake.upgrades - 1} times`);
  assert.equal(result.lines.at(-1).reconnected, true, result.stderr);
});

test("send: the service going away just before sending is reported as not sent", async (t) => {
  let historyCalls = 0;
  const { fake, dir } = await setup(t, {
    behave: (frame, ws) => {
      if (frame.type !== "history:fetch" || ++historyCalls === 1) return;
      // Answer the reread before a reply, then go away (a restart) before the message is sent.
      ws.send(JSON.stringify({ type: "history", requestId: frame.requestId, messages: fake.messages.filter((m) => m.channelId === frame.chatId) }));
      ws.close();
      return "handled";
    },
  });
  const { file, preview: shown } = await preview(t, dir, "c1", "hello", ["--reply", "m0"]);
  const result = await run(dir, ["send", "c1", "--file", file, "--reply", "m0", "--confirm", shown.confirm]);
  // The client may get its frame out before it hears of the close (then the service took it): either way the answer must match.
  const took = fake.received.some((frame) => frame.type === "message:send");
  assert.equal(result.lines[0]?.sent, took, result.stdout + result.stderr);
});

test("status: signed out, as the hook's \"not signed in\" branch expects", async (t) => {
  const { dir } = await setup(t, { auth: "idle" });
  const status = await run(dir, ["status"]);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.lines[0].signedIn, false);
  assert.equal(status.lines[0].loggingIn, undefined);
  assert.doesNotMatch(status.stdout, /"signedIn":true|"loggingIn":true/);
});

test("login: a PIN, when LINE asks for one, is printed for the user", async (t) => {
  const { dir } = await setup(t, {
    auth: "idle",
    behave: (frame, ws) => {
      if (frame.type !== "auth:start") return;
      ws.send(JSON.stringify({ type: "auth:qr", url: "https://example.invalid/qr" }));
      setTimeout(() => ws.send(JSON.stringify({ type: "auth:pin", code: "123456" })), 200);
      setTimeout(() => ws.send(JSON.stringify({ type: "auth:ready", profile: { userId: "u1", displayName: "Me" } })), 400);
    },
  });
  const qr = join(await mkdtemp(join(tmpdir(), "agent-qr-")), "qr.png");
  t.after(() => rm(resolve(qr, ".."), { recursive: true, force: true }));
  const result = await run(dir, ["login", qr]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.lines.map((line) => Object.keys(line)[0]), ["qr", "pin", "signedIn"]);
  assert.equal(result.lines[1].pin, "123456");
});

test("status: signed in, with the account and LINE connection the hook reports", async (t) => {
  const { dir } = await setup(t);
  const status = await run(dir, ["status"]);
  assert.equal(status.code, 0, status.stderr);
  assert.deepEqual(status.lines[0], { signedIn: true, name: "Me", chats: 2, lineConnection: "listening" });
  assert.match(status.stdout, /"signedIn":true/, "cloud-start.sh matches this exact text");
});

for (const outcome of ["success", "failure"]) {
  test(`login: the QR image is removed once login ends in ${outcome}`, async (t) => {
    const { dir } = await setup(t, {
      auth: "idle",
      behave: (frame, ws) => {
        if (frame.type !== "auth:start") return;
        ws.send(JSON.stringify({ type: "auth:qr", url: "https://example.invalid/qr" }));
        setTimeout(() => ws.send(JSON.stringify(outcome === "success"
          ? { type: "auth:ready", profile: { userId: "u1", displayName: "Me" } }
          : { type: "auth:state", state: "error" })), 500);
      },
    });
    const qr = join(await mkdtemp(join(tmpdir(), "agent-qr-")), "qr.png");
    t.after(() => rm(resolve(qr, ".."), { recursive: true, force: true }));
    const result = await run(dir, ["login", qr]);
    assert.equal(result.lines[0].qr, qr);
    if (outcome === "success") {
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.lines[1].signedIn, true);
    } else {
      assert.equal(result.code, 1);
    }
    assert.equal(await exists(qr), false);
  });
}

test("status and login: a QR login already running on the service is reported at once", async (t) => {
  const { dir } = await setup(t, { auth: "authenticating" });
  const started = Date.now();
  const status = await run(dir, ["status"]);
  assert.deepEqual(status.lines[0], { signedIn: false, loggingIn: true, chats: 0 });
  const login = await run(dir, ["login", join(dir, "qr.png")]);
  assert.equal(login.code, 1);
  assert.match(login.stderr, /還在進行/);
  const chats = await run(dir, ["chats"]);
  assert.equal(chats.code, 1);
  assert.ok(Date.now() - started < 10_000, "no minute-long waits");
});

test("login: the QR image is private and removed when login is interrupted", async (t) => {
  const { fake, dir } = await setup(t, {
    auth: "idle",
    behave: (frame, ws) => { if (frame.type === "auth:start") ws.send(JSON.stringify({ type: "auth:qr", url: "https://example.invalid/qr" })); },
  });
  const qr = join(await mkdtemp(join(tmpdir(), "agent-qr-")), "qr.png");
  t.after(() => rm(resolve(qr, ".."), { recursive: true, force: true }));
  const child = spawn(process.execPath, [join(dir, "scripts/agent.mjs"), "login", qr], { cwd: dir });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  for (let i = 0; i < 100 && !stdout.includes('"qr"'); i++) await new Promise((done) => setTimeout(done, 100));
  assert.ok(stdout.includes('"qr"'), "the QR image was written");
  if (process.platform !== "win32") assert.equal((await stat(qr)).mode & 0o777, 0o600);
  child.kill("SIGTERM");
  await new Promise((done) => child.on("close", done));
  assert.equal(await exists(qr), false);
  assert.ok(fake.received.some((frame) => frame.type === "auth:start"));
});
