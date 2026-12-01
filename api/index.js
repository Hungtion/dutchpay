const fs = require('fs');
const path = require('path');

const GAS_API_URL = 'https://script.google.com/macros/s/AKfycbwzAgWaZeBDhIHaXt5bKcOhb2E1ZuSPO7yXKdQOkt2DY3s_mgLYuJiUqKFxui_nmsZGow/exec';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

module.exports = async (req, res) => {
  const htmlPath = path.join(process.cwd(), 'app.html');
  let html = fs.readFileSync(htmlPath, 'utf8');

  const roomId = (req.query.room || '').trim();

  if (roomId) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);

      const response = await fetch(GAS_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'getRoomData', roomId }),
        redirect: 'follow',
        signal: controller.signal
      });
      clearTimeout(timer);

      if (response.ok) {
        const json = await response.json();
        if (json.ok && json.data && json.data.exists && json.data.title) {
          const safeTitle = escapeHtml(json.data.title);
          const pageTitle = `${safeTitle} - 오늘부터 정산왕`;
          const ogDesc = `[${safeTitle}] 모임 정산방입니다. 지출을 입력하고 1원 오차 없이 최소 송금으로 정산하세요.`;

          html = html
            .replace(/<title>.*?<\/title>/, `<title>${pageTitle}</title>`)
            .replace(
              /<meta property="og:title" content=".*?" \/>/,
              `<meta property="og:title" content="${pageTitle}" />`
            )
            .replace(
              /<meta property="og:description" content=".*?" \/>/,
              `<meta property="og:description" content="${ogDesc}" />`
            );
        }
      }
    } catch (err) {
      // GAS 조회 실패나 시간 초과 시 기본 타이틀로 안전하게 폴백
      console.error('OG metadata fetch error:', err.message);
    }
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 's-maxage=30, stale-while-revalidate=120');
  res.status(200).send(html);
};
