'use strict';
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'xgs.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
fs.mkdirSync(path.join(__dirname, 'public', 'uploads'), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS users(
 id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL,
 name TEXT NOT NULL, age INTEGER NOT NULL, city TEXT DEFAULT '', bio TEXT DEFAULT '',
 interests TEXT DEFAULT '', photo_url TEXT DEFAULT '', plan TEXT DEFAULT 'free',
 premium_until INTEGER DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS swipes(user_id INTEGER NOT NULL, target_id INTEGER NOT NULL, action TEXT NOT NULL,
 created_at INTEGER NOT NULL, PRIMARY KEY(user_id,target_id));
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, sender_id INTEGER NOT NULL,
 receiver_id INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, read_at INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS blocks(user_id INTEGER NOT NULL, blocked_id INTEGER NOT NULL, PRIMARY KEY(user_id,blocked_id));
CREATE TABLE IF NOT EXISTS photos(id INTEGER PRIMARY KEY AUTOINCREMENT,
 user_id INTEGER NOT NULL, url TEXT NOT NULL, is_main INTEGER DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY AUTOINCREMENT, reporter_id INTEGER NOT NULL,
 reported_id INTEGER NOT NULL, reason TEXT DEFAULT '', created_at INTEGER NOT NULL);
`);

db.prepare(`INSERT INTO photos(user_id,url,is_main,created_at) SELECT id,photo_url,1,created_at FROM users
 WHERE photo_url LIKE '/uploads/%' AND id NOT IN (SELECT user_id FROM photos)`).run();
const app = express();
// Stripe webhook needs raw body - register before json parser
let stripe = null;
if (process.env.STRIPE_SECRET_KEY) {
  try { stripe = require('stripe')(process.env.STRIPE_SECRET_KEY); } catch (e) { console.error('Stripe init failed', e.message); }
}
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(503).send('webhook not configured');
  let event;
  try { event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET); }
  catch (e) { return res.status(400).send('bad signature'); }
  if (event.type === 'checkout.session.completed') {
    const s = event.data.object;
    const uid = Number(s.metadata && s.metadata.user_id);
    const plan = (s.metadata && s.metadata.plan) || 'plus';
    if (uid) db.prepare('UPDATE users SET plan=?, premium_until=? WHERE id=?')
      .run(plan, Date.now() + 30 * 24 * 3600 * 1000, uid);
  }
  res.json({ received: true });
});
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function hashPass(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(pw, salt, 64).toString('hex');
  return salt + ':' + h;
}
function verifyPass(pw, stored) {
  const [salt, h] = String(stored).split(':');
  if (!salt || !h) return false;
  const calc = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(calc, Buffer.from(h, 'hex'));
}
function makeSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const th = crypto.createHash('sha256').update(token).digest('hex');
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires) VALUES(?,?,?)')
    .run(th, userId, Date.now() + 30 * 24 * 3600 * 1000);
  res.setHeader('Set-Cookie',
    `xgs_session=${token}; HttpOnly; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax${BASE_URL.startsWith('https') ? '; Secure' : ''}`);
}
function auth(req, res, next) {
  const m = /(?:^|;\s*)xgs_session=([a-f0-9]+)/.exec(req.headers.cookie || '');
  if (!m) return res.status(401).json({ error: 'Non connecté' });
  const th = crypto.createHash('sha256').update(m[1]).digest('hex');
  const s = db.prepare('SELECT * FROM sessions WHERE token_hash=? AND expires>?').get(th, Date.now());
  if (!s) return res.status(401).json({ error: 'Session expirée' });
  req.user = db.prepare('SELECT * FROM users WHERE id=?').get(s.user_id);
  if (!req.user) return res.status(401).json({ error: 'Non connecté' });
  next();
}
const isPremium = u => u.premium_until > Date.now() && u.plan !== 'free';
const photosOf = uid => db.prepare('SELECT id,url,is_main FROM photos WHERE user_id=? ORDER BY is_main DESC,id ASC').all(uid)
  .map(p=>({id:p.id,url:p.url,is_main:!!p.is_main}));
const pub = u => { const photos=photosOf(u.id); const main=photos.find(p=>p.is_main)||photos[0];
 return { id: u.id, name: u.name, age: u.age, city: u.city, bio: u.bio, interests: u.interests,
  photo_url: main?main.url:u.photo_url, photos, plan: isPremium(u) ? u.plan : 'free' }; };
const clean = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

app.get('/api/health', (req, res) => res.json({ ok: true, name: 'XGS DATING', payments: !!stripe }));

app.post('/api/register', (req, res) => {
  const { email, password, name, age, city, bio, interests, photo_url, adult } = req.body || {};
  const em = clean(email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) return res.status(400).json({ error: 'Email invalide' });
  if (!password || String(password).length < 8) return res.status(400).json({ error: 'Mot de passe: 8 caractères minimum' });
  if (!clean(name, 60)) return res.status(400).json({ error: 'Nom requis' });
  const a = Number(age);
  if (!adult || !Number.isInteger(a) || a < 18 || a > 120)
    return res.status(400).json({ error: 'Tu dois avoir 18 ans ou plus' });
  if (db.prepare('SELECT id FROM users WHERE email=?').get(em))
    return res.status(409).json({ error: 'Compte déjà existant avec cet email' });
  const r = db.prepare(`INSERT INTO users(email,pass_hash,name,age,city,bio,interests,photo_url,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(em, hashPass(String(password)), clean(name, 60), a,
    clean(city, 80), clean(bio, 500), clean(interests, 300), clean(photo_url, 500), Date.now());
  makeSession(res, Number(r.lastInsertRowid));
  res.status(201).json({ user: pub(db.prepare('SELECT * FROM users WHERE id=?').get(Number(r.lastInsertRowid))) });
});

app.post('/api/login', (req, res) => {
  const em = clean(req.body && req.body.email, 200).toLowerCase();
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(em);
  if (!u || !verifyPass(String((req.body || {}).password || ''), u.pass_hash))
    return res.status(401).json({ error: 'Email ou mot de passe incorrect' });
  makeSession(res, u.id);
  res.json({ user: pub(u) });
});
app.post('/api/logout', auth, (req, res) => {
  const m = /(?:^|;\s*)xgs_session=([a-f0-9]+)/.exec(req.headers.cookie || '');
  if (m) db.prepare('DELETE FROM sessions WHERE token_hash=?')
    .run(crypto.createHash('sha256').update(m[1]).digest('hex'));
  res.setHeader('Set-Cookie', 'xgs_session=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/me', auth, (req, res) => res.json({ user: { ...pub(req.user), email: req.user.email } }));

app.put('/api/profile', auth, (req, res) => {
  const { name, age, city, bio, interests, photo_url } = req.body || {};
  const a = age == null ? req.user.age : Number(age);
  if (!Number.isInteger(a) || a < 18 || a > 120) return res.status(400).json({ error: 'Âge 18+ requis' });
  db.prepare('UPDATE users SET name=?,age=?,city=?,bio=?,interests=?,photo_url=? WHERE id=?').run(
    clean(name, 60) || req.user.name, a, clean(city, 80), clean(bio, 500),
    clean(interests, 300), clean(photo_url, 500), req.user.id);
  res.json({ user: pub(db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id)) });
});

const upload = multer({ storage: multer.diskStorage({
  destination: path.join(__dirname, 'public', 'uploads'),
  filename: (req, file, cb) => cb(null, req.user.id + '-' + Date.now() +
    (path.extname(file.originalname).toLowerCase().match(/^\.(jpg|jpeg|png|webp|gif)$/) ? path.extname(file.originalname).toLowerCase() : '.jpg'))
}), limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^image\/(jpeg|png|webp|gif)$/.test(file.mimetype)) });
const MAX_PHOTOS=10;
function addPhotos(req,files){
 const cur=db.prepare('SELECT COUNT(*) c FROM photos WHERE user_id=?').get(req.user.id).c;
 if(cur+files.length>MAX_PHOTOS){files.forEach(f=>fs.unlink(f.path,()=>{}));
  return {error:`Maximum ${MAX_PHOTOS} photos. Tu en as déjà ${cur}.`};}
 const added=[];
 for(const f of files){const url='/uploads/'+f.filename;const isMain=cur===0&&added.length===0?1:0;
  const r=db.prepare('INSERT INTO photos(user_id,url,is_main,created_at) VALUES(?,?,?,?)').run(req.user.id,url,isMain,Date.now());
  if(isMain)db.prepare('UPDATE users SET photo_url=? WHERE id=?').run(url,req.user.id);
  added.push({id:Number(r.lastInsertRowid),url,is_main:!!isMain});}
 return {added};
}
app.get('/api/photos',auth,(req,res)=>res.json({photos:photosOf(req.user.id),max:MAX_PHOTOS}));
app.post('/api/photos',auth,upload.array('photos',MAX_PHOTOS),(req,res)=>{
 if(!req.files||!req.files.length)return res.status(400).json({error:'Choisis au moins une image (jpg/png/webp/gif, 5 Mo max chacune)'});
 const r=addPhotos(req,req.files); if(r.error)return res.status(400).json(r);
 res.status(201).json({photos:photosOf(req.user.id),added:r.added});});
app.post('/api/profile/photo', auth, upload.single('photo'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Image requise (jpg/png/webp, 5 Mo max)' });
  const r=addPhotos(req,[req.file]); if(r.error)return res.status(400).json(r);
  res.json({ photo_url: r.added[0].url, photos: photosOf(req.user.id) });
});
app.put('/api/photos/:id/main',auth,(req,res)=>{
 const ph=db.prepare('SELECT * FROM photos WHERE id=? AND user_id=?').get(Number(req.params.id),req.user.id);
 if(!ph)return res.status(404).json({error:'Photo introuvable'});
 db.prepare('UPDATE photos SET is_main=0 WHERE user_id=?').run(req.user.id);
 db.prepare('UPDATE photos SET is_main=1 WHERE id=?').run(ph.id);
 db.prepare('UPDATE users SET photo_url=? WHERE id=?').run(ph.url,req.user.id);
 res.json({photos:photosOf(req.user.id),photo_url:ph.url});});
app.delete('/api/photos/:id',auth,(req,res)=>{
 const ph=db.prepare('SELECT * FROM photos WHERE id=? AND user_id=?').get(Number(req.params.id),req.user.id);
 if(!ph)return res.status(404).json({error:'Photo introuvable'});
 db.prepare('DELETE FROM photos WHERE id=?').run(ph.id);
 if(ph.url.startsWith('/uploads/'))fs.unlink(path.join(__dirname,'public',ph.url),()=>{});
 if(ph.is_main){const nxt=db.prepare('SELECT * FROM photos WHERE user_id=? ORDER BY id ASC LIMIT 1').get(req.user.id);
  if(nxt){db.prepare('UPDATE photos SET is_main=1 WHERE id=?').run(nxt.id);
   db.prepare('UPDATE users SET photo_url=? WHERE id=?').run(nxt.url,req.user.id);}
  else db.prepare("UPDATE users SET photo_url='' WHERE id=?").run(req.user.id);}
 res.json({photos:photosOf(req.user.id)});});

app.use((err,req,res,next)=>{ if(err&&err.code==='LIMIT_FILE_SIZE')return res.status(400).json({error:'Photo trop lourde: 5 Mo max chacune'});
 if(err)return res.status(400).json({error:err.message}); next(); });
app.get('/api/discover', auth, (req, res) => {
  const rows = db.prepare(`SELECT * FROM users WHERE id<>?
    AND id NOT IN (SELECT target_id FROM swipes WHERE user_id=?)
    AND id NOT IN (SELECT blocked_id FROM blocks WHERE user_id=?)
    AND id NOT IN (SELECT user_id FROM blocks WHERE blocked_id=?)
    ORDER BY created_at DESC LIMIT 50`).all(req.user.id, req.user.id, req.user.id, req.user.id);
  res.json({ profiles: rows.map(pub) });
});

function matched(a, b) {
  const x = db.prepare("SELECT 1 FROM swipes WHERE user_id=? AND target_id=? AND action IN ('like','super')").get(a, b);
  const y = db.prepare("SELECT 1 FROM swipes WHERE user_id=? AND target_id=? AND action IN ('like','super')").get(b, a);
  return !!(x && y);
}
app.post('/api/swipe', auth, (req, res) => {
  const target = Number(req.body && req.body.target_id);
  const action = req.body && req.body.action;
  if (!['like', 'pass', 'super'].includes(action) || !target || target === req.user.id)
    return res.status(400).json({ error: 'Action invalide' });
  if (!db.prepare('SELECT id FROM users WHERE id=?').get(target))
    return res.status(404).json({ error: 'Profil introuvable' });
  db.prepare('INSERT OR REPLACE INTO swipes(user_id,target_id,action,created_at) VALUES(?,?,?,?)')
    .run(req.user.id, target, action, Date.now());
  res.json({ ok: true, match: action !== 'pass' && matched(req.user.id, target) });
});

app.get('/api/matches', auth, (req, res) => {
  const rows = db.prepare(`SELECT u.* FROM users u
    JOIN swipes s1 ON s1.user_id=? AND s1.target_id=u.id AND s1.action IN ('like','super')
    JOIN swipes s2 ON s2.user_id=u.id AND s2.target_id=? AND s2.action IN ('like','super')
    WHERE u.id NOT IN (SELECT blocked_id FROM blocks WHERE user_id=?)`).all(req.user.id, req.user.id, req.user.id);
  const out = rows.map(u => {
    const last = db.prepare(`SELECT * FROM messages WHERE (sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?)
      ORDER BY created_at DESC LIMIT 1`).get(req.user.id, u.id, u.id, req.user.id);
    const unread = db.prepare('SELECT COUNT(*) c FROM messages WHERE sender_id=? AND receiver_id=? AND read_at=0')
      .get(u.id, req.user.id).c;
    return { ...pub(u), last_message: last ? last.body : null, unread: Number(unread) };
  });
  res.json({ matches: out });
});

app.get('/api/likes', auth, (req, res) => {
  const rows = db.prepare(`SELECT u.* FROM users u JOIN swipes s ON s.user_id=u.id AND s.target_id=?
    AND s.action IN ('like','super')
    WHERE u.id NOT IN (SELECT target_id FROM swipes WHERE user_id=?)`).all(req.user.id, req.user.id);
  if (!isPremium(req.user)) return res.json({ count: rows.length, locked: true, profiles: [] });
  res.json({ count: rows.length, locked: false, profiles: rows.map(pub) });
});

app.get('/api/messages/:id', auth, (req, res) => {
  const other = Number(req.params.id);
  if (!matched(req.user.id, other)) return res.status(403).json({ error: 'Messagerie réservée aux matchs' });
  db.prepare('UPDATE messages SET read_at=? WHERE sender_id=? AND receiver_id=? AND read_at=0')
    .run(Date.now(), other, req.user.id);
  const rows = db.prepare(`SELECT * FROM messages WHERE (sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?)
    ORDER BY created_at ASC LIMIT 500`).all(req.user.id, other, other, req.user.id);
  res.json({ messages: rows.map(m => ({ id: m.id, from_me: m.sender_id === req.user.id, body: m.body, created_at: m.created_at })) });
});
app.post('/api/messages/:id', auth, (req, res) => {
  const other = Number(req.params.id);
  const body = clean(req.body && req.body.body, 2000);
  if (!body) return res.status(400).json({ error: 'Message vide' });
  if (!matched(req.user.id, other)) return res.status(403).json({ error: 'Messagerie réservée aux matchs' });
  if (db.prepare('SELECT 1 FROM blocks WHERE (user_id=? AND blocked_id=?) OR (user_id=? AND blocked_id=?)')
    .get(req.user.id, other, other, req.user.id)) return res.status(403).json({ error: 'Utilisateur bloqué' });
  const r = db.prepare('INSERT INTO messages(sender_id,receiver_id,body,created_at) VALUES(?,?,?,?)')
    .run(req.user.id, other, body, Date.now());
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

app.post('/api/block', auth, (req, res) => {
  const t = Number(req.body && req.body.target_id);
  if (!t) return res.status(400).json({ error: 'Cible invalide' });
  db.prepare('INSERT OR IGNORE INTO blocks(user_id,blocked_id) VALUES(?,?)').run(req.user.id, t);
  res.json({ ok: true });
});
app.post('/api/report', auth, (req, res) => {
  const t = Number(req.body && req.body.target_id);
  if (!t) return res.status(400).json({ error: 'Cible invalide' });
  db.prepare('INSERT INTO reports(reporter_id,reported_id,reason,created_at) VALUES(?,?,?,?)')
    .run(req.user.id, t, clean(req.body.reason, 500), Date.now());
  db.prepare('INSERT OR IGNORE INTO blocks(user_id,blocked_id) VALUES(?,?)').run(req.user.id, t);
  res.json({ ok: true });
});

const PLANS = { plus: { name: 'XGS Premium Plus', amount: 1499 }, gold: { name: 'XGS Premium Gold', amount: 2999 } };
app.get('/api/plans', (req, res) => res.json({ payments_active: !!stripe,
  plans: Object.entries(PLANS).map(([id, p]) => ({ id, name: p.name, price_cad: p.amount / 100 })) }));
app.post('/api/checkout', auth, async (req, res) => {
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
});

app.get(['/terms', '/privacy'], (req, res) => res.sendFile(path.join(__dirname, 'public', req.path.slice(1) + '.html')));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Introuvable' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.listen(PORT, () => console.log(`XGS DATING on ${BASE_URL} (port ${PORT}), payments ${stripe ? 'ON' : 'OFF (no Stripe key)'}`));
