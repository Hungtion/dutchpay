const Anthropic = require('@anthropic-ai/sdk');
const {
  sbRequest,
  generateEntityId,
  formatExpense
} = require('./_supabase');

// 영수증·결제내역 사진으로 지출 추가하기
//   1) action 'read' : 사진 한 장을 AI로 읽어 결제 건 목록을 돌려준다 (저장하지 않음)
//   2) action 'save' : 화면에서 사용자가 확인·수정한 항목들을 한꺼번에 저장한다
// 한도는 "저장한 항목 수"로 센다. 읽기만 반복하는 경우는 구글(Gemini) 쪽 하루 할당량이 막는다.

// 방마다 하루(한국 시간 기준)에 영수증으로 추가할 수 있는 항목 수
const DAILY_LIMIT_PER_ROOM = 50;
// 사진 한 장에서 받을 최대 결제 건수 (카드 앱 내역 캡처 한 화면 분량)
const MAX_TRANSACTIONS_PER_IMAGE = 15;
// 한 번에 저장할 수 있는 최대 항목 수
const MAX_SAVE_BATCH = 60;
// 영수증으로 추가한 지출은 id를 이 접두어로 만들어, 따로 표를 두지 않고도 건수를 센다
const RECEIPT_ID_PREFIX = 'er';
// 화면에서 줄여 보내므로 보통 0.5MB 안팎이다. 이보다 크면 잘못된 요청으로 본다
const MAX_IMAGE_BASE64_LENGTH = 4 * 1024 * 1024;
const ALLOWED_MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_TITLE_LENGTH = 120;
const MAX_AMOUNT = 100000000;
const DEFAULT_MODEL = 'claude-opus-5-5';
// 거절(refusal) 시 서버에서 다른 모델로 이어 받는 기능을 지원하는 모델들
const FALLBACK_CAPABLE = /^claude-(opus-5|sonnet-5-5|fable-5)/;

const TRANSACTION_FIELDS = ['currency', 'total', 'store', 'items', 'date', 'time'];

const RECEIPT_SCHEMA = {
  type: 'object',
  properties: {
    is_purchase: { type: 'boolean' },
    transactions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          currency: { type: 'string' },
          total: { type: 'integer' },
          store: { type: 'string' },
          items: { type: 'string' },
          date: { type: 'string' },
          time: { type: 'string' }
        },
        required: TRANSACTION_FIELDS,
        additionalProperties: false
      }
    }
  },
  required: ['is_purchase', 'transactions'],
  additionalProperties: false
};

const SYSTEM_PROMPT = `You read one photo or screenshot of purchases. It can be a paper receipt, a card payment text message, or a card, bank or payment app screen that lists several payments. Most are Korean.

Return every completed payment visible in the image as one entry in "transactions", in the order shown (at most ${MAX_TRANSACTIONS_PER_IMAGE}):
- A paper receipt is one transaction.
- A card or payment app list is one transaction per row. Skip rows marked as cancelled (취소), refunded (환불), or declined (거절), and skip deposits, transfers to own accounts, and balance lines.

For each transaction:
- currency: ISO code of the amount actually charged, such as "KRW" or "JPY". A card app row that shows a converted won amount for a foreign purchase is "KRW" with that won amount.
- total: the final amount paid, as a whole number with no separators. When a receipt shows several totals, use the amount actually paid after discounts and tax. 0 if unreadable.
- store: the shop or merchant name as printed, shortened to its recognizable part (for example "스타벅스 강남역점", not the company's legal name). Keep the original language.
- items: up to four main purchased items in Korean-style shorthand joined by "·", like "아메리카노2·크루아상". Empty string if the items are not listed.
- date: the purchase date as "MM/DD" with two digits each, or "" if not shown. In app lists, use the date heading the row falls under.
- time: the purchase time as 24-hour "HH:MM", or "" if not shown.

Set is_purchase to false and return no transactions if the image shows no purchase. Do not guess values that are not visible.`;

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch (_) {
      return {};
    }
  }
  return req.body;
}

function sendJson(res, status, body) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json(body);
}

/** 오늘 0시(한국 시간)를 ISO 문자열로. 하루 한도의 기준이 된다. */
function startOfTodayKstIso(now = new Date()) {
  const kst = new Date(now.getTime() + 9 * 3600 * 1000);
  const midnightUtcMs = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()) - 9 * 3600 * 1000;
  return new Date(midnightUtcMs).toISOString();
}

async function countSavedToday(roomId) {
  const rows = await sbRequest(
    `expenses?room_id=eq.${encodeURIComponent(roomId)}&id=like.${RECEIPT_ID_PREFIX}_*`
    + `&created_at=gte.${encodeURIComponent(startOfTodayKstIso())}&select=id`
  );
  return Array.isArray(rows) ? rows.length : 0;
}

/**
 * 어느 AI로 읽을지. RECEIPT_PROVIDER로 직접 고를 수 있고, 없으면 키가 있는 쪽을 쓴다(Gemini 우선).
 */
function receiptProvider() {
  const forced = String(process.env.RECEIPT_PROVIDER || '').trim().toLowerCase();
  if (forced === 'gemini' && process.env.GEMINI_API_KEY) return 'gemini';
  if (forced === 'claude' && process.env.ANTHROPIC_API_KEY) return 'claude';
  if (process.env.GEMINI_API_KEY) return 'gemini';
  if (process.env.ANTHROPIC_API_KEY) return 'claude';
  return null;
}

/**
 * 영수증 기능을 열어 둘지. 운영에서는 "준비 중"으로 닫혀 있고, Vercel 환경변수
 * RECEIPT_OPEN=1 을 넣고 다시 배포하면 열린다. 시험 서버(Vercel 로그인 필요)에서는 늘 열어 둔다.
 */
function receiptOpen() {
  const open = process.env.RECEIPT_OPEN === '1' || process.env.VERCEL_ENV === 'preview';
  return open && Boolean(receiptProvider());
}

async function receiptStatus(roomId) {
  const enabled = receiptOpen();
  if (!enabled) return { enabled, limit: DAILY_LIMIT_PER_ROOM, left: 0 };
  const used = await countSavedToday(roomId);
  return { enabled, limit: DAILY_LIMIT_PER_ROOM, left: Math.max(0, DAILY_LIMIT_PER_ROOM - used) };
}

function cleanText(value, maxLength) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

/** 읽은 결과로 항목명을 만든다. 날짜·시간은 화면에서 쓰는 "MM/DD HH:MM 항목명" 형식을 따른다. */
function buildTitle(read) {
  const store = cleanText(read.store, 40) || '영수증';
  const items = cleanText(read.items, 60);
  let prefix = '';
  const date = /^(\d{1,2})\/(\d{1,2})$/.exec(String(read.date || '').trim());
  if (date) {
    const month = Number(date[1]);
    const day = Number(date[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      prefix = `${String(month).padStart(2, '0')}/${String(day).padStart(2, '0')}`;
      const time = /^(\d{1,2}):(\d{2})$/.exec(String(read.time || '').trim());
      if (time && Number(time[1]) <= 23 && Number(time[2]) <= 59) {
        prefix += ` ${String(Number(time[1])).padStart(2, '0')}:${time[2]}`;
      }
      prefix += ' ';
    }
  }
  return `${prefix}${store}${items ? ` - ${items}` : ''}`;
}

/** AI가 돌려준 결과를 화면에 보여 줄 항목 목록으로 정리한다. */
function toCandidates(read) {
  if (!read || read.refused || !read.is_purchase || !Array.isArray(read.transactions)) return [];
  return read.transactions.slice(0, MAX_TRANSACTIONS_PER_IMAGE).filter(t => {
    // 금액도 가게 이름도 없는 빈 줄은 버린다
    const total = Number(t && t.total);
    return (Number.isInteger(total) && total > 0) || cleanText(t && t.store, 40);
  }).map(t => {
    const currency = cleanText(t.currency, 8).toUpperCase() || '?';
    const total = Number(t.total);
    const amount = Number.isInteger(total) && total > 0 && total <= MAX_AMOUNT ? total : 0;
    return {
      title: buildTitle(t),
      currency,
      amount,
      isKrw: currency === 'KRW'
    };
  });
}

/** AI 호출 실패를 화면 문구로 나누기 위한 오류. kind: 'busy' | 'quota' | 'other' */
class ReadError extends Error {
  constructor(kind, message, status) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

// 시험 영수증에서 상위 모델과 같은 결과를 약 1초 만에 낸, 가장 저렴한 계열의 고정 버전
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

// Gemini의 응답 형식 지정은 OpenAPI 방식(대문자 타입)을 쓴다
const GEMINI_RECEIPT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    is_purchase: { type: 'BOOLEAN' },
    transactions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          currency: { type: 'STRING' },
          total: { type: 'INTEGER' },
          store: { type: 'STRING' },
          items: { type: 'STRING' },
          date: { type: 'STRING' },
          time: { type: 'STRING' }
        },
        required: TRANSACTION_FIELDS,
        propertyOrdering: TRANSACTION_FIELDS
      }
    }
  },
  required: ['is_purchase', 'transactions'],
  propertyOrdering: ['is_purchase', 'transactions']
};

async function geminiFetch(path, init = {}, timeoutMs = 45000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${GEMINI_API_BASE}/${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      signal: controller.signal
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (_) {
      json = null;
    }
    if (!res.ok) {
      const msg = (json && json.error && json.error.message) || `Gemini 오류 (${res.status})`;
      const kind = res.status === 429 ? (/quota|billing|exceeded/i.test(msg) ? 'quota' : 'busy')
        : res.status === 400 || res.status === 403 ? 'quota'
          : res.status >= 500 ? 'busy' : 'other';
      throw new ReadError(kind, msg, res.status);
    }
    return json;
  } catch (err) {
    if (err instanceof ReadError) throw err;
    throw new ReadError('other', err && err.name === 'AbortError' ? 'Gemini 응답 시간 초과' : String(err && err.message), 0);
  } finally {
    clearTimeout(timer);
  }
}

async function readReceiptGemini(imageBase64, mediaType) {
  const model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  const json = await geminiFetch(`models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{
        role: 'user',
        parts: [
          { inlineData: { mimeType: mediaType, data: imageBase64 } },
          { text: 'Read the purchases in this image.' }
        ]
      }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: GEMINI_RECEIPT_SCHEMA,
        temperature: 0,
        maxOutputTokens: 8000
      }
    })
  });
  if (json && json.promptFeedback && json.promptFeedback.blockReason) return { refused: true };
  const candidate = json && Array.isArray(json.candidates) ? json.candidates[0] : null;
  if (!candidate) return { refused: true };
  const parts = (candidate.content && Array.isArray(candidate.content.parts)) ? candidate.content.parts : [];
  const text = parts.filter(p => typeof p.text === 'string' && !p.thought).map(p => p.text).join('');
  if (!text) return candidate.finishReason && candidate.finishReason !== 'STOP' ? { refused: true } : null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

async function readReceiptClaude(imageBase64, mediaType) {
  const client = new Anthropic.Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 45000 });
  const model = process.env.RECEIPT_MODEL || DEFAULT_MODEL;
  const request = {
    model,
    max_tokens: 8000,
    system: SYSTEM_PROMPT,
    output_config: {
      effort: 'low',
      format: { type: 'json_schema', schema: RECEIPT_SCHEMA }
    },
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: imageBase64 } },
        { type: 'text', text: 'Read the purchases in this image.' }
      ]
    }]
  };
  if (FALLBACK_CAPABLE.test(model)) {
    request.betas = ['server-side-fallback-2026-07-01'];
    request.fallbacks = 'default';
  }
  const response = await client.beta.messages.create(request);
  if (response.stop_reason === 'refusal') return { refused: true };
  const text = response.content.filter(b => b.type === 'text').map(b => b.text).join('');
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

async function readReceipt(imageBase64, mediaType) {
  if (receiptProvider() === 'gemini') return readReceiptGemini(imageBase64, mediaType);
  try {
    return await readReceiptClaude(imageBase64, mediaType);
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) throw new ReadError('busy', err.message, 429);
    if (err instanceof Anthropic.APIError && (err.status === 400 || err.status === 402 || err.status === 403)) {
      throw new ReadError('quota', err.message, err.status);
    }
    throw new ReadError('other', err && err.message, err && err.status);
  }
}

async function roomParticipantIds(roomId) {
  const participants = await sbRequest(`participants?room_id=eq.${encodeURIComponent(roomId)}&select=id`);
  return new Set((participants || []).map(p => p.id));
}

function limitReachedMessage() {
  return `영수증으로는 방마다 하루 ${DAILY_LIMIT_PER_ROOM}건까지 추가할 수 있습니다. 내일 다시 시도하거나 직접 입력해 주세요.`;
}

async function handleRead(res, roomId, payload) {
  const image = String(payload.image || '');
  const mediaType = String(payload.mediaType || '');
  if (!image || image.length > MAX_IMAGE_BASE64_LENGTH || !/^[A-Za-z0-9+/=]+$/.test(image)) {
    return sendJson(res, 400, { ok: false, error: '사진을 읽을 수 없습니다. 다른 사진으로 시도해 주세요.' });
  }
  if (!ALLOWED_MEDIA_TYPES.includes(mediaType)) {
    return sendJson(res, 400, { ok: false, error: '지원하지 않는 사진 형식입니다.' });
  }
  const participantIds = await roomParticipantIds(roomId);
  if (participantIds.size === 0) {
    return sendJson(res, 404, { ok: false, error: '방을 찾을 수 없거나 참여자가 없습니다.' });
  }
  const used = await countSavedToday(roomId);
  if (used >= DAILY_LIMIT_PER_ROOM) {
    return sendJson(res, 429, { ok: false, error: limitReachedMessage() });
  }

  let read;
  try {
    read = await readReceipt(image, mediaType);
  } catch (err) {
    console.error('receipt read error:', receiptProvider(), err && err.kind, err && err.status, err && err.message);
    if (err.kind === 'busy') {
      return sendJson(res, 503, { ok: false, error: '지금은 영수증을 읽을 수 없습니다. 잠시 뒤 다시 시도해 주세요.' });
    }
    if (err.kind === 'quota') {
      // 사용 한도에 닿았거나 사진을 처리하지 못한 경우
      return sendJson(res, 503, { ok: false, error: '오늘 영수증 기능 사용량을 모두 썼거나 사진을 처리하지 못했습니다. 직접 입력해 주세요.' });
    }
    return sendJson(res, 502, { ok: false, error: '영수증을 읽는 중 오류가 났습니다. 다시 시도해 주세요.' });
  }

  const candidates = toCandidates(read);
  if (candidates.length === 0) {
    return sendJson(res, 422, { ok: false, error: '영수증이나 결제 내역을 찾지 못했습니다.' });
  }
  return sendJson(res, 200, { ok: true, data: { candidates, left: DAILY_LIMIT_PER_ROOM - used } });
}

async function handleSave(res, roomId, payload) {
  const list = Array.isArray(payload.expenses) ? payload.expenses : [];
  if (list.length === 0) return sendJson(res, 400, { ok: false, error: '추가할 항목을 선택해 주세요.' });
  if (list.length > MAX_SAVE_BATCH) {
    return sendJson(res, 400, { ok: false, error: `한 번에 ${MAX_SAVE_BATCH}건까지 추가할 수 있습니다.` });
  }
  const participantIds = await roomParticipantIds(roomId);
  if (participantIds.size === 0) {
    return sendJson(res, 404, { ok: false, error: '방을 찾을 수 없거나 참여자가 없습니다.' });
  }

  const rows = [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i] || {};
    const title = cleanText(e.title, MAX_TITLE_LENGTH);
    const amount = Number(e.amount);
    const payerId = String(e.payerId || '').trim();
    if (!title) return sendJson(res, 400, { ok: false, error: `${i + 1}번째 항목의 이름을 적어 주세요.` });
    if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) {
      return sendJson(res, 400, { ok: false, error: `${i + 1}번째 항목의 금액을 원 단위로 적어 주세요.` });
    }
    if (!participantIds.has(payerId)) {
      return sendJson(res, 400, { ok: false, error: `${i + 1}번째 항목의 결제자를 다시 선택해 주세요.` });
    }
    const splitTargets = Array.isArray(e.splitTargets)
      ? [...new Set(e.splitTargets.map(id => String(id || '').trim()))].filter(id => participantIds.has(id))
      : [];
    rows.push({
      id: generateEntityId(RECEIPT_ID_PREFIX),
      room_id: roomId,
      title,
      payments: [{ participantId: payerId, amount }],
      split_targets: splitTargets
    });
  }

  const used = await countSavedToday(roomId);
  if (used + rows.length > DAILY_LIMIT_PER_ROOM) {
    const left = Math.max(0, DAILY_LIMIT_PER_ROOM - used);
    return sendJson(res, 429, {
      ok: false,
      error: left > 0 ? `오늘은 ${left}건만 더 추가할 수 있습니다. 선택을 줄여 주세요.` : limitReachedMessage()
    });
  }

  const inserted = await sbRequest('expenses', { method: 'POST', prefer: 'return=representation', body: rows });
  const expenses = Array.isArray(inserted) && inserted.length === rows.length
    ? inserted.map(formatExpense)
    : rows.map(formatExpense);
  return sendJson(res, 200, { ok: true, data: { expenses, left: DAILY_LIMIT_PER_ROOM - used - rows.length } });
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
  }

  try {
    const payload = parseBody(req);
    const roomId = String(payload.roomId || '').trim();
    if (!roomId) return sendJson(res, 400, { ok: false, error: 'roomId가 필요합니다.' });

    if (payload.action === 'status') {
      return sendJson(res, 200, { ok: true, data: await receiptStatus(roomId) });
    }
    if (!receiptOpen()) {
      return sendJson(res, 503, { ok: false, error: '영수증 자동 입력은 준비 중입니다.' });
    }
    if (payload.action === 'read') return handleRead(res, roomId, payload);
    if (payload.action === 'save') return handleSave(res, roomId, payload);
    return sendJson(res, 400, { ok: false, error: '지원하지 않는 요청입니다.' });
  } catch (err) {
    console.error('API receipt error:', err);
    return sendJson(res, 500, { ok: false, error: '서버 오류가 발생했습니다.' });
  }
};

module.exports._test = { buildTitle, toCandidates, startOfTodayKstIso, RECEIPT_SCHEMA, GEMINI_RECEIPT_SCHEMA };
