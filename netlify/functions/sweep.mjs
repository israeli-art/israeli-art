// רץ אוטומטית כל 20 דקות (קורא ל-SUMIT רק כשיש הזמנה חדשה שעוד לא שולמה): משלים הזמנות ששולמו אבל הלקוח לא חזר לאתר (סגר את הדף, שילם בביט וכו'),
// ומנסה שוב לפתוח משלוח אם HFD נכשל.
import { orders, listPayments, processOrder, needsNotify, needsCustomerMail, needsAbandonMail, mailAbandoned, findPayment } from '../lib/orders.mjs';

export default async () => {
  const store = orders();
  const { blobs } = await store.list();
  const since = Date.now() - 3 * 24 * 3600e3;
  const open = [], all = [];
  for (const { key } of blobs) {
    const o = await store.get(key, { type: 'json' });
    if (!o || new Date(o.created).getTime() < since) continue;
    all.push(o);
    // הזמנה שלא שולמה נבדקת מול SUMIT רק ב-3 השעות הראשונות (חוסך קריאות API; עגלה נטושה לא תשולם אחר כך)
    const fresh = Date.now() - new Date(o.created).getTime() < 3 * 3600e3;
    if ((o.status === 'pending' && fresh) || (o.status === 'paid' && o.delivery === 'home' && !o.shipment && (o.shipTries || 0) < 6)
        || needsNotify(o) || needsCustomerMail(o)) open.push(o);
  }
  await abandoned(store, all);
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

// עגלות נטושות: מייל תזכורת אחד, אחרי 3 שעות. לא שולחים אם הלקוח כבר הזמין ושילם אחר כך, או אם התשלום בכל זאת עבר ב-SUMIT.
async function abandoned(store, all) {
  const key = (o) => [String(o.customer?.email || '').toLowerCase(), String(o.customer?.phone || '').replace(/\D/g, '')];
  const done = all.filter((o) => ['paid', 'amount-mismatch', 'manual'].includes(o.status));
  const sentTo = new Set(all.filter((o) => o.abandonMailed).map((o) => String(o.customer?.email || '').toLowerCase()));
  const cands = all.filter(needsAbandonMail).sort((a, b) => Date.parse(b.created) - Date.parse(a.created));
  for (const o of cands.slice(0, 10)) {
    const [em, ph] = key(o);
    const bought = done.some((d) => { const [e2, p2] = key(d); return Date.parse(d.created) >= Date.parse(o.created) - 600e3 && ((em && e2 === em) || (ph && p2 === ph)); });
    if (bought || sentTo.has(em)) { o.abandonMailed = 'skipped'; await store.setJSON(o.id, o); continue; }
    try {
      if (o.status === 'pending' && await findPayment(o)) { o.abandonMailed = 'skipped-paid'; await store.setJSON(o.id, o); continue; }
      await mailAbandoned(o);
      o.abandonMailed = new Date().toISOString(); sentTo.add(em);
      console.log('abandon mailed', o.id);
    } catch (e) { o.abandonTries = (o.abandonTries || 0) + 1; console.log('abandon error', o.id, String(e.message || e).slice(0, 150)); }
    await store.setJSON(o.id, o);
  }
}
