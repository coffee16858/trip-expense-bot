# Trip Expense Bot

把 Telegram 訊息記到 Notion `💸支出項目` 資料庫。

## 訊息格式

```
<項目> <金額> <類別> [日期]
```

| 部分 | 範例 | 說明 |
| --- | --- | --- |
| 金額 | `800` `800日` `¥800` `NT500` `500台` | 沒標記預設日圓 |
| 類別 | `餐食` 或首字 `餐 購 交 宿 景 網` | 可省略 |
| 日期 | `5/19` `2026-05-19` | 可省略,預設今天 |
| 項目 | 其餘文字 | 必填 |

範例:
- `拉麵 800 餐`
- `NT500 早餐 食`
- `5/19 新幹線 13320 交`

## 共同設定 (Notion)

1. **建 Notion integration**: <https://www.notion.so/profile/integrations> → New integration → Internal → 拿 token。
2. **把資料庫分享給 integration**: 打開 `💸支出項目` 頁面右上 `…` → Connections → 加入剛建的 integration。
3. `cp .env.example .env`,填好 `NOTION_TOKEN` (和已預填的 `NOTION_DATABASE_ID`)。

然後選一個 bot 平台跑:

---

## Option A: Telegram (簡單,推薦)

1. 在 Telegram 搜 `@BotFather` → `/newbot` → 拿到 token,填到 `TELEGRAM_BOT_TOKEN`。

```bash
npm install
npm run start:tg
```

跑起來後在 Telegram 找你的 bot,直接傳訊息。第一次傳會看到自己的 user id,把它填回 `ALLOWED_TELEGRAM_USER_IDS` 就能擋住其他人。

**部署**: 用 long polling,只要一台能 24h 開機 + 對外網路的機器就行。本機 `pm2 start index.js`、Railway / Fly.io / Render 都可以。**不需要 HTTPS、webhook、公網 IP**。

---

## Option B: LINE

LINE 沒有 polling,必須提供一個**對外可達的 HTTPS webhook**,所以多一個「把後端暴露到公網」的步驟。

### 1. 建 LINE channel

1. 到 <https://developers.line.biz/console/> 登入 → 建 Provider (隨便取名)。
2. 在 Provider 下 → Create a new channel → **Messaging API**。
3. 填基本資料,建好後進入 channel。
4. **Basic settings** tab → 複製 `Channel secret` → 填到 `.env` 的 `LINE_CHANNEL_SECRET`。
5. **Messaging API** tab → 最下面 Channel access token → Issue → 複製 → 填到 `LINE_CHANNEL_ACCESS_TOKEN`。
6. **Messaging API** tab 中段:
   - `Auto-reply messages` → **Disabled** (不然會跟我們的回覆打架)
   - `Greeting messages` → 隨意
   - `Allow bot to join group chats` → 看你需求

### 2. 啟動後端

```bash
npm install
npm run start:line   # 預設聽 :3000/webhook
```

### 3. 把 :3000 暴露成 HTTPS public URL

選一個:

**(a) Cloudflare Tunnel — 推薦給長期自架**:
免費、永久網址、不用開 port。
```bash
# 安裝 cloudflared 後
cloudflared tunnel --url http://localhost:3000
# 它會印出 https://xxxx.trycloudflare.com (快速測試)
# 或登入後建 named tunnel,綁定自己的 domain
```

**(b) ngrok — 開發測試用**:
```bash
ngrok http 3000
# 印出 https://xxxx.ngrok-free.app
# 免費版每次重啟網址會變,要回 LINE console 更新
```

**(c) 雲端部署**: Railway / Render / Fly.io 部署後會給你 `https://your-app.xxx.app`,直接拿來用。記得把 `PORT` 設成平台給的 port (通常它會用 env 注入)。

### 4. 把 webhook URL 填回 LINE

LINE Developers console → 你的 channel → **Messaging API** tab → Webhook URL:
```
https://你拿到的網址/webhook
```
按 `Verify` → 出現 `Success` 就 ok。再把下面的 `Use webhook` 開關打開。

### 5. 加 bot 為好友 + 測試

同個 tab 上面有個 QR code,手機掃描加好友 → 傳 `拉麵 800 餐`。

第一次傳會被擋,訊息會回你 `your id: Uxxxxx...`,把它貼到 `.env` 的 `ALLOWED_LINE_USER_IDS`,重啟 bot。

---

## 同時跑兩個?

可以。Telegram 用 polling、LINE 用 HTTP server,互不干擾。開兩個 process:
```bash
pm2 start index.js --name trip-tg
pm2 start line.js  --name trip-line
```

