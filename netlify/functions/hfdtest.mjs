// בדיקה חד-פעמית של החיבור ל-HFD. למחוק אחרי שהבדיקה עברה. (deploy 2)
// 1) בסביבת הבדיקות של HFD (רק אם HFD_TEST_TOKEN מוגדר): פותח משלוח דמה.
// 2) בסביבה האמיתית: רק בודק שהטוקן מתקבל (שאילתת מעקב על מספר לא קיים). לא פותח משלוח אמיתי.
import { createShipment } from '../lib/orders.mjs';

export default async () => {
  const out = {};
  if (process.env.HFD_TEST_TOKEN) {
    try {
      out.test = await createShipment({
        id: 'TEST' + Date.now().toString(36).slice(-6).toUpperCase(), total: 1,
        customer: { name: 'בדיקה', phone: '0500000000', email: 'test@example.com' },
        address: { city: 'תל אביב', street: 'דיזנגוף', house: '114', apt: '5' },
      });
    } catch (e) { out.test = { error: e.message }; }
  } else out.test = 'HFD_TEST_TOKEN not set';
  try {
    const r = await fetch('https://api.hfd.co.il/rest/v2/shipments/1', { headers: { Authorization: 'Bearer ' + process.env.HFD_TOKEN } });
    out.prodAuth = { status: r.status, tokenAccepted: r.status !== 401 && r.status !== 403 };
  } catch (e) { out.prodAuth = { error: e.message }; }
  out.clientId = process.env.HFD_CLIENT_ID || 'missing';
  return new Response(JSON.stringify(out, null, 1), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
};

export const config = { path: '/api/hfdtest' };
