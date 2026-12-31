// /api/_leads.js  (served at /api/leads: vercel.json rewrites it to /api/spar?tool=leads.
// The leading _ keeps it from counting as its own function; Vercel Hobby allows 12.)
//
// Hands website leads straight to the Command Center, so they don't have to pass through Follow Up Boss.
//   GET /api/leads?since=<ISO time>  + X-CRM-Passcode -> { ok, leads: [...] }  oldest first
// Every website form is saved in leads:log by lead.js, and Keys Letter sign-ups by letter.js (last 1,000 are kept).
// Env vars: CRM_PASSCODE, Upstash Redis vars.

const ALLOWED_ORIGINS = ['https://devbrown23.github.io', 'http://localhost:5173', 'null']; // Command Center

function redisConfig() {
  const env = process.env;
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || Object.entries(env).find(([k]) => k.endsWith('_REST_API_URL'))?.[1];
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN ||
    Object.entries(env).find(([k]) => k.endsWith('_REST_API_TOKEN') && !k.endsWith('_READ_ONLY_TOKEN'))?.[1];
  return url && token ? { url, token } : null;
}

export default async function leads(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CRM-Passcode');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });

  const passcode = process.env.CRM_PASSCODE;
  const c = redisConfig();
  if (!passcode || !c) return res.status(500).json({ ok: false, error: passcode ? 'Database not connected' : 'Server not configured' });
  if (req.headers['x-crm-passcode'] !== passcode) return res.status(401).json({ ok: false, error: 'Wrong passcode' });
  res.setHeader('Cache-Control', 'no-store');

  const since = String(req.query.since || '');
  try {
    const r = await fetch(c.url, {
      method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['LRANGE', 'leads:log', 0, 999]),
    });
    const body = await r.json();
    if (!r.ok || body.error) throw new Error(body.error || `Redis ${r.status}`);
    const out = [];
    for (const raw of body.result || []) {
      let l; try { l = JSON.parse(raw); } catch (e) { continue; }
      if (!l.at || l.at <= since) continue;
      out.push({ at: l.at, firstName: l.firstName || '', lastName: l.lastName || '', email: l.email || '', phone: l.phone || '',
        message: l.message || '', tags: l.tags || [], timeline: l.timeline || '', address: l.address || '', smsOptIn: !!l.smsOptIn });
    }
    return res.status(200).json({ ok: true, leads: out.sort((a, b) => a.at.localeCompare(b.at)) });
  } catch (err) {
    console.error('leads', err);
    return res.status(500).json({ ok: false, error: 'Database error' });
  }
}
