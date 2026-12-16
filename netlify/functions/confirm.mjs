// נקרא מדף התודה אחרי תשלום: מאמת מול SUMIT ופותח משלוח ב-HFD (אם נבחר משלוח עד הבית).
// ללקוח לא מוחזר שום מידע אישי, רק סטטוס כללי.
import { processOrder } from '../lib/orders.mjs';

const H = { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };

export default async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: H });
  if (req.method !== 'POST') return new Response('{}', { status: 405, headers: H });
  let b = {};
  try { b = await req.json(); } catch {}
  const id = String(b.orderId || '').replace(/[^A-Z0-9]/gi, '').slice(0, 12);
  const pid = String(b.paymentId || '').replace(/\D/g, '').slice(0, 15);
  if (!id) return new Response('{"status":"bad"}', { status: 400, headers: H });
  try {
    const o = await processOrder(id, pid || undefined);
    return new Response(JSON.stringify({ status: o ? o.status : 'unknown' }), { status: 200, headers: H });
  } catch (e) {
    console.log('confirm error', id, e.message);
    return new Response('{"status":"later"}', { status: 200, headers: H });   // הבדיקה התקופתית תשלים
  }
};

export const config = { path: '/api/confirm' };
