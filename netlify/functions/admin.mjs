// לוח ניהול פרטי: כניסות לאתר והזמנות. מוגן בסיסמה (ADMIN_PASSWORD ב-Netlify).
// https://israeli-art.netlify.app/api/admin
import { createHmac, timingSafeEqual } from 'node:crypto';
import { orders, labelUrl, mailCustomer, notifyOwner, createShipment, getLabel } from '../lib/orders.mjs';
import { PDFDocument } from 'pdf-lib';
import { stats, readDays } from '../lib/stats.mjs';
import catalog from './catalog.json' with { type: 'json' };

const PW = () => process.env.ADMIN_PASSWORD || '';
const KEY = () => 'adm:' + PW() + ':' + (process.env.SUMIT_API_KEY || '');
const sign = (v) => createHmac('sha256', KEY()).update(v).digest('hex');
const COOKIE = 'ozadm';
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

function authed(req) {
  const m = (req.headers.get('cookie') || '').match(new RegExp(COOKIE + '=([^;]+)'));
  if (!m || !PW()) return false;
  const [exp, sig] = decodeURIComponent(m[1]).split('.');
  return Number(exp) > Date.now() && eq(sig || '', sign(exp));
}
const html = (body, status = 200, headers = {}) => new Response(body, {
  status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    ...headers },
});

const BASE_CSS = `:root{--ink:#3a2a20;--brown:#7a4429;--muted:#8c7d72;--line:#ece6df;--sand:#f6f1ea;--sale:#a3502b;--ok:#3d7a4a}
*{box-sizing:border-box}body{margin:0;font-family:'Assistant',system-ui,sans-serif;color:var(--ink);background:#faf8f5;font-size:15px;line-height:1.5}
a{color:var(--brown)}button,input,select{font-family:inherit;font-size:14px}`;
const FONT = `<link href="https://fonts.googleapis.com/css2?family=Assistant:wght@300;400;600;700&display=swap" rel="stylesheet">`;

function loginPage(msg = '') {
  return html(`<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>כניסה · לוח ניהול</title>${FONT}<style>${BASE_CSS}
.box{max-width:360px;margin:12vh auto;background:#fff;border:1px solid var(--line);padding:30px}h1{font-size:22px;margin:0 0 6px}p{color:var(--muted);margin:0 0 18px}
input{width:100%;padding:12px;border:1px solid var(--line);margin-bottom:12px}button{width:100%;padding:12px;background:var(--ink);color:#fff;border:0;cursor:pointer}.err{color:var(--sale);margin-bottom:10px}</style></head>
<body><form class="box" method="post" action="/api/admin"><h1>לוח ניהול</h1><p>אומנות ארץ ישראלית</p>${msg ? `<div class="err">${esc(msg)}</div>` : ''}
<input type="password" name="pw" placeholder="סיסמה" autofocus autocomplete="current-password" required><button>כניסה</button></form></body></html>`, msg ? 401 : 200);
}

async function loginAttempt(req) {
  const store = stats();
  const lock = (await store.get('_login', { type: 'json' }).catch(() => null)) || { fails: 0, until: 0 };
  if (lock.until > Date.now()) return loginPage('יותר מדי ניסיונות. נסו שוב בעוד כמה דקות.');
  const form = new URLSearchParams(await req.text());
  if (!PW()) return loginPage('עדיין לא הוגדרה סיסמה (ADMIN_PASSWORD ב-Netlify).');
  if (!eq(form.get('pw') || '', PW())) {
    lock.fails = (lock.fails || 0) + 1;
    if (lock.fails >= 8) { lock.until = Date.now() + 15 * 60e3; lock.fails = 0; }
    await store.setJSON('_login', lock);
    return loginPage('סיסמה שגויה.');
  }
  await store.setJSON('_login', { fails: 0, until: 0 });
  const exp = String(Date.now() + 30 * 864e5);
  return new Response(null, { status: 303, headers: {
    Location: '/api/admin',
    'Set-Cookie': `${COOKIE}=${encodeURIComponent(exp + '.' + sign(exp))}; Path=/api/admin; Max-Age=${30 * 86400}; HttpOnly; Secure; SameSite=Strict`,
  } });
}

async function allOrders() {
  const store = orders();
  const { blobs } = await store.list();
  const out = [];
  for (const { key } of blobs) {
    if (key.startsWith('_')) continue;
    const o = await store.get(key, { type: 'json' }).catch(() => null);
    if (o?.id) out.push(o);
  }
  return out.sort((a, b) => String(b.created).localeCompare(String(a.created)));
}

async function action(req) {
  if (req.headers.get('x-admin') !== '1') return new Response('bad', { status: 400 });
  const b = await req.json().catch(() => ({}));
  const store = orders();
  if (b.act === 'manualorder') {   // הזמנה שנסגרה בוואטסאפ/ביט/פרונטלי, בלי משלוח HFD
    const t = (v, n) => String(v ?? '').trim().slice(0, n);
    const id = t(b.oid, 12).replace(/[^A-Z0-9]/gi, '').toUpperCase() || ('OZM' + Date.now().toString(36).slice(-6).toUpperCase());
    if (await store.get(id, { type: 'json' })) return Response.json({ ok: false, error: 'כבר יש הזמנה עם המספר הזה' });
    const name = t(b.name, 80); if (!name) return Response.json({ ok: false, error: 'חסר שם' });
    const pick = ['אריאל', 'איתמר'].includes(b.pickup) ? b.pickup : '';
    const order = { id, created: new Date().toISOString(), status: 'manual', manual: true, paidVia: t(b.pay, 30), total: Number(b.total) || 0,
      customer: { name, phone: t(b.phone, 30), email: t(b.email, 120) }, delivery: pick ? 'pickup' : 'none', pickup: pick,
      items: [t(b.item, 150) + ' ×' + (Math.max(1, Number(b.qty) || 1))], adminNote: t(b.note, 300) };
    await store.setJSON(id, order);
    return Response.json({ ok: true, id });
  }
  if (b.act === 'manualship') {   // משלוח HFD להזמנה שהגיעה בוואטסאפ (לא דרך התשלום באתר)
    const t = (v, n) => String(v ?? '').trim().slice(0, n);
    const id = t(b.oid, 12).replace(/[^A-Z0-9]/gi, '').toUpperCase() || ('OZM' + Date.now().toString(36).slice(-6).toUpperCase());
    if (await store.get(id, { type: 'json' })) return Response.json({ ok: false, error: 'כבר יש הזמנה עם המספר הזה' });
    const order = { id, created: new Date().toISOString(), status: 'manual', manual: true, total: Number(b.total) || 0,
      customer: { name: t(b.name, 80), phone: t(b.phone, 30), email: t(b.email, 120) }, delivery: 'home',
      address: { city: t(b.city, 60), street: t(b.street, 80), house: t(b.house, 10), entrance: '', floor: '', apt: t(b.apt, 8), note: t(b.note, 120) },
      items: [t(b.item, 150) + ' ×' + (Number(b.qty) || 1)] };
    if (!order.customer.name || !order.customer.phone || !order.address.city || !order.address.street || !order.address.house) return Response.json({ ok: false, error: 'חסרים פרטים' });
    try { order.shipment = await createShipment(order, null); }
    catch (e) { return Response.json({ ok: false, error: String(e.message || e).slice(0, 300) }); }
    await store.setJSON(id, order);
    let mailed = false;
    try { await notifyOwner(order, { subject: `🖨️ מדבקת משלוח · ${id} · ${order.customer.name} (הזמנה מוואטסאפ)` }); mailed = true; } catch (e) { console.log('manual mail error', e.message); }
    return Response.json({ ok: true, id, number: order.shipment.number, label: labelUrl(id), mailed });
  }
  if (b.act === 'testowner') {   // התראת הזמנה לדוגמה לבעלי העסק (NOTIFY_TO)
    const fake = { id: 'OZDEMO01', status: 'paid', total: 329, customer: { name: 'לקוח לדוגמה', phone: '050-0000000', email: 'demo@example.com' },
      delivery: 'pickup', pickup: 'אריאל', items: ['סדנה זוגית להכנת 2 גופי תאורה מעץ זית ×1'] };
    try { await notifyOwner(fake, { subject: '🧪 דוגמה: הזמנה חדשה OZDEMO01 · 329 ₪ · לקוח לדוגמה' }); return Response.json({ ok: true, to: process.env.NOTIFY_TO || process.env.GMAIL_USER }); }
    catch (e) { return Response.json({ ok: false, error: String(e.message || e).slice(0, 300) }); }
  }
  if (b.act === 'testmail') {   // מייל ניסיון לבעלי העסק, עם קבלה אמיתית מ-SUMIT לפי מספר מסמך
    const me = process.env.GMAIL_USER;
    const fake = { id: String(b.oid || 'OZTEST').slice(0, 12), payment: { doc: Number(b.doc) || 0 }, customer: { name: 'אלקנה סוקולובר', phone: '0584560012', email: me },
      delivery: b.delivery === 'home' ? 'home' : 'pickup', pickup: 'אריאל', address: { street: 'המוריה', house: '23', apt: '13', city: 'אריאל' },
      items: ['סדנה זוגית להכנת 2 גופי תאורה מעץ זית ×1'], kitNames: ['ערכה לסדנה זוגית להכנת 2 גופי תאורה'] };
    try { const r = await mailCustomer(fake, { force: true }); return Response.json({ ok: true, to: me, withReceipt: r.withReceipt }); }
    catch (e) { return Response.json({ ok: false, error: String(e.message || e).slice(0, 300) }); }
  }
  const o = await store.get(String(b.id || '').slice(0, 20), { type: 'json' });
  if (!o) return new Response('nf', { status: 404 });
  if (b.act === 'handled') o.handled = b.v ? new Date().toISOString() : undefined;
  if (b.act === 'note') o.adminNote = String(b.v || '').slice(0, 300);
  if (b.act === 'mail') {
    if (o.status !== 'paid' && o.status !== 'amount-mismatch') return Response.json({ ok: false, error: 'ההזמנה לא שולמה' });
    try { const r = await mailCustomer(o, { force: true }); o.customerMailed = new Date().toISOString(); o.customerReceipt = r.withReceipt; o.customerError = undefined; }
    catch (e) { o.customerError = String(e.message || e).slice(0, 200); await store.setJSON(o.id, o); return Response.json({ ok: false, error: o.customerError }); }
    await store.setJSON(o.id, o);
    return Response.json({ ok: true, withReceipt: o.customerReceipt, at: o.customerMailed });
  }
  await store.setJSON(o.id, o);
  return Response.json({ ok: true });
}

export default async (req) => {
  const url = new URL(req.url);
  if (url.searchParams.has('logout')) return new Response(null, { status: 303, headers: { Location: '/api/admin', 'Set-Cookie': `${COOKIE}=; Path=/api/admin; Max-Age=0; HttpOnly; Secure; SameSite=Strict` } });
  if (req.method === 'POST' && !authed(req)) return loginAttempt(req);
  if (!authed(req)) return loginPage();
  // כבר מחוברים ושלחו שוב את טופס הכניסה (למשל מדף ישן ששמור בדפדפן): פשוט מעבירים ללוח
  if (req.method === 'POST' && req.headers.get('x-admin') !== '1') return new Response(null, { status: 303, headers: { Location: '/api/admin' } });
  if (req.method === 'POST') return action(req);

  if (url.searchParams.has('labels')) return labelsSheet(url.searchParams.get('labels'));
  const days = Math.min(90, Math.max(7, Number(url.searchParams.get('d')) || 30));
  const [st, ords] = await Promise.all([readDays(days), allOrders()]);
  const names = Object.fromEntries(Object.entries(catalog).map(([k, v]) => [k, v.name]));
  const view = ords.slice(0, 1000).map((o) => ({
    id: o.id, created: o.created, status: o.status, total: o.total, customer: o.customer, items: o.items,
    delivery: o.delivery, pickup: o.pickup, address: o.address, shipment: o.shipment?.number || null, shipError: o.shipError || '',
    label: o.shipment ? labelUrl(o.id) : '', attrib: o.attrib || null, handled: o.handled || null, note: o.adminNote || '', payment: o.payment?.id || null,
    mailed: o.customerMailed || null, remind: o.abandonMailed || null, mailRcpt: !!o.customerReceipt, mailErr: o.customerError || '',
  }));
  const data = JSON.stringify({ days, st, orders: view, names }).replace(/</g, '\\u003c');
  return html(dashboard(data, days));
};

// כמה מדבקות HFD על דף A4 אחד: עד 6 בדף (2×3), כל אחת בערך שישית דף, בגודל כמעט אמיתי (10×10 ס"מ)
async function labelsSheet(param) {
  const ids = String(param || '').split(',').map((x) => x.trim().replace(/[^A-Z0-9]/gi, '')).filter(Boolean).slice(0, 30);
  const store = orders();
  const out = await PDFDocument.create();
  const W = 595.28, H = 841.89, CW = W / 2, CH = H / 3, M = 6;
  let page = null, n = 0; const missing = [];
  for (const id of ids) {
    const o = await store.get(id, { type: 'json' });
    if (!o?.shipment) { missing.push(id); continue; }
    let src;
    try { src = await PDFDocument.load(await getLabel(o)); } catch (e) { missing.push(id); continue; }
    const [emb] = await out.embedPdf(src, [0]);
    if (n % 6 === 0) page = out.addPage([W, H]);
    const k = n % 6, col = k % 2, row = Math.floor(k / 2);
    const sc = Math.min((CW - 2 * M) / emb.width, (CH - 2 * M) / emb.height);
    const w = emb.width * sc, h = emb.height * sc;
    const x = (col === 0 ? CW : 0) + (CW - w) / 2;          // מימין לשמאל
    const y = H - (row + 1) * CH + (CH - h) / 2;
    page.drawPage(emb, { x, y, width: w, height: h });
    n++;
  }
  if (!n) return html(`<p dir="rtl" style="font-family:sans-serif;padding:30px">לא נמצאו מדבקות להזמנות האלה. ${esc(missing.join(', '))}</p>`, 404);
  return new Response(await out.save(), { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="labels.pdf"', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex' } });
}

function dashboard(data, days) {
  return `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>לוח ניהול · אומנות ארץ ישראלית</title>${FONT}<style>${BASE_CSS}
header{background:var(--ink);color:#fff;padding:14px 22px;display:flex;align-items:center;gap:14px;flex-wrap:wrap;position:sticky;top:0;z-index:5}
header h1{font-size:18px;margin:0;font-weight:600;flex:1}header a,header select{color:#fff;background:transparent;border:1px solid rgba(255,255,255,.4);padding:5px 10px;text-decoration:none}
header select option{color:var(--ink)}
main{max-width:1250px;margin:0 auto;padding:20px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:18px}
.card{background:#fff;border:1px solid var(--line);padding:14px 16px}.card .n{font-size:28px;font-weight:700}.card .l{color:var(--muted);font-size:13px}.card.hot{border-color:var(--sale)}.card.hot .n{color:var(--sale)}
.panel{background:#fff;border:1px solid var(--line);padding:16px;margin-bottom:18px}.panel h2{font-size:16px;margin:0 0 12px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:18px}
.bars{display:flex;align-items:flex-end;gap:3px;height:160px;padding-top:10px;direction:ltr}
.col{flex:1;display:flex;align-items:flex-end;gap:1px;height:100%}.col:hover{outline:1px solid var(--brown)}.col .v{flex:2;background:#d9c6b4;min-height:1px}.col .o{flex:1;background:var(--sale)}.axis{display:flex;justify-content:space-between;color:var(--muted);font-size:11px;direction:ltr;margin-top:4px}
.legend{font-size:12px;color:var(--muted)}.legend b{display:inline-block;width:10px;height:10px;margin:0 4px 0 10px;vertical-align:middle}
table{width:100%;border-collapse:collapse;font-size:14px}td,th{padding:7px 8px;border-bottom:1px solid var(--line);text-align:right;vertical-align:top}th{color:var(--muted);font-weight:600;font-size:12.5px}
.kv td:last-child{text-align:left;font-weight:600;width:70px}.kv .bg{height:6px;background:var(--sand);margin-top:4px}.kv .bg i{display:block;height:6px;background:var(--brown)}
.funnel{display:flex;gap:8px;flex-wrap:wrap}.funnel div{flex:1;min-width:120px;background:var(--sand);padding:10px;text-align:center}.funnel b{display:block;font-size:22px}.funnel span{font-size:12px;color:var(--muted)}
.tools{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px}.chip{border:1px solid var(--line);background:#fff;padding:5px 12px;cursor:pointer}.chip.on{background:var(--ink);color:#fff;border-color:var(--ink)}
.tools input{padding:6px 10px;border:1px solid var(--line);min-width:200px}.tools .sp{flex:1}.btn{background:var(--ink);color:#fff;border:0;padding:6px 14px;cursor:pointer}
.st{display:inline-block;padding:1px 8px;font-size:12px;border-radius:10px;white-space:nowrap}.st.paid{background:#e4f1e6;color:var(--ok)}.st.pending{background:#f1ece6;color:var(--muted)}.st.amount-mismatch{background:#fbe3dc;color:var(--sale)}
tr.done{opacity:.55}.small{font-size:12px;color:var(--muted)}.warn{color:var(--sale);font-size:12px}
.ordwrap{overflow-x:auto}
@media(max-width:700px){main{padding:10px}.card .n{font-size:22px}td,th{padding:6px 5px;font-size:13px}}
</style></head><body>
<header><h1>לוח ניהול · אומנות ארץ ישראלית</h1>
<select id="range">${[7, 30, 90].map((d) => `<option value="${d}" ${d === days ? 'selected' : ''}>${d} ימים אחרונים</option>`).join('')}</select>
<a href="/api/admin?d=${days}">רענון</a><a href="https://israeli-art.co.il" target="_blank">לאתר</a><a href="/api/admin?logout=1">יציאה</a></header>
<main>
<div class="cards" id="cards"></div>
<div class="panel"><h2>כניסות והזמנות לפי יום</h2><div class="legend"><b style="background:#d9c6b4"></b>מבקרים<b style="background:var(--sale)"></b>הזמנות ששולמו</div><div class="bars" id="bars"></div><div class="axis" id="axis"></div></div>
<div class="panel"><h2>המסלול של הגולשים</h2><div class="funnel" id="funnel"></div></div>
<div class="grid">
<div class="panel"><h2>מאיפה הגיעו</h2><table class="kv" id="t-sources"></table></div>
<div class="panel"><h2>קמפיינים (קישורים מסומנים)</h2><table class="kv" id="t-campaigns"></table></div>
<div class="panel"><h2>מוצרים שנצפו</h2><table class="kv" id="t-products"></table></div>
<div class="panel"><h2>דפים</h2><table class="kv" id="t-pages"></table></div>
<div class="panel"><h2>מכשיר</h2><table class="kv" id="t-devices"></table></div>
<div class="panel"><h2>שעות כניסה</h2><table class="kv" id="t-hours"></table></div>
</div>
<div class="panel"><h2>רכישות לפי קישור</h2><p class="small">מאיזה קישור הגיעו מי ששילמו (בתקופה שנבחרה). נספר מ-23/12/2026.</p><div class="grid" style="gap:18px"><div><h3 style="font-size:14px;margin:0 0 8px">לפי קמפיין / קישור</h3><table class="kv" id="t-buycamp"></table></div><div><h3 style="font-size:14px;margin:0 0 8px">לפי מקור</h3><table class="kv" id="t-buysrc"></table></div></div></div>
<div class="panel"><details><summary style="cursor:pointer;font-weight:600">➕ הוספת הזמנה ידנית (ביט / וואטסאפ / פרונטלי, בלי משלוח)</summary>
<form id="mof" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-top:12px">
<input name="name" placeholder="שם הלקוח *" required><input name="phone" placeholder="טלפון"><input name="email" placeholder="אימייל">
<select name="item"><option>ערכה לסדנה זוגית להכנת 2 גופי תאורה</option><option>ערכה לסדנת ציור על בולי עץ · 10 בולי עץ</option><option>ערכה לסדנת ציור על בולי עץ · 15 בולי עץ</option><option>ערכה לסדנת ציור על בולי עץ · 20 בולי עץ</option></select>
<input name="qty" type="number" min="1" value="1" placeholder="כמות"><input name="total" type="number" placeholder="סכום (₪)" value="329">
<select name="pay"><option>ביט</option><option>מזומן</option><option>העברה בנקאית</option><option>פייבוקס</option><option>אחר</option></select>
<select name="pickup"><option value="אריאל">איסוף מאריאל</option><option value="איתמר">איסוף מאיתמר</option><option value="">מסירה פרונטלית</option></select>
<input name="note" placeholder="הערה">
<button class="btn" style="grid-column:1/-1">הוספת ההזמנה</button></form><p class="small" id="mor"></p></details></div>
<div class="panel"><details id="msd"><summary style="cursor:pointer;font-weight:600">📦 פתיחת משלוח HFD להזמנה מוואטסאפ</summary>
<form id="msf" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-top:12px">
<input name="oid" placeholder="מספר הזמנה (OZ...)"><input name="name" placeholder="שם הלקוח *" required><input name="phone" placeholder="טלפון *" required><input name="email" placeholder="אימייל">
<input name="city" placeholder="יישוב *" required><input name="street" placeholder="רחוב *" required><input name="house" placeholder="מספר בית *" required><input name="apt" placeholder="דירה">
<input name="qty" type="number" min="1" value="1" placeholder="כמות ערכות"><input name="total" type="number" placeholder="סכום (₪)" value="358">
<button class="btn" style="grid-column:1/-1">פתיחת משלוח והוצאת מדבקה</button></form><p class="small" id="msr"></p></details></div>
<div class="panel"><h2>הזמנות</h2>
<div class="tools"><button class="btn" id="prLbl" style="margin-left:10px">🖨️ הדפסת מדבקות מסומנות</button><span class="chip on" data-f="paid">ששולמו</span><span class="chip" data-f="todo">לטיפול</span><span class="chip" data-f="done">טופלו</span><span class="chip" data-f="pending">לא שולמו (עגלות נטושות)</span><span class="chip" data-f="all">הכל</span>
<span class="sp"></span><input id="q" placeholder="חיפוש שם, טלפון, מספר הזמנה…"><button class="btn" id="csv">ייצוא לאקסל (CSV)</button></div>
<div class="ordwrap"><table id="orders"><thead><tr><th>טופל</th><th>תאריך</th><th>הזמנה</th><th>לקוח</th><th>מה הוזמן</th><th>סה"כ</th><th>משלוח / איסוף</th><th>הגיע מ</th><th>סטטוס</th></tr></thead><tbody></tbody></table></div>
<p class="small">"לא שולמו" = לקוחות שמילאו פרטים והגיעו לדף התשלום אבל לא שילמו. אפשר לחזור אליהם בטלפון.</p></div>
<p class="small">הכניסות נספרות כאן החל מ-19/12/2026, רק מהאתר israeli-art.co.il, בלי כתובות IP ובלי פרטים מזהים. Google Analytics ממשיך לעבוד במקביל.</p>
</main>
<script>
const D=${data};
const $=s=>document.querySelector(s), ils=n=>'₪'+Number(n||0).toLocaleString('he-IL'), esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt=iso=>new Date(iso).toLocaleString('he-IL',{timeZone:'Asia/Jerusalem',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
const dayOf=iso=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jerusalem'}).format(new Date(iso));
$('#range').onchange=e=>location.href='/api/admin?d='+e.target.value;
const st=D.st, first=st[0].day;
const sum=(f)=>st.reduce((a,d)=>a+f(d),0);
const inRange=D.orders.filter(o=>dayOf(o.created)>=first);
const paid=inRange.filter(o=>o.status==='paid'||o.status==='amount-mismatch');
const todoAll=D.orders.filter(o=>o.status==='paid'&&!o.handled);
const abandoned=inRange.filter(o=>o.status==='pending'||o.status==='failed');
const today=st[st.length-1];
$('#cards').innerHTML=[
 [today.visitors,'מבקרים היום'],[sum(d=>d.visitors),'מבקרים בתקופה'],[sum(d=>d.views),'צפיות בדפים'],
 [paid.length,'הזמנות ששולמו'],[ils(paid.reduce((a,o)=>a+o.total,0)),'הכנסות מהאתר'],
 [todoAll.length,'הזמנות לטיפול','hot'],[abandoned.length,'עגלות שלא שולמו']
].map(([n,l,c])=>'<div class="card '+(c||'')+'"><div class="n">'+n+'</div><div class="l">'+l+'</div></div>').join('');
// bars
const byDay={}; paid.forEach(o=>{const k=dayOf(o.created); byDay[k]=(byDay[k]||0)+1;});
const maxV=Math.max(1,...st.map(d=>d.visitors)), maxO=Math.max(1,...Object.values(byDay));
$('#bars').innerHTML=st.map(d=>{const o=byDay[d.day]||0;return '<div class="col" title="'+d.day+' · '+d.visitors+' מבקרים · '+o+' הזמנות"><div class="v" style="height:'+(d.visitors/maxV*100)+'%"></div><div class="o" style="height:'+(o/maxO*100)+'%"></div></div>';}).join('');
$('#axis').innerHTML='<span>'+st[0].day.slice(5)+'</span><span>'+st[Math.floor(st.length/2)].day.slice(5)+'</span><span>'+today.day.slice(5)+'</span>';
// funnel
const ev=k=>sum(d=>(d.events||{})[k]||0), pv=sum(d=>Object.values(d.products||{}).reduce((a,b)=>a+b,0));
$('#funnel').innerHTML=[[sum(d=>d.visitors),'נכנסו לאתר'],[pv,'פתחו מוצר'],[ev('add_to_cart'),'הוסיפו לסל'],[ev('begin_checkout'),'עברו לתשלום'],[paid.length,'שילמו'],[ev('whatsapp'),'לחצו על וואטסאפ']]
 .map(([n,l])=>'<div><b>'+n+'</b><span>'+l+'</span></div>').join('');
// key/value tables
const merge=k=>{const m={};st.forEach(d=>Object.entries(d[k]||{}).forEach(([a,b])=>m[a]=(m[a]||0)+b));return Object.entries(m).sort((a,b)=>b[1]-a[1]).slice(0,15);};
const kv=(id,rows,label=x=>x)=>{const mx=Math.max(1,...rows.map(r=>r[1]));$(id).innerHTML=rows.length?rows.map(([k,v])=>'<tr><td>'+esc(label(k))+'<div class="bg"><i style="width:'+(v/mx*100)+'%"></i></div></td><td>'+v+'</td></tr>').join(''):'<tr><td class="small">אין עדיין נתונים</td></tr>';};
kv('#t-sources',merge('sources'));kv('#t-campaigns',merge('campaigns'));kv('#t-products',merge('products'),k=>D.names[k]||k);
kv('#t-pages',merge('pages'));kv('#t-devices',merge('devices'));kv('#t-hours',merge('hours').sort((a,b)=>a[0]-b[0]),h=>h+':00');
// orders
const src=o=>o.attrib?((o.attrib.camp?o.attrib.camp+' · ':'')+(o.attrib.src||'ישיר')):'—';
const buy=(keyf)=>{const m={};paid.filter(o=>o.attrib).forEach(o=>{const k=keyf(o)||'ישיר';m[k]=m[k]||{n:0,v:0};m[k].n++;m[k].v+=o.total;});return Object.entries(m).sort((a,b)=>b[1].v-a[1].v);};
const kvBuy=(id,rows)=>{const mx=Math.max(1,...rows.map(r=>r[1].v));$(id).innerHTML=rows.length?rows.map(([k,x])=>'<tr><td>'+esc(k)+'<div class="bg"><i style="width:'+(x.v/mx*100)+'%"></i></div></td><td style="width:auto;white-space:nowrap">'+x.n+' · '+ils(x.v)+'</td></tr>').join(''):'<tr><td class="small">עדיין אין רכישות עם מידע על המקור</td></tr>';};
kvBuy('#t-buycamp',buy(o=>o.attrib.camp||'(בלי קמפיין) '+(o.attrib.src||'ישיר')));kvBuy('#t-buysrc',buy(o=>o.attrib.src));
let F='paid';
const ship=o=>o.delivery==='home'?('🚚 '+esc(o.address?(o.address.street+' '+o.address.house+', '+o.address.city):'')+(o.shipment?'<br><span class="small">HFD '+o.shipment+'</span> · <a href="'+o.label+'" target="_blank">🖨️ מדבקה</a>':'<br><span class="warn">משלוח עוד לא נפתח'+(o.shipError?' ('+esc(o.shipError.slice(0,60))+')':'')+'</span>')):o.delivery==='pickup'?'📍 איסוף עצמי: '+esc(o.pickup||'איתמר'):'—';
const stName={manual:'הזמנה ידנית',paid:'שולם',pending:'לא שולם','amount-mismatch':'סכום לא תואם!',failed:'התשלום נכשל ⚠️'};
function render(){
 const q=$('#q').value.trim();
 const rows=D.orders.filter(o=>F==='all'||(F==='paid'&&(o.status==='paid'||o.status==='amount-mismatch'||o.status==='manual'))||(F==='pending'&&(o.status==='pending'||o.status==='failed'))||(F==='todo'&&(o.status==='paid'||o.status==='failed')&&!o.handled)||(F==='done'&&o.handled))
  .filter(o=>!q||JSON.stringify(o).includes(q));
 $('#orders tbody').innerHTML=rows.length?rows.map(o=>'<tr class="'+(o.handled?'done':'')+'"><td>'+(o.status==='pending'?'':'<input type="checkbox" data-h="'+o.id+'" '+(o.handled?'checked':'')+'>')+'</td><td>'+fmt(o.created)+'</td><td>'+esc(o.id)+'</td><td>'+esc(o.customer?.name)+'<br><a href="tel:'+esc(o.customer?.phone)+'">'+esc(o.customer?.phone)+'</a> · <a href="https://wa.me/972'+esc(String(o.customer?.phone||'').replace(/\\D/g,'').replace(/^0/,''))+'" target="_blank">וואטסאפ</a><br><span class="small">'+esc(o.customer?.email)+'</span>'+((o.status==='pending'||o.status==='failed')?'<br><span class="small">'+(o.remind&&/^20/.test(o.remind)?'🔔 נשלחה תזכורת '+fmt(o.remind):o.remind?'🔔 לא נשלחה תזכורת (רכש/שילם)':'🔔 תזכורת תישלח 3 שעות אחרי')+'</span>':'')+(o.status==='pending'||o.status==='failed'?'':'<br><span class="small">'+(o.mailed?'✉️ אישור נשלח '+fmt(o.mailed)+(o.mailRcpt?' (עם קבלה)':' (בלי קבלה)'):'✉️ לא נשלח אישור')+'</span> <button class="btn" style="padding:2px 8px;font-size:12px" data-m="'+o.id+'">'+(o.mailed?'שלח שוב':'שלח אישור ללקוח')+'</button>')+'</td><td>'+(o.items||[]).map(esc).join('<br>')+'</td><td><b>'+ils(o.total)+'</b></td><td>'+ship(o)+'</td><td class="small">'+esc(src(o))+'</td><td><span class="st '+o.status+'">'+(o.shipment?'<label class="small" style="display:block"><input type="checkbox" class="lb" value="'+esc(o.id)+'"> למדבקות</label>':'')+''+(stName[o.status]||o.status)+'</span></td></tr>').join(''):'<tr><td colspan="9" class="small">אין הזמנות להצגה</td></tr>';
 document.querySelectorAll('[data-h]').forEach(c=>c.onchange=async()=>{const o=D.orders.find(x=>x.id===c.dataset.h);o.handled=c.checked?new Date().toISOString():null;render();
  await fetch('/api/admin',{method:'POST',headers:{'Content-Type':'application/json','X-Admin':'1'},body:JSON.stringify({id:o.id,act:'handled',v:c.checked})});});
 document.querySelectorAll('[data-m]').forEach(b=>b.onclick=async()=>{const o=D.orders.find(x=>x.id===b.dataset.m);if(!confirm('לשלוח ל-'+(o.customer?.email||'')+' מייל אישור הזמנה עם הקבלה?'))return;b.disabled=true;b.textContent='שולח…';
  const r=await fetch('/api/admin',{method:'POST',headers:{'Content-Type':'application/json','X-Admin':'1'},body:JSON.stringify({id:o.id,act:'mail'})}).then(r=>r.json()).catch(()=>({ok:false,error:'אין חיבור'}));
  if(r.ok){o.mailed=r.at;o.mailRcpt=r.withReceipt;render();alert(r.withReceipt?'נשלח, כולל הקבלה ✔':'נשלח, אבל בלי הקבלה (SUMIT לא החזיר אותה). כדאי לשלוח את הקבלה מ-SUMIT.');}else{b.disabled=false;b.textContent='שלח אישור ללקוח';alert('השליחה נכשלה: '+(r.error||''));}});
}
document.querySelectorAll('.chip').forEach(c=>c.onclick=()=>{document.querySelectorAll('.chip').forEach(x=>x.classList.toggle('on',x===c));F=c.dataset.f;render();});
$('#q').oninput=render; render();
$('#csv').onclick=()=>{const head=['תאריך','הזמנה','סטטוס','טופל','שם','טלפון','אימייל','מה הוזמן','סה"כ','משלוח/איסוף','כתובת','מספר משלוח HFD','הגיע מ'];
 const rows=D.orders.map(o=>[fmt(o.created),o.id,stName[o.status]||o.status,o.handled?'כן':'',o.customer?.name,o.customer?.phone,o.customer?.email,(o.items||[]).join(' | '),o.total,o.delivery==='home'?'משלוח':o.delivery==='pickup'?'איסוף '+(o.pickup||''):'',o.address?(o.address.street+' '+o.address.house+', '+o.address.city):'',o.shipment||'',src(o)]);
 const csv='\\ufeff'+[head,...rows].map(r=>r.map(v=>'"'+String(v??'').replace(/"/g,'""')+'"').join(',')).join('\\n');
 const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));a.download='orders-'+today.day+'.csv';a.click();};

$('#msf').onsubmit=async e=>{e.preventDefault();const f=Object.fromEntries(new FormData(e.target));if(!confirm('לפתוח משלוח ב-HFD ל'+f.name+', '+f.street+' '+f.house+', '+f.city+'?'))return;const r0=$('#msr');r0.textContent='פותח משלוח…';
 const r=await fetch('/api/admin',{method:'POST',headers:{'Content-Type':'application/json','X-Admin':'1'},body:JSON.stringify({act:'manualship',item:'ערכה לסדנה זוגית להכנת 2 גופי תאורה',...f})}).then(r=>r.json()).catch(()=>({ok:false,error:'אין חיבור'}));
 if(r.ok){r0.innerHTML='✅ נפתח משלוח '+r.number+'. <a href="'+r.label+'" target="_blank">להדפסת המדבקה</a>'+(r.mailed?' · המדבקה נשלחה גם במייל':'');e.target.reset();}else r0.textContent='❌ '+(r.error||'שגיאה');};

$('#prLbl').onclick=()=>{const ids=[...document.querySelectorAll('.lb:checked')].map(c=>c.value);if(!ids.length)return alert('סמנו קודם את ההזמנות ("למדבקות") בטבלה');window.open('/api/admin?labels='+ids.join(','),'_blank');};

$('#mof').onsubmit=async e=>{e.preventDefault();const f=Object.fromEntries(new FormData(e.target));$('#mor').textContent='שומר…';
 const r=await fetch('/api/admin',{method:'POST',headers:{'Content-Type':'application/json','X-Admin':'1'},body:JSON.stringify({act:'manualorder',...f})}).then(r=>r.json()).catch(()=>({ok:false,error:'אין חיבור'}));
 if(r.ok){$('#mor').textContent='✅ נוספה הזמנה '+r.id+'. מרעננים…';setTimeout(()=>location.reload(),900);}else $('#mor').textContent='❌ '+(r.error||'שגיאה');};
</script></body></html>`;
}

export const config = { path: '/api/admin' };
