const { sbRequest } = require('./_supabase');

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');

  try {
    await sbRequest('rooms?select=id&limit=1', { timeoutMs: 4000 });
    res.status(200).json({ ok: true, db: 'supabase', ts: new Date().toISOString() });
  } catch (err) {
    console.error('Health check failed:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
};
