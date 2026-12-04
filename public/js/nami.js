// Nami: the website chat. Shown to visitors as "FS2K Assistant" (Nami is her name inside the Command Center).
// Talks to /api/crew/nami. When a visitor shares their name + phone or email and says it's okay to be contacted,
// the lead goes to /api/lead like every other website form (Follow Up Boss, backup copy, Sanji's draft, alert email).
// Add to a page with: <script src="/js/nami.js" defer></script>
(function () {
  if (window.__fs2kNami) return;
  window.__fs2kNami = true;

  // Only show the chat when AI is turned on for the site; with no AI key there's no bubble at all.
  fetch('/api/crew/nami?status=1').then((r) => r.json()).then((d) => { if (d && d.on) start(); }).catch(() => {});

  function start() {

  const API = '/api/crew/nami';
  const KEY = 'fs2k-nami-chat';
  const GREETING = "Hey! I'm the FS2K Assistant, an AI helper for Devin Brown. Ask me anything about buying, selling or investing in Washington, or the free homebuyer class. 🔑";
  const STARTERS = ['How do I start buying?', 'What’s my home worth?', 'Tell me about the free class', 'Is house hacking for me?'];

  const store = {
    get() { try { return JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch (e) { return null; } },
    set(v) { try { sessionStorage.setItem(KEY, JSON.stringify(v)); } catch (e) { /* private mode: chat still works */ } },
  };
  const chat = store.get() || { messages: [], leadSent: false };
  let busy = false;

  const css = `
  .nami-btn{position:fixed;right:18px;bottom:calc(18px + env(safe-area-inset-bottom));z-index:60;display:flex;align-items:center;gap:8px;padding:12px 16px;border-radius:999px;border:1px solid #c9a45c;background:#0b0b0b;color:#f6f1e7;font:600 14px/1 Figtree,-apple-system,Helvetica,Arial,sans-serif;letter-spacing:.02em;box-shadow:0 10px 30px rgba(0,0,0,.45);cursor:pointer}
  .nami-btn b{color:#c9a45c;font-weight:700}
  .nami-btn:hover{background:#151515}
  .nami-panel{position:fixed;right:18px;bottom:calc(18px + env(safe-area-inset-bottom));z-index:61;width:min(380px,calc(100vw - 24px));height:min(560px,calc(100vh - 110px));display:none;flex-direction:column;background:#0b0b0b;border:1px solid rgba(201,164,92,.45);border-radius:18px;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.6);font:400 15px/1.5 Figtree,-apple-system,Helvetica,Arial,sans-serif;color:#eee}
  .nami-open .nami-panel{display:flex}.nami-open .nami-btn{display:none}
  .nami-head{display:flex;align-items:center;justify-content:space-between;padding:14px 16px;border-bottom:1px solid rgba(201,164,92,.25)}
  .nami-title{font:400 20px/1.1 'Bodoni Moda',Didot,Georgia,serif;color:#f6f1e7}.nami-title i{color:#c9a45c}
  .nami-sub{font-size:11px;color:#8a8a8a;margin-top:2px}
  .nami-x{background:none;border:0;color:#aaa;font-size:22px;cursor:pointer;padding:4px 8px}
  .nami-log{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:10px}
  .nami-msg{max-width:86%;padding:10px 12px;border-radius:14px;white-space:pre-wrap;word-wrap:break-word}
  .nami-bot{align-self:flex-start;background:#171717;border:1px solid #262626}
  .nami-me{align-self:flex-end;background:#c9a45c;color:#0b0b0b}
  .nami-links{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
  .nami-links a{font-size:13px;font-weight:600;color:#c9a45c;border:1px solid rgba(201,164,92,.5);border-radius:999px;padding:5px 10px;text-decoration:none}
  .nami-chips{display:flex;flex-wrap:wrap;gap:6px;padding:0 14px 10px}
  .nami-chips button{font:600 12px/1 Figtree,sans-serif;background:#141414;color:#ddd;border:1px solid #2a2a2a;border-radius:999px;padding:8px 10px;cursor:pointer}
  .nami-form{display:flex;gap:8px;padding:10px;border-top:1px solid rgba(201,164,92,.25)}
  .nami-form input{flex:1;min-width:0;background:#141414;border:1px solid #2a2a2a;border-radius:12px;color:#fff;padding:11px 12px;font:16px Figtree,sans-serif}
  .nami-form input:focus{outline:none;border-color:#c9a45c}
  .nami-form button{background:#c9a45c;color:#0b0b0b;border:0;border-radius:12px;padding:0 14px;font-weight:700;cursor:pointer}
  .nami-form button:disabled{opacity:.5}
  .nami-note{font-size:10.5px;color:#777;text-align:center;padding:0 12px 10px}
  .nami-typing{opacity:.6;font-style:italic}`;

  const root = document.createElement('div');
  root.className = 'nami-root';
  root.innerHTML = `<style>${css}</style>
    <button class="nami-btn" type="button" aria-label="Open chat">🔑 <span>Questions? <b>Ask FS2K</b></span></button>
    <section class="nami-panel" role="dialog" aria-label="FS2K Assistant chat">
      <div class="nami-head"><div><div class="nami-title">From Start <i>2</i> Keys</div><div class="nami-sub">FS2K Assistant · AI helper for Devin Brown</div></div><button class="nami-x" type="button" aria-label="Close chat">×</button></div>
      <div class="nami-log" aria-live="polite"></div>
      <div class="nami-chips"></div>
      <form class="nami-form"><input name="q" autocomplete="off" placeholder="Type your question…" maxlength="800"><input name="website" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px" aria-hidden="true"><button type="submit">Send</button></form>
      <div class="nami-note">AI answers can be wrong. For real numbers, talk to Devin: (803) 658-1509.</div>
    </section>`;
  document.body.appendChild(root);

  const $ = (s) => root.querySelector(s);
  const log = $('.nami-log'), form = $('.nami-form'), input = form.q, chips = $('.nami-chips'), sendBtn = form.querySelector('button');

  function bubble(m) {
    const el = document.createElement('div');
    el.className = 'nami-msg ' + (m.role === 'user' ? 'nami-me' : 'nami-bot');
    el.textContent = m.text;
    if (m.buttons && m.buttons.length) {
      const links = document.createElement('div');
      links.className = 'nami-links';
      for (const b of m.buttons) {
        const a = document.createElement('a');
        a.href = b.url; a.textContent = b.label;
        links.appendChild(a);
      }
      el.appendChild(links);
    }
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    return el;
  }

  function draw() {
    log.innerHTML = '';
    bubble({ role: 'assistant', text: GREETING });
    chat.messages.forEach(bubble);
    chips.innerHTML = '';
    if (!chat.messages.length) {
      for (const s of STARTERS) {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = s;
        b.onclick = () => ask(s);
        chips.appendChild(b);
      }
    }
  }

  async function sendLead(lead) {
    if (chat.leadSent) return;
    chat.leadSent = true; store.set(chat);
    const transcript = chat.messages.slice(-10).map((m) => `${m.role === 'user' ? 'Visitor' : 'Assistant'}: ${m.text}`).join('\n');
    const utm = {};
    try { const q = new URLSearchParams(location.search); ['source', 'medium', 'campaign'].forEach((k) => q.get('utm_' + k) && (utm[k] = q.get('utm_' + k))); } catch (e) {}
    try {
      await fetch('/api/lead', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'CHAT', leadSource: 'Website Chat', firstName: lead.firstName, lastName: lead.lastName, phone: lead.phone, email: lead.email,
          area: lead.area, timeline: lead.timeline, pageUrl: location.href, utm,
          message: `Website chat (${lead.intent || 'general'}): ${lead.summary || ''}\n\n${transcript}`.slice(0, 2000),
          extraTags: ['Website Chat', lead.intent && `Intent: ${lead.intent}`].filter(Boolean),
        }),
      });
      if (window.gtag) window.gtag('event', 'generate_lead', { method: 'website_chat' });
    } catch (e) { chat.leadSent = false; store.set(chat); }
  }

  async function ask(text) {
    text = String(text || '').trim();
    if (!text || busy) return;
    busy = true; sendBtn.disabled = true; chips.innerHTML = '';
    chat.messages.push({ role: 'user', text });
    store.set(chat);
    bubble({ role: 'user', text });
    const typing = bubble({ role: 'assistant', text: 'Typing…' });
    typing.classList.add('nami-typing');
    try {
      const r = await fetch(API, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: chat.messages.map(({ role, text }) => ({ role, text })), page: location.pathname, website: form.website.value }),
      });
      const j = await r.json().catch(() => ({}));
      typing.remove();
      const msg = { role: 'assistant', text: j.reply || j.error || 'Sorry, something went wrong. Text Devin at (803) 658-1509.', buttons: j.buttons || [] };
      chat.messages.push(msg);
      store.set(chat);
      bubble(msg);
      if (j.lead) sendLead(j.lead);
    } catch (e) {
      typing.remove();
      bubble({ role: 'assistant', text: 'I lost connection. Try again, or text Devin at (803) 658-1509.' });
    }
    busy = false; sendBtn.disabled = false; input.focus();
  }

  $('.nami-btn').onclick = () => { root.classList.add('nami-open'); draw(); setTimeout(() => input.focus(), 50); if (window.gtag) window.gtag('event', 'chat_open'); };
  $('.nami-x').onclick = () => root.classList.remove('nami-open');
  form.onsubmit = (e) => { e.preventDefault(); const t = input.value; input.value = ''; ask(t); };
  }
})();
