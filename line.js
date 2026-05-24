import 'dotenv/config';
import dns from 'node:dns';
// 這台機器 IPv6 路由偶爾不穩,強制優先用 IPv4 解析,避免間歇性 ETIMEDOUT
dns.setDefaultResultOrder('ipv4first');
import express from 'express';
import { middleware, messagingApi } from '@line/bot-sdk';
import {
  createNotionClient,
  createExpensePage,
  findTripPageId,
  uploadFileToNotion,
  appendImageToPage,
} from './notion.js';
import { Step, getSession, setSession, clearSession } from './state.js';
import { CATEGORIES, CURRENCIES } from './categories.js';

const {
  LINE_CHANNEL_ACCESS_TOKEN,
  LINE_CHANNEL_SECRET,
  NOTION_TOKEN,
  NOTION_DATABASE_ID,
  ALLOWED_LINE_USER_IDS,
  PORT = 3000,
} = process.env;

for (const [k, v] of Object.entries({
  LINE_CHANNEL_ACCESS_TOKEN,
  LINE_CHANNEL_SECRET,
  NOTION_TOKEN,
  NOTION_DATABASE_ID,
})) {
  if (!v) {
    console.error(`Missing env: ${k}`);
    process.exit(1);
  }
}

const allowList = (ALLOWED_LINE_USER_IDS ?? '')
  .split(',').map((s) => s.trim()).filter(Boolean);

const notion = createNotionClient(NOTION_TOKEN);
let tripPageId = null;

const lineClient = new messagingApi.MessagingApiClient({
  channelAccessToken: LINE_CHANNEL_ACCESS_TOKEN,
});

// ----- helpers -----
function todayInTaipei() {
  const now = new Date();
  const tw = new Date(now.getTime() + 8 * 3600 * 1000);
  return tw.toISOString().slice(0, 10);
}

function textMessage(text) {
  return { type: 'text', text };
}

// 每個 quickReply 都會自動加上「取消」
function quickReplyMessage(text, options) {
  const items = [
    ...options.map((o) => ({
      type: 'action',
      action: { type: 'message', label: o, text: o },
    })),
    {
      type: 'action',
      action: { type: 'message', label: '取消', text: '取消' },
    },
  ];
  return { type: 'text', text, quickReply: { items } };
}

async function reply(replyToken, message) {
  try {
    return await lineClient.replyMessage({
      replyToken,
      messages: Array.isArray(message) ? message : [message],
    });
  } catch (err) {
    const detail = err?.originalError?.response?.data ?? err?.message ?? err;
    console.error('replyMessage failed:', JSON.stringify(detail));
    throw err;
  }
}

// ----- state-machine handler -----
async function handleTextEvent(event) {
  const userId = event.source?.userId ?? '';
  const text = (event.message.text ?? '').trim();

  if (allowList.length > 0 && !allowList.includes(userId)) {
    return reply(event.replyToken, textMessage(
      `⛔ 未授權的使用者\nyour id: ${userId}\n把它加進 ALLOWED_LINE_USER_IDS`,
    ));
  }

  // 全域指令
  if (/^(\/cancel|取消)$/i.test(text)) {
    clearSession(userId);
    return reply(event.replyToken, textMessage('已取消,可重新開始 🌱'));
  }
  if (/^(\/help|help|說明)$/i.test(text)) {
    return reply(event.replyToken, textMessage(
      '🤖 直接傳任何訊息即可開始記帳。\n流程: 項目 → 幣別 → 金額 → 類別。\n隨時輸入「取消」中止。',
    ));
  }

  const session = getSession(userId);

  switch (session.step) {
    case Step.IDLE: {
      // 把第一個訊息當作項目名稱,直接進到下一步
      const title = text;
      setSession(userId, Step.CURRENCY, { title });
      return reply(event.replyToken, quickReplyMessage(
        `📝 項目: ${title}\n💱 請選擇幣別`,
        CURRENCIES,
      ));
    }

    case Step.TITLE: {
      if (!text) return reply(event.replyToken, quickReplyMessage('請輸入項目名稱', []));
      setSession(userId, Step.CURRENCY, { ...session.data, title: text });
      return reply(event.replyToken, quickReplyMessage(
        `📝 項目: ${text}\n💱 請選擇幣別`,
        CURRENCIES,
      ));
    }

    case Step.CURRENCY: {
      if (!CURRENCIES.includes(text)) {
        return reply(event.replyToken, quickReplyMessage(
          '請從下方選擇幣別',
          CURRENCIES,
        ));
      }
      setSession(userId, Step.AMOUNT, { ...session.data, currency: text });
      return reply(event.replyToken, quickReplyMessage(`💰 請輸入金額 (${text})`, []));
    }

    case Step.AMOUNT: {
      const amount = Number(text.replace(/[,，]/g, ''));
      if (!Number.isFinite(amount) || amount <= 0) {
        return reply(event.replyToken, quickReplyMessage('金額要是大於 0 的數字,請重新輸入', []));
      }
      setSession(userId, Step.CATEGORY, { ...session.data, amount });
      return reply(event.replyToken, quickReplyMessage(
        `💰 金額: ${session.data.currency === '日圓' ? '¥' : 'NT$'}${amount}\n🏷 請選擇類別`,
        CATEGORIES,
      ));
    }

    case Step.CATEGORY: {
      if (!CATEGORIES.includes(text)) {
        return reply(event.replyToken, quickReplyMessage(
          '請從下方選擇類別',
          CATEGORIES,
        ));
      }
      setSession(userId, Step.PHOTO_PROMPT, { ...session.data, category: text });
      return reply(event.replyToken, quickReplyMessage(
        '📸 是否要上傳照片?',
        ['是', '否'],
      ));
    }

    case Step.PHOTO_PROMPT: {
      if (text === '否') {
        return finalizeAndReply(event.replyToken, userId, session.data, null);
      }
      if (text === '是') {
        setSession(userId, Step.PHOTO_WAIT, session.data);
        return reply(event.replyToken, quickReplyMessage('📸 請傳送照片,或點下方跳過', ['跳過']));
      }
      return reply(event.replyToken, quickReplyMessage('請選擇 是 或 否', ['是', '否']));
    }

    case Step.PHOTO_WAIT: {
      if (text === '跳過') {
        return finalizeAndReply(event.replyToken, userId, session.data, null);
      }
      return reply(event.replyToken, quickReplyMessage(
        '請傳送一張照片,或點「跳過」',
        ['跳過'],
      ));
    }
  }
}

// ----- finalize: 寫入 Notion + (可選)附照片 -----
async function finalizeAndReply(replyToken, userId, data, imageBuffer) {
  const { title, currency, amount, category } = data;
  const entry = {
    title,
    date: todayInTaipei(),
    twd: currency === '新台幣' ? amount : null,
    jpy: currency === '日圓' ? amount : null,
    category,
  };
  clearSession(userId);

  let page;
  try {
    page = await createExpensePage(notion, NOTION_DATABASE_ID, entry, tripPageId);
  } catch (err) {
    console.error('Notion create error', err);
    return reply(replyToken, textMessage(`❌ Notion 寫入失敗: ${err.message ?? err}`));
  }

  let photoNote = '\n📸 無照片';
  if (imageBuffer) {
    try {
      const fileUploadId = await uploadFileToNotion({
        token: NOTION_TOKEN,
        buffer: imageBuffer,
        filename: `photo-${Date.now()}.jpg`,
        contentType: 'image/jpeg',
      });
      await appendImageToPage(notion, page.id, fileUploadId);
      photoNote = '\n📸 已附上照片';
    } catch (e) {
      console.error('photo upload failed', e);
      photoNote = `\n⚠️ 照片上傳失敗 (項目已記錄): ${e.message ?? e}`;
    }
  }

  const amountStr = currency === '日圓' ? `¥${amount}` : `NT$${amount}`;
  const relStr = tripPageId ? '\n🔗 已關聯「東京行」' : '';
  return reply(replyToken, textMessage(
    `✅ 已記錄\n📝 ${title}\n💰 ${amountStr}\n🏷 ${category}${relStr}${photoNote}\n\n${page.url}`,
  ));
}

// ----- 取 LINE 訊息的二進位內容 (圖片) -----
async function fetchLineMessageContent(messageId) {
  const resp = await fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
    headers: { Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}` },
  });
  if (!resp.ok) {
    throw new Error(`LINE content fetch failed ${resp.status}: ${await resp.text()}`);
  }
  return Buffer.from(await resp.arrayBuffer());
}

async function handleImageEvent(event) {
  const userId = event.source?.userId ?? '';
  if (allowList.length > 0 && !allowList.includes(userId)) {
    return reply(event.replyToken, textMessage(
      `⛔ 未授權的使用者\nyour id: ${userId}`,
    ));
  }
  const session = getSession(userId);
  if (session.step !== Step.PHOTO_WAIT) {
    return reply(event.replyToken, textMessage(
      '請先用文字開始記帳流程,選到「是否上傳照片」階段再傳照片。',
    ));
  }
  try {
    const buffer = await fetchLineMessageContent(event.message.id);
    return finalizeAndReply(event.replyToken, userId, session.data, buffer);
  } catch (e) {
    console.error('image handling failed', e);
    clearSession(userId);
    return reply(event.replyToken, textMessage(`❌ 處理照片失敗: ${e.message ?? e}`));
  }
}

// ----- startup: find 東京行 -----
async function discoverTripPage() {
  try {
    const result = await findTripPageId(notion);
    if (result) {
      tripPageId = result.id;
      console.log(`✅ 找到旅遊頁面: ${result.title} (${result.id})`);
    } else {
      console.log('⚠️  找不到「東京行」頁面 — 請將該頁面/資料庫分享給 integration。旅遊摘要欄位會留空。');
    }
  } catch (e) {
    console.warn('discoverTripPage failed:', e.message ?? e);
  }
}

// ----- express server -----
const app = express();

app.get('/', (_req, res) => res.send('Trip expense bot (LINE) is running.'));

app.post(
  '/webhook',
  middleware({ channelSecret: LINE_CHANNEL_SECRET }),
  async (req, res) => {
    res.json({});
    const events = req.body.events ?? [];
    await Promise.all(events.map(async (event) => {
      try {
        if (event.type !== 'message') return;
        if (event.message.type === 'text') {
          await handleTextEvent(event);
        } else if (event.message.type === 'image') {
          await handleImageEvent(event);
        }
      } catch (e) {
        console.error('handle error', e);
      }
    }));
  },
);

app.use((err, _req, res, _next) => {
  if (err?.signature !== undefined) {
    // LINE signature failure — pretend OK to keep webhook URL "verified" semantics
    return res.status(401).end();
  }
  console.error('express error', err);
  res.status(err.statusCode ?? 500).end();
});

await discoverTripPage();
app.listen(PORT, () => console.log(`🤖 LINE bot listening on :${PORT}`));
