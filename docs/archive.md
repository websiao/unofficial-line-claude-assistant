# 心得歸檔（scripts/archive）

把合作群組裡對方分享的心得、評分與照片整理成：

```
<根資料夾>/<產品>/<人名>/line_oa_chat_YYMMDD_HHMMSS_group_N.jpg
<根資料夾>/<產品>/<產品>-心得名單（Google 試算表：體驗產品／心得截稿日／N位；姓名、心得、評分、備註）
```

評分一律四捨五入成整數（4.5 → 5、3.9 → 4、3.4 → 3）。

轉貼的報名邀請（「新品報名」「想報名」「總幹事又來」等）不算心得。產品判斷：心得內容和這個人報名的產品名比對，用字最接近、且沒有並列的那個；比不出來才看團隊在群組裡的【…】公告，只靠「最近寄出／錄取」推測的標成猜測。

貼在群組記事本的心得（整篇連照片）和傳到群組相簿的照片也算：記事本當成一篇有自己照片的心得，相簿這次新增的照片當成通知那時傳的照片，跟附近的心得配對。每則通知只抓一次，存在 `/tmp/line-archive/posts/<messageId>/`。

程式只讀 LINE（`agent.mjs chats／history／media／photos／watch`），不發訊息；上傳由 Claude 用 Google Drive／Sheets 連接器做。

## 設定（不進 repo）

`~/.line-assistant/config.json`（權限 600）。裡面是使用者自己的聊天室與團隊資訊，**不要 commit**：

| 欄位 | 用途 |
|---|---|
| `teamPrefix` | 自己團隊成員顯示名稱的開頭；這些人的訊息不算心得，產品公告以他們的訊息為準 |
| `chatKeyword` | 合作群組名稱都含有的字 |
| `skipBrackets` | 不是產品名的【…】開頭（活動名稱等） |
| `marketingChats`／`marketingLog` | 每日摘要要記錄的聊天室 id 與記錄檔（預設 `/tmp/line-mkt.jsonl`） |
| `driveRoot` | 上傳的 Drive 根資料夾 id |
| `rosterTitle` | 報名名單檔名都含有的字 |
| `remindTemplate` | 未交提醒範本，`{產品}` 換成產品名，其餘同 `batch` |
| `captureDays` | 背景記錄保留天數（預設 45） |

同一個資料夾還有 `rosters.json`（各產品報名名單：只存專科別與姓名，不存地址電話）、`drive-map.json`（Drive id、已上傳的人、試算表列號）、`deadlines.json`（從團隊的「教戰守則」訊息抓到的各產品截稿日，填進試算表第 2 列）。`state.mjs backup` 把這些檔包成一份備份給使用者的 Drive；雲端主機換新時 `state.mjs restore` 還原，備份內含檢查碼，抄錯會拒絕。

## 指令

| 指令 | 用途 |
|---|---|
| `node scripts/archive/capture.mjs` | 背景記錄（由 `~/.line-assistant/autostart.sh` 啟動）：合作群組的訊息與對方的照片存到 `/tmp/line-capture`，行銷聊天室存到 `marketingLog` |
| `node scripts/archive/collect.mjs [--days N] [chatId...]` | 找出新心得存到 `/tmp/line-archive`（歷史訊息加背景記錄）。不指定聊天室時，從上次完整掃描的前一天掃起（至少 N 天、最多 14 天：LINE 只給這個裝置約兩週內的訊息），漏跑一天也不會出現空窗 |
| `node scripts/archive/drive-plan.mjs plan <stage>` | 上傳計畫；照片與試算表 CSV 複製到 stage（Drive 連接器只收 session scratchpad 裡的檔案參照）。產品沒名單或只是猜的心得，先用現有名單重新比對內容，比得出來就改過去並標 `was`。列在 `waiting` 等使用者決定的：沒有名單的產品、「未分類」、產品只是猜的（`guessed`）、看起來不像心得的（「疑似非心得」：不在任何名單、內容有網址／@ 開頭／推廣字眼）。使用者決定後 `allow <產品>`、`confirm <dir> [產品]`（是心得；可順便改產品）、`hold <dir>`，整個產品都不要時 `skip <產品>` |
| `drive-plan.mjs done｜hold｜allow｜skip｜confirm｜set-folder｜set-person｜set-sheet｜roster-add｜rosters` | 記錄上傳結果與名單 |
| `node scripts/archive/remind.mjs <產品>` | 未交名單寫成群發計畫 `/tmp/line-batch.json`，之後照 CLAUDE.md 群發流程預覽、等使用者確認編號 |
| `node scripts/archive/state.mjs backup <stage>｜saved <id>｜restore <file>｜autostart` | 設定備份與還原、重建 autostart.sh |

已有的試算表只寫新的列：計畫的 CSV 只含第 2 列（N位）與新列，Claude 把它建成暫存試算表、複製分頁進目標試算表，用 `copyPaste`（`PASTE_VALUES`）貼 `pasteRows` 那幾列，再刪暫存分頁與檔案。心得文字不經過 Claude 重打。
