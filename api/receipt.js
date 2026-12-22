const Anthropic = require('@anthropic-ai/sdk');
const {
  sbRequest,
  generateEntityId,
  formatExpense
} = require('./_supabase');

// 방마다 하루(한국 시간 기준)에 영수증으로 추가할 수 있는 장수
const DAILY_LIMIT_PER_ROOM = 20;
// 영수증으로 추가한 지출은 id를 이 접두어로 만들어, 따로 표를 두지 않고도 장수를 센다
const RECEIPT_ID_PREFIX = 'er';
// 화면에서 줄여 보내므로 보통 0.5MB 안팎이다. 이보다 크면 잘못된 요청으로 본다
const MAX_IMAGE_BASE64_LENGTH = 4 * 1024 * 1024;
const ALLOWED_MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const DEFAULT_MODEL = 'claude-opus-5-5';
// 거절(refusal) 시 서버에서 다른 모델로 이어 받는 기능을 지원하는 모델들
const FALLBACK_CAPABLE = /^claude-(opus-5|sonnet-5-5|fable-5)/;

const RECEIPT_SCHEMA = {
  type: 'object',
  properties: {
    is_receipt: { type: 'boolean' },
    currency: { type: 'string' },
    total: { type: 'integer' },
    store: { type: 'string' },
    items: { type: 'string' },
    date: { type: 'string' },
    time: { type: 'string' }
  },
  required: ['is_receipt', 'currency', 'total', 'store', 'items', 'date', 'time'],
  additionalProperties: false
};

const SYSTEM_PROMPT = `You read one photo or screenshot of a purchase: a paper receipt, a card payment text message, or a card or bank app screen. Most are Korean.

Fill every field:
- is_receipt: false if the image does not show a purchase with a total amount.
- currency: ISO code of the amount actually charged, such as "KRW" or "JPY". A card app screen that shows a converted won amount for a foreign purchase is "KRW" with that won amount.
- total: the final amount paid, as a whole number with no separators. When a receipt shows several totals, use the amount actually paid after discounts and tax. 0 if unreadable.
- store: the shop or merchant name as printed, shortened to its recognizable part (for example "스타벅스 강남역점", not the company's legal name). Keep the original language.
- items: up to four main purchased items in Korean-style shorthand joined by "·", like "아메리카노2·크루아상". Empty string if the items are not listed.
- date: the purchase date as "MM/DD" with two digits each, or "" if not shown.
- time: the purchase time as 24-hour "HH:MM", or "" if not shown.

Do not guess values that are not visible.`;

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

/** 오늘 0시(한국 시간)를 ISO 문자열로. 하루 장수 제한의 기준이 된다. */
function startOfTodayKstIso(now = new Date()) {
  const kst = new Date(now.getTime() + 9 * 3600 * 1000);
  const midnightUtcMs = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()) - 9 * 3600 * 1000;
  return new Date(midnightUtcMs).toISOString();
}

async function countReceiptsToday(roomId) {
  const rows = await sbRequest(
    `expenses?room_id=eq.${encodeURIComponent(roomId)}&id=like.${RECEIPT_ID_PREFIX}_*`
    + `&created_at=gte.${encodeURIComponent(startOfTodayKstIso())}&select=id`
  );
  return Array.isArray(rows) ? rows.length : 0;
}

async function receiptStatus(roomId) {
  const enabled = Boolean(receiptProvider());
  if (!enabled) return { enabled, limit: DAILY_LIMIT_PER_ROOM, left: 0 };
  const used = await countReceiptsToday(roomId);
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

/**
 * 어느 AI로 읽을지. RECEIPT_PROVIDER로 직접 고를 수 있고, 없으면 키가 있는 쪽을 쓴다(Gemini 우선).
 * 키가 하나도 없으면 null → 영수증 기능을 숨긴다.
 */
function receiptProvider() {
  const forced = String(process.env.RECEIPT_PROVIDER || '').trim().toLowerCase();
  if (forced === 'gemini' && process.env.GEMINI_API_KEY) return 'gemini';
  if (forced === 'claude' && process.env.ANTHROPIC_API_KEY) return 'claude';
  if (process.env.GEMINI_API_KEY) return 'gemini';
  if (process.env.ANTHROPIC_API_KEY) return 'claude';
  return null;
}

/** AI 호출 실패를 화면 문구로 나누기 위한 오류. kind: 'busy' | 'quota' | 'other' */
class ReadError extends Error {
  constructor(kind, message, status) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

// Gemini의 응답 형식 지정은 OpenAPI 방식(대문자 타입)을 쓴다
const GEMINI_RECEIPT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    is_receipt: { type: 'BOOLEAN' },
    currency: { type: 'STRING' },
    total: { type: 'INTEGER' },
    store: { type: 'STRING' },
    items: { type: 'STRING' },
    date: { type: 'STRING' },
    time: { type: 'STRING' }
  },
  required: RECEIPT_SCHEMA.required,
  propertyOrdering: RECEIPT_SCHEMA.required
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

async function readReceiptGemini(imageBase64, mediaType, modelOverride) {
  const model = modelOverride || process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  const json = await geminiFetch(`models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{
        role: 'user',
        parts: [
          { inlineData: { mimeType: mediaType, data: imageBase64 } },
          { text: 'Read this purchase.' }
        ]
      }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: GEMINI_RECEIPT_SCHEMA,
        temperature: 0,
        maxOutputTokens: 4000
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

async function readReceiptClaude(imageBase64, mediaType) {
  const client = new Anthropic.Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 45000 });
  const model = process.env.RECEIPT_MODEL || DEFAULT_MODEL;
  const request = {
    model,
    max_tokens: 4000,
    system: SYSTEM_PROMPT,
    output_config: {
      effort: 'low',
      format: { type: 'json_schema', schema: RECEIPT_SCHEMA }
    },
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: imageBase64 } },
        { type: 'text', text: 'Read this purchase.' }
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

    // 임시: 시험 서버에서 이 키로 쓸 수 있는 Gemini 모델 이름을 확인한다 (운영 배포 전에 지운다)
    if (payload.action === 'models' && process.env.VERCEL_ENV === 'preview' && process.env.GEMINI_API_KEY) {
      const list = await geminiFetch('models?pageSize=200', { method: 'GET' }, 15000);
      const names = ((list && list.models) || [])
        .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map(m => m.name.replace(/^models\//, ''));
      return sendJson(res, 200, { ok: true, data: { names } });
    }
    // 임시: 시험 서버에서 저장 없이 읽기만 해 본다 (운영 배포 전에 지운다)
    if (payload.action === 'probe' && process.env.VERCEL_ENV === 'preview' && receiptProvider()) {
      const started = Date.now();
      try {
        const read = payload.model ? await readReceiptGemini(String(payload.image || ''), String(payload.mediaType || 'image/jpeg'), String(payload.model)) : await readReceipt(String(payload.image || ''), String(payload.mediaType || 'image/jpeg'));
        return sendJson(res, 200, { ok: true, data: { provider: receiptProvider(), ms: Date.now() - started, read, title: read && !read.refused ? buildTitle(read) : null } });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: `${err.kind}: ${err.status}: ${err.message}` });
      }
    }

    if (!receiptProvider()) {
      return sendJson(res, 503, { ok: false, error: '영수증 기능이 아직 준비되지 않았습니다.' });
    }

    const image = String(payload.image || '');
    const mediaType = String(payload.mediaType || '');
    if (!image || image.length > MAX_IMAGE_BASE64_LENGTH || !/^[A-Za-z0-9+/=]+$/.test(image)) {
      return sendJson(res, 400, { ok: false, error: '사진을 읽을 수 없습니다. 다른 사진으로 시도해 주세요.' });
    }
    if (!ALLOWED_MEDIA_TYPES.includes(mediaType)) {
      return sendJson(res, 400, { ok: false, error: '지원하지 않는 사진 형식입니다.' });
    }

    const payerId = String(payload.payerId || '').trim();
    const participants = await sbRequest(
      `participants?room_id=eq.${encodeURIComponent(roomId)}&select=id`
    );
    const participantIds = new Set((participants || []).map(p => p.id));
    if (participantIds.size === 0) {
      return sendJson(res, 404, { ok: false, error: '방을 찾을 수 없거나 참여자가 없습니다.' });
    }
    if (!participantIds.has(payerId)) {
      return sendJson(res, 400, { ok: false, error: '결제자를 다시 선택해 주세요.' });
    }
    const splitTargets = Array.isArray(payload.splitTargets)
      ? [...new Set(payload.splitTargets.map(id => String(id || '').trim()))].filter(id => participantIds.has(id))
      : [];

    const used = await countReceiptsToday(roomId);
    if (used >= DAILY_LIMIT_PER_ROOM) {
      return sendJson(res, 429, {
        ok: false,
        error: `영수증은 방마다 하루 ${DAILY_LIMIT_PER_ROOM}장까지 추가할 수 있습니다. 내일 다시 시도하거나 직접 입력해 주세요.`
      });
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
        // 월 사용 한도에 닿았거나 사진을 처리하지 못한 경우
        return sendJson(res, 503, { ok: false, error: '이번 달 영수증 기능 사용량을 모두 썼거나 사진을 처리하지 못했습니다. 직접 입력해 주세요.' });
      }
      return sendJson(res, 502, { ok: false, error: '영수증을 읽는 중 오류가 났습니다. 다시 시도해 주세요.' });
    }

    if (!read || read.refused || !read.is_receipt) {
      return sendJson(res, 422, { ok: false, error: '영수증이나 결제 내역으로 보이지 않습니다.' });
    }
    if (String(read.currency || '').toUpperCase() !== 'KRW') {
      return sendJson(res, 422, {
        ok: false,
        error: `원화 금액이 아니라서 추가하지 않았습니다${read.currency ? ` (${cleanText(read.currency, 8)})` : ''}. 원화가 찍힌 카드 내역을 올리거나 직접 입력해 주세요.`
      });
    }
    const total = Number(read.total);
    if (!Number.isInteger(total) || total <= 0 || total > 100000000) {
      return sendJson(res, 422, { ok: false, error: '금액을 읽지 못했습니다. 직접 입력해 주세요.' });
    }

    const title = buildTitle(read);
    const payments = [{ participantId: payerId, amount: total }];
    const newId = generateEntityId(RECEIPT_ID_PREFIX);
    const inserted = await sbRequest('expenses', {
      method: 'POST',
      prefer: 'return=representation',
      body: { id: newId, room_id: roomId, title, payments, split_targets: splitTargets }
    });
    const expense = Array.isArray(inserted) && inserted[0]
      ? formatExpense(inserted[0])
      : { id: newId, title, payments, splitTargets };

    return sendJson(res, 200, {
      ok: true,
      data: { expense, left: Math.max(0, DAILY_LIMIT_PER_ROOM - used - 1) }
    });
  } catch (err) {
    console.error('API receipt error:', err);
    return sendJson(res, 500, { ok: false, error: '서버 오류가 발생했습니다.' });
  }
};

module.exports._test = { buildTitle, startOfTodayKstIso, RECEIPT_SCHEMA };
