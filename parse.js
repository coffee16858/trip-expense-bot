// 把使用者訊息解析成 Notion 頁面的 properties
// 範例:
//   "拉麵 800 餐"          → { title:"拉麵", jpy:800, category:"餐食", date:今天 }
//   "NT500 早餐 食"        → { title:"早餐", twd:500, category:"餐食", date:今天 }
//   "5/19 新幹線 13320 交"  → { title:"新幹線", jpy:13320, category:"交通", date:5/19 }

const CATEGORY_ALIASES = {
  購物: ['購', '物', '購物', 'shopping', 'buy'],
  餐食: ['餐', '食', '餐食', '吃', 'food', 'meal'],
  交通: ['交', '車', '交通', 'transport', 'transit'],
  住宿: ['宿', '住', '住宿', 'hotel', 'stay'],
  '景點／門票': ['景', '票', '景點', '門票', 'ticket', 'sight'],
  '通訊／網路': ['網', '訊', '通訊', '網路', 'wifi', 'sim', 'net'],
};

const CATEGORY_LOOKUP = (() => {
  const map = new Map();
  for (const [name, aliases] of Object.entries(CATEGORY_ALIASES)) {
    for (const a of aliases) map.set(a.toLowerCase(), name);
  }
  return map;
})();

function matchCategory(token) {
  return CATEGORY_LOOKUP.get(token.toLowerCase()) ?? null;
}

// 數字 token: 1234, 800日, ¥800, 円800, NT500, 500台, 500NT
function matchAmount(token) {
  const t = token.replace(/[,，]/g, '');

  // 台幣標記
  const twdMatch = t.match(/^(?:NT\$?|nt\$?)(\d+(?:\.\d+)?)$|^(\d+(?:\.\d+)?)(?:台|NT|nt)$/);
  if (twdMatch) {
    return { currency: 'TWD', value: Number(twdMatch[1] ?? twdMatch[2]) };
  }

  // 日圓標記
  const jpyMatch = t.match(/^(?:¥|円|JPY)(\d+(?:\.\d+)?)$|^(\d+(?:\.\d+)?)(?:日|円|¥|JPY|jpy)$/);
  if (jpyMatch) {
    return { currency: 'JPY', value: Number(jpyMatch[1] ?? jpyMatch[2]) };
  }

  // 純數字 → 預設日圓 (在日本旅行)
  if (/^\d+(?:\.\d+)?$/.test(t)) {
    return { currency: 'JPY', value: Number(t) };
  }

  return null;
}

// 日期: 5/19, 05/19, 2026/5/19, 2026-05-19, 2026-5-19
function matchDate(token) {
  let m = token.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (m) {
    const [, y, mo, d] = m;
    return `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  m = token.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (m) {
    const [, mo, d] = m;
    const y = new Date().getFullYear();
    return `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  return null;
}

function todayInTaipei() {
  // Notion date 接受 YYYY-MM-DD,直接用台北時區
  const now = new Date();
  const tw = new Date(now.getTime() + 8 * 3600 * 1000);
  return tw.toISOString().slice(0, 10);
}

export function parseMessage(raw) {
  const text = raw.trim();
  if (!text) return { ok: false, error: '訊息是空的' };

  const tokens = text.split(/\s+/);
  const leftover = [];
  let amount = null;
  let category = null;
  let date = null;

  for (const tok of tokens) {
    if (!amount) {
      const a = matchAmount(tok);
      if (a) { amount = a; continue; }
    }
    if (!category) {
      const c = matchCategory(tok);
      if (c) { category = c; continue; }
    }
    if (!date) {
      const d = matchDate(tok);
      if (d) { date = d; continue; }
    }
    leftover.push(tok);
  }

  if (!amount) return { ok: false, error: '找不到金額 (例如 800 或 NT500)' };

  const title = leftover.join(' ').trim();
  if (!title) return { ok: false, error: '找不到項目名稱' };

  return {
    ok: true,
    data: {
      title,
      date: date ?? todayInTaipei(),
      twd: amount.currency === 'TWD' ? amount.value : null,
      jpy: amount.currency === 'JPY' ? amount.value : null,
      category, // 可為 null,Notion select 留空
    },
  };
}
