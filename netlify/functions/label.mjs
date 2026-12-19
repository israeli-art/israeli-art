// מחזיר את מדבקת המשלוח של HFD (PDF) להזמנה, לפי קישור חתום שנשלח במייל ההתראה.
import { orders, getLabel, labelSig } from '../lib/orders.mjs';
import { timingSafeEqual } from 'node:crypto';

const page = (msg, status = 400) => new Response(`<!doctype html><meta charset="utf-8"><body dir="rtl" style="font-family:sans-serif;padding:30px">${msg}</body>`,
  { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", 'X-Robots-Tag': 'noindex' } });

export default async (req) => {
  const u = new URL(req.url);
  const id = (u.searchParams.get('o') || '').slice(0, 20), sig = u.searchParams.get('s') || '';
  const want = labelSig(id);
  if (!id || sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return page('קישור לא תקין.', 403);
  const order = await orders().get(id, { type: 'json' });
  if (!order?.shipment) return page('עדיין לא נפתח משלוח להזמנה הזו. המערכת מנסה שוב כל 20 דקות.', 404);
  try {
    const pdf = await getLabel(order);
    return new Response(pdf, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="label-${id}.pdf"`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' } });
  } catch (e) {
    console.log('label error', id, e.message);
    return page('לא הצלחנו להביא את המדבקה מ-HFD כרגע. נסו שוב בעוד כמה דקות, או הדפיסו אותה מאזור הלקוחות של HFD לפי מספר משלוח ' + order.shipment.number + '.', 502);
  }
};

export const config = { path: '/api/label' };
