// redeploy: NOTIFY_TO updated 2026-12-24
// בדיקה: שולח מייל בדיקה לבעלי העסק בלבד (ל-GMAIL_USER / NOTIFY_TO), לכל היותר פעם ב-10 דקות.
import { orders, notifyEnabled } from '../lib/orders.mjs';
import nodemailer from 'nodemailer';

const page = (msg, status = 200) => new Response(`<!doctype html><meta charset="utf-8"><body dir="rtl" style="font-family:sans-serif;padding:30px;font-size:18px">${msg}</body>`,
  { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", 'X-Robots-Tag': 'noindex' } });

export default async () => {
  if (!notifyEnabled()) return page('חסרים GMAIL_USER או GMAIL_APP_PASSWORD ב-Netlify.', 500);
  const store = orders();
  const last = await store.get('_notify_test', { type: 'json' }).catch(() => null);
  if (last && Date.now() - last.t < 10 * 60e3) return page('מייל בדיקה כבר נשלח לפני פחות מ-10 דקות. בדקו את תיבת הדואר (וגם בספאם).');
  const user = process.env.GMAIL_USER, to = process.env.NOTIFY_TO || user;
  try {
    const t = nodemailer.createTransport({ service: 'gmail', auth: { user, pass: String(process.env.GMAIL_APP_PASSWORD).replace(/\s/g, '') } });
    await t.sendMail({ from: `"אומנות ארץ ישראלית · האתר" <${user}>`, to, subject: '✅ בדיקה: התראות הזמנה מהאתר עובדות',
      text: 'זה מייל בדיקה מהאתר israeli-art.co.il.\nמעכשיו על כל הזמנה ששולמה יגיע אליכם מייל כזה, עם פרטי הלקוח, מה הוזמן, ומדבקת משלוח להדפסה כשיש משלוח עד הבית.' });
    await store.setJSON('_notify_test', { t: Date.now() });
    return page('✅ מייל בדיקה נשלח אל ' + to.replace(/</g, '') + '. בדקו את תיבת הדואר.');
  } catch (e) {
    console.log('notify test error', e.message);
    return page('❌ השליחה נכשלה: ' + String(e.message || e).replace(/</g, '').slice(0, 200) + '<br><br>בדרך כלל זה אומר שסיסמת האפליקציה לא הודבקה נכון.', 500);
  }
};

export const config = { path: '/api/notify-test' };
