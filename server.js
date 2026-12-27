'use strict';
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');

const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');

// ---------------------------------------------------------------------------
// Database: external Postgres when DATABASE_URL is set (production on Railway:
// the local disk is ephemeral, so SQLite + uploaded files are wiped on every
// redeploy). SQLite fallback for local dev only.
// Photos are stored IN the database (photos.data) and served at /api/photo/:id,
// so they survive redeploys too.
// ---------------------------------------------------------------------------
const DB_URL = process.env.XGS_DATABASE_URL || process.env.DATABASE_URL;
const USE_PG = !!DB_URL;
let pool = null, sqlite = null;
if (USE_PG) {
  const { Pool, types } = require('pg');
  types.setTypeParser(20, v => parseInt(v, 10)); // int8 -> number (timestamps)
  const url = DB_URL;
  pool = new Pool({
    connectionString: url,
    ssl: /sslmode=require|neon\.tech|railway|render\.com|supabase/.test(url)
      ? { rejectUnauthorized: false } : undefined,
    max: 5,
  });
} else {
  const { DatabaseSync } = require('node:sqlite');
  const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'xgs.db');
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  sqlite = new DatabaseSync(DB_PATH);
}
const toPg = sql => { let i = 0; return sql.replace(/\?/g, () => '$' + (++i)); };
async function q(sql, params = []) {
  if (USE_PG) return (await pool.query(toPg(sql), params)).rows;
  const st = sqlite.prepare(sql);
  return /^\s*(SELECT|WITH)/i.test(sql) ? st.all(...params) : (st.run(...params), []);
}
async function one(sql, params = []) { return (await q(sql, params))[0] || null; }
async function insertId(sql, params = []) {
  if (USE_PG) return Number((await pool.query(toPg(sql) + ' RETURNING id', params)).rows[0].id);
  return Number(sqlite.prepare(sql).run(...params).lastInsertRowid);
}

async function initDb() {
  const ID = USE_PG ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  const BIG = USE_PG ? 'BIGINT' : 'INTEGER';
  const BLOB = USE_PG ? 'BYTEA' : 'BLOB';
  const stmts = [
    `CREATE TABLE IF NOT EXISTS users(
      id ${ID}, email TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL,
      name TEXT NOT NULL, age INTEGER NOT NULL, city TEXT DEFAULT '', bio TEXT DEFAULT '',
      interests TEXT DEFAULT '', photo_url TEXT DEFAULT '', plan TEXT DEFAULT 'free',
      premium_until ${BIG} DEFAULT 0, boost_until ${BIG} DEFAULT 0,
      verified INTEGER DEFAULT 0, verified_at ${BIG} DEFAULT 0,
      verification_code TEXT DEFAULT '', created_at ${BIG} NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires ${BIG} NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS swipes(user_id INTEGER NOT NULL, target_id INTEGER NOT NULL, action TEXT NOT NULL,
      created_at ${BIG} NOT NULL, PRIMARY KEY(user_id,target_id))`,
    `CREATE TABLE IF NOT EXISTS messages(id ${ID}, sender_id INTEGER NOT NULL,
      receiver_id INTEGER NOT NULL, body TEXT NOT NULL, created_at ${BIG} NOT NULL, read_at ${BIG} DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS blocks(user_id INTEGER NOT NULL, blocked_id INTEGER NOT NULL, PRIMARY KEY(user_id,blocked_id))`,
    `CREATE TABLE IF NOT EXISTS photos(id ${ID},
      user_id INTEGER NOT NULL, url TEXT DEFAULT '', data ${BLOB}, mime TEXT DEFAULT '',
      is_main INTEGER DEFAULT 0, created_at ${BIG} NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS reports(id ${ID}, reporter_id INTEGER NOT NULL,
      reported_id INTEGER NOT NULL, reason TEXT DEFAULT '', created_at ${BIG} NOT NULL)`,
    // Paid profile boost: user requests + pays by Interac, admin activates.
    `CREATE TABLE IF NOT EXISTS boost_requests(id ${ID}, user_id INTEGER NOT NULL,
      pack TEXT NOT NULL, amount_cents INTEGER NOT NULL, status TEXT DEFAULT 'pending',
      created_at ${BIG} NOT NULL, decided_at ${BIG} DEFAULT 0)`,
    // Photo verification: selfie stored here only (never in public photos),
    // served solely to the admin; blob purged once decided.
    `CREATE TABLE IF NOT EXISTS verification_requests(id ${ID}, user_id INTEGER NOT NULL,
      data ${BLOB}, mime TEXT DEFAULT '', code TEXT DEFAULT '',
      status TEXT DEFAULT 'pending', created_at ${BIG} NOT NULL, decided_at ${BIG} DEFAULT 0)`,
  ];
  for (const s of stmts) await q(s);
  // Migrate older photos tables that predate in-DB storage.
  for (const col of [`data ${BLOB}`, `mime TEXT DEFAULT ''`]) {
    try { await q(`ALTER TABLE photos ADD COLUMN ${USE_PG ? 'IF NOT EXISTS ' : ''}${col}`); } catch (e) { /* already there */ }
  }
  // Safe additive migration for boost + verified badge on existing users
  // tables (Postgres prod / older SQLite). Defaults keep old rows valid;
  // nothing is dropped or rewritten.
  for (const col of [`boost_until ${BIG} DEFAULT 0`, `verified INTEGER DEFAULT 0`,
    `verified_at ${BIG} DEFAULT 0`, `verification_code TEXT DEFAULT ''`]) {
    try { await q(`ALTER TABLE users ADD COLUMN ${USE_PG ? 'IF NOT EXISTS ' : ''}${col}`); } catch (e) { /* already there */ }
  }
  // Legacy: photo_url pointing at an old /uploads file becomes a gallery row.
  await q(`INSERT INTO photos(user_id,url,is_main,created_at) SELECT id,photo_url,1,created_at FROM users
    WHERE photo_url LIKE '/uploads/%' AND id NOT IN (SELECT user_id FROM photos)`);
}

const app = express();
const adminDb = require('./admin-db').createAdminDb({ site: 'XGS DATING', dbUrl: DB_URL });
adminDb.init();
const h = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Stripe webhook needs raw body - register before json parser
let stripe = null;
if (process.env.STRIPE_SECRET_KEY) {
  try { stripe = require('stripe')(process.env.STRIPE_SECRET_KEY); } catch (e) { console.error('Stripe init failed', e.message); }
}
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), h(async (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(503).send('webhook not configured');
  let event;
  try { event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET); }
  catch (e) { return res.status(400).send('bad signature'); }
  if (event.type === 'checkout.session.completed') {
    const s = event.data.object;
    const uid = Number(s.metadata && s.metadata.user_id);
    const plan = (s.metadata && s.metadata.plan) || 'plus';
    if (uid) { const until = Date.now() + 30 * 24 * 3600 * 1000;
      await q('UPDATE users SET plan=?, premium_until=? WHERE id=?', [plan, until, uid]);
      const u = await one('SELECT email,name FROM users WHERE id=?', [uid]);
      await adminDb.recordPayment({ reference: 'XGS-STRIPE-' + s.id, email: u && u.email, name: u && u.name, items: 'Abonnement ' + plan, totalCents: s.amount_total || 0, currency: (s.currency || 'cad').toUpperCase(), status: 'paid', kind: 'subscription', expiresAt: until }); }
  }
  res.json({ received: true });
}));
app.use(express.json({ limit: '1mb' }));
// Anonymous visit counter: count only, no IP/identity ever stored.
app.use((req, res, next) => { if (req.method === 'GET' && req.path === '/') adminDb.incVisit(req.headers['x-forwarded-for']||req.socket.remoteAddress,req.path); next(); });
app.use(express.static(path.join(__dirname, 'public')));

function hashPass(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hh = crypto.scryptSync(pw, salt, 64).toString('hex');
  return salt + ':' + hh;
}
function verifyPass(pw, stored) {
  const [salt, hh] = String(stored).split(':');
  if (!salt || !hh) return false;
  const calc = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(calc, Buffer.from(hh, 'hex'));
}
async function makeSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const th = crypto.createHash('sha256').update(token).digest('hex');
  await q('INSERT INTO sessions(token_hash,user_id,expires) VALUES(?,?,?)',
    [th, userId, Date.now() + 30 * 24 * 3600 * 1000]);
  res.setHeader('Set-Cookie',
    `xgs_session=${token}; HttpOnly; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax${BASE_URL.startsWith('https') ? '; Secure' : ''}`);
}
const auth = h(async (req, res, next) => {
  const m = /(?:^|;\s*)xgs_session=([a-f0-9]+)/.exec(req.headers.cookie || '');
  if (!m) return res.status(401).json({ error: 'Non connecté' });
  const th = crypto.createHash('sha256').update(m[1]).digest('hex');
  const s = await one('SELECT * FROM sessions WHERE token_hash=? AND expires>?', [th, Date.now()]);
  if (!s) return res.status(401).json({ error: 'Session expirée' });
  req.user = await one('SELECT * FROM users WHERE id=?', [s.user_id]);
  if (!req.user) return res.status(401).json({ error: 'Non connecté' });
  next();
});
const isPremium = u => Number(u.premium_until) > Date.now() && u.plan !== 'free';
const isBoosted = u => Number(u.boost_until) > Date.now();
const isVerified = u => Number(u.verified) === 1;
async function photosOf(uid) {
  const rows = await q(`SELECT id,url,is_main,(data IS NOT NULL) AS has_data FROM photos
    WHERE user_id=? ORDER BY is_main DESC,id ASC`, [uid]);
  return rows.map(p => ({ id: p.id, is_main: !!Number(p.is_main),
    url: (p.has_data === true || p.has_data === 1) ? '/api/photo/' + p.id : p.url }));
}
async function pub(u) {
  const photos = await photosOf(u.id);
  const main = photos.find(p => p.is_main) || photos[0];
  return { id: u.id, name: u.name, age: u.age, city: u.city, bio: u.bio, interests: u.interests,
    photo_url: main ? main.url : u.photo_url, photos, plan: isPremium(u) ? u.plan : 'free',
    boosted: isBoosted(u), verified: isVerified(u) };
}
const clean = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

app.get('/api/health', (req, res) => res.json({ ok: true, name: 'XGS DATING', payments: true,
  payment_method: 'interac', db: USE_PG ? 'postgres' : 'sqlite', persistent: USE_PG }));

app.post('/api/register', h(async (req, res) => {
  const { email, password, name, age, city, bio, interests, photo_url, adult } = req.body || {};
  const em = clean(email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) return res.status(400).json({ error: 'Email invalide' });
  if (!password || String(password).length < 8) return res.status(400).json({ error: 'Mot de passe: 8 caractères minimum' });
  if (!clean(name, 60)) return res.status(400).json({ error: 'Nom requis' });
  const a = Number(age);
  if (!adult || !Number.isInteger(a) || a < 18 || a > 120)
    return res.status(400).json({ error: 'Tu dois avoir 18 ans ou plus' });
  if (await one('SELECT id FROM users WHERE email=?', [em]))
    return res.status(409).json({ error: 'Compte déjà existant avec cet email' });
  const id = await insertId(`INSERT INTO users(email,pass_hash,name,age,city,bio,interests,photo_url,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`, [em, hashPass(String(password)), clean(name, 60), a,
    clean(city, 80), clean(bio, 500), clean(interests, 300), clean(photo_url, 500), Date.now()]);
  await makeSession(res, id);
  res.status(201).json({ user: await pubSelf(await one('SELECT * FROM users WHERE id=?', [id])) });
}));

app.post('/api/login', h(async (req, res) => {
  const em = clean(req.body && req.body.email, 200).toLowerCase();
  const u = await one('SELECT * FROM users WHERE email=?', [em]);
  if (!u || !verifyPass(String((req.body || {}).password || ''), u.pass_hash))
    return res.status(401).json({ error: 'Email ou mot de passe incorrect' });
  await makeSession(res, u.id);
  res.json({ user: await pubSelf(u) });
}));
app.post('/api/logout', auth, h(async (req, res) => {
  const m = /(?:^|;\s*)xgs_session=([a-f0-9]+)/.exec(req.headers.cookie || '');
  if (m) await q('DELETE FROM sessions WHERE token_hash=?',
    [crypto.createHash('sha256').update(m[1]).digest('hex')]);
  res.setHeader('Set-Cookie', 'xgs_session=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
}));
async function pubSelf(u) {
  return { ...(await pub(u)), email: u.email,
    premium_until: Number(u.premium_until) || 0,
    boost_until: Number(u.boost_until) || 0 };
}
app.get('/api/me', auth, h(async (req, res) =>
  res.json({ user: await pubSelf(req.user) })));

app.put('/api/profile', auth, h(async (req, res) => {
  const { name, age, city, bio, interests, photo_url } = req.body || {};
  const a = age == null ? req.user.age : Number(age);
  if (!Number.isInteger(a) || a < 18 || a > 120) return res.status(400).json({ error: 'Âge 18+ requis' });
  await q('UPDATE users SET name=?,age=?,city=?,bio=?,interests=?,photo_url=? WHERE id=?',
    [clean(name, 60) || req.user.name, a, clean(city, 80), clean(bio, 500),
     clean(interests, 300), clean(photo_url, 500) || req.user.photo_url, req.user.id]);
  res.json({ user: await pub(await one('SELECT * FROM users WHERE id=?', [req.user.id])) });
}));

// Photos: memory upload -> stored as blob in DB, served from /api/photo/:id
const upload = multer({ storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^image\/(jpeg|png|webp|gif)$/.test(file.mimetype)) });
const MAX_PHOTOS = 10;
async function addPhotos(req, files) {
  const cur = Number((await one('SELECT COUNT(*) c FROM photos WHERE user_id=?', [req.user.id])).c);
  if (cur + files.length > MAX_PHOTOS)
    return { error: `Maximum ${MAX_PHOTOS} photos. Tu en as déjà ${cur}.` };
  const added = [];
  for (const f of files) {
    const isMain = cur === 0 && added.length === 0 ? 1 : 0;
    const id = await insertId('INSERT INTO photos(user_id,url,data,mime,is_main,created_at) VALUES(?,?,?,?,?,?)',
      [req.user.id, '', f.buffer, f.mimetype, isMain, Date.now()]);
    const url = '/api/photo/' + id;
    await q('UPDATE photos SET url=? WHERE id=?', [url, id]);
    if (isMain) await q('UPDATE users SET photo_url=? WHERE id=?', [url, req.user.id]);
    added.push({ id, url, is_main: !!isMain });
  }
  return { added };
}
app.get('/api/photo/:id', h(async (req, res) => {
  const ph = await one('SELECT data,mime FROM photos WHERE id=?', [Number(req.params.id)]);
  if (!ph || !ph.data) return res.status(404).send('Photo introuvable');
  res.setHeader('Content-Type', ph.mime || 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  // pg returns BYTEA as Buffer; guard the hex-string form just in case.
  res.send(Buffer.isBuffer(ph.data) ? ph.data
    : typeof ph.data === 'string' && ph.data.startsWith('\\x')
      ? Buffer.from(ph.data.slice(2), 'hex') : Buffer.from(ph.data));
}));
app.get('/api/photos', auth, h(async (req, res) =>
  res.json({ photos: await photosOf(req.user.id), max: MAX_PHOTOS })));
app.post('/api/photos', auth, upload.array('photos', MAX_PHOTOS), h(async (req, res) => {
  if (!req.files || !req.files.length)
    return res.status(400).json({ error: 'Choisis au moins une image (jpg/png/webp/gif, 5 Mo max chacune)' });
  const r = await addPhotos(req, req.files);
  if (r.error) return res.status(400).json(r);
  res.status(201).json({ photos: await photosOf(req.user.id), added: r.added });
}));
app.post('/api/profile/photo', auth, upload.single('photo'), h(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Image requise (jpg/png/webp, 5 Mo max)' });
  const r = await addPhotos(req, [req.file]);
  if (r.error) return res.status(400).json(r);
  res.json({ photo_url: r.added[0].url, photos: await photosOf(req.user.id) });
}));
app.put('/api/photos/:id/main', auth, h(async (req, res) => {
  const ph = await one('SELECT * FROM photos WHERE id=? AND user_id=?', [Number(req.params.id), req.user.id]);
  if (!ph) return res.status(404).json({ error: 'Photo introuvable' });
  const url = ph.data ? '/api/photo/' + ph.id : ph.url;
  await q('UPDATE photos SET is_main=0 WHERE user_id=?', [req.user.id]);
  await q('UPDATE photos SET is_main=1 WHERE id=?', [ph.id]);
  await q('UPDATE users SET photo_url=? WHERE id=?', [url, req.user.id]);
  res.json({ photos: await photosOf(req.user.id), photo_url: url });
}));
app.delete('/api/photos/:id', auth, h(async (req, res) => {
  const ph = await one('SELECT id,is_main FROM photos WHERE id=? AND user_id=?', [Number(req.params.id), req.user.id]);
  if (!ph) return res.status(404).json({ error: 'Photo introuvable' });
  await q('DELETE FROM photos WHERE id=?', [ph.id]);
  if (Number(ph.is_main)) {
    const nxt = await one('SELECT id,url,(data IS NOT NULL) AS has_data FROM photos WHERE user_id=? ORDER BY id ASC LIMIT 1', [req.user.id]);
    if (nxt) {
      await q('UPDATE photos SET is_main=1 WHERE id=?', [nxt.id]);
      await q('UPDATE users SET photo_url=? WHERE id=?',
        [(nxt.has_data === true || nxt.has_data === 1) ? '/api/photo/' + nxt.id : nxt.url, req.user.id]);
    } else await q("UPDATE users SET photo_url='' WHERE id=?", [req.user.id]);
  }
  res.json({ photos: await photosOf(req.user.id) });
}));

app.get('/api/discover', auth, h(async (req, res) => {
  const rows = await q(`SELECT * FROM users WHERE id<>?
    AND id NOT IN (SELECT target_id FROM swipes WHERE user_id=?)
    AND id NOT IN (SELECT blocked_id FROM blocks WHERE user_id=?)
    AND id NOT IN (SELECT user_id FROM blocks WHERE blocked_id=?)
    ORDER BY CASE WHEN boost_until>? THEN 0 ELSE 1 END,
      CASE WHEN plan='gold' AND premium_until>? THEN 0 ELSE 1 END,
      created_at DESC LIMIT 50`,
    [req.user.id, req.user.id, req.user.id, req.user.id, Date.now(), Date.now()]);
  res.json({ profiles: await Promise.all(rows.map(pub)) });
}));

async function matched(a, b) {
  const x = await one("SELECT 1 AS ok FROM swipes WHERE user_id=? AND target_id=? AND action IN ('like','super')", [a, b]);
  const y = await one("SELECT 1 AS ok FROM swipes WHERE user_id=? AND target_id=? AND action IN ('like','super')", [b, a]);
  return !!(x && y);
}
app.post('/api/swipe', auth, h(async (req, res) => {
  const target = Number(req.body && req.body.target_id);
  const action = req.body && req.body.action;
  if (!['like', 'pass', 'super'].includes(action) || !target || target === req.user.id)
    return res.status(400).json({ error: 'Action invalide' });
  if (!await one('SELECT id FROM users WHERE id=?', [target]))
    return res.status(404).json({ error: 'Profil introuvable' });
  await q(USE_PG
    ? `INSERT INTO swipes(user_id,target_id,action,created_at) VALUES(?,?,?,?)
       ON CONFLICT(user_id,target_id) DO UPDATE SET action=EXCLUDED.action, created_at=EXCLUDED.created_at`
    : 'INSERT OR REPLACE INTO swipes(user_id,target_id,action,created_at) VALUES(?,?,?,?)',
    [req.user.id, target, action, Date.now()]);
  res.json({ ok: true, match: action !== 'pass' && await matched(req.user.id, target) });
}));

app.get('/api/matches', auth, h(async (req, res) => {
  const rows = await q(`SELECT u.* FROM users u
    JOIN swipes s1 ON s1.user_id=? AND s1.target_id=u.id AND s1.action IN ('like','super')
    JOIN swipes s2 ON s2.user_id=u.id AND s2.target_id=? AND s2.action IN ('like','super')
    WHERE u.id NOT IN (SELECT blocked_id FROM blocks WHERE user_id=?)`,
    [req.user.id, req.user.id, req.user.id]);
  const out = [];
  for (const u of rows) {
    const last = await one(`SELECT * FROM messages WHERE (sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?)
      ORDER BY created_at DESC LIMIT 1`, [req.user.id, u.id, u.id, req.user.id]);
    const unread = await one('SELECT COUNT(*) c FROM messages WHERE sender_id=? AND receiver_id=? AND read_at=0',
      [u.id, req.user.id]);
    out.push({ ...(await pub(u)), last_message: last ? last.body : null, unread: Number(unread.c) });
  }
  res.json({ matches: out });
}));

app.get('/api/likes', auth, h(async (req, res) => {
  const rows = await q(`SELECT u.* FROM users u JOIN swipes s ON s.user_id=u.id AND s.target_id=?
    AND s.action IN ('like','super')
    WHERE u.id NOT IN (SELECT target_id FROM swipes WHERE user_id=?)`, [req.user.id, req.user.id]);
  if (!isPremium(req.user)) return res.json({ count: rows.length, locked: true, profiles: [] });
  res.json({ count: rows.length, locked: false, profiles: await Promise.all(rows.map(pub)) });
}));

app.get('/api/messages/:id', auth, h(async (req, res) => {
  const other = Number(req.params.id);
  if (!await matched(req.user.id, other)) return res.status(403).json({ error: 'Messagerie réservée aux matchs' });
  await q('UPDATE messages SET read_at=? WHERE sender_id=? AND receiver_id=? AND read_at=0',
    [Date.now(), other, req.user.id]);
  const rows = await q(`SELECT * FROM messages WHERE (sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?)
    ORDER BY created_at ASC LIMIT 500`, [req.user.id, other, other, req.user.id]);
  res.json({ messages: rows.map(m => ({ id: m.id, from_me: m.sender_id === req.user.id, body: m.body, created_at: Number(m.created_at) })) });
}));
app.post('/api/messages/:id', auth, h(async (req, res) => {
  const other = Number(req.params.id);
  const body = clean(req.body && req.body.body, 2000);
  if (!body) return res.status(400).json({ error: 'Message vide' });
  if (!await matched(req.user.id, other)) return res.status(403).json({ error: 'Messagerie réservée aux matchs' });
  if (await one('SELECT 1 AS ok FROM blocks WHERE (user_id=? AND blocked_id=?) OR (user_id=? AND blocked_id=?)',
    [req.user.id, other, other, req.user.id])) return res.status(403).json({ error: 'Utilisateur bloqué' });
  const id = await insertId('INSERT INTO messages(sender_id,receiver_id,body,created_at) VALUES(?,?,?,?)',
    [req.user.id, other, body, Date.now()]);
  res.status(201).json({ id });
}));

const ignore = USE_PG ? ' ON CONFLICT DO NOTHING' : '';
app.post('/api/block', auth, h(async (req, res) => {
  const t = Number(req.body && req.body.target_id);
  if (!t) return res.status(400).json({ error: 'Cible invalide' });
  await q(`${USE_PG ? 'INSERT' : 'INSERT OR IGNORE'} INTO blocks(user_id,blocked_id) VALUES(?,?)${ignore}`,
    [req.user.id, t]);
  res.json({ ok: true });
}));
app.post('/api/report', auth, h(async (req, res) => {
  const t = Number(req.body && req.body.target_id);
  if (!t) return res.status(400).json({ error: 'Cible invalide' });
  await q('INSERT INTO reports(reporter_id,reported_id,reason,created_at) VALUES(?,?,?,?)',
    [req.user.id, t, clean(req.body.reason, 500), Date.now()]);
  await q(`${USE_PG ? 'INSERT' : 'INSERT OR IGNORE'} INTO blocks(user_id,blocked_id) VALUES(?,?)${ignore}`,
    [req.user.id, t]);
  res.json({ ok: true });
}));

const PLANS = { plus: { name: 'XGS Premium Plus', amount: 1499 }, gold: { name: 'XGS Premium Gold', amount: 2999 } };
// Boost profil payant (Interac manuel, comme Premium). Prix taxes incluses,
// équilibrés vs Premium 14,99 $/29,99 $ par 30 jours.
const BOOSTS = {
  boost24: { name: 'Boost Profil 24 h', amount: 699, hours: 24 },
  boost3d: { name: 'Boost Profil 3 jours', amount: 1499, hours: 72 },
  boost7d: { name: 'Boost Profil 7 jours', amount: 2499, hours: 168 },
};
const INTERAC_EMAIL = 'Xgsorg2009@gmail.com';
const boostList = () => Object.entries(BOOSTS).map(([id, b]) =>
  ({ id, name: b.name, price_cad: b.amount / 100, hours: b.hours, taxes_included: true }));
app.get('/api/plans', (req, res) => res.json({ payments_active: true, payment_method: 'interac',
  interac_email: INTERAC_EMAIL, taxes_included: true,
  plans: Object.entries(PLANS).map(([id, p]) => ({ id, name: p.name, price_cad: p.amount / 100, taxes_included: true })),
  boosts: boostList(), verification: { price_cad: 0, taxes_included: true } }));

// --- Boost profil -----------------------------------------------------------
// Flow: user picks a pack -> pending request + Interac instructions (email +
// message to write) -> owner confirms receipt -> admin activates (pending
// list or by email). Boosted profiles rank first in Découvrir.
async function boostState(u) {
  const pending = await one(
    "SELECT * FROM boost_requests WHERE user_id=? AND status='pending' ORDER BY id DESC LIMIT 1", [u.id]);
  return { boosted: isBoosted(u), boost_until: Number(u.boost_until) || 0,
    boosts: boostList(), interac_email: INTERAC_EMAIL,
    pending: pending ? { id: pending.id, pack: pending.pack,
      name: BOOSTS[pending.pack] ? BOOSTS[pending.pack].name : pending.pack,
      price_cad: Number(pending.amount_cents) / 100,
      created_at: Number(pending.created_at) } : null };
}
app.get('/api/boost', auth, h(async (req, res) => res.json(await boostState(req.user))));
app.post('/api/boost/request', auth, h(async (req, res) => {
  const pack = req.body && req.body.pack;
  if (!BOOSTS[pack]) return res.status(400).json({ error: 'Pack Boost invalide' });
  // One pending request per user: re-picking a pack replaces it.
  await q("UPDATE boost_requests SET status='replaced', decided_at=? WHERE user_id=? AND status='pending'",
    [Date.now(), req.user.id]);
  const id = await insertId(
    'INSERT INTO boost_requests(user_id,pack,amount_cents,created_at) VALUES(?,?,?,?)',
    [req.user.id, pack, BOOSTS[pack].amount, Date.now()]);
  await adminDb.recordPayment({ reference: 'XGS-BOOST-' + id, email: req.user.email, name: req.user.name, items: BOOSTS[pack].name, totalCents: BOOSTS[pack].amount, currency: 'CAD', status: 'pending', kind: 'subscription' });
  res.status(201).json({ ok: true, request_id: id, pack,
    name: BOOSTS[pack].name, price_cad: BOOSTS[pack].amount / 100, taxes_included: true,
    interac_email: INTERAC_EMAIL,
    interac_message: `${req.user.email} — ${BOOSTS[pack].name}`,
    note: 'Envoie le virement Interac avec ce message. Ton Boost est activé dans les 24 h après réception du paiement.' });
}));
app.delete('/api/boost/request', auth, h(async (req, res) => {
  await q("UPDATE boost_requests SET status='cancelled', decided_at=? WHERE user_id=? AND status='pending'",
    [Date.now(), req.user.id]);
  res.json({ ok: true });
}));

// --- Badge vérifié (vérification photo) -------------------------------------
// User gets a pose code, uploads a selfie showing that code written on paper
// (or clearly the same face as the main photo). Selfie is private: stored in
// verification_requests, visible only to admin, purged after the decision.
async function verificationState(u) {
  const latest = await one(
    'SELECT id,status,code,created_at,decided_at FROM verification_requests WHERE user_id=? ORDER BY id DESC LIMIT 1',
    [u.id]);
  let code = u.verification_code || '';
  if (!isVerified(u) && !code) {
    code = 'XGS-' + crypto.randomBytes(2).toString('hex').toUpperCase();
    await q('UPDATE users SET verification_code=? WHERE id=?', [code, u.id]);
  }
  return { verified: isVerified(u), code: isVerified(u) ? '' : code,
    status: isVerified(u) ? 'approved' : (latest ? latest.status : 'none'),
    submitted_at: latest ? Number(latest.created_at) : 0,
    has_profile_photo: !!(await one('SELECT id FROM photos WHERE user_id=? LIMIT 1', [u.id])) };
}
app.get('/api/verification', auth, h(async (req, res) =>
  res.json(await verificationState(req.user))));
app.post('/api/verification', auth, upload.single('photo'), h(async (req, res) => {
  if (isVerified(req.user)) return res.status(409).json({ error: 'Ton profil est déjà vérifié ✅' });
  if (!req.file) return res.status(400).json({ error: 'Selfie requis (jpg/png/webp, 5 Mo max)' });
  if (!await one('SELECT id FROM photos WHERE user_id=? LIMIT 1', [req.user.id]))
    return res.status(400).json({ error: "Ajoute d'abord une photo de profil : on compare ton selfie avec elle." });
  const st = await verificationState(req.user); // ensures a code exists
  // Replace any pending selfie (old blob deleted with the row).
  await q("DELETE FROM verification_requests WHERE user_id=? AND status='pending'", [req.user.id]);
  const id = await insertId(
    'INSERT INTO verification_requests(user_id,data,mime,code,created_at) VALUES(?,?,?,?,?)',
    [req.user.id, req.file.buffer, req.file.mimetype, st.code, Date.now()]);
  res.status(201).json({ ok: true, request_id: id, status: 'pending',
    note: 'Demande envoyée. Ton badge ✓ Vérifié apparaît après approbation (24 h max). Ton selfie reste privé et est supprimé après la décision.' });
}));
app.delete('/api/verification', auth, h(async (req, res) => {
  await q("DELETE FROM verification_requests WHERE user_id=? AND status='pending'", [req.user.id]);
  res.json({ ok: true });
}));

// Manual Interac e-Transfer activation: owner checks receipt, then activates
// here (or via /admin.html). Protected by ADMIN_PASSWORD env var.
const adminFails = { count: 0, last: 0, until: 0 }; // global, no IP kept
function checkAdmin(req, res, password) {
  if (!process.env.ADMIN_PASSWORD) {
    res.status(503).json({ error: 'Admin pas configuré (ADMIN_PASSWORD manquant)' }); return false;
  }
  const rec = adminFails;
  if (rec && rec.until > Date.now()) {
    res.status(429).json({ error: 'Trop de tentatives, réessaie plus tard' }); return false;
  }
  const given = crypto.createHash('sha256').update(String(password || '')).digest();
  const expected = crypto.createHash('sha256').update(process.env.ADMIN_PASSWORD).digest();
  if (!crypto.timingSafeEqual(given, expected)) {
    rec.count = (rec.last > Date.now() - 15 * 60 * 1000 ? rec.count : 0) + 1;
    rec.last = Date.now();
    rec.until = rec.count >= 10 ? Date.now() + 15 * 60 * 1000 : 0;
    res.status(401).json({ error: 'Mot de passe admin invalide' }); return false;
  }
  adminFails.count = 0; adminFails.until = 0;
  return true;
}
app.post('/api/admin/activate', h(async (req, res) => {
  if (!checkAdmin(req, res, (req.body || {}).password)) return;
  const plan = (req.body || {}).plan;
  if (!PLANS[plan]) return res.status(400).json({ error: 'Plan invalide (plus ou gold)' });
  const em = clean((req.body || {}).email, 200).toLowerCase();
  const u = await one('SELECT * FROM users WHERE email=?', [em]);
  if (!u) return res.status(404).json({ error: 'Aucun compte avec cet email' });
  const until = Math.max(Date.now(), Number(u.premium_until) || 0) + 30 * 24 * 3600 * 1000;
  await q('UPDATE users SET plan=?, premium_until=? WHERE id=?', [plan, until, u.id]);
  await adminDb.recordPayment({ reference: 'XGS-' + plan.toUpperCase() + '-' + u.id + '-' + Date.now(), email: em, name: u.name, items: 'Abonnement ' + (PLANS[plan].name || plan), totalCents: PLANS[plan].amount, currency: 'CAD', status: 'paid', kind: 'subscription', expiresAt: until });
  res.json({ ok: true, email: em, plan, premium_until: new Date(until).toISOString() });
}));

async function grantBoost(u, pack) {
  const until = Math.max(Date.now(), Number(u.boost_until) || 0) + BOOSTS[pack].hours * 3600 * 1000;
  await q('UPDATE users SET boost_until=? WHERE id=?', [until, u.id]);
  await q("UPDATE boost_requests SET status='activated', decided_at=? WHERE user_id=? AND status='pending'",
    [Date.now(), u.id]);
  return until;
}
app.post('/api/admin/boost-activate', h(async (req, res) => {
  if (!checkAdmin(req, res, (req.body || {}).password)) return;
  const pack = (req.body || {}).pack;
  if (!BOOSTS[pack]) return res.status(400).json({ error: 'Pack Boost invalide' });
  const em = clean((req.body || {}).email, 200).toLowerCase();
  const u = await one('SELECT * FROM users WHERE email=?', [em]);
  if (!u) return res.status(404).json({ error: 'Aucun compte avec cet email' });
  const until = await grantBoost(u, pack);
  await adminDb.recordPayment({ reference: 'XGS-BOOST-' + u.id + '-' + Date.now(), email: em, name: u.name, items: BOOSTS[pack].name, totalCents: BOOSTS[pack].amount, currency: 'CAD', status: 'paid', kind: 'subscription', expiresAt: until });
  res.json({ ok: true, email: em, pack, boost_until: new Date(until).toISOString() });
}));

// Pending Boost + verification requests for /admin.html review.
app.post('/api/admin/pending', h(async (req, res) => {
  if (!checkAdmin(req, res, (req.body || {}).password)) return;
  const boosts = await q(`SELECT b.id,b.pack,b.amount_cents,b.created_at,u.email,u.name,u.boost_until
    FROM boost_requests b JOIN users u ON u.id=b.user_id
    WHERE b.status='pending' ORDER BY b.created_at ASC`);
  const verifs = await q(`SELECT v.id,v.user_id,v.code,v.created_at,u.email,u.name,u.age,u.city,u.photo_url
    FROM verification_requests v JOIN users u ON u.id=v.user_id
    WHERE v.status='pending' ORDER BY v.created_at ASC`);
  const out = [];
  for (const v of verifs) {
    const photos = await photosOf(v.user_id);
    out.push({ id: v.id, code: v.code, created_at: Number(v.created_at), email: v.email,
      name: v.name, age: v.age, city: v.city,
      profile_photo_url: (photos.find(p => p.is_main) || photos[0] || {}).url || v.photo_url || '' });
  }
  res.json({ boosts: boosts.map(b => ({ id: b.id, pack: b.pack,
      name: BOOSTS[b.pack] ? BOOSTS[b.pack].name : b.pack,
      price_cad: Number(b.amount_cents) / 100, created_at: Number(b.created_at),
      email: b.email, user_name: b.name, boost_until: Number(b.boost_until) || 0 })),
    verifications: out });
}));
app.post('/api/admin/boost/decide', h(async (req, res) => {
  if (!checkAdmin(req, res, (req.body || {}).password)) return;
  const r = await one("SELECT * FROM boost_requests WHERE id=? AND status='pending'",
    [Number((req.body || {}).request_id)]);
  if (!r) return res.status(404).json({ error: 'Demande Boost introuvable ou déjà traitée' });
  if ((req.body || {}).decision === 'reject') {
    await q("UPDATE boost_requests SET status='rejected', decided_at=? WHERE id=?", [Date.now(), r.id]);
    return res.json({ ok: true, status: 'rejected' });
  }
  if (!BOOSTS[r.pack]) return res.status(400).json({ error: 'Pack Boost invalide' });
  const u = await one('SELECT * FROM users WHERE id=?', [r.user_id]);
  const until = await grantBoost(u, r.pack);
  await adminDb.recordPayment({ reference: 'XGS-BOOST-' + r.id, email: u.email, name: u.name, items: BOOSTS[r.pack].name, totalCents: BOOSTS[r.pack].amount, currency: 'CAD', status: 'paid', kind: 'subscription', expiresAt: until });
  res.json({ ok: true, status: 'activated', email: u.email, pack: r.pack,
    boost_until: new Date(until).toISOString() });
}));
// Private verification selfie: admin password in header only, never public.
app.get('/api/admin/verification-photo/:id', h(async (req, res) => {
  if (!checkAdmin(req, res, req.headers['x-admin-password'])) return;
  const v = await one('SELECT data,mime FROM verification_requests WHERE id=?',
    [Number(req.params.id)]);
  if (!v || !v.data) return res.status(404).json({ error: 'Selfie introuvable (déjà traité ?)' });
  res.setHeader('Content-Type', v.mime || 'image/jpeg');
  res.setHeader('Cache-Control', 'no-store');
  res.send(Buffer.isBuffer(v.data) ? v.data
    : typeof v.data === 'string' && v.data.startsWith('\\x')
      ? Buffer.from(v.data.slice(2), 'hex') : Buffer.from(v.data));
}));
app.post('/api/admin/verification/decide', h(async (req, res) => {
  if (!checkAdmin(req, res, (req.body || {}).password)) return;
  const r = await one("SELECT * FROM verification_requests WHERE id=? AND status='pending'",
    [Number((req.body || {}).request_id)]);
  if (!r) return res.status(404).json({ error: 'Demande de vérification introuvable ou déjà traitée' });
  const approve = (req.body || {}).decision === 'approve';
  // Purge the selfie blob either way; only the decision is kept.
  await q('UPDATE verification_requests SET status=?, decided_at=?, data=NULL WHERE id=?',
    [approve ? 'approved' : 'rejected', Date.now(), r.id]);
  if (approve) {
    await q("UPDATE users SET verified=1, verified_at=?, verification_code='' WHERE id=?",
      [Date.now(), r.user_id]);
  } else {
    // Fresh code for the next try.
    await q('UPDATE users SET verification_code=? WHERE id=?',
      ['XGS-' + crypto.randomBytes(2).toString('hex').toUpperCase(), r.user_id]);
  }
  const u = await one('SELECT email FROM users WHERE id=?', [r.user_id]);
  res.json({ ok: true, status: approve ? 'approved' : 'rejected', email: u ? u.email : '' });
}));
// Admin only (King): visits (anonymous, no IP) + payments/subscriptions database.
app.post('/api/admin/stats', h(async (req, res) => {
  if (!checkAdmin(req, res, (req.body || {}).password || req.headers['x-admin-password'])) return;
  const st = await adminDb.stats();
  const subs = await q("SELECT email,name,plan,premium_until,boost_until FROM users WHERE premium_until>? OR boost_until>? ORDER BY premium_until DESC", [Date.now(), Date.now()]);
  st.active_subscriptions = subs.map(u => ({ email: u.email, name: u.name, plan: u.plan, premium_until: Number(u.premium_until) || 0, boost_until: Number(u.boost_until) || 0 }));
  res.json(st);
}));
app.get('/admin-stats', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-stats.html')));
app.post('/api/checkout', auth, h(async (req, res) => {
  const plan = req.body && req.body.plan;
  if (!PLANS[plan]) return res.status(400).json({ error: 'Plan invalide' });
  if (!stripe) return res.status(503).json({ error: 'Paiement pas encore activé. Aucun montant ne sera facturé.' });
  try {
    const priceId = plan === 'plus' ? process.env.STRIPE_PRICE_PLUS : process.env.STRIPE_PRICE_GOLD;
    const line = priceId ? { price: priceId, quantity: 1 } : {
      price_data: { currency: 'cad', unit_amount: PLANS[plan].amount,
        product_data: { name: PLANS[plan].name + ' (30 jours)' } }, quantity: 1 };
    const session = await stripe.checkout.sessions.create({
      mode: 'payment', line_items: [line], customer_email: req.user.email,
      metadata: { user_id: String(req.user.id), plan },
      success_url: BASE_URL + '/?payment=success', cancel_url: BASE_URL + '/?payment=cancelled' });
    res.json({ url: session.url });
  } catch (e) { res.status(502).json({ error: 'Erreur Stripe: ' + e.message }); }
}));

app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE')
    return res.status(400).json({ error: 'Photo trop lourde: 5 Mo max chacune' });
  if (err && req.path.startsWith('/api/')) {
    console.error(err);
    return res.status(500).json({ error: 'Erreur serveur, réessaie.' });
  }
  next(err);
});

app.get(['/terms', '/privacy'], (req, res) => res.sendFile(path.join(__dirname, 'public', req.path.slice(1) + '.html')));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Introuvable' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

initDb()
  .then(() => app.listen(PORT, () => console.log(
    `XGS DATING on ${BASE_URL} (port ${PORT}), db ${USE_PG ? 'Postgres (persistent)' : 'SQLite (local dev only)'}, payments Interac manual${process.env.ADMIN_PASSWORD ? '' : ' (ADMIN_PASSWORD not set!)'}`)))
  .catch(e => { console.error('DB init failed:', e.message); process.exit(1); });
