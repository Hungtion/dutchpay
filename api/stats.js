const { sbRequest } = require('./_supabase');

// 첫 화면에 보여 줄 누적 숫자: "지금까지 정산방 N개, 지출 M건"
// - 실제로 쓴 방만 센다: 참여자 2명 이상 + 지출 1건 이상
// - 운영자 시험 방은 Vercel 환경변수 STATS_EXCLUDE_ROOMS(쉼표로 구분한 방 코드)로 뺀다.
//   방 코드는 방에 들어가는 열쇠라서 공개 저장소의 코드에 적지 않는다.
// - 방이 STATS_MIN_ROOMS(기본 10)개 미만이면 화면에 띄우지 않는다 (숫자가 작으면 오히려 역효과)

const DEFAULT_MIN_ROOMS = 10;
const PAGE_SIZE = 1000; // Supabase가 한 번에 돌려주는 최대 줄 수
const MAX_PAGES = 50;

function sendJson(res, status, body, cacheSeconds = 0) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  // 숫자는 몇 분 늦어도 괜찮으므로, 방문할 때마다 데이터베이스를 세지 않도록 Vercel이 잠시 보관한다
  res.setHeader('Cache-Control', cacheSeconds > 0
    ? `public, s-maxage=${cacheSeconds}, stale-while-revalidate=${cacheSeconds * 6}`
    : 'no-store');
  res.status(status).json(body);
}

/** 표 전체의 room_id 목록을 1000줄씩 나눠 받아 온다 */
async function fetchRoomIds(table) {
  const ids = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = await sbRequest(`${table}?select=room_id&order=id.asc&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`);
    if (!Array.isArray(rows)) break;
    rows.forEach(r => ids.push(r.room_id));
    if (rows.length < PAGE_SIZE) break;
  }
  return ids;
}

function countBy(list) {
  const map = new Map();
  list.forEach(id => map.set(id, (map.get(id) || 0) + 1));
  return map;
}

function excludedRooms() {
  return new Set(String(process.env.STATS_EXCLUDE_ROOMS || '')
    .split(',').map(s => s.trim()).filter(Boolean));
}

function computeStats(participantRoomIds, expenseRoomIds, exclude, minRooms) {
  const people = countBy(participantRoomIds);
  const expenses = countBy(expenseRoomIds);
  let rooms = 0;
  let expenseCount = 0;
  expenses.forEach((count, roomId) => {
    if (exclude.has(roomId)) return;
    if ((people.get(roomId) || 0) < 2) return;
    rooms += 1;
    expenseCount += count;
  });
  return { show: rooms >= minRooms, rooms, expenses: expenseCount };
}

module.exports = async (req, res) => {
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
  try {
    const minRooms = Number.parseInt(process.env.STATS_MIN_ROOMS, 10);
    const [participantRoomIds, expenseRoomIds] = await Promise.all([
      fetchRoomIds('participants'),
      fetchRoomIds('expenses')
    ]);
    const data = computeStats(
      participantRoomIds,
      expenseRoomIds,
      excludedRooms(),
      Number.isInteger(minRooms) && minRooms >= 0 ? minRooms : DEFAULT_MIN_ROOMS
    );
    return sendJson(res, 200, { ok: true, data }, 600);
  } catch (err) {
    console.error('API stats error:', err);
    return sendJson(res, 200, { ok: true, data: { show: false, rooms: 0, expenses: 0 } });
  }
};

module.exports._test = { computeStats };
