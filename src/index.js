// 出租大叔 (Ossan Rental, Chinese edition) — Cloudflare Worker API.
// Storage: D1 (binding DB). Frontend: Workers Assets (public/index.html).
// Admin auth: ADMIN_TOKEN secret (set in CF dashboard), header x-admin-token
// or Authorization: Bearer. Query codes are random 12-char strings; only
// their SHA-256 hash is stored.

const PRICE_PER_HOUR = 99;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const PHOTO_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

let schemaReady = null;
async function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await env.DB.batch([
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS uncles (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          nickname TEXT NOT NULL,
          age INTEGER NOT NULL,
          city TEXT NOT NULL,
          tags TEXT NOT NULL DEFAULT '',
          intro TEXT NOT NULL DEFAULT '',
          contact TEXT NOT NULL,
          photo_mime TEXT,
          photo_data TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          complaints INTEGER NOT NULL DEFAULT 0,
          code_hash TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          reviewed_at TEXT
        )`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS bookings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          uncle_id INTEGER NOT NULL REFERENCES uncles(id),
          client_name TEXT NOT NULL,
          need TEXT NOT NULL,
          hours INTEGER NOT NULL DEFAULT 1,
          time1 TEXT NOT NULL,
          time2 TEXT NOT NULL DEFAULT '',
          time3 TEXT NOT NULL DEFAULT '',
          place TEXT NOT NULL,
          contact TEXT NOT NULL,
          price INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          code_hash TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          confirmed_at TEXT
        )`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS complaints (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          uncle_id INTEGER NOT NULL REFERENCES uncles(id),
          booking_id INTEGER,
          reason TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`),
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_uncles_status ON uncles(status)`),
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status)`),
      ]);
    })();
  }
  return schemaReady;
}

// ---------- helpers ----------
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function cleanStr(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}
function genCode() {
  const buf = new Uint8Array(12);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}
async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function timingSafeEqual(a, b) {
  const ea = new TextEncoder().encode(String(a || ''));
  const eb = new TextEncoder().encode(String(b || ''));
  const len = Math.max(ea.length, eb.length, 1);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < len; i++) diff |= (ea[i % ea.length] || 0) ^ (eb[i % eb.length] || 0);
  return diff === 0 && ea.length > 0;
}
function isAdmin(env, req) {
  const token = req.headers.get('x-admin-token') || (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  return !!env.ADMIN_TOKEN && timingSafeEqual(token, env.ADMIN_TOKEN);
}

// Best-effort per-IP rate limit (per isolate). Key: bucket:ip.
const rl = new Map();
function rateLimited(bucket, ip, limit, windowMs) {
  const key = bucket + ':' + ip;
  const now = Date.now();
  const arr = (rl.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  rl.set(key, arr);
  if (rl.size > 4096) rl.clear();
  return arr.length > limit;
}
function clientIp(req) {
  return req.headers.get('cf-connecting-ip') || (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
}

function publicUncle(r) {
  return {
    id: r.id, nickname: r.nickname, age: r.age, city: r.city,
    tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
    intro: r.intro, hasPhoto: !!r.photo_data,
  };
}

// ---------- API ----------
async function handleApi(req, env, url) {
  await ensureSchema(env);
  const path = url.pathname;
  const ip = clientIp(req);

  // Public: list approved uncles with filters
  if (path === '/api/uncles' && req.method === 'GET') {
    const city = cleanStr(url.searchParams.get('city') || '', 30);
    const tag = cleanStr(url.searchParams.get('tag') || '', 30);
    const q = cleanStr(url.searchParams.get('q') || '', 50);
    let sql = "SELECT id,nickname,age,city,tags,intro,photo_mime FROM uncles WHERE status='approved'";
    const args = [];
    if (city) { sql += ' AND city=?'; args.push(city); }
    if (tag) { sql += ' AND tags LIKE ?'; args.push('%' + tag + '%'); }
    if (q) { sql += ' AND (nickname LIKE ? OR intro LIKE ? OR tags LIKE ?)'; args.push('%' + q + '%', '%' + q + '%', '%' + q + '%'); }
    sql += ' ORDER BY id DESC LIMIT 200';
    const { results } = await env.DB.prepare(sql).bind(...args).all();
    return json({ uncles: results.map((r) => ({ ...publicUncle(r), hasPhoto: !!r.photo_mime })) });
  }

  // Public: uncle detail
  const mUncle = path.match(/^\/api\/uncles\/(\d+)$/);
  if (mUncle && req.method === 'GET') {
    const r = await env.DB.prepare("SELECT id,nickname,age,city,tags,intro,photo_mime FROM uncles WHERE id=? AND status='approved'").bind(+mUncle[1]).first();
    if (!r) return json({ error: 'not_found' }, 404);
    return json({ uncle: { ...publicUncle(r), hasPhoto: !!r.photo_mime } });
  }

  // Public: photo
  const mPhoto = path.match(/^\/api\/photo\/(\d+)$/);
  if (mPhoto && req.method === 'GET') {
    const r = await env.DB.prepare("SELECT photo_mime,photo_data FROM uncles WHERE id=? AND status='approved'").bind(+mPhoto[1]).first();
    if (!r || !r.photo_data) return new Response('not found', { status: 404 });
    const bytes = Uint8Array.from(atob(r.photo_data), (c) => c.charCodeAt(0));
    return new Response(bytes, { headers: { 'Content-Type': r.photo_mime, 'Cache-Control': 'public, max-age=3600' } });
  }

  // Apply to join as an uncle
  if (path === '/api/apply' && req.method === 'POST') {
    if (rateLimited('apply', ip, 5, 3600_000)) return json({ error: 'rate_limited' }, 429);
    let b; try { b = await req.json(); } catch { return json({ error: 'bad_json' }, 400); }
    const nickname = cleanStr(b.nickname, 30);
    const age = Number(b.age);
    const city = cleanStr(b.city, 30);
    const tags = cleanStr(b.tags, 120);
    const intro = cleanStr(b.intro, 1000);
    const contact = cleanStr(b.contact, 100);
    if (!nickname || !city || !contact) return json({ error: 'missing_fields' }, 400);
    if (!Number.isInteger(age) || age < 35 || age > 100) return json({ error: 'age_must_be_35_plus' }, 400);
    let photoMime = null, photoData = null;
    if (b.photo && typeof b.photo === 'object') {
      photoMime = cleanStr(b.photo.mime, 30);
      photoData = typeof b.photo.data === 'string' ? b.photo.data : '';
      if (!PHOTO_MIMES.has(photoMime)) return json({ error: 'photo_type_not_allowed' }, 400);
      if (photoData.length > Math.ceil(MAX_PHOTO_BYTES * 4 / 3) + 1024) return json({ error: 'photo_too_large' }, 400);
      try { atob(photoData.slice(0, 64)); } catch { return json({ error: 'photo_invalid' }, 400); }
    }
    const code = genCode();
    const hash = await sha256Hex(code);
    const res = await env.DB.prepare(
      'INSERT INTO uncles (nickname,age,city,tags,intro,contact,photo_mime,photo_data,code_hash) VALUES (?,?,?,?,?,?,?,?,?)'
    ).bind(nickname, age, city, tags, intro, contact, photoMime, photoData, hash).run();
    return json({ ok: true, id: res.meta.last_row_id, code, status: 'pending' });
  }

  // Create a booking
  if (path === '/api/bookings' && req.method === 'POST') {
    if (rateLimited('book', ip, 10, 3600_000)) return json({ error: 'rate_limited' }, 429);
    let b; try { b = await req.json(); } catch { return json({ error: 'bad_json' }, 400); }
    const uncleId = Number(b.uncleId);
    const clientName = cleanStr(b.clientName, 30);
    const need = cleanStr(b.need, 500);
    const hours = Number(b.hours);
    const time1 = cleanStr(b.time1, 60), time2 = cleanStr(b.time2, 60), time3 = cleanStr(b.time3, 60);
    const place = cleanStr(b.place, 100);
    const contact = cleanStr(b.contact, 100);
    if (!Number.isInteger(uncleId) || !clientName || !need || !time1 || !place || !contact) return json({ error: 'missing_fields' }, 400);
    if (!Number.isInteger(hours) || hours < 1 || hours > 8) return json({ error: 'bad_hours' }, 400);
    const u = await env.DB.prepare("SELECT id FROM uncles WHERE id=? AND status='approved'").bind(uncleId).first();
    if (!u) return json({ error: 'uncle_not_available' }, 404);
    const code = genCode();
    const hash = await sha256Hex(code);
    const price = hours * PRICE_PER_HOUR;
    const res = await env.DB.prepare(
      'INSERT INTO bookings (uncle_id,client_name,need,hours,time1,time2,time3,place,contact,price,code_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    ).bind(uncleId, clientName, need, hours, time1, time2, time3, place, contact, price, hash).run();
    return json({ ok: true, id: res.meta.last_row_id, code, price, status: 'pending' });
  }

  // Query progress by code (booking or application)
  if (path === '/api/query' && req.method === 'POST') {
    if (rateLimited('query', ip, 30, 3600_000)) return json({ error: 'rate_limited' }, 429);
    let b; try { b = await req.json(); } catch { return json({ error: 'bad_json' }, 400); }
    const code = cleanStr(b.code, 20).toUpperCase();
    if (code.length !== 12) return json({ error: 'bad_code' }, 400);
    const hash = await sha256Hex(code);
    const bk = await env.DB.prepare(
      'SELECT bk.id,bk.status,bk.price,bk.hours,bk.time1,bk.time2,bk.time3,bk.place,bk.created_at,bk.confirmed_at,u.nickname AS uncle_name,u.city AS uncle_city FROM bookings bk JOIN uncles u ON u.id=bk.uncle_id WHERE bk.code_hash=?'
    ).bind(hash).first();
    if (bk) return json({ kind: 'booking', booking: bk });
    const ap = await env.DB.prepare('SELECT id,status,nickname,city,created_at,reviewed_at FROM uncles WHERE code_hash=?').bind(hash).first();
    if (ap) return json({ kind: 'application', application: ap });
    return json({ error: 'not_found' }, 404);
  }

  // Complaint (by booking code)
  if (path === '/api/complaint' && req.method === 'POST') {
    if (rateLimited('complaint', ip, 5, 3600_000)) return json({ error: 'rate_limited' }, 429);
    let b; try { b = await req.json(); } catch { return json({ error: 'bad_json' }, 400); }
    const code = cleanStr(b.code, 20).toUpperCase();
    const reason = cleanStr(b.reason, 500);
    if (code.length !== 12) return json({ error: 'bad_code' }, 400);
    const hash = await sha256Hex(code);
    const bk = await env.DB.prepare('SELECT id,uncle_id FROM bookings WHERE code_hash=?').bind(hash).first();
    if (!bk) return json({ error: 'not_found' }, 404);
    await env.DB.batch([
      env.DB.prepare('INSERT INTO complaints (uncle_id,booking_id,reason) VALUES (?,?,?)').bind(bk.uncle_id, bk.id, reason),
      env.DB.prepare('UPDATE uncles SET complaints=complaints+1 WHERE id=?').bind(bk.uncle_id),
      env.DB.prepare("UPDATE uncles SET status='paused' WHERE id=? AND complaints>=3 AND status='approved'").bind(bk.uncle_id),
    ]);
    return json({ ok: true });
  }

  // ---------- admin ----------
  if (path.startsWith('/api/admin/')) {
    if (!isAdmin(env, req)) return json({ error: 'unauthorized' }, 401);
    if (path === '/api/admin/overview' && req.method === 'GET') {
      const counts = await env.DB.prepare(
        `SELECT (SELECT COUNT(*) FROM uncles WHERE status='pending') AS pending_apps,
                (SELECT COUNT(*) FROM uncles WHERE status='approved') AS approved_uncles,
                (SELECT COUNT(*) FROM bookings WHERE status='pending') AS pending_bookings,
                (SELECT COUNT(*) FROM bookings WHERE status='completed') AS completed_bookings,
                (SELECT COALESCE(SUM(price),0) FROM bookings WHERE status='completed') AS revenue`
      ).first();
      return json({ overview: counts });
    }
    if (path === '/api/admin/applications' && req.method === 'GET') {
      const { results } = await env.DB.prepare(
        'SELECT id,nickname,age,city,tags,intro,contact,photo_mime,status,complaints,created_at FROM uncles ORDER BY id DESC LIMIT 200'
      ).all();
      return json({ applications: results.map((r) => ({ ...r, hasPhoto: !!r.photo_mime, photo_mime: undefined })) });
    }
    const mApp = path.match(/^\/api\/admin\/applications\/(\d+)\/(approve|reject|pause|resume)$/);
    if (mApp && req.method === 'POST') {
      const map = { approve: 'approved', reject: 'rejected', pause: 'paused', resume: 'approved' };
      await env.DB.prepare("UPDATE uncles SET status=?, reviewed_at=datetime('now') WHERE id=?").bind(map[mApp[2]], +mApp[1]).run();
      return json({ ok: true, status: map[mApp[2]] });
    }
    if (path === '/api/admin/bookings' && req.method === 'GET') {
      const { results } = await env.DB.prepare(
        'SELECT bk.*,u.nickname AS uncle_name FROM bookings bk JOIN uncles u ON u.id=bk.uncle_id ORDER BY bk.id DESC LIMIT 200'
      ).all();
      return json({ bookings: results.map(({ code_hash, ...r }) => r) });
    }
    const mBk = path.match(/^\/api\/admin\/bookings\/(\d+)\/(confirm|complete|cancel)$/);
    if (mBk && req.method === 'POST') {
      const map = { confirm: 'confirmed', complete: 'completed', cancel: 'cancelled' };
      const st = map[mBk[2]];
      if (st === 'confirmed') {
        await env.DB.prepare("UPDATE bookings SET status=?, confirmed_at=datetime('now') WHERE id=?").bind(st, +mBk[1]).run();
      } else {
        await env.DB.prepare('UPDATE bookings SET status=? WHERE id=?').bind(st, +mBk[1]).run();
      }
      return json({ ok: true, status: st });
    }
    if (path === '/api/admin/complaints' && req.method === 'GET') {
      const { results } = await env.DB.prepare(
        'SELECT c.*,u.nickname AS uncle_name FROM complaints c JOIN uncles u ON u.id=c.uncle_id ORDER BY c.id DESC LIMIT 200'
      ).all();
      return json({ complaints: results });
    }
    return json({ error: 'not_found' }, 404);
  }

  return json({ error: 'not_found' }, 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/healthz') return new Response('ok', { headers: { 'Content-Type': 'text/plain' } });
    if (url.pathname.startsWith('/api/')) {
      try { return await handleApi(req, env, url); }
      catch (e) { return json({ error: 'server_error' }, 500); }
    }
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return new Response('not found', { status: 404 });
  },
};
