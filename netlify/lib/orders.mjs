// לוגיקה משותפת: שמירת הזמנות, אימות תשלום מול SUMIT ופתיחת משלוח ב-HFD.
//
// משתני סביבה ב-Netlify (Keys and secrets):
//   SUMIT_COMPANY_ID, SUMIT_API_KEY   - SUMIT
//   HFD_TOKEN                         - הטוקן של HFD (סודי)
//   HFD_CLIENT_ID                     - מספר הלקוח ב-HFD
//   HFD_TEST_TOKEN (רשות)             - אם מוגדר, משלוחים נפתחים בסביבת הבדיקות של HFD (לקוח 3399). לא להשאיר מוגדר!
//                                       ולא באמת. למחוק אחרי הבדיקה.
//   HFD_STAGE_CODE (רשות)             - קוד שלב, אם HFD יבקשו
//   GMAIL_USER, GMAIL_APP_PASSWORD    - מייל התראה על כל הזמנה (סיסמת אפליקציה של גוגל, סודי)
//   NOTIFY_TO (רשות)                  - לאן לשלוח את ההתראה (אפשר כמה, מופרדים בפסיק). ברירת מחדל: GMAIL_USER
import { getStore } from '@netlify/blobs';
import nodemailer from 'nodemailer';
import { createHmac } from 'node:crypto';

export const orders = () => getStore({ name: 'orders', consistency: 'strong' });

export const newOrderId = () =>
  'OZ' + Date.now().toString(36).slice(-6).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase().padStart(2, '0');

const cut = (v, n) => String(v ?? '').trim().slice(0, n);

// ---------- SUMIT ----------
async function sumit(path, body) {
  const r = await fetch('https://api.sumit.co.il' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      Credentials: { CompanyID: Number(process.env.SUMIT_COMPANY_ID), APIKey: process.env.SUMIT_API_KEY },
      ...body,
    }),
  });
  const data = await r.json();
  if (!data?.Data) throw new Error('sumit ' + (data?.UserErrorMessage || data?.TechnicalErrorDetails || r.status));
  return data.Data;
}

// מחפש תשלום תקין ב-SUMIT לפי מספר ההזמנה (ExternalIdentifier). עובד גם לביט וגם כשהלקוח סגר את הדף.
export async function listPayments(fromDate) {
  const out = [];
  for (let i = 0; i < 5; i++) {
    const d = await sumit('/billing/payments/list/', { Date_From: fromDate.toISOString(), Date_To: new Date(Date.now() + 3600e3).toISOString(), Valid: true, StartIndex: i * 1000 });
    out.push(...(d?.Payments || []));
    if (!d?.HasNextPage) break;
  }
  return out;
}

export async function findPayment(order, paymentId) {
  if (paymentId) {
    const d = await sumit('/billing/payments/get/', { PaymentID: Number(paymentId) });
    const p = d?.Payment;
    if (p && p.ValidPayment && p.ExternalIdentifier === order.id) return p;
  }
  const list = await listPayments(new Date(new Date(order.created).getTime() - 3600e3));
  return list.find((p) => p.ValidPayment && p.ExternalIdentifier === order.id) || null;
}

// ---------- HFD ----------
export async function createShipment(order, payment) {
  const test = !!process.env.HFD_TEST_TOKEN;
  const base = test ? 'https://api-test.hfd.co.il/rest/v2' : 'https://api.hfd.co.il/rest/v2';
  const token = test ? process.env.HFD_TEST_TOKEN : process.env.HFD_TOKEN;
  const client = test ? 3399 : Number(process.env.HFD_CLIENT_ID);
  if (!token || !client) throw new Error('hfd not configured');
  const a = order.address, c = order.customer;
  const body = {
    clientNumber: client,
    mesiraIsuf: 'מסירה',
    shipmentTypeCode: 35,
    cargoTypeHaloch: 10,
    packsHaloch: '1',
    ordererName: 'אומנות',
    nameTo: cut(c.name, 20),
    cityName: cut(a.city, 30),
    streetName: cut(a.street, 30),
    houseNum: cut(a.house, 5),
    entrance: cut(a.entrance, 1),
    floor: cut(a.floor, 2),
    apartment: cut(a.apt, 4),
    telFirst: cut(String(c.phone).replace(/[^\d+]/g, ''), 20),
    addressRemarks: cut(a.note, 70),
    shipmentRemarks: cut('ערכה מעץ זית · אומנות ארץ ישראלית', 80),
    referenceNum1: cut(order.id, 12),
    referenceNum2: cut(payment ? 'SUMIT' + payment.ID : '', 50),
    email: cut(c.email, 100),
    productsPrice: order.total,
    productPriceCurrency: 'ILS',
  };
  if (process.env.HFD_STAGE_CODE) body.stageCode = Number(process.env.HFD_STAGE_CODE);
  const r = await fetch(base + '/shipments/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let d; try { d = JSON.parse(text); } catch { throw new Error('hfd ' + r.status + ' ' + text.slice(0, 200)); }
  const num = Number(d.shipmentNumber) || Number(d.existingShipmentNumber);   // 500/600 = כבר נפתח משלוח עם אותה אסמכתא
  if (!num) throw new Error('hfd ' + (d.errorCode || r.status) + ' ' + (d.errorMessage || text.slice(0, 200)));
  return { number: num, rand: d.randNumber || '', test, line: d.deliveryLine, area: d.deliveryArea };
}

// מדבקת משלוח (PDF 10x10) מ-HFD
export async function getLabel(order) {
  const test = !!order.shipment?.test;
  const base = test ? 'https://api-test.hfd.co.il/rest/v2' : 'https://api.hfd.co.il/rest/v2';
  const token = test ? process.env.HFD_TEST_TOKEN : process.env.HFD_TOKEN;
  if (!token || !order.shipment?.number) throw new Error('no shipment');
  const r = await fetch(`${base}/shipments/${order.shipment.number}/label`, { headers: { Authorization: 'Bearer ' + token } });
  const buf = Buffer.from(await r.arrayBuffer());
  if (!r.ok || buf.subarray(0, 4).toString() !== '%PDF') throw new Error('label ' + r.status + ' ' + buf.subarray(0, 120).toString());
  return buf;
}
// קישור קבוע להדפסת המדבקה (חתום, כך שאי אפשר לנחש קישורים של הזמנות אחרות)
export const labelSig = (id) => createHmac('sha256', String(process.env.HFD_TOKEN || process.env.SUMIT_API_KEY)).update('label:' + id).digest('hex').slice(0, 24);
export const labelUrl = (id) => `https://israeli-art.netlify.app/api/label?o=${encodeURIComponent(id)}&s=${labelSig(id)}`;

// ---------- מייל התראה לבעלי העסק ----------
export const notifyEnabled = () => !!(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD);
const NOTIFY_SINCE = Date.parse('2026-12-19T18:00:00Z');   // לא לשלוח התראות על הזמנות ישנות
export const needsNotify = (o) => (o.status === 'paid' || o.status === 'amount-mismatch') && !o.notified && (o.notifyTries || 0) < 5 && Date.parse(o.created) > NOTIFY_SINCE && notifyEnabled();
export async function notifyOwner(order, opts = {}) {
  const user = process.env.GMAIL_USER, pass = String(process.env.GMAIL_APP_PASSWORD).replace(/\s/g, '');
  const to = process.env.NOTIFY_TO || user;
  const c = order.customer || {}, a = order.address;
  const ship = order.delivery === 'home'
    ? `משלוח עד הבית: ${a.street} ${a.house}${a.entrance ? ' כניסה ' + a.entrance : ''}${a.floor ? ' קומה ' + a.floor : ''}${a.apt ? ' דירה ' + a.apt : ''}, ${a.city}${a.note ? ' (' + a.note + ')' : ''}`
      + (order.shipment ? `\nמשלוח HFD נפתח: ${order.shipment.number}${order.shipment.test ? ' (בדיקה)' : ''}` : `\n⚠️ משלוח HFD עדיין לא נפתח${order.shipError ? ': ' + order.shipError : ''} (המערכת תנסה שוב אוטומטית)`)
    : order.delivery === 'pickup' ? `איסוף עצמי: ${PICKUP_ADDR[order.pickup] || order.pickup || 'איתמר'} (הלקוח קיבל קישור לוואטסאפ של טליה לתיאום)` : '';
  const warn = order.status === 'amount-mismatch' ? `⚠️ הסכום ששולם (${order.payment?.amount} ₪) לא תואם להזמנה (${order.total} ₪). לבדוק ב-SUMIT!\n\n` : '';
  const attachments = [];
  let labelLine = '';
  if (order.shipment) {
    labelLine = `\n\n🖨️ להדפסת מדבקת המשלוח: ${labelUrl(order.id)}`;
    try { attachments.push({ filename: `מדבקה-${order.id}.pdf`, content: await getLabel(order), contentType: 'application/pdf' }); labelLine += '\n(המדבקה מצורפת גם כקובץ PDF למייל הזה)'; }
    catch (e) { console.log('label fetch failed', order.id, String(e.message || e).slice(0, 200)); }
  }
  const text = `${warn}הזמנה חדשה באתר: ${order.id}
סה"כ: ${order.total} ₪

לקוח: ${c.name}
טלפון: ${c.phone}
אימייל: ${c.email}

מה הוזמן:
${(order.items || []).map((i) => '• ' + i).join('\n')}

${ship}

הקבלה נמצאת ב-SUMIT, תחת "מסמכים".${labelLine}`;
  const t = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
  await t.sendMail({
    attachments,
    from: `"אומנות ארץ ישראלית · האתר" <${user}>`, to,
    subject: opts.subject || `${warn ? '⚠️ ' : '🛒 '}הזמנה חדשה ${order.id} · ${order.total} ₪ · ${c.name}`,
    text, replyTo: c.email || undefined,
  });
}

// ---------- התראה לבעלי העסק: לקוח ניסה לשלם ודף התשלום לא נפתח ----------
export async function notifyFailed(order) {
  if (!notifyEnabled()) return;
  const user = process.env.GMAIL_USER, pass = String(process.env.GMAIL_APP_PASSWORD).replace(/\s/g, '');
  const c = order.customer || {}, a = order.address;
  const ship = order.delivery === 'home' ? `משלוח עד הבית: ${a.street} ${a.house}${a.apt ? ' דירה ' + a.apt : ''}, ${a.city}` : order.delivery === 'pickup' ? `איסוף עצמי: ${order.pickup}` : '';
  const wa = 'https://wa.me/972' + String(c.phone || '').replace(/\D/g, '').replace(/^0/, '');
  const t = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
  await t.sendMail({
    from: `"אומנות ארץ ישראלית · האתר" <${user}>`, to: process.env.NOTIFY_TO || user, replyTo: c.email || undefined,
    subject: `⚠️ לקוח ניסה לשלם והתשלום לא נפתח · ${order.id} · ${c.name}`,
    text: `לקוח ניסה לשלם באתר, אבל דף התשלום של SUMIT לא נפתח.\nכדאי לחזור אליו.\n\nמספר הזמנה: ${order.id}\nסה"כ: ${order.total} ₪\n\nלקוח: ${c.name}\nטלפון: ${c.phone}\nוואטסאפ: ${wa}\nאימייל: ${c.email}\n\nמה הוזמן:\n${(order.items || []).map((i) => '• ' + i).join('\n')}\n\n${ship}\n\nסיבת התקלה: ${order.failReason || ''}\n\nההזמנה שמורה גם בלוח הניהול, תחת "לא שולמו".`,
  });
}

// ---------- מייל ללקוח: אישור הזמנה + הקבלה מ-SUMIT ----------
const CUSTOMER_SINCE = Date.parse('2026-12-23T21:30:00Z');   // שליחה אוטומטית רק להזמנות מעכשיו. הזמנות ישנות: כפתור בלוח הניהול
const BIZ_WA = '972584560012', BIZ_PHONE = '058-456-0012';
const TALYA_WA = '972584560012';
export const PICKUP_ADDR = { 'אריאל': 'אריאל, המוריה 23 דירה 13', 'איתמר': 'איתמר 178' };
export const needsCustomerMail = (o) => o.status === 'paid' && !o.customerMailed && (o.customerTries || 0) < 4
  && Date.parse(o.created) > CUSTOMER_SINCE && !!o.customer?.email && notifyEnabled();

// הקבלה כ-PDF מ-SUMIT לפי מספר המסמך שנוצר בתשלום
// SUMIT לא תמיד מחזיר את מספר המסמך עם התשלום: מחפשים את הקבלה ברשימת המסמכים לפי "הזמנה מהאתר OZ…" בתיאור
export async function findDocId(order) {
  const t = Date.parse(order.paidAt || order.created);
  const d = await sumit('/accounting/documents/list/', { DateFrom: new Date(t - 2 * 864e5).toISOString(), DateTo: new Date(Date.now() + 864e5).toISOString() });
  const hit = (d.Documents || []).find((x) => String(x.Description || '').includes(order.id) && Number(x.DocumentValue || 0) > 0);
  return hit ? hit.DocumentID : null;
}
export async function getReceiptPdf(order) {
  let doc = order.payment?.doc;
  if (!doc && order.payment) { doc = await findDocId(order); if (doc) order.payment.doc = doc; }
  if (!doc) throw new Error('no document id');
  const r = await fetch('https://api.sumit.co.il/accounting/documents/getpdf/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ Credentials: { CompanyID: Number(process.env.SUMIT_COMPANY_ID), APIKey: process.env.SUMIT_API_KEY }, DocumentID: Number(doc), Original: false }),
  });
  const buf = Buffer.from(await r.arrayBuffer());
  if (!r.ok || buf.subarray(0, 4).toString() !== '%PDF') throw new Error('getpdf ' + r.status + ' ' + buf.subarray(0, 200).toString().replace(/\s+/g, ' '));
  return buf;
}

const escH = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// force: לשלוח גם בלי קבלה מצורפת (אחרי כמה ניסיונות, או מלוח הניהול)
export async function mailCustomer(order, { force = false } = {}) {
  const user = process.env.GMAIL_USER, pass = String(process.env.GMAIL_APP_PASSWORD).replace(/\s/g, '');
  const c = order.customer || {}, a = order.address;
  let pdf = null;
  try { pdf = await getReceiptPdf(order); } catch (e) { console.log('receipt pdf failed', order.id, String(e.message || e).slice(0, 200)); if (!force) throw e; }

  // מה הוזמן (מאחד שורות זהות, בלי מחירים: המחירים מופיעים בקבלה)
  const agg = {};
  for (const s of order.items || []) { const m = String(s).match(/^(.*) ×(\d+)$/); const n = m ? m[1] : s; agg[n] = (agg[n] || 0) + (m ? +m[2] : 1); }
  const lines = Object.entries(agg).map(([n, q]) => q > 1 ? `${n} (×${q})` : n);
  const lamp = lines.some((l) => l.includes('גופי תאורה'));
  const kits = (order.kitNames && order.kitNames.length ? order.kitNames : lines).join(', ');

  let ship = [], waPick = '';
  if (order.delivery === 'home') {
    const addr = `${a.street} ${a.house}${a.entrance ? ' כניסה ' + a.entrance : ''}${a.floor ? ' קומה ' + a.floor : ''}${a.apt ? ' דירה ' + a.apt : ''}, ${a.city}`;
    ship = [
      `📦 משלוח עד הבית, לכתובת: ${addr}`,
      lamp ? 'זמן אספקה: עד 18 ימי עסקים במבצע ההשקה של ערכת גופי התאורה (מחוץ למבצע: עד 14 ימי עסקים).' : 'זמן אספקה: עד 14 ימי עסקים.',
      'המשלוח יוצא עם חברת השליחויות HFD. בדרך כלל השליחים שולחים הודעה לפני ההגעה.',
      'אם הכתובת לא נכונה או שצריך לשנות משהו, כתבו לנו בהקדם.',
    ];
  } else if (order.delivery === 'pickup') {
    const place = order.pickup || 'איתמר';
    ship = [
      `📍 בחרתם איסוף עצמי מ${PICKUP_ADDR[place] || place}`,
      'לתיאום איסוף החבילה שלחו הודעת וואטסאפ לטליה:',
    ];
    const msg = `היי טליה, רכשתי באתר ${kits}.\nמספר הזמנה: ${order.id}\nעל שם: ${c.name || ''}\nטלפון: ${c.phone || ''}\nבחרתי איסוף עצמי מ${place}, אשמח לתאם איתך מתי אפשר לאסוף 🙂`;
    waPick = `https://wa.me/${TALYA_WA}?text=${encodeURIComponent(msg)}`;
  }
  const receiptLine = pdf ? '🧾 הקבלה מצורפת למייל הזה כקובץ PDF.' : '🧾 הקבלה תישלח אליכם בנפרד. אם לא הגיעה, כתבו לנו ונשלח שוב.';

  const text = `כיף שבחרתם לעצור רגע וליצור. 🌿
ההזמנה התקבלה והתשלום אושר.

מספר הזמנה: ${order.id}

מה הזמנתם:
${lines.map((l) => '• ' + l).join('\n')}

${ship.join('\n')}${waPick ? '\n' + waPick : ''}

${receiptLine}

לכל שאלה אפשר להשיב למייל הזה, או לכתוב לנו בוואטסאפ: https://wa.me/${BIZ_WA} (${BIZ_PHONE})

שמחים שבחרתם בנו,
אלקנה וטליה
אומנות ארץ ישראלית
https://israeli-art.co.il`;

  const btn = (href, label, bg) => `<a href="${escH(href)}" style="display:inline-block;background:${bg};color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:bold">${label}</a>`;
  const html = `<div dir="rtl" style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.6;color:#3b2a1e;max-width:560px;margin:auto">
<div style="background:#5a3e2b;color:#fff;padding:18px 22px;border-radius:12px 12px 0 0"><div style="font-size:22px;font-weight:bold">כיף שבחרתם לעצור רגע וליצור 🌿</div><div style="opacity:.85">אומנות ארץ ישראלית</div></div>
<div style="border:1px solid #e6dccf;border-top:0;padding:20px 22px;border-radius:0 0 12px 12px;background:#fffdf9">
<p>ההזמנה התקבלה והתשלום אושר.</p>
<p style="background:#f4ede3;padding:10px 14px;border-radius:8px"><b>מספר הזמנה:</b> ${escH(order.id)}</p>
<p><b>מה הזמנתם:</b></p><ul style="margin-top:0">${lines.map((l) => `<li>${escH(l)}</li>`).join('')}</ul>
${ship.length ? `<p>${ship.map((l, i) => i ? escH(l) : `<b>${escH(l)}</b>`).join('<br>')}</p>` : ''}
${waPick ? `<p>${btn(waPick, 'לתיאום האיסוף עם טליה בוואטסאפ', '#25d366')}</p>` : ''}
<p>${escH(receiptLine)}</p>
<p>לכל שאלה אפשר להשיב למייל הזה, או לכתוב לנו בוואטסאפ:</p>
<p>${btn('https://wa.me/' + BIZ_WA, 'כתבו לנו בוואטסאפ', '#5a3e2b')} &nbsp;${BIZ_PHONE}</p>
<p style="margin-top:22px">שמחים שבחרתם בנו,<br>אלקנה וטליה<br><a href="https://israeli-art.co.il" style="color:#5a3e2b">אומנות ארץ ישראלית</a></p>
</div></div>`;

  const t = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
  await t.sendMail({
    from: `"אומנות ארץ ישראלית" <${user}>`, to: c.email, replyTo: user,
    subject: 'כיף שבחרתם להאט - אומנות ארץ ישראלית',
    text, html,
    attachments: pdf ? [{ filename: `קבלה-${order.id}.pdf`, content: pdf, contentType: 'application/pdf' }] : [],
  });
  return { withReceipt: !!pdf };
}

// ---------- תזכורת לעגלה נטושה: מייל אחד בלבד, 3 שעות אחרי שהתחילו הזמנה ולא שילמו ----------
const ABANDON_SINCE = Date.parse('2026-12-27T13:40:00Z');
export function needsAbandonMail(o) {
  const t = Date.parse(o.created), age = Date.now() - t;
  const own = [process.env.GMAIL_USER, ...String(process.env.NOTIFY_TO || '').split(',')].map((x) => String(x || '').trim().toLowerCase());
  return (o.status === 'pending' || o.status === 'failed') && !o.abandonMailed && (o.abandonTries || 0) < 3
    && t > ABANDON_SINCE && age > 3 * 3600e3 && age < 48 * 3600e3
    && !!o.customer?.email && !own.includes(String(o.customer.email).toLowerCase()) && notifyEnabled();
}
export async function mailAbandoned(order) {
  const user = process.env.GMAIL_USER, pass = String(process.env.GMAIL_APP_PASSWORD).replace(/\s/g, '');
  const c = order.customer || {};
  const first = String(c.name || '').trim().split(/\s+/)[0] || '';
  const what = (order.kitNames && order.kitNames.length ? order.kitNames : (order.items || []).filter((i) => !/משלוח/.test(i))).map((x) => String(x).replace(/ ×1$/, ''));
  const cart = (order.cart || []).map((l) => `${l.id}~${l.opt || 0}~${l.qty || 1}${l.engrave ? '~e' : ''}`).join('_');
  const link = 'https://israeli-art.co.il/?utm_source=email&utm_medium=reminder&utm_campaign=' + encodeURIComponent('תזכורת עגלה') + (cart ? '&cart=' + encodeURIComponent(cart) : '#shop');
  const waTxt = `היי, התחלתי הזמנה באתר (${order.id}) ולא הצלחתי להשלים אותה. אפשר עזרה?`;
  const waLink = `https://wa.me/${BIZ_WA}?text=${encodeURIComponent(waTxt)}`;
  const text = `היי ${first},

ראינו שהתחלתם הזמנה באתר ולא הספקתם להשלים את התשלום:
${what.map((w) => '• ' + w).join('\n')}

אם תרצו להשלים אותה, הסל שלכם מחכה כאן:
${link}

נתקלתם בבעיה בתשלום, או שיש לכם שאלה? כתבו לנו בוואטסאפ ונשמח לעזור:
${waLink}

אלקנה וטליה
אומנות ארץ ישראלית

זו תזכורת חד-פעמית על ההזמנה שהתחלתם, ולא נשלח לכם עליה מיילים נוספים.`;
  const btn = (href, label, bg) => `<a href="${escH(href)}" style="display:inline-block;background:${bg};color:#fff;text-decoration:none;padding:11px 20px;border-radius:8px;font-weight:bold">${label}</a>`;
  const html = `<div dir="rtl" style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.6;color:#3b2a1e;max-width:560px;margin:auto">
<div style="background:#5a3e2b;color:#fff;padding:18px 22px;border-radius:12px 12px 0 0"><div style="font-size:21px;font-weight:bold">הסל שלכם מחכה לכם 🌿</div><div style="opacity:.85">אומנות ארץ ישראלית</div></div>
<div style="border:1px solid #e6dccf;border-top:0;padding:20px 22px;border-radius:0 0 12px 12px;background:#fffdf9">
<p>היי ${escH(first)},<br>ראינו שהתחלתם הזמנה באתר ולא הספקתם להשלים את התשלום:</p>
<ul style="margin-top:0">${what.map((w) => `<li>${escH(w)}</li>`).join('')}</ul>
<p>${btn(link, 'להשלמת ההזמנה', '#5a3e2b')}</p>
<p>נתקלתם בבעיה בתשלום, או שיש לכם שאלה? נשמח לעזור:</p>
<p>${btn(waLink, 'כתבו לנו בוואטסאפ', '#25d366')}</p>
<p style="margin-top:22px">אלקנה וטליה<br>אומנות ארץ ישראלית</p>
<p style="font-size:12px;color:#998">זו תזכורת חד-פעמית על ההזמנה שהתחלתם, ולא נשלח לכם עליה מיילים נוספים.</p>
</div></div>`;
  const t = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
  await t.sendMail({ from: `"אומנות ארץ ישראלית" <${user}>`, to: c.email, replyTo: user, subject: 'הסל שלכם מחכה לכם 🌿 · אומנות ארץ ישראלית', text, html });
}

// ---------- תהליך מלא להזמנה אחת ----------
// מחזיר את ההזמנה המעודכנת. בטוח להריץ כמה פעמים (לא יפתח שני משלוחים).
export async function processOrder(id, paymentId, knownPayment) {
  const store = orders();
  const order = await store.get(id, { type: 'json' });
  if (!order) return null;
  if (order.status === 'pending') {
    const p = knownPayment !== undefined ? knownPayment : await findPayment(order, paymentId);
    if (!p) return order;
    if (Math.abs(Number(p.Amount) - order.total) > 0.5) {
      order.status = 'amount-mismatch'; order.payment = { id: p.ID, amount: p.Amount };
      await store.setJSON(id, order); console.log('amount mismatch', id, p.Amount, order.total);
    } else {
    order.status = 'paid'; order.paidAt = new Date().toISOString(); order.payment = { id: p.ID, amount: p.Amount, doc: p.DocumentID };
    await store.setJSON(id, order);
    console.log('paid', id);
    }
  }
  if (order.status === 'paid' && order.delivery === 'home' && !order.shipment) {
    try {
      order.shipment = await createShipment(order, order.payment && { ID: order.payment.id });
      order.shipError = undefined;
      console.log('hfd shipment', id, order.shipment.number, order.shipment.test ? '(TEST)' : '');
    } catch (e) {
      order.shipError = String(e.message || e).slice(0, 300);
      order.shipTries = (order.shipTries || 0) + 1;
      console.log('hfd error', id, order.shipError);
    }
    await store.setJSON(id, order);
  }
  if (needsNotify(order)) {
    try { await notifyOwner(order); order.notified = new Date().toISOString(); if (order.shipment) order.labelMailed = true; console.log('notified', id); }
    catch (e) { order.notifyTries = (order.notifyTries || 0) + 1; console.log('notify error', id, String(e.message || e).slice(0, 200)); }
    await store.setJSON(id, order);
  } else if (order.notified && order.shipment && !order.labelMailed && notifyEnabled()) {
    // המשלוח נפתח רק בניסיון חוזר: שולחים מייל המשך עם המדבקה
    try { await notifyOwner(order, { subject: `🖨️ מדבקת משלוח מוכנה · ${order.id} · ${order.customer?.name || ''}` }); order.labelMailed = true; }
    catch (e) { console.log('label mail error', id, String(e.message || e).slice(0, 200)); order.labelMailed = 'failed'; }
    await store.setJSON(id, order);
  }
  if (needsCustomerMail(order)) {
    // מנסים עד 3 פעמים עם הקבלה מצורפת; בפעם הרביעית שולחים בלי קבלה (כדי שהלקוח יקבל לפחות אישור)
    try { const r = await mailCustomer(order, { force: (order.customerTries || 0) >= 3 }); order.customerMailed = new Date().toISOString(); order.customerReceipt = r.withReceipt; console.log('customer mailed', id, r.withReceipt ? 'with receipt' : 'NO receipt'); }
    catch (e) { order.customerTries = (order.customerTries || 0) + 1; order.customerError = String(e.message || e).slice(0, 200); console.log('customer mail error', id, order.customerError); }
    await store.setJSON(id, order);
  }
  return order;
}
