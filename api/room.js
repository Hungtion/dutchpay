const {
  sbRequest,
  generateRoomId,
  generateEntityId,
  formatParticipant,
  formatExpense,
  fetchRoomFull,
  migrateRoomFromGas
} = require('./_supabase');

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

async function fetchParticipants(roomId) {
  const rows = await sbRequest(
    `participants?room_id=eq.${encodeURIComponent(roomId)}&select=id,name,sort_order&order=sort_order.asc,created_at.asc`
  );
  return (rows || []).map(formatParticipant);
}

async function fetchExpenses(roomId) {
  const rows = await sbRequest(
    `expenses?room_id=eq.${encodeURIComponent(roomId)}&select=id,title,payments,split_targets&order=created_at.asc`
  );
  return (rows || []).map(formatExpense);
}

async function getNextSortOrder(roomId) {
  const rows = await sbRequest(
    `participants?room_id=eq.${encodeURIComponent(roomId)}&select=sort_order&order=sort_order.desc&limit=1`
  );
  if (Array.isArray(rows) && rows.length > 0 && Number.isInteger(rows[0].sort_order)) {
    return rows[0].sort_order + 1;
  }
  return 1;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
  }

  try {
    const payload = parseBody(req);
    const action = String(payload.action || '').trim();
    if (!action) {
      return sendJson(res, 400, { ok: false, error: 'action이 필요합니다.' });
    }

    if (action === 'createRoom') {
      const title = String(payload.title || '').trim() || '새 모임 정산';
      let roomId = '';
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = generateRoomId();
        const existing = await sbRequest(`rooms?id=eq.${encodeURIComponent(candidate)}&select=id&limit=1`);
        if (!Array.isArray(existing) || existing.length === 0) {
          roomId = candidate;
          break;
        }
      }
      if (!roomId) {
        return sendJson(res, 500, { ok: false, error: '방 코드 생성에 실패했습니다.' });
      }

      const now = new Date().toISOString();
      await sbRequest('rooms', {
        method: 'POST',
        prefer: 'return=representation',
        body: { id: roomId, title, created_at: now, updated_at: now }
      });

      return sendJson(res, 200, { ok: true, data: { roomId, title } });
    }

    const roomId = String(payload.roomId || '').trim();
    if (!roomId) {
      return sendJson(res, 400, { ok: false, error: 'roomId가 필요합니다.' });
    }

    if (action === 'getRoomData') {
      let data = await fetchRoomFull(roomId);
      if (!data.exists) {
        const migrated = await migrateRoomFromGas(roomId);
        if (migrated && migrated.exists) {
          data = migrated;
        }
      }
      return sendJson(res, 200, { ok: true, data });
    }

    if (action === 'addParticipant') {
      const name = String(payload.name || '').trim();
      if (!name) return sendJson(res, 400, { ok: false, error: '참여자 이름이 필요합니다.' });

      const nextOrder = await getNextSortOrder(roomId);
      const id = generateEntityId('p');
      const inserted = await sbRequest('participants', {
        method: 'POST',
        prefer: 'return=representation',
        body: { id, room_id: roomId, name, sort_order: nextOrder }
      });
      const participants = await fetchParticipants(roomId);
      const participant = Array.isArray(inserted) && inserted[0] ? formatParticipant(inserted[0]) : { id, name };
      return sendJson(res, 200, { ok: true, data: { participant, participants } });
    }

    if (action === 'addParticipants') {
      const names = Array.isArray(payload.names)
        ? payload.names.map(s => String(s || '').trim()).filter(Boolean)
        : [];
      if (names.length === 0) {
        return sendJson(res, 400, { ok: false, error: '추가할 참여자 이름이 필요합니다.' });
      }

      const startOrder = await getNextSortOrder(roomId);
      const rowsToInsert = names.map((name, idx) => ({
        id: generateEntityId('p'),
        room_id: roomId,
        name,
        sort_order: startOrder + idx
      }));

      const inserted = await sbRequest('participants', {
        method: 'POST',
        prefer: 'return=representation',
        body: rowsToInsert
      });
      const added = (Array.isArray(inserted) && inserted.length > 0 ? inserted : rowsToInsert).map(formatParticipant);
      const participants = await fetchParticipants(roomId);
      return sendJson(res, 200, { ok: true, data: { added, participants } });
    }

    if (action === 'deleteParticipant') {
      const participantId = String(payload.participantId || '').trim();
      if (!participantId) return sendJson(res, 400, { ok: false, error: 'participantId가 필요합니다.' });

      await sbRequest(`participants?id=eq.${encodeURIComponent(participantId)}&room_id=eq.${encodeURIComponent(roomId)}`, {
        method: 'DELETE'
      });

      const currentExpenses = await fetchExpenses(roomId);
      const updates = currentExpenses
        .filter(ex =>
          ex.payments.some(p => p.participantId === participantId)
          || ex.splitTargets.includes(participantId)
        )
        .map(ex => {
          const nextPayments = ex.payments.filter(p => p.participantId !== participantId);
          const nextTargets = ex.splitTargets.filter(id => id !== participantId);
          return sbRequest(`expenses?id=eq.${encodeURIComponent(ex.id)}&room_id=eq.${encodeURIComponent(roomId)}`, {
            method: 'PATCH',
            body: { payments: nextPayments, split_targets: nextTargets }
          });
        });

      if (updates.length > 0) {
        await Promise.all(updates);
      }

      return sendJson(res, 200, { ok: true, data: { deletedId: participantId } });
    }

    if (action === 'saveExpense') {
      const exp = payload.expense || {};
      const title = String(exp.title || '').trim();
      if (!title) return sendJson(res, 400, { ok: false, error: '지출 항목명이 필요합니다.' });

      const payments = Array.isArray(exp.payments)
        ? exp.payments.map(p => ({
            participantId: String(p.participantId || '').trim(),
            amount: Number(p.amount)
          }))
        : [];
      const invalidPayment = payments.some(
        p => !p.participantId || !Number.isInteger(p.amount) || p.amount <= 0
      );
      if (payments.length === 0 || invalidPayment) {
        return sendJson(res, 400, { ok: false, error: '올바른 결제자 및 금액(양의 정수)이 필요합니다.' });
      }

      const splitTargets = Array.isArray(exp.splitTargets)
        ? [...new Set(exp.splitTargets.map(id => String(id || '').trim()).filter(Boolean))]
        : [];

      const expId = exp.id ? String(exp.id).trim() : null;
      let savedRow = null;

      if (expId) {
        const patched = await sbRequest(
          `expenses?id=eq.${encodeURIComponent(expId)}&room_id=eq.${encodeURIComponent(roomId)}`,
          {
            method: 'PATCH',
            prefer: 'return=representation',
            body: { title, payments, split_targets: splitTargets }
          }
        );
        savedRow = Array.isArray(patched) && patched[0]
          ? formatExpense(patched[0])
          : { id: expId, title, payments, splitTargets };
      } else {
        const newId = generateEntityId('e');
        const inserted = await sbRequest('expenses', {
          method: 'POST',
          prefer: 'return=representation',
          body: {
            id: newId,
            room_id: roomId,
            title,
            payments,
            split_targets: splitTargets
          }
        });
        savedRow = Array.isArray(inserted) && inserted[0]
          ? formatExpense(inserted[0])
          : { id: newId, title, payments, splitTargets };
      }

      const expenses = await fetchExpenses(roomId);
      return sendJson(res, 200, { ok: true, data: { expense: savedRow, expenses } });
    }

    if (action === 'deleteExpense') {
      const expenseId = String(payload.expenseId || '').trim();
      if (!expenseId) return sendJson(res, 400, { ok: false, error: 'expenseId가 필요합니다.' });

      await sbRequest(`expenses?id=eq.${encodeURIComponent(expenseId)}&room_id=eq.${encodeURIComponent(roomId)}`, {
        method: 'DELETE'
      });
      return sendJson(res, 200, { ok: true, data: { deletedId: expenseId } });
    }

    if (action === 'replaceRoomData') {
      const nextPayload = payload.payload || {};
      const nextParticipants = Array.isArray(nextPayload.participants) ? nextPayload.participants : [];
      const nextExpenses = Array.isArray(nextPayload.expenses) ? nextPayload.expenses : [];

      await sbRequest(`expenses?room_id=eq.${encodeURIComponent(roomId)}`, { method: 'DELETE' });
      await sbRequest(`participants?room_id=eq.${encodeURIComponent(roomId)}`, { method: 'DELETE' });

      if (nextParticipants.length > 0) {
        await sbRequest('participants', {
          method: 'POST',
          body: nextParticipants.map((p, idx) => ({
            id: String(p.id || generateEntityId('p')),
            room_id: roomId,
            name: String(p.name || ''),
            sort_order: idx + 1
          }))
        });
      }

      if (nextExpenses.length > 0) {
        await sbRequest('expenses', {
          method: 'POST',
          body: nextExpenses.map(ex => ({
            id: String(ex.id || generateEntityId('e')),
            room_id: roomId,
            title: String(ex.title || ''),
            payments: Array.isArray(ex.payments) ? ex.payments : [],
            split_targets: Array.isArray(ex.splitTargets) ? ex.splitTargets : []
          }))
        });
      }

      return sendJson(res, 200, {
        ok: true,
        data: {
          participants: await fetchParticipants(roomId),
          expenses: await fetchExpenses(roomId)
        }
      });
    }

    return sendJson(res, 400, { ok: false, error: `지원하지 않는 action입니다: ${action}` });
  } catch (err) {
    console.error('API room error:', err);
    return sendJson(res, 500, { ok: false, error: err.message || '서버 오류가 발생했습니다.' });
  }
};
