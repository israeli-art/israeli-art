// v2: משלוח עד הבית (HFD)
// יצירת קישור לתשלום מאובטח ב-SUMIT מתוך הסל באתר.
// המחירים נלקחים מ-catalog.json בשרת, לא מהדפדפן, כדי שאי אפשר יהיה לשנות סכום.
// הסודות נשמרים בהגדרות Netlify (Environment variables):
//   SUMIT_COMPANY_ID  - מספר החברה ב-SUMIT
//   SUMIT_API_KEY     - מפתח ה-API הפרטי (לא נכנס לקוד ולא ל-GitHub)
//   SITE_URL          - כתובת האתר, לדוגמה https://israeli-art.co.il
import catalog from './catalog.json' with { type: 'json' };
import { orders, newOrderId, notifyFailed } from '../lib/orders.mjs';

const SHIP_PRICE = 29, SHIP_FREE_OVER = 550;   // משלוח עד הבית לערכות
const ALLOWED = ['https://israeli-art.co.il', 'https://www.israeli-art.co.il', 'https://israeli-art.github.io'];

const cors = (origin) => ({
  // המחירים מחושבים בשרת, אז אין סכנה לאפשר פנייה מכל כתובת (גם מתצוגה מקדימה של האתר)
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Vary': 'Origin',
});

const json = (status, body, origin) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors(origin) } });

const clean = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);

export default async (req) => {
  const origin = req.headers.get('origin') || '';
  console.log('checkout', req.method, 'origin=', origin);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
  if (req.method !== 'POST') return json(405, { error: 'method' }, origin);

  const companyId = Number(process.env.SUMIT_COMPANY_ID);
  const apiKey = process.env.SUMIT_API_KEY;
  const site = (process.env.SITE_URL || 'https://israeli-art.co.il').replace(/\/$/, '');
  if (!companyId || !apiKey) return json(503, { error: 'not-configured' }, origin);

  let body;
  try { body = await req.json(); } catch { return json(400, { error: 'bad-json' }, origin); }

  const c = body.customer || {};
  const name = clean(c.name, 80), phone = clean(c.phone, 30), email = clean(c.email, 120);
  if (!name || !phone || !/^\S+@\S+\.\S+$/.test(email)) { console.log('bad customer'); return json(400, { error: 'customer' }, origin); }

  const lines = Array.isArray(body.items) ? body.items.slice(0, 30) : [];
  const items = [];
  const kitNames = [];
  let physSub = 0, freeShip = false, firstPhys = -1;
  for (const l of lines) {
    const p = catalog[l.id];
    if (!p) return json(400, { error: 'item', id: l.id }, origin);
    if (p.workshop) return json(400, { error: 'workshop_whatsapp', id: l.id }, origin);   // סדנאות מזמינים בוואטסאפ
    const qty = Math.floor(Number(l.qty));
    if (!(qty >= p.min && qty <= 2000)) return json(400, { error: 'qty', id: l.id }, origin);
    let unit = p.price, label = '';
    if (p.options.length) {
      const o = p.options[Number(l.opt) || 0];
      if (!o) return json(400, { error: 'option', id: l.id }, origin);
      unit = o.price; label = ' · ' + o.label;
      if (o.freeShip) freeShip = true;
    }
    if (l.engrave && p.engrave) { unit += p.engrave; label += ' · כולל חריטה אישית'; }
    kitNames.push(p.name + label + (qty > 1 ? ` ×${qty}` : ''));
    if (p.physical) { physSub += unit * qty; if (firstPhys < 0) firstPhys = items.length; }
    items.push({
      Item: { Name: (p.receiptName ? p.receiptName : p.name + label + (p.shipNote ? ' · ' + p.shipNote : '')).slice(0, 190), SKU: l.id },   // receiptName = הנוסח המדויק בקבלה
      Quantity: qty,
      UnitPrice: unit,
      Description: p.workshop ? `${qty} משתתפים` : '',
    });
  }
  if (!items.length) return json(400, { error: 'empty' }, origin);

  const orderId = newOrderId();   // נוצר בשרת: ייחודי ועד 12 תווים (אסמכתא ב-HFD)
  const d = body.details || {};
  let addr = '', address = null;
  if (physSub > 0 && d.delivery === 'home') {
    const a = d.address || {};
    const city = clean(a.city, 60), street = clean(a.street, 80), house = clean(a.house, 10);
    if (!city || !street || !house) return json(400, { error: 'address', message: 'חסרה כתובת למשלוח' }, origin);
    address = { city, street, house, entrance: clean(a.entrance, 5), floor: clean(a.floor, 5), apt: clean(a.apt, 8), note: clean(a.note, 120) };
    addr = `${street} ${house}${a.entrance ? ' כניסה ' + clean(a.entrance, 5) : ''}${a.floor ? ' קומה ' + clean(a.floor, 5) : ''}${a.apt ? ' דירה ' + clean(a.apt, 8) : ''}, ${city}${a.note ? ' (' + clean(a.note, 120) + ')' : ''}`;
    // מחיר מלא של סדנה ביתית כולל משלוח; באיסוף עצמי יש הנחה של 29 ₪. לכן במשלוח עד הבית
    // 29 ה-₪ הם חלק ממחיר הסדנה (יחידה אחת), ולא שורה נפרדת בקבלה.
    if (physSub < SHIP_FREE_OVER && !freeShip && firstPhys >= 0) {
      const it = items[firstPhys];
      if (it.Quantity > 1) { it.Quantity -= 1; items.splice(firstPhys, 0, { ...it, Quantity: 1, UnitPrice: it.UnitPrice + SHIP_PRICE }); }
      else it.UnitPrice += SHIP_PRICE;
    }
  }
  const desc = [
    `הזמנה מהאתר ${orderId}`,
    // פרטי משלוח/איסוף לא נכתבים בקבלה (הם שמורים בהזמנה, בלוח הניהול ובמייל)
    d.wsplace && `מקום הסדנה: ${clean(d.wsplace, 80)}`,
    d.wsdate && `תאריך הסדנה: ${clean(d.wsdate, 20)}`,
    d.wsnote && `הערות: ${clean(d.wsnote, 200)}`,
  ].filter(Boolean).join(' | ');

  const payload = {
    Credentials: { CompanyID: companyId, APIKey: apiKey },
    Customer: { Name: name, Phone: phone, EmailAddress: email },
    SendUpdateByEmailAddress: email,   // שליחת הקבלה ללקוח במייל אחרי התשלום
    Items: items,
    VATIncluded: true,
    Language: 0,
    ExternalIdentifier: orderId,
    DocumentDescription: desc.slice(0, 500),
    RedirectURL: `${site}/?paid=${encodeURIComponent(orderId)}#thanks`,
    CancelRedirectURL: `${site}/?cancel=1#shop`,
  };

  const total = items.reduce((s, i) => s + i.UnitPrice * i.Quantity, 0);
  const record = {
    id: orderId, created: new Date().toISOString(), status: 'pending', total,
    customer: { name, phone, email }, delivery: address ? 'home' : (physSub > 0 ? 'pickup' : 'none'), address,
    pickup: !address && physSub > 0 ? (['אריאל', 'איתמר'].includes(d.pickup) ? d.pickup : 'איתמר') : '',
    items: items.map((i) => `${i.Item.Name} ×${i.Quantity}`), kitNames,
    cart: lines.map((l) => ({ id: String(l.id).slice(0, 40), opt: Number(l.opt) || 0, qty: Math.floor(Number(l.qty)) || 1, engrave: !!l.engrave })),
    attrib: { src: clean(body.attrib?.src, 40).replace(/[<>"'`]/g, ''), camp: clean(body.attrib?.camp, 60).replace(/[<>"'`]/g, '') },
  };
  // אם דף התשלום לא נפתח: שומרים את ההזמנה כ"התשלום נכשל" ומודיעים לבעלי העסק, כדי שאפשר יהיה לחזור ללקוח
  const fail = async (status, err, message) => {
    record.status = 'failed'; record.failReason = String(message || err).slice(0, 200);
    try { await orders().setJSON(orderId, record); } catch (e) { console.log('blobs save failed', e.message); }
    try { await notifyFailed(record); } catch (e) { console.log('fail notify error', String(e.message || e).slice(0, 150)); }
    return json(status, { error: err, message, orderId }, origin);
  };

  let r, data;
  try {
    r = await fetch('https://api.sumit.co.il/billing/payments/beginredirect/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    data = await r.json();
  } catch (e) {
    return fail(502, 'sumit-unreachable', 'SUMIT לא זמין');
  }
  const url = data?.Data?.RedirectURL;
  console.log('sumit status', data?.Status, url ? 'ok' : ('error: ' + (data?.UserErrorMessage || data?.TechnicalErrorDetails || '')));
  if (!url) return fail(502, 'sumit', data?.UserErrorMessage || data?.TechnicalErrorDetails || 'שגיאה ביצירת התשלום');
  try { await orders().setJSON(orderId, record); } catch (e) { console.log('blobs save failed', e.message); }
  return json(200, { url, orderId }, origin);
};

export const config = { path: '/api/checkout' };
