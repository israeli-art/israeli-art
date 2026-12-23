// רץ אוטומטית כל 20 דקות (קורא ל-SUMIT רק כשיש הזמנה חדשה שעוד לא שולמה): משלים הזמנות ששולמו אבל הלקוח לא חזר לאתר (סגר את הדף, שילם בביט וכו'),
// ומנסה שוב לפתוח משלוח אם HFD נכשל.
import { orders, listPayments, processOrder, needsNotify, needsCustomerMail } from '../lib/orders.mjs';

export default async () => {
  const store = orders();
  const { blobs } = await store.list();
  const since = Date.now() - 3 * 24 * 3600e3;
  const open = [];
  for (const { key } of blobs) {
    const o = await store.get(key, { type: 'json' });
    if (!o || new Date(o.created).getTime() < since) continue;
    // הזמנה שלא שולמה נבדקת מול SUMIT רק ב-3 השעות הראשונות (חוסך קריאות API; עגלה נטושה לא תשולם אחר כך)
    const fresh = Date.now() - new Date(o.created).getTime() < 3 * 3600e3;
    if ((o.status === 'pending' && fresh) || (o.status === 'paid' && o.delivery === 'home' && !o.shipment && (o.shipTries || 0) < 6)
        || needsNotify(o) || needsCustomerMail(o)) open.push(o);
  }
  if (!open.length) return;
  const pending = open.filter((o) => o.status === 'pending');
  let pays = [];
  if (pending.length) {
    const oldest = Math.min(...pending.map((o) => new Date(o.created).getTime()));
    pays = await listPayments(new Date(oldest - 3600e3));
  }
  for (const o of open) {
    const p = o.status === 'pending' ? (pays.find((x) => x.ExternalIdentifier === o.id) || null) : null;
    if (o.status === 'pending' && !p) continue;
    try { await processOrder(o.id, undefined, p); } catch (e) { console.log('sweep error', o.id, e.message); }
  }
};

export const config = { schedule: '*/20 * * * *' };
