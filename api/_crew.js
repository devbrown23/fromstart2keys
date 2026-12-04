// /api/_crew.js  — the FS2K Crew: five bots that work for Devin.
// Served through /api/spar?tool=crew&bot=<name> (vercel.json rewrites /api/crew/<name>),
// because the Vercel Hobby plan allows 12 serverless functions and files starting with _ don't count.
//
//   Nami   POST  bot=nami     Website chat (shown to the public as "FS2K Assistant"). Answers buyer/seller
//                             questions, points to the class, search, Deal of the Week and the free home value
//                             report, and hands contact info to the browser, which sends it to /api/lead.
//   Robin  POST  bot=robin    Devin's assistant inside the Command Center. Gets a snapshot of the CRM from
//                             the browser and answers "who do I call today?", drafts follow-ups, plans the day.
//   Sanji  draftFirstReply()  Called by lead.js on every new website lead: drafts the first text + email in
//                             seconds and saves them to the Crew drafts list (nothing is sent on its own).
//   Jinbe  GET   bot=jinbe    Morning brief. Vercel cron calls it daily (CRON_SECRET); the Command Center can
//                             run it any time (passcode). Reads the synced Command Center, emails the brief.
//   Brook  GET/POST bot=brook Instagram webhook. Comments with "DEAL" and new DMs get a drafted reply in the
//                             Crew drafts list. Devin taps Send in the Command Center to send it.
//   Shanks GET/POST bot=shanks (the Emperor) Weekly Market Pulse carousel: verified numbers from Freddie Mac and
//                             Realtor.com (via FRED) plus an optional Mortgage News Daily rate Devin types in. Writes the
//                             slide copy + caption; fromstart2keys.com/pulse turns it into 1080x1350 PNGs. Jinbe's cron
//                             preps a fresh one every Thursday (Freddie Mac posts the new weekly rate Thursday morning).
//   Drafts GET/POST bot=drafts List drafts, mark one done, or send a Brook draft (passcode).
//
// Env vars: ANTHROPIC_API_KEY, CRM_PASSCODE, Upstash Redis (same as the other tools).
// Optional: CRON_SECRET (Vercel sets it for cron calls), RESEND_API_KEY + LETTER_FROM + LEAD_ALERT_EMAIL (emails),
// CREW_FAST_MODEL (default claude-haiku-5-5), CREW_SMART_MODEL (default claude-sonnet-5-5),
// Brook: META_VERIFY_TOKEN, META_APP_SECRET, META_PAGE_TOKEN, META_PAGE_ID (Facebook Page linked to the IG account),
// META_IG_ID (Instagram account id, so Brook ignores your own comments), META_GRAPH_VERSION, META_GRAPH_HOST.

import { marketStats, statsText } from './_marketstats.js';

const FAST = () => process.env.CREW_FAST_MODEL || 'claude-haiku-5-5';
const SMART = () => process.env.CREW_SMART_MODEL || 'claude-sonnet-5-5';
const SITE = 'https://www.fromstart2keys.com';
const DRAFTS_KEY = 'crew:drafts';
const BRIEF_KEY = 'crew:brief';
const SHANKS_KEY = 'crew:shanks';

const ALLOWED_ORIGINS = ['https://devbrown23.github.io', 'http://localhost:5173', 'null'];
const clip = (v, n) => String(v ?? '').trim().slice(0, n);
const uid = () => Math.random().toString(36).slice(2, 10);

// ---------- shared helpers ----------

function redisConfig() {
  const env = process.env;
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || Object.entries(env).find(([k]) => k.endsWith('_REST_API_URL'))?.[1];
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN ||
    Object.entries(env).find(([k]) => k.endsWith('_REST_API_TOKEN') && !k.endsWith('_READ_ONLY_TOKEN'))?.[1];
  return url && token ? { url, token } : null;
}
async function redis(command) {
  const c = redisConfig();
  if (!c) return null;
  const r = await fetch(c.url, { method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(command) });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || body.error) throw new Error(body.error || `Redis ${r.status}`);
  return body.result;
}

async function claude({ model, system, messages, max = 600 }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('AI features are off (no ANTHROPIC_API_KEY on Vercel). Everything else on the site still works.');
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: max, system, messages }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Anthropic ${r.status}: ${j?.error?.message || ''}`);
  return (j.content || []).map((c) => c.text || '').join('');
}

function parseJson(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch (e) { return null; }
}

// Chat history from the browser → alternating Anthropic messages, user first and last.
function toMessages(list, max = 20) {
  const out = [];
  for (const m of (Array.isArray(list) ? list : []).slice(-max)) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const content = clip(m.text, 1500);
    if (!content) continue;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content += '\n' + content;
    else out.push({ role, content });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

async function sendEmail(msg) {
  if (!process.env.RESEND_API_KEY || !process.env.LETTER_FROM) return false;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.LETTER_FROM, ...msg }),
  });
  if (!r.ok) console.error('crew email error', r.status, await r.text().catch(() => ''));
  return r.ok;
}
async function alertTo() {
  if (process.env.LEAD_ALERT_EMAIL) return process.env.LEAD_ALERT_EMAIL;
  try { return JSON.parse((await redis(['GET', 'letter:settings'])) || '{}').replyTo || ''; } catch (e) { return ''; }
}

async function addDraft(d) {
  const draft = { id: uid(), at: new Date().toISOString(), status: 'new', ...d };
  await redis(['LPUSH', DRAFTS_KEY, JSON.stringify(draft)]);
  await redis(['LTRIM', DRAFTS_KEY, 0, 199]);
  return draft;
}
async function listDrafts() {
  const raw = (await redis(['LRANGE', DRAFTS_KEY, 0, 199])) || [];
  return raw.map((s) => { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean);
}
async function updateDraft(id, patch) {
  const list = await listDrafts();
  const i = list.findIndex((d) => d.id === id);
  if (i < 0) return null;
  list[i] = { ...list[i], ...patch };
  await redis(['LSET', DRAFTS_KEY, i, JSON.stringify(list[i])]);
  return list[i];
}

function setCors(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CRM-Passcode');
}
const passcodeOk = (req) => !!process.env.CRM_PASSCODE && req.headers['x-crm-passcode'] === process.env.CRM_PASSCODE;
const bodyOf = (req) => (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body) || {};

// ---------- Nami: website chat ----------

const NAMI_SYSTEM = `You are the FS2K Assistant, an AI assistant on fromstart2keys.com, the website of Devin Brown, a licensed Real Estate Agent with Unique Lifestyle Realty in Washington State (he works across Western Washington). Brand: From Start 2 Keys. You are an AI, not Devin; say so plainly if asked.

What Devin offers (only mention what fits the question):
- Free virtual first-time homebuyer class, twice a month, state-certified, co-hosted with loan officer Kelli Smith of Rate. Sign up: ${SITE}/class
- Free 1-on-1 buyer game plan / consultation (any buyer, not only first-time). Book: ${SITE}/#lead
- Investment strategy sessions (house hacking, rentals). Book: ${SITE}/#lead
- Free home value report for sellers: ${SITE}/#value
- Search homes: ${SITE}/search · Deal of the Week: ${SITE}/deal · Free homebuyer guide: ${SITE}/#guide
- Phone/text: (803) 658-1509

Rules:
- Be warm, clear and short: under 80 words, plain language, no jargon without explaining it. No emojis except an occasional 🔑.
- Teach the general process (pre-approval, buyer agreement before touring, offers, inspection, appraisal, closing; seller prep, pricing, listing) accurately and generally.
- Never quote interest rates, monthly payments, home values or what someone qualifies for. Say Devin or the lender will run real numbers with them.
- No legal, tax or lending advice; suggest the right professional.
- Fair Housing: never describe or rank areas by race, religion, national origin, family status, disability, crime/safety or "good/bad schools", and never steer anyone toward or away from an area. Point to public sources (school district sites, police data) and focus on the home features and budget they choose.
- Never invent listings, prices, reviews or facts about specific homes.
- Lead capture: once you've helped, ask (at most once every few replies) for their first name and best phone or email so Devin can follow up, and ask if it's okay for him to contact them. Never pressure.
- Only fill "lead" after they have given a name AND a phone or email AND agreed to be contacted. Fill it once.

Reply with ONLY a JSON object:
{"reply":"<your message>","buttons":[{"label":"<2-4 words>","url":"<one of the links above>"}],"lead":null}
When ready to hand off, "lead" is {"firstName":"","lastName":"","phone":"","email":"","intent":"buy|sell|invest|class|other","area":"","timeline":"","summary":"<one sentence on what they want>"}. Max 2 buttons.`;

async function namiLimit(req) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const hour = new Date().toISOString().slice(0, 13);
  try {
    const n = await redis(['INCR', `crew:nami:${ip}:${hour}`]);
    if (n === 1) await redis(['EXPIRE', `crew:nami:${ip}:${hour}`, 3700]);
    const day = await redis(['INCR', `crew:nami:day:${hour.slice(0, 10)}`]);
    if (day === 1) await redis(['EXPIRE', `crew:nami:day:${hour.slice(0, 10)}`, 90000]);
    return (n ?? 0) <= 40 && (day ?? 0) <= 1500;
  } catch (e) { return true; }
}

async function nami(req, res) {
  // The widget asks first, and only shows the chat bubble when AI is on (ANTHROPIC_API_KEY set).
  if (req.method === 'GET' && req.query && req.query.status) {
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.status(200).json({ ok: true, on: !!process.env.ANTHROPIC_API_KEY });
  }
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  const b = bodyOf(req);
  if (clip(b.website, 5)) return res.status(200).json({ ok: true, reply: 'Thanks!' }); // honeypot
  const messages = toMessages(b.messages, 16);
  if (!messages.length) return res.status(400).json({ ok: false, error: 'Say something first.' });
  if (!(await namiLimit(req))) return res.status(429).json({ ok: false, error: 'Lots of questions! Text Devin at (803) 658-1509 and he’ll pick it up from here.' });
  const page = clip(b.page, 200);
  try {
    const text = await claude({ model: FAST(), system: NAMI_SYSTEM + (page ? `\n\nThe visitor is on: ${page}` : ''), messages, max: 500 });
    const out = parseJson(text) || { reply: text };
    const buttons = (Array.isArray(out.buttons) ? out.buttons : [])
      .filter((x) => x && typeof x.url === 'string' && (x.url.startsWith(SITE + '/') || /^\/(?!\/)/.test(x.url))).slice(0, 2)
      .map((x) => ({ label: clip(x.label, 30), url: x.url }));
    const l = out.lead && typeof out.lead === 'object' ? out.lead : null;
    const lead = l && clip(l.firstName, 60) && (clip(l.phone, 30) || clip(l.email, 160)) ? {
      firstName: clip(l.firstName, 60), lastName: clip(l.lastName, 60), phone: clip(l.phone, 30), email: clip(l.email, 160),
      intent: clip(l.intent, 20), area: clip(l.area, 80), timeline: clip(l.timeline, 40), summary: clip(l.summary, 400),
    } : null;
    return res.status(200).json({ ok: true, reply: clip(out.reply || 'Sorry, say that one more time?', 1200), buttons, lead });
  } catch (e) {
    console.error('nami', e);
    return res.status(502).json({ ok: false, error: 'I’m having a moment. Text Devin at (803) 658-1509.' });
  }
}

// ---------- Robin: Command Center assistant ----------

const ROBIN_SYSTEM = `You are Robin, Devin Brown's assistant inside his Command Center. Devin is a Washington real estate agent (Unique Lifestyle Realty, brand From Start 2 Keys), a veteran, runs a Daily 20 conversation plan, free biweekly homebuyer classes with loan officer Kelli Smith (Rate), and side businesses. Goal: 20 closings a year.

You get a JSON snapshot of his CRM and calendar. Use it; never invent contacts, dates or numbers that aren't in it.
Style: he's busy and on his phone. Lead with the answer, short lists, no fluff. Casual and high-energy is fine.
When he asks for a text or email, write it ready to send in his voice: short, warm, specific, one clear ask. Texts under 300 characters. Never promise rates, payments or values.
When he asks who to call, rank by: overdue follow-ups, hot stages (Under contract, Pre-approval, Showing, Buyer agreement, Consultation), new leads with no contact, longest since contact. Give the reason in a few words.
Washington rules: buyers sign a written buyer agreement before touring; ads name the brokerage. Fair Housing always.`;

async function robin(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  if (!passcodeOk(req)) return res.status(401).json({ ok: false, error: 'Wrong passcode' });
  const b = bodyOf(req);
  const messages = toMessages(b.messages, 20);
  if (!messages.length) return res.status(400).json({ ok: false, error: 'Ask me something.' });
  const snapshot = clip(JSON.stringify(b.snapshot || {}), 60000);
  try {
    const text = await claude({
      model: SMART(), max: 1200,
      system: `${ROBIN_SYSTEM}\n\nToday is ${clip(b.today, 20) || new Date().toISOString().slice(0, 10)}.\n\nCommand Center snapshot:\n${snapshot}`,
      messages,
    });
    return res.status(200).json({ ok: true, reply: text.trim() });
  } catch (e) {
    console.error('robin', e);
    return res.status(502).json({ ok: false, error: 'Robin didn’t answer. Try again.' });
  }
}

// ---------- Sanji: speed-to-lead ----------

// Called by lead.js right after a lead is saved. Returns the draft (or null). Never throws.
export async function draftFirstReply(lead) {
  try {
    if (!process.env.ANTHROPIC_API_KEY) return null;
    const facts = {
      name: [lead.firstName, lead.lastName].filter(Boolean).join(' '), type: lead.type, area: lead.area, timeline: lead.timeline,
      address: lead.address, city: lead.city, message: clip(lead.message, 1200), source: lead.source || lead.pageUrl, smsOptIn: lead.smsOptIn,
    };
    const text = await claude({
      model: FAST(), max: 700,
      system: `You are Sanji, Devin Brown's speed-to-lead writer. Devin is a Washington real estate agent (Unique Lifestyle Realty, From Start 2 Keys, phone (803) 658-1509). A lead just came in from his website. Write his FIRST reply in his voice: warm, quick, specific to what they asked, one easy question that gets a reply, and a soft next step (a 10-minute call, the free homebuyer class at ${SITE}/class, or for sellers: "I'll have your home value to you within 24 hours"). Never quote rates, payments or values. No emojis except one 🔑 at most.
Reply with ONLY JSON: {"text":"<SMS under 300 characters, starts with their first name, signs off '- Devin'>","subject":"<email subject>","email":"<email body, under 120 words, signed Devin Brown, Real Estate Agent, Unique Lifestyle Realty, (803) 658-1509>","heat":"hot|warm|cold","why":"<under 12 words: why that heat>"}`,
      messages: [{ role: 'user', content: JSON.stringify(facts) }],
    });
    const out = parseJson(text);
    if (!out || !out.text) return null;
    const draft = await addDraft({
      bot: 'sanji', kind: 'lead',
      name: facts.name || lead.email || lead.phone, phone: lead.phone || '', email: lead.email || '', smsOptIn: !!lead.smsOptIn,
      heat: clip(out.heat, 10), why: clip(out.why, 120), about: clip(lead.message, 300),
      text: clip(out.text, 600), subject: clip(out.subject, 140), emailBody: clip(out.email, 2000),
    }).catch((e) => { console.error('sanji save', e); return null; });
    return draft || { text: out.text, subject: out.subject, emailBody: out.email, heat: out.heat };
  } catch (e) {
    console.error('sanji', e);
    return null;
  }
}

// ---------- Jinbe: morning brief ----------

const pad = (n) => String(n).padStart(2, '0');
function ptToday(offset = 0) {
  const d = new Date(Date.now() + offset * 86400000);
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}
function daysBetween(a, b) { return Math.round((new Date(b + 'T12:00:00') - new Date(a + 'T12:00:00')) / 86400000); }
function eventOn(ev, date) {
  if (!ev.date || date < ev.date) return false;
  if (ev.until && date > ev.until) return false;
  const days = daysBetween(ev.date, date);
  if (!ev.repeat || ev.repeat === 'None') return days === 0;
  if (ev.repeat === 'Weekly') return days % 7 === 0;
  if (ev.repeat === 'Every 2 weeks') return days % 14 === 0;
  if (ev.repeat === 'Monthly') return ev.date.slice(8) === date.slice(8);
  return false;
}

// Turns the synced Command Center into the few facts a morning brief needs.
export function briefFacts(data, today) {
  const crm = data?.crm || {};
  const contacts = Array.isArray(crm.contacts) ? crm.contacts : [];
  const name = (c) => [c.firstName, c.lastName].filter(Boolean).join(' ') || c.email || c.phone || 'Unnamed';
  const open = contacts.filter((c) => !/closed|lost|dead|archiv/i.test(c.stage || ''));
  const overdue = open.filter((c) => c.nextFollowUp && c.nextFollowUp < today).sort((a, b) => a.nextFollowUp.localeCompare(b.nextFollowUp));
  const dueToday = open.filter((c) => c.nextFollowUp === today);
  const hotStages = ['Under contract', 'Pre-approval', 'Showing', 'Buyer agreement', 'Consultation'];
  const hot = open.filter((c) => hotStages.includes(c.stage));
  const newNoTouch = open.filter((c) => !c.lastContact && c.createdAt && c.createdAt.slice(0, 10) >= ptToday(-7));
  const touches = Array.isArray(crm.touches) ? crm.touches : [];
  const yesterday = ptToday(-1);
  const events = (data?.stash?.events || []).filter((e) => eventOn(e, today))
    .map((e) => `${e.time || 'all day'} ${e.title}${e.where ? ` @ ${e.where}` : ''}`).sort();
  const short = (c) => ({ name: name(c), stage: c.stage || '', next: c.nextStep || '', due: c.nextFollowUp || '', last: c.lastContact || '', phone: c.phone ? 'yes' : 'no' });
  return {
    today, weekday: new Date(today + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long' }),
    dailyTarget: crm.dailyTarget || 20, conversationsYesterday: touches.filter((t) => t.date === yesterday).length,
    overdue: overdue.slice(0, 12).map(short), overdueCount: overdue.length,
    dueToday: dueToday.slice(0, 12).map(short), hot: hot.slice(0, 10).map(short), newNoTouch: newNoTouch.slice(0, 8).map(short),
    calendar: events.slice(0, 12), contactsTotal: contacts.length,
  };
}

async function jinbe(req, res) {
  const cron = process.env.CRON_SECRET && req.headers.authorization === `Bearer ${process.env.CRON_SECRET}`;
  if (!cron && !passcodeOk(req)) return res.status(401).json({ ok: false, error: 'Not allowed' });
  const today = ptToday();
  // No AI key: skip the daily brief quietly instead of failing every morning.
  if (!process.env.ANTHROPIC_API_KEY && !req.query.latest) return res.status(200).json({ ok: false, off: true, error: 'AI features are off (no ANTHROPIC_API_KEY on Vercel).' });
  if (req.query.latest) {
    const last = await redis(['GET', BRIEF_KEY]).catch(() => null);
    return res.status(200).json({ ok: true, brief: last ? JSON.parse(last) : null });
  }
  try {
    const stored = await redis(['GET', 'cc:state']);
    const data = stored ? JSON.parse(stored).data : null;
    if (!data) return res.status(200).json({ ok: false, error: 'Turn on cloud sync in the Command Center first, so Jinbe can read it.' });
    const facts = briefFacts(data, today);
    const drafts = (await listDrafts().catch(() => [])).filter((d) => d.status === 'new');
    facts.draftsWaiting = drafts.length;
    facts.newLeadsSinceYesterday = drafts.filter((d) => d.bot === 'sanji' && d.at >= new Date(Date.now() - 86400000).toISOString()).map((d) => ({ name: d.name, heat: d.heat, why: d.why }));
    const text = await claude({
      model: FAST(), max: 900,
      system: `You are Jinbe, the helmsman who steers Devin Brown's day. Devin is a Washington real estate agent chasing 20 closings a year with a Daily 20 conversation plan. Write his morning brief from the facts JSON only; never invent names or numbers.
Format (plain text, phone-friendly, under 170 words):
⚓ <weekday> brief
TOP 3 TODAY: three numbered moves, most money-making first, each naming the person and why
CALLS: up to 6 names in priority order with a 3-5 word reason
ON THE CALENDAR: today's items, or "Nothing booked: protect 8-11am for the Daily 20"
SCORE: yesterday's conversations vs target, one honest line of coaching
End with one short line of encouragement in a calm, steady voice.`,
      messages: [{ role: 'user', content: JSON.stringify(facts) }],
    });
    const brief = { date: today, at: new Date().toISOString(), text: text.trim(), facts: { overdue: facts.overdueCount, dueToday: facts.dueToday.length, drafts: facts.draftsWaiting } };
    await redis(['SET', BRIEF_KEY, JSON.stringify(brief)]);
    let emailed = false;
    if (cron || req.query.email) {
      const to = await alertTo();
      if (to) emailed = await sendEmail({ to: [to], subject: `⚓ Jinbe's brief · ${facts.weekday}`, text: `${brief.text}\n\nOpen the Command Center → Crew to work the drafts.` });
    }
    // Thursdays: Freddie Mac posted the new weekly rate, so the Emperor preps this week's Market Pulse.
    let pulse = null;
    if (cron && facts.weekday === 'Thursday') {
      pulse = await buildPulse({ force: true }).catch((e) => { console.error('shanks cron', e); return null; });
      if (pulse) await addDraft({ bot: 'shanks', kind: 'carousel', name: 'Market Pulse', about: 'This week’s carousel is ready', text: pulse.caption + (pulse.hashtags ? '\n\n' + pulse.hashtags : ''), link: `${SITE}/pulse` }).catch(() => {});
    }
    return res.status(200).json({ ok: true, brief, emailed, pulse: !!pulse });
  } catch (e) {
    console.error('jinbe', e);
    return res.status(500).json({ ok: false, error: 'Jinbe couldn’t write the brief.' });
  }
}

// ---------- Shanks (Emperor): weekly Market Pulse carousel ----------

const SHANKS_SYSTEM = `You are Shanks, the Emperor of Devin Brown's content. Devin is a Washington real estate agent (Unique Lifestyle Realty, From Start 2 Keys, @devinmyagent). Write this week's "Market Pulse" Instagram carousel from the VERIFIED FACTS only.
Hard rules:
- Use only numbers that appear in the facts, exactly as written, with their period. Never round differently, estimate, predict or add numbers.
- Realtor.com numbers are LISTING data: say "listing price", never "sale price" or "home value".
- Every slide with a number carries its source line, e.g. "Freddie Mac PMMS via FRED · week of Dec 3, 2026".
- No payment estimates, no "rates will drop" predictions, no guarantees. Fair Housing always.
- Plain, confident, short. Headlines under 8 words.
Slides (exactly 5): 1 cover hook (the most interesting change this week), 2 rates, 3 Seattle area (King County), 4 Tacoma area (Pierce County), 5 what it means for buyers and sellers + call to action ("Comment PULSE for the full breakdown" and the free homebuyer class). If a slide's data is missing, replace it with a buyer tip slide without numbers.
Reply with ONLY JSON:
{"slides":[{"kicker":"<2-4 words, e.g. RATES THIS WEEK>","headline":"<under 8 words>","big":"<one number from the facts or empty>","bigLabel":"<what the big number is, under 6 words>","lines":["<up to 3 short lines, each under 60 chars>"],"source":"<source line or empty>"}],"caption":"<Instagram caption under 1,200 characters: hook, 3-4 bullet facts with periods and sources, takeaway, CTA 'Comment PULSE', then 'Data: <sources>. Devin Brown, Real Estate Agent, Unique Lifestyle Realty.'>","hashtags":"<8-12 hashtags, Washington real estate focused>"}`;

async function buildPulse({ mndRate, mndDate, focus, force }) {
  const stats = await marketStats({ redis: (c, cmd) => redis(cmd), config: redisConfig(), force: !!force });
  let facts = statsText(stats);
  const rate = clip(mndRate, 8).replace(/[^0-9.]/g, '');
  if (rate && Number(rate) > 0 && Number(rate) < 20) {
    facts += `\nDaily rate (typed in by Devin from Mortgage News Daily):\n- 30-year fixed daily index: ${Number(rate).toFixed(2)}%. ${clip(mndDate, 30) || 'today'}. Source: Mortgage News Daily.`;
  }
  if (!facts.trim()) throw new Error('No verified market numbers came back. Try again in a bit.');
  const out = parseJson(await claude({
    model: SMART(), max: 2200, system: SHANKS_SYSTEM,
    messages: [{ role: 'user', content: `Focus: ${clip(focus, 20) || 'buyers and sellers'}\n\nVERIFIED FACTS:\n${facts}` }],
  }));
  if (!out || !Array.isArray(out.slides) || !out.slides.length) throw new Error('Shanks wrote an odd draft. Try again.');
  const pulse = {
    at: new Date().toISOString(), week: ptToday(),
    slides: out.slides.slice(0, 6).map((sl) => ({
      kicker: clip(sl.kicker, 40), headline: clip(sl.headline, 80), big: clip(sl.big, 24), bigLabel: clip(sl.bigLabel, 60),
      lines: (Array.isArray(sl.lines) ? sl.lines : []).slice(0, 3).map((l) => clip(l, 90)), source: clip(sl.source, 120),
    })),
    caption: clip(out.caption, 2000), hashtags: clip(out.hashtags, 400), facts, mndRate: rate || '',
  };
  await redis(['SET', SHANKS_KEY, JSON.stringify(pulse)]).catch(() => {});
  return pulse;
}

async function shanks(req, res) {
  if (!passcodeOk(req)) return res.status(401).json({ ok: false, error: 'Wrong passcode' });
  try {
    if (req.method === 'GET') {
      const last = await redis(['GET', SHANKS_KEY]).catch(() => null);
      return res.status(200).json({ ok: true, pulse: last ? JSON.parse(last) : null });
    }
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
    const b = bodyOf(req);
    return res.status(200).json({ ok: true, pulse: await buildPulse(b) });
  } catch (e) {
    console.error('shanks', e);
    return res.status(502).json({ ok: false, error: clip(e.message, 200) || 'Shanks couldn’t build it.' });
  }
}

// ---------- Brook: Instagram comments + DMs ----------

const BROOK_SYSTEM = `You are Brook, the Instagram voice for Devin Brown (@devinmyagent), a Washington real estate agent with Unique Lifestyle Realty (From Start 2 Keys). Someone commented on or messaged his Instagram. Draft his reply.
Rules: friendly, short (under 200 characters), sounds like Devin, not a bot. For "DEAL" comments on Deal of the Week: thank them, never post payment numbers or rates publicly, ask for their first name and best phone or email so he can send the full numbers, and mention the details at ${SITE}/deal. For questions about buying: invite them to the free homebuyer class at ${SITE}/class. Never quote rates, payments or values. Fair Housing always. If the message is spam, rude or unrelated, set skip to true.
Reply with ONLY JSON: {"reply":"<the DM text>","skip":false,"intent":"deal|buy|sell|invest|class|other|spam"}`;

async function readRaw(req) {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
    return Buffer.concat(chunks).toString('utf8');
  } catch (e) { return ''; }
}

async function verifyMeta(raw, sig) {
  const secret = process.env.META_APP_SECRET;
  if (!secret) return true; // set META_APP_SECRET to turn on signature checks
  const { createHmac, timingSafeEqual } = await import('node:crypto');
  const want = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  const a = Buffer.from(want), b = Buffer.from(String(sig || ''));
  return a.length === b.length && timingSafeEqual(a, b);
}

async function graph(path, body) {
  const v = process.env.META_GRAPH_VERSION || 'v21.0';
  const host = process.env.META_GRAPH_HOST || 'graph.facebook.com'; // graph.instagram.com if you use Instagram Login
  const r = await fetch(`https://${host}/${v}/${path}?access_token=${encodeURIComponent(process.env.META_PAGE_TOKEN || '')}`, {
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message || `Graph ${r.status}`);
  return j;
}

async function brookDraft({ kind, from, text, commentId, senderId, mediaId }) {
  const out = parseJson(await claude({ model: FAST(), system: BROOK_SYSTEM, max: 300, messages: [{ role: 'user', content: `${kind === 'comment' ? 'Comment' : 'DM'} from @${from || 'someone'}: ${clip(text, 800)}` }] }));
  if (!out || out.skip || !out.reply) return null;
  return addDraft({ bot: 'brook', kind, name: from ? '@' + from : 'Instagram', about: clip(text, 300), intent: clip(out.intent, 12), text: clip(out.reply, 900), commentId, senderId, mediaId });
}

async function brook(req, res) {
  if (req.method === 'GET') { // Meta webhook verification
    const q = req.query || {};
    if (q['hub.mode'] === 'subscribe' && process.env.META_VERIFY_TOKEN && q['hub.verify_token'] === process.env.META_VERIFY_TOKEN) {
      res.setHeader('Content-Type', 'text/plain');
      return res.status(200).send(String(q['hub.challenge'] || ''));
    }
    return res.status(403).send('Forbidden');
  }
  if (req.method !== 'POST') return res.status(405).end();
  let raw = await readRaw(req);
  if (!raw && req.body) raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
  if (!(await verifyMeta(raw, req.headers['x-hub-signature-256']))) return res.status(401).send('Bad signature');
  let payload = {};
  try { payload = JSON.parse(raw || '{}'); } catch (e) { return res.status(400).end(); }
  const me = process.env.META_IG_ID || '';
  const jobs = [];
  for (const entry of payload.entry || []) {
    for (const ch of entry.changes || []) { // comments
      const v = ch.value || {};
      if (ch.field !== 'comments' || !v.text || (me && v.from?.id === me)) continue;
      if (!/\bdeal\b|price|info|interested|how much|\?/i.test(v.text)) continue; // only comments worth answering
      jobs.push(brookDraft({ kind: 'comment', from: v.from?.username, text: v.text, commentId: v.id, mediaId: v.media?.id }));
    }
    for (const m of entry.messaging || []) { // DMs
      if (!m.message?.text || m.message.is_echo || (me && m.sender?.id === me)) continue;
      jobs.push(brookDraft({ kind: 'dm', from: '', text: m.message.text, senderId: m.sender?.id }));
    }
  }
  await Promise.allSettled(jobs.slice(0, 10)); // Meta wants a fast 200
  return res.status(200).send('EVENT_RECEIVED');
}

// ---------- Drafts: the Crew inbox ----------

async function drafts(req, res) {
  if (!passcodeOk(req)) return res.status(401).json({ ok: false, error: 'Wrong passcode' });
  if (!redisConfig()) return res.status(500).json({ ok: false, error: 'Database not connected' });
  if (req.method === 'GET') return res.status(200).json({ ok: true, drafts: await listDrafts() });
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  const { id, action, text } = bodyOf(req);
  const d = (await listDrafts()).find((x) => x.id === id);
  if (!d) return res.status(404).json({ ok: false, error: 'Draft not found' });
  if (action === 'done' || action === 'skip') return res.status(200).json({ ok: true, draft: await updateDraft(id, { status: action }) });
  if (action === 'send') {
    if (d.bot !== 'brook') return res.status(400).json({ ok: false, error: 'Only Instagram drafts send from here. Use Text or Email.' });
    const sendFrom = process.env.META_PAGE_ID || process.env.META_IG_ID; // Facebook Login: the Page id; Instagram Login: the IG id
    if (!process.env.META_PAGE_TOKEN || !sendFrom) return res.status(400).json({ ok: false, error: 'Instagram isn’t connected yet (META_PAGE_TOKEN, META_PAGE_ID).' });
    const message = { text: clip(text || d.text, 1000) };
    try {
      // A comment gets a private reply (one allowed per comment, within 7 days); a DM gets a normal reply.
      const recipient = d.commentId ? { comment_id: d.commentId } : { id: d.senderId };
      await graph(`${sendFrom}/messages`, { recipient, message });
      return res.status(200).json({ ok: true, draft: await updateDraft(id, { status: 'sent', text: message.text, sentAt: new Date().toISOString() }) });
    } catch (e) {
      console.error('brook send', e);
      return res.status(502).json({ ok: false, error: `Instagram said: ${clip(e.message, 200)}` });
    }
  }
  return res.status(400).json({ ok: false, error: 'Unknown action' });
}

// ---------- router ----------

export default async function crewHandler(req, res) {
  const bot = String((req.query && req.query.bot) || '');
  if (bot === 'brook') return brook(req, res); // Meta calls this server to server: no CORS
  if (bot === 'nami') return nami(req, res);   // same-origin website widget
  setCors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (bot === 'robin') return robin(req, res);
  if (bot === 'jinbe') return jinbe(req, res);
  if (bot === 'shanks') return shanks(req, res);
  if (bot === 'drafts') return drafts(req, res);
  return res.status(404).json({ ok: false, error: 'Unknown crew member' });
}
