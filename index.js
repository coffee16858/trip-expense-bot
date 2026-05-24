import 'dotenv/config';
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import TelegramBot from 'node-telegram-bot-api';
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
  TELEGRAM_BOT_TOKEN,
  NOTION_TOKEN,
  NOTION_DATABASE_ID,
  ALLOWED_TELEGRAM_USER_IDS,
} = process.env;

for (const [k, v] of Object.entries({ TELEGRAM_BOT_TOKEN, NOTION_TOKEN, NOTION_DATABASE_ID })) {
  if (!v) {
    console.error(`Missing env: ${k}`);
    process.exit(1);
  }
}

const allowList = (ALLOWED_TELEGRAM_USER_IDS ?? '')
  .split(',').map((s) => s.trim()).filter(Boolean);

const notion = createNotionClient(NOTION_TOKEN);
let tripPageId = null;

const bot = new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: true });

// ----- helpers -----
function todayInTaipei() {
  const now = new Date();
  const tw = new Date(now.getTime() + 8 * 3600 * 1000);
  return tw.toISOString().slice(0, 10);
}

// Inline keyboard: 按鈕跟訊息綁在一起,所有 Telegram client 一定看得到
// 每個鍵盤底下都會自動加一排「取消」
function keyboard(rows) {
  return {
    reply_markup: {
      inline_keyboard: [
        ...rows.map((row) => row.map((label) => ({ text: label, callback_data: label }))),
        [{ text: '取消', callback_data: '取消' }],
      ],
    },
  };
}

function send(chatId, text, opts) {
  return bot.sendMessage(chatId, text, opts);
}

async function clearInlineKeyboard(chatId, messageId) {
  if (!messageId) return;
  await bot.editMessageReplyMarkup(
    { inline_keyboard: [] },
    { chat_id: chatId, message_id: messageId },
  ).catch(() => {});
}

async function fetchWithRetry(url, retries = 3, timeoutMs = 15000) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return resp;
    } catch (e) {
      lastErr = e;
      console.warn(`fetch ${i + 1}/${retries} failed: ${e.message ?? e}`);
      if (i < retries - 1) {
        await new Promise((r) => setTimeout(r, 800 * (i + 1)));
      }
    }
  }
  throw lastErr;
}

const HELP = '🤖 直接傳任何訊息即可開始記帳。\n流程: 項目 → 幣別 → 金額 → 類別 → 照片。\n隨時輸入「取消」中止。';

// ----- text handler -----
async function handleText(msg) {
  const userId = String(msg.from.id);
  const chatId = msg.chat.id;
  const text = (msg.text ?? '').trim();

  if (allowList.length > 0 && !allowList.includes(userId)) {
    return send(chatId,
      `⛔ 未授權的使用者\nyour id: ${userId}\n把它加進 ALLOWED_TELEGRAM_USER_IDS`);
  }

  if (/^(\/cancel|取消)$/i.test(text)) {
    clearSession(userId);
    return send(chatId, '已取消,可重新開始 🌱');
  }
  if (/^(\/start|\/help|help|說明)$/i.test(text)) {
    return send(chatId, HELP);
  }

  const session = getSession(userId);

  switch (session.step) {
    case Step.IDLE:
      setSession(userId, Step.CURRENCY, { title: text });
      return send(chatId, `📝 項目: ${text}\n💱 請選擇幣別`, keyboard([CURRENCIES]));

    case Step.TITLE:
      if (!text) return send(chatId, '請輸入項目名稱', keyboard([]));
      setSession(userId, Step.CURRENCY, { ...session.data, title: text });
      return send(chatId, `📝 項目: ${text}\n💱 請選擇幣別`, keyboard([CURRENCIES]));

    case Step.CURRENCY:
      if (!CURRENCIES.includes(text)) {
        return send(chatId, '請從下方選擇幣別', keyboard([CURRENCIES]));
      }
      setSession(userId, Step.AMOUNT, { ...session.data, currency: text });
      return send(chatId, `💰 請輸入金額 (${text})`, keyboard([]));

    case Step.AMOUNT: {
      const amount = Number(text.replace(/[,，]/g, ''));
      if (!Number.isFinite(amount) || amount <= 0) {
        return send(chatId, '金額要是大於 0 的數字,請重新輸入', keyboard([]));
      }
      setSession(userId, Step.CATEGORY, { ...session.data, amount });
      return send(
        chatId,
        `💰 金額: ${session.data.currency === '日圓' ? '¥' : 'NT$'}${amount}\n🏷 請選擇類別`,
        keyboard([CATEGORIES.slice(0, 3), CATEGORIES.slice(3)]),
      );
    }

    case Step.CATEGORY:
      if (!CATEGORIES.includes(text)) {
        return send(chatId, '請從下方選擇類別',
          keyboard([CATEGORIES.slice(0, 3), CATEGORIES.slice(3)]));
      }
      setSession(userId, Step.PHOTO_PROMPT, { ...session.data, category: text });
      return send(chatId, '📸 是否要上傳照片?', keyboard([['是', '否']]));

    case Step.PHOTO_PROMPT:
      if (text === '否') return finalize(chatId, userId, session.data, null);
      if (text === '是') {
        const sent = await send(chatId, '📸 請傳送照片,或點下方跳過', keyboard([['跳過']]));
        setSession(userId, Step.PHOTO_WAIT, {
          ...session.data,
          photoPromptMessageId: sent.message_id,
        });
        return;
      }
      return send(chatId, '請選擇 是 或 否', keyboard([['是', '否']]));

    case Step.PHOTO_WAIT: {
      if (text === '跳過') return finalize(chatId, userId, session.data, null);
      const sent = await send(chatId,
        '請傳送一張照片,或點「跳過」/輸入「取消」',
        keyboard([['跳過']]));
      setSession(userId, Step.PHOTO_WAIT, {
        ...session.data,
        photoPromptMessageId: sent.message_id,
      });
      return;
    }
  }
}

// ----- photo handler -----
async function handlePhoto(msg) {
  const userId = String(msg.from.id);
  const chatId = msg.chat.id;

  if (allowList.length > 0 && !allowList.includes(userId)) {
    return send(chatId, `⛔ 未授權的使用者\nyour id: ${userId}`);
  }
  const session = getSession(userId);
  if (session.step !== Step.PHOTO_WAIT) {
    return send(chatId, '請先用文字開始記帳流程,選到「是否上傳照片」階段再傳照片。');
  }
  // 立刻把先前的「跳過」按鈕清掉,避免處理期間被重複點
  await clearInlineKeyboard(chatId, session.data.photoPromptMessageId);

  try {
    // photo[] 由小到大排序,取最大那張
    const fileId = msg.photo[msg.photo.length - 1].file_id;
    const fileLink = await bot.getFileLink(fileId);
    const resp = await fetchWithRetry(fileLink);
    const buffer = Buffer.from(await resp.arrayBuffer());
    return finalize(chatId, userId, session.data, buffer);
  } catch (e) {
    console.error('photo handling failed', e);
    // 失敗 → 不要清 session,送個新 prompt 讓使用者重傳或跳過
    const sent = await send(chatId,
      `❌ 處理照片失敗: ${e.message ?? e}\n請再傳一次,或點下方跳過`,
      keyboard([['跳過']]));
    setSession(userId, Step.PHOTO_WAIT, {
      ...session.data,
      photoPromptMessageId: sent.message_id,
    });
  }
}

// ----- finalize -----
async function finalize(chatId, userId, data, imageBuffer) {
  await clearInlineKeyboard(chatId, data.photoPromptMessageId);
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
    return send(chatId, `❌ Notion 寫入失敗: ${err.message ?? err}`);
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
  return send(
    chatId,
    `✅ 已記錄\n📝 ${title}\n💰 ${amountStr}\n🏷 ${category}${relStr}${photoNote}\n\n${page.url}`,
  );
}

// ----- wire up -----
bot.on('message', async (msg) => {
  try {
    if (msg.photo && msg.photo.length > 0) {
      await handlePhoto(msg);
    } else if (msg.text) {
      await handleText(msg);
    }
  } catch (e) {
    console.error('message handler error', e);
  }
});

// 點 inline 按鈕 → 模擬成一則文字訊息送進 handleText
bot.on('callback_query', async (query) => {
  try {
    await bot.answerCallbackQuery(query.id);
    // 拿掉按鈕,避免重複點擊
    await bot.editMessageReplyMarkup(
      { inline_keyboard: [] },
      { chat_id: query.message.chat.id, message_id: query.message.message_id },
    ).catch(() => {});
    await handleText({
      from: query.from,
      chat: query.message.chat,
      text: query.data,
    });
  } catch (e) {
    console.error('callback_query error', e);
  }
});

bot.on('polling_error', (err) => {
  console.error('polling_error', err.message);
});

// ----- startup -----
async function discoverTripPage() {
  try {
    const result = await findTripPageId(notion);
    if (result) {
      tripPageId = result.id;
      console.log(`✅ 找到旅遊頁面: ${result.title} (${result.id})`);
    } else {
      console.log('⚠️  找不到「東京行」頁面 — 旅遊摘要欄位會留空');
    }
  } catch (e) {
    console.warn('discoverTripPage failed:', e.message ?? e);
  }
}

await discoverTripPage();
console.log('🤖 Telegram bot is running (polling).');
