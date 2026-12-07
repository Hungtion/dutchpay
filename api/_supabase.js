const crypto = require('crypto');

const LEGACY_GAS_API_URL =
  'https://script.google.com/macros/s/AKfycbwzAgWaZeBDhIHaXt5bKcOhb2E1ZuSPO7yXKdQOkt2DY3s_mgLYuJiUqKFxui_nmsZGow/exec';

function getSupabaseConfig() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '';
  if (!url || !key) {
    throw new Error('Supabase 환경변수(SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)가 설정되지 않았습니다.');
  }
  return { url, key };
}

async function sbRequest(path, { method = 'GET', body, prefer, timeoutMs = 6000 } = {}) {
  const { url, key } = getSupabaseConfig();
  const headers = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json'
  };
  if (prefer) headers.Prefer = prefer;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${url}/rest/v1/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
    const text = await res.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch (_) {
        json = null;
      }
    }
    if (!res.ok) {
      const msg = (json && (json.message || json.error || json.hint)) || `Supabase 오류 (${res.status})`;
      throw new Error(msg);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

function generateRoomId() {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

function generateEntityId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function formatParticipant(row) {
  return { id: row.id, name: row.name };
}

function formatExpense(row) {
  return {
    id: row.id,
    title: row.title,
    payments: Array.isArray(row.payments) ? row.payments : [],
    splitTargets: Array.isArray(row.split_targets) ? row.split_targets : []
  };
}

async function fetchRoomFull(roomId) {
  const safeId = encodeURIComponent(roomId);
  const [rooms, participants, expenses] = await Promise.all([
    sbRequest(`rooms?id=eq.${safeId}&select=id,title&limit=1`),
    sbRequest(`participants?room_id=eq.${safeId}&select=id,name,sort_order&order=sort_order.asc,created_at.asc`),
    sbRequest(`expenses?room_id=eq.${safeId}&select=id,title,payments,split_targets&order=created_at.asc`)
  ]);

  if (!Array.isArray(rooms) || rooms.length === 0) {
    return { exists: false };
  }

  return {
    exists: true,
    roomId: rooms[0].id,
    title: rooms[0].title,
    participants: (participants || []).map(formatParticipant),
    expenses: (expenses || []).map(formatExpense),
    syncedAt: new Date().toISOString()
  };
}

async function migrateRoomFromGas(roomId) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(LEGACY_GAS_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'getRoomData', roomId }),
      redirect: 'follow',
      signal: controller.signal
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json || !json.ok || !json.data || !json.data.exists) return null;

    const legacy = json.data;
    const now = new Date().toISOString();

    await sbRequest('rooms', {
      method: 'POST',
      prefer: 'resolution=merge-duplicates',
      body: {
        id: legacy.roomId || roomId,
        title: legacy.title || '모임 정산',
        created_at: now,
        updated_at: now
      }
    });

    const legacyParticipants = Array.isArray(legacy.participants) ? legacy.participants : [];
    if (legacyParticipants.length > 0) {
      await sbRequest('participants', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates',
        body: legacyParticipants.map((p, idx) => ({
          id: String(p.id),
          room_id: legacy.roomId || roomId,
          name: String(p.name || ''),
          sort_order: idx + 1
        }))
      });
    }

    const legacyExpenses = Array.isArray(legacy.expenses) ? legacy.expenses : [];
    if (legacyExpenses.length > 0) {
      await sbRequest('expenses', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates',
        body: legacyExpenses.map(ex => ({
          id: String(ex.id),
          room_id: legacy.roomId || roomId,
          title: String(ex.title || ''),
          payments: Array.isArray(ex.payments) ? ex.payments : [],
          split_targets: Array.isArray(ex.splitTargets) ? ex.splitTargets : []
        }))
      });
    }

    return await fetchRoomFull(legacy.roomId || roomId);
  } catch (err) {
    console.error('GAS migration error:', err.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  LEGACY_GAS_API_URL,
  sbRequest,
  generateRoomId,
  generateEntityId,
  formatParticipant,
  formatExpense,
  fetchRoomFull,
  migrateRoomFromGas
};
