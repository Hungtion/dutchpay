const fs = require('fs');
const path = require('path');
const { LEGACY_GAS_API_URL, sbRequest } = require('./_supabase');

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function fetchRoomTitleFromSupabase(roomId) {
  try {
    const rows = await sbRequest(
      `rooms?id=eq.${encodeURIComponent(roomId)}&select=title&limit=1`,
      { timeoutMs: 2000 }
    );
    if (Array.isArray(rows) && rows[0] && rows[0].title) {
      return rows[0].title;
    }
  } catch (err) {
    console.error('Supabase OG metadata error:', err.message);
  }
  return null;
}

async function fetchRoomTitleFromGasFallback(roomId) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch(LEGACY_GAS_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'getRoomData', roomId }),
      redirect: 'follow',
      signal: controller.signal
    });
    if (response.ok) {
      const json = await response.json();
      if (json.ok && json.data && json.data.exists && json.data.title) {
        return json.data.title;
      }
    }
  } catch (err) {
    console.error('Legacy GAS OG metadata error:', err.message);
  } finally {
    clearTimeout(timer);
  }
  return null;
}

module.exports = async (req, res) => {
  const htmlPath = path.join(process.cwd(), 'app.html');
  let html = fs.readFileSync(htmlPath, 'utf8');

  const roomId = (req.query.room || '').trim();

  if (roomId) {
    let title = await fetchRoomTitleFromSupabase(roomId);
    if (!title) {
      title = await fetchRoomTitleFromGasFallback(roomId);
    }

    if (title) {
      const safeTitle = escapeHtml(title);
      const pageTitle = `${safeTitle} - NANU`;
      const ogDesc = `[${safeTitle}] 모임 정산방입니다. 지출을 입력하고 1원 오차 없이 최소 송금으로 정산하세요.`;

      html = html
        .replace(/<title>[\s\S]*?<\/title>/i, `<title>${pageTitle}</title>`)
        .replace(
          /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
          `<meta property="og:title" content="${pageTitle}" />`
        )
        .replace(
          /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
          `<meta property="og:description" content="${ogDesc}" />`
        );
    }
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 's-maxage=30, stale-while-revalidate=120');
  res.status(200).send(html);
};
