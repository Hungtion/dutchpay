const { sbRequest, generateEntityId } = require('./_supabase');

// 같은 방에서 하루(한국 시간)에 받을 수 있는 의견 수. 장난 입력이 쌓이는 것을 막는다
const DAILY_LIMIT_PER_ROOM = 5;
const MIN_LENGTH = 2;
const MAX_LENGTH = 1000;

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

function startOfTodayKstIso(now = new Date()) {
  const kst = new Date(now.getTime() + 9 * 3600 * 1000);
  return new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()) - 9 * 3600 * 1000).toISOString();
}

/** feedback 표가 만들어져 있는지. 없으면 화면에서 의견 요청 창을 띄우지 않는다. */
async function feedbackReady() {
  try {
    await sbRequest('feedback?select=id&limit=1');
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
  }

  try {
    const payload = parseBody(req);

    if (payload.action === 'status') {
      return sendJson(res, 200, { ok: true, data: { ready: await feedbackReady() } });
    }

    // 체험 방이나 방 밖에서 보낸 의견은 'demo' / '' 로 남긴다
    const roomId = String(payload.roomId || '').trim().slice(0, 40);
    const message = String(payload.message || '').replace(/\r\n/g, '\n').trim();
    if (message.length < MIN_LENGTH) {
      return sendJson(res, 400, { ok: false, error: '내용을 조금만 더 적어 주세요.' });
    }
    if (message.length > MAX_LENGTH) {
      return sendJson(res, 400, { ok: false, error: `${MAX_LENGTH}자 이내로 적어 주세요.` });
    }
    const source = ['copy', 'footer'].includes(payload.source) ? payload.source : 'other';

    const today = await sbRequest(
      `feedback?room_id=eq.${encodeURIComponent(roomId)}&created_at=gte.${encodeURIComponent(startOfTodayKstIso())}&select=id`
    );
    if (Array.isArray(today) && today.length >= DAILY_LIMIT_PER_ROOM) {
      return sendJson(res, 429, { ok: false, error: '오늘은 이미 충분히 보내 주셨어요. 감사합니다!' });
    }

    await sbRequest('feedback', {
      method: 'POST',
      body: { id: generateEntityId('f'), room_id: roomId, message, source }
    });
    return sendJson(res, 200, { ok: true, data: { saved: true } });
  } catch (err) {
    console.error('API feedback error:', err);
    return sendJson(res, 500, { ok: false, error: '지금은 보낼 수 없습니다. 잠시 뒤 다시 시도해 주세요.' });
  }
};

module.exports._test = { startOfTodayKstIso };
