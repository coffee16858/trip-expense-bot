// 每位使用者的對話狀態 (記在記憶體;重啟會清掉)
const sessions = new Map();
const TTL_MS = 10 * 60 * 1000; // 10 分鐘沒動作就重置

export const Step = {
  IDLE: 'idle',
  TITLE: 'title',
  CURRENCY: 'currency',
  AMOUNT: 'amount',
  CATEGORY: 'category',
  PHOTO_PROMPT: 'photo_prompt',
  PHOTO_WAIT: 'photo_wait',
};

export function getSession(userId) {
  const s = sessions.get(userId);
  if (!s) return { step: Step.IDLE, data: {} };
  if (Date.now() - s.touchedAt > TTL_MS) {
    sessions.delete(userId);
    return { step: Step.IDLE, data: {} };
  }
  return s;
}

export function setSession(userId, step, data) {
  sessions.set(userId, { step, data, touchedAt: Date.now() });
}

export function clearSession(userId) {
  sessions.delete(userId);
}
