#!/bin/sh
# Claude Code 雲端 session 的 SessionStart hook（.claude/settings.json）：安裝依賴、建置、
# 還原 LINE 登入、在背景啟動服務，最後把狀態印給 Claude。本機（CLAUDE_CODE_REMOTE 不是 true）不做任何事。
#
# 登入資料：session.json 不存在、或裡面沒有登入 token 時，從雲端環境變數 LINE_SESSION_B64（session.json 的
# base64）還原；服務若已在沒有登入資料的情況下啟動，先停掉再還原、重啟。session.json 有 token 就沿用
# （同一台 VM 閒置後恢復，或在雲端重新掃碼過），因為服務會把 LINE 輪換後的新 token 寫回這個檔。
# 標準輸出會成為 Claude 的上下文（上限 10,000 字）；每一步的判斷附時間追加到 cloud-setup.log（不含憑證內容）。
set -u
# Logs, the restored session.json and anything else written here stay private to this user.
umask 077

[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/..}" || exit 0

LOG=linejs.log
SETUP_LOG=cloud-setup.log

say() { echo "[line-assistant] $*"; log "$*"; }
log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >> "$SETUP_LOG"; }

# 0 when session.json holds a LINE auth token.
has_token() {
  [ -s session.json ] && node -e 'const d=JSON.parse(require("fs").readFileSync("session.json","utf8")); process.exit(typeof d.userAuthToken==="string" && d.userAuthToken ? 0 : 1)' 2>/dev/null
}

running() { node scripts/service.mjs running 2>/dev/null; }

session_b64_raw=${LINE_SESSION_B64:-}
log "---- hook start pid=$$ env_len=${#session_b64_raw} session_bytes=$(wc -c 2>/dev/null < session.json || echo none)"

# The setup log holds install and build output only (no LINE data): show its end so Claude need not go and read it.
tail_log() {
  tail -20 "$SETUP_LOG" | while IFS= read -r line; do say "  ${line}"; done
}

if ! running >/dev/null; then
  status=0
  node scripts/service.mjs ready >>"$SETUP_LOG" 2>&1 || status=$?
  if [ "$status" -ne 0 ] && [ "$status" -ne 3 ]; then
    log "npm ci"
    if ! npm ci --include=dev >>"$SETUP_LOG" 2>&1; then
      say "npm ci 失敗，服務沒有啟動。紀錄最後 20 行："
      tail_log
      exit 0
    fi
  fi
  if [ "$status" -ne 0 ]; then
    log "npm run build"
    if ! npm run build >>"$SETUP_LOG" 2>&1; then
      say "建置失敗，服務沒有啟動。紀錄最後 20 行："
      tail_log
      exit 0
    fi
  fi
fi

# The address the service listens on, from config.yaml (a wildcard bind is reached on loopback).
addr=$(node --input-type=module -e '
  const { loadConfig } = await import("./dist/config.js");
  const { host, port } = (await loadConfig()).server;
  const h = ["0.0.0.0", "::", ""].includes(host) ? "127.0.0.1" : host;
  console.log(`${h.includes(":") ? `[${h}]` : h}:${port}`);' 2>/dev/null) || addr=127.0.0.1:3789
[ -n "$addr" ] || addr=127.0.0.1:3789

# Tolerate a value pasted together with its own name ("LINE_SESSION_B64=…") and stray whitespace.
session_b64=$(printf '%s' "$session_b64_raw" | tr -d ' \t\r\n')
session_b64=${session_b64#LINE_SESSION_B64=}
restored=0

if has_token; then
  log "session.json has a token; keeping it"
elif [ -z "$session_b64" ]; then
  log "no LINE_SESSION_B64 and no usable session.json; QR login will be needed"
else
  if pid=$(running); then
    log "service ${pid} runs without a token; stopping it to restore"
    node scripts/service.mjs stop >>"$SETUP_LOG" 2>&1
    if running >/dev/null; then
      say "舊服務沒有停止，略過還原登入資料，避免被它寫回的檔案覆蓋。詳情：${SETUP_LOG}"
      session_b64=""
    fi
  fi
  if [ -z "$session_b64" ]; then
    :
  elif printf '%s' "$session_b64" | base64 -d > session.json.restore 2>/dev/null \
    && node -e 'const d=JSON.parse(require("fs").readFileSync("session.json.restore","utf8")); process.exit(typeof d.userAuthToken==="string" && d.userAuthToken ? 0 : 1)' 2>/dev/null; then
    mv session.json.restore session.json
    chmod 600 session.json
    restored=1
    say "已從環境變數 LINE_SESSION_B64 還原 LINE 登入資料（$(wc -c < session.json) bytes）。"
  else
    rm -f session.json.restore
    say "LINE_SESSION_B64 無法還原（base64 解不開、不是 JSON，或裡面沒有 userAuthToken），改用 QR 登入。長度 ${#session_b64}。"
  fi
fi

if pid=$(running); then
  say "服務已在執行（PID ${pid}）。"
else
  # Background processes do not survive the VM pausing; this hook starts the service again on resume.
  nohup node dist/main.js >>"$LOG" 2>&1 &
  log "started service pid=$!"
  if ! curl -s -o /dev/null --noproxy '*' --retry 30 --retry-delay 1 --retry-connrefused "http://${addr}/"; then
    say "服務沒有回應。詳情：tail -50 ${LOG}"
    exit 0
  fi
  say "服務已啟動：http://${addr}（日誌：${LOG}）"
fi

# Can this environment reach LINE at all? Any HTTP answer from LINE counts; a blocked domain makes the
# egress proxy refuse the CONNECT, so curl fails. A new environment allows package managers but not LINE.
if ! curl -s -o /dev/null --max-time 10 https://legy.line-apps.com/; then
  say "連不到 LINE（legy.line-apps.com）：這個雲端環境的網路設定沒有允許 LINE 網域，無法登入。"
  say "請依 CLAUDE.md〈首次設定：網路〉帶使用者建立允許 LINE 網域的新環境，再開新 session。"
  exit 0
fi

state=$(node scripts/agent.mjs status 2>&1)
say "LINE 狀態：${state}"
case "$state" in
  *'"signedIn":true'*)
    say "LINE 已登入。用 node scripts/agent.mjs 操作（chats／history／send／watch），規則見 CLAUDE.md。"
    # The user's own background job (e.g. a message logger), kept outside the repo because it may name chats.
    # Run only a private file of ours, and only once: a resumed VM may already have it running.
    auto="${HOME}/.line-assistant/autostart.sh"
    if [ -f "$auto" ] && [ ! -L "$auto" ] && [ "$(stat -c %u "$auto")" = "$(id -u)" ] && [ "$(stat -c %a "$auto")" = 700 ]; then
      if pgrep -f "$auto" >/dev/null 2>&1; then say "自動啟動的背景程式已在執行（${auto}）。"
      else setsid nohup sh "$auto" >/dev/null 2>&1 & say "已啟動背景程式（${auto}）。"; fi
    fi
    ;;
  *'"loggingIn":true'*)
    say "服務正在進行 QR 登入（上一個 login 還沒結束），約 3 分鐘後再用 node scripts/agent.mjs status 查。"
    ;;
  *'錯誤：'*)
    say "無法取得 LINE 登入狀態（服務還在啟動或回應太慢）。稍後用 node scripts/agent.mjs status 再查；這不代表登入資料失效。"
    ;;
  *)
    say "LINE 尚未登入。安裝與還原紀錄：${SETUP_LOG}"
    say "請依 CLAUDE.md〈QR 登入〉：在背景執行 node scripts/agent.mjs login /tmp/line-qr.png，等輸出 qr 後用 SendUserFile 把圖片傳給使用者掃描；若輸出 pin，把 PIN 告訴使用者。"
    if [ "$restored" = 1 ]; then
      say "LINE_SESSION_B64 有設定但登入已失效：登入完成後提醒使用者，要恢復新 session 自動登入，需在自己電腦重新登入後更新這個值（docs/cloud.md〈進階〉）。"
    fi
    ;;
esac
exit 0
