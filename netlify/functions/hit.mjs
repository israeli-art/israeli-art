// מקבל "פינג" קטן מהאתר על כל כניסה/פעולה ומעדכן את המונים של היום.
// נשלח עם navigator.sendBeacon כטקסט, ולכן אין צורך ב-CORS preflight.
import { stats, dayKey, emptyDay, bump } from '../lib/stats.mjs';

const ALLOWED_EV = new Set(['view', 'product', 'add_to_cart', 'begin_checkout', 'whatsapp']);
const clean = (v, n = 40) => String(v ?? '').replace(/[<>"'`\\]/g, '').trim().slice(0, n);

export default async (req) => {
  const ok = new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*' } });
  if (req.method !== 'POST') return ok;
  const origin = req.headers.get('origin') || '';
  if (origin && !/^https:\/\/(www\.)?israeli-art\.co\.il$/.test(origin)) return ok;   // רק מהאתר האמיתי
  let b;
  try { b = JSON.parse((await req.text()).slice(0, 2000)); } catch { return ok; }
  const ev = clean(b.ev, 20);
  if (!ALLOWED_EV.has(ev)) return ok;

  const store = stats(), key = dayKey();
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await store.getWithMetadata(key, { type: 'json' }).catch(() => null);
    const d = cur?.data || emptyDay();
    if (ev === 'view') {
      d.views++;
      bump(d.pages, clean(b.page, 40) || 'בית');
      if (b.newVisit) {
        d.visitors++;
        bump(d.sources, clean(b.src, 40) || 'ישיר');
        if (b.camp) bump(d.campaigns, clean(b.camp, 40));
        bump(d.devices, b.mobile ? 'נייד' : 'מחשב');
        const h = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', hour12: false }).format(new Date());
        bump(d.hours, h);
      }
    } else if (ev === 'product') {
      bump(d.products, clean(b.id, 30));
    } else {
      d.events[ev] = (d.events[ev] || 0) + 1;
    }
    try {
      const opts = cur?.etag ? { onlyIfMatch: cur.etag } : { onlyIfNew: true };
      const res = await store.setJSON(key, d, opts);
      if (res?.modified !== false) break;   // מישהו אחר כתב באותו רגע: ננסה שוב
    } catch { break; }
  }
  return ok;
};

export const config = { path: '/api/hit' };
