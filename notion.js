import { Client } from '@notionhq/client';

const RELATION_PROP = '📜 旅遊摘要';

export function createNotionClient(token) {
  return new Client({ auth: token });
}

// 透過 search 找標題含「東京」的 page。要 integration 對該 page (或母 DB) 有讀權限。
export async function findTripPageId(notion, keyword = '東京') {
  const res = await notion.search({
    query: keyword,
    filter: { property: 'object', value: 'page' },
    page_size: 10,
  });
  for (const p of res.results) {
    if (p.object !== 'page') continue;
    const titleProp = Object.values(p.properties ?? {}).find((x) => x.type === 'title');
    if (!titleProp) continue;
    const title = titleProp.title.map((t) => t.plain_text).join('');
    if (title.includes(keyword)) return { id: p.id, title };
  }
  return null;
}

// 上傳一個小檔案到 Notion (single_part,< 20MB),回傳 file_upload id
export async function uploadFileToNotion({ token, buffer, filename, contentType }) {
  const create = await fetch('https://api.notion.com/v1/file_uploads', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ mode: 'single_part', filename, content_type: contentType }),
  });
  if (!create.ok) {
    throw new Error(`Notion file_uploads create ${create.status}: ${await create.text()}`);
  }
  const session = await create.json();

  const fd = new FormData();
  fd.append('file', new Blob([buffer], { type: contentType }), filename);
  const send = await fetch(session.upload_url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Notion-Version': '2022-06-28',
    },
    body: fd,
  });
  if (!send.ok) {
    throw new Error(`Notion file_uploads send ${send.status}: ${await send.text()}`);
  }
  return session.id;
}

export async function appendImageToPage(notion, pageId, fileUploadId) {
  return notion.blocks.children.append({
    block_id: pageId,
    children: [
      {
        object: 'block',
        type: 'image',
        image: { type: 'file_upload', file_upload: { id: fileUploadId } },
      },
    ],
  });
}

export async function createExpensePage(notion, databaseId, entry, tripPageId) {
  const properties = {
    項目: { title: [{ text: { content: entry.title } }] },
    日期: { date: { start: entry.date } },
  };
  if (entry.twd != null) properties.新台幣支出 = { number: entry.twd };
  if (entry.jpy != null) properties.日圓支出 = { number: entry.jpy };
  if (entry.category) properties.類別 = { select: { name: entry.category } };
  if (tripPageId) properties[RELATION_PROP] = { relation: [{ id: tripPageId }] };

  return notion.pages.create({
    parent: { database_id: databaseId },
    properties,
  });
}
