// סטטיסטיקת כניסות פשוטה לאתר: מונים מצטברים לכל יום (שעון ישראל), בלי כתובות IP ובלי פרטים אישיים.
import { getStore } from '@netlify/blobs';

export const stats = () => getStore({ name: 'stats', consistency: 'strong' });

export const dayKey = (d = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

export const emptyDay = () => ({
  views: 0, visitors: 0,
  sources: {}, campaigns: {}, devices: {}, pages: {}, products: {},
  events: { add_to_cart: 0, begin_checkout: 0, whatsapp: 0 },
  hours: {},
});

const MAX_KEYS = 60;   // מגביל כמה מקורות/דפים שונים נשמרים ביום, כדי שאי אפשר יהיה לנפח את הקובץ
export const bump = (obj, key, n = 1) => {
  if (!key) return;
  key = String(key).slice(0, 60);
  if (!(key in obj) && Object.keys(obj).length >= MAX_KEYS) key = 'אחר';
  obj[key] = (obj[key] || 0) + n;
};

export async function readDays(n) {
  const store = stats();
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const k = dayKey(new Date(Date.now() - i * 864e5));
    const d = await store.get(k, { type: 'json' }).catch(() => null);
    out.push({ day: k, ...(d || emptyDay()) });
  }
  return out;
}
