// Dose Hub — the roastery-side service. Holds the coffee catalog and price
// rules, receives orders from client shops (per-shop API keys), sends receipt
// and confirmation emails, and serves the roastery dashboard: orders inbox,
// shops, catalog, and patterns.
require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const path = require('path');
const { BAG_LBS, isRetail, catalogForShop, priceOrderItems } = require('./pricing');
const { parseProductDoc, suggestMatch } = require('./docimport');

const app = express();
app.set('trust proxy', 1); // Railway proxy — needed for req.protocol/req.ip
app.use(express.json());

const dbPath = process.env.HUB_DB_PATH || '/app/data/hub.db';
require('fs').mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);

const CURRENCY = process.env.HUB_CURRENCY || '$';

db.exec(`
  CREATE TABLE IF NOT EXISTS shops (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    email TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS catalog (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    notes TEXT,
    price_per_lb REAL NOT NULL DEFAULT 0,
    retail_price REAL,
    badge TEXT DEFAULT '',
    low_stock INTEGER DEFAULT 0,
    visibility TEXT NOT NULL DEFAULT 'standard' CHECK(visibility IN ('standard','exclusive')),
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS roast_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    period_type TEXT NOT NULL CHECK(period_type IN ('week','month')),
    period TEXT NOT NULL,
    shop_id INTEGER NOT NULL,
    shop_name TEXT NOT NULL,
    coffee_name TEXT NOT NULL,
    roast TEXT NOT NULL,
    lbs REAL NOT NULL,
    cost REAL,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(period_type, period, shop_id, coffee_name, roast)
  );

  CREATE TABLE IF NOT EXISTS catalog_visibility (
    coffee_id INTEGER NOT NULL REFERENCES catalog(id),
    shop_id INTEGER NOT NULL REFERENCES shops(id),
    PRIMARY KEY (coffee_id, shop_id)
  );

  CREATE TABLE IF NOT EXISTS price_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_id INTEGER NOT NULL REFERENCES shops(id),
    coffee_id INTEGER REFERENCES catalog(id),
    rule_type TEXT NOT NULL CHECK(rule_type IN ('amount_off','percent_off','override')),
    value REAL NOT NULL DEFAULT 0
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_rules_unique ON price_rules(shop_id, IFNULL(coffee_id, 0));

  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_id INTEGER NOT NULL REFERENCES shops(id),
    order_date TEXT NOT NULL,
    requested_date TEXT,
    espresso_lbs REAL DEFAULT 0,
    drip_lbs REAL DEFAULT 0,
    coldbrew_lbs REAL DEFAULT 0,
    pourover_lbs REAL DEFAULT 0,
    total_lbs REAL DEFAULT 0,
    total_cost REAL,
    notes TEXT,
    placed_by TEXT,
    source_order_id INTEGER,
    status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','confirmed','shipped','delivered')),
    received_at TEXT DEFAULT (datetime('now'))
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_dedupe ON orders(shop_id, source_order_id);

  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id),
    coffee_id INTEGER,
    coffee_name TEXT NOT NULL,
    roast TEXT NOT NULL CHECK(roast IN ('espresso','filter','retail','retail_espresso','retail_filter')),
    lbs REAL NOT NULL,
    bags INTEGER,
    price_per_lb REAL NOT NULL,
    line_total REAL NOT NULL,
    roasted INTEGER DEFAULT 0,
    roasted_at TEXT,
    packed INTEGER DEFAULT 0,
    packed_at TEXT
  );

  -- What one roast batch is, per roast profile: green weight in, roasted
  -- weight out. coffee_id 0 holds the roastery-wide defaults; other rows are
  -- per-coffee overrides.
  CREATE TABLE IF NOT EXISTS roast_math (
    coffee_id INTEGER NOT NULL DEFAULT 0,
    profile TEXT NOT NULL CHECK(profile IN ('espresso','filter')),
    green_in REAL NOT NULL,
    roasted_out REAL NOT NULL,
    PRIMARY KEY (coffee_id, profile)
  );

  -- Roasted coffee sitting at the roastery ("On Hand"), as a movements
  -- ledger: batches add, order fills and manual adjustments subtract.
  -- Current stock per coffee x profile = SUM(delta_lbs).
  CREATE TABLE IF NOT EXISTS stock_moves (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    coffee_id INTEGER NOT NULL,
    coffee_name TEXT NOT NULL,
    profile TEXT NOT NULL CHECK(profile IN ('espresso','filter')),
    delta_lbs REAL NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );

  -- Blend recipes: which green coffees make up a blend, as ratios summing
  -- to 1. variant_shop_id NULL is the house recipe; a row set carries a
  -- client-specific roast (that shop's orders roast as their own batches).
  CREATE TABLE IF NOT EXISTS blend_components (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    coffee_id INTEGER NOT NULL,
    variant_shop_id INTEGER,
    component_coffee_id INTEGER NOT NULL,
    ratio REAL NOT NULL
  );

  -- A client variant's own batch math (their roast runs lighter/darker, so
  -- moisture loss differs). Missing rows fall back to the blend's own
  -- roast_math override, then the house defaults.
  CREATE TABLE IF NOT EXISTS blend_variant_math (
    coffee_id INTEGER NOT NULL,
    variant_shop_id INTEGER NOT NULL,
    profile TEXT NOT NULL CHECK(profile IN ('espresso','filter')),
    green_in REAL NOT NULL,
    roasted_out REAL NOT NULL,
    PRIMARY KEY (coffee_id, variant_shop_id, profile)
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    expires_at TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS hub_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'staff' CHECK(role IN ('owner','staff')),
    active INTEGER NOT NULL DEFAULT 1,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    last_active_at TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT DEFAULT (datetime('now')),
    username TEXT NOT NULL,
    action TEXT NOT NULL
  );
`);

// Databases created before this version predate some columns.
try { db.exec('ALTER TABLE shops ADD COLUMN email TEXT'); } catch { /* present */ }
// Sessions predate named accounts — old tokens carry no user and stop working.
try { db.exec('ALTER TABLE sessions ADD COLUMN user_id INTEGER'); } catch { /* present */ }
// Coffee info sheets: label facts + free-form sections + brew notes per roast.
for (const col of ['info_country TEXT', 'info_region TEXT', 'info_producer TEXT', 'info_variety TEXT',
                   'info_process TEXT', 'info_altitude TEXT', 'brew_filter TEXT', 'brew_espresso TEXT', 'info_sections TEXT']) {
  try { db.exec(`ALTER TABLE catalog ADD COLUMN ${col}`); } catch { /* present */ }
}
try { db.exec('ALTER TABLE hub_users ADD COLUMN email TEXT'); } catch { /* present */ }
try { db.exec('ALTER TABLE stock_moves ADD COLUMN created_by TEXT'); } catch { /* present */ }
try { db.exec('ALTER TABLE stock_moves ADD COLUMN variant_shop_id INTEGER'); } catch { /* present */ }
try { db.exec('ALTER TABLE shops ADD COLUMN app_url TEXT'); } catch { /* present */ }
// Pre-chain databases keep login columns ON shops until the shop_logins
// migration below lifts them out; fresh databases never grow them.
const preChainShops = ((db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='shops'").get() || { sql: '' }).sql || '').includes('login_username');
if (preChainShops) {
  for (const col of ['last_auth_ok_at TEXT', 'last_auth_fail_at TEXT', 'auth_fail_count INTEGER DEFAULT 0']) {
    try { db.exec(`ALTER TABLE shops ADD COLUMN ${col}`); } catch { /* present */ }
  }
}
for (const col of ['confirmed_by TEXT', 'confirmed_at TEXT', 'shipped_by TEXT', 'shipped_at TEXT']) {
  try { db.exec(`ALTER TABLE orders ADD COLUMN ${col}`); } catch { /* present */ }
}
if (preChainShops) {
  for (const col of ['password_hash TEXT', 'salt TEXT', 'invite_token_hash TEXT', 'invite_expires_at TEXT']) {
    try { db.exec(`ALTER TABLE shops ADD COLUMN ${col}`); } catch { /* present */ }
  }
}
for (const col of ['requested_date TEXT', 'total_lbs REAL DEFAULT 0', 'total_cost REAL']) {
  try { db.exec(`ALTER TABLE orders ADD COLUMN ${col}`); } catch { /* present */ }
}
try { db.exec('ALTER TABLE catalog ADD COLUMN retail_price REAL'); } catch { /* present */ }
for (const col of ['bags INTEGER', 'roasted INTEGER DEFAULT 0', 'roasted_at TEXT', 'packed INTEGER DEFAULT 0', 'packed_at TEXT']) {
  try { db.exec(`ALTER TABLE order_items ADD COLUMN ${col}`); } catch { /* present */ }
}
// Cup profile: up to three house-vocabulary tags per coffee (JSON array).
try { db.exec('ALTER TABLE catalog ADD COLUMN profile_tags TEXT'); } catch { /* present */ }
// Odd settings that belong to the hub itself (e.g. the product-doc URL).
db.exec('CREATE TABLE IF NOT EXISTS hub_meta (key TEXT PRIMARY KEY, value TEXT)');

// Widen CHECK constraints from earlier versions (SQLite requires a rebuild).
function rebuildTable(table, needle, createSql, columns) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table);
  if (!row || row.sql.includes(needle)) return;
  // legacy_alter_table: RENAME must NOT rewrite other tables' FK references
  // to point at the throwaway _migr name (they'd dangle after the DROP).
  db.pragma('foreign_keys = OFF');
  db.pragma('legacy_alter_table = ON');
  db.exec(`ALTER TABLE ${table} RENAME TO ${table}_migr`);
  db.exec(createSql);
  db.exec(`INSERT INTO ${table} (${columns}) SELECT ${columns} FROM ${table}_migr`);
  db.exec(`DROP TABLE ${table}_migr`);
  db.pragma('legacy_alter_table = OFF');
  db.pragma('foreign_keys = ON');
  console.log(`Migrated ${table} schema`);
}
rebuildTable('orders', "'shipped'", `CREATE TABLE orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES shops(id),
  order_date TEXT NOT NULL,
  requested_date TEXT,
  espresso_lbs REAL DEFAULT 0, drip_lbs REAL DEFAULT 0, coldbrew_lbs REAL DEFAULT 0, pourover_lbs REAL DEFAULT 0,
  total_lbs REAL DEFAULT 0, total_cost REAL,
  notes TEXT, placed_by TEXT, source_order_id INTEGER,
  status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','confirmed','shipped','delivered')),
  received_at TEXT DEFAULT (datetime('now'))
)`, 'id, shop_id, order_date, requested_date, espresso_lbs, drip_lbs, coldbrew_lbs, pourover_lbs, total_lbs, total_cost, notes, placed_by, source_order_id, status, received_at');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_dedupe ON orders(shop_id, source_order_id)');
rebuildTable('order_items', "'retail_espresso'", `CREATE TABLE order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  coffee_id INTEGER,
  coffee_name TEXT NOT NULL,
  roast TEXT NOT NULL CHECK(roast IN ('espresso','filter','retail','retail_espresso','retail_filter')),
  lbs REAL NOT NULL,
  bags INTEGER,
  price_per_lb REAL NOT NULL,
  line_total REAL NOT NULL,
  roasted INTEGER DEFAULT 0,
  roasted_at TEXT,
  packed INTEGER DEFAULT 0,
  packed_at TEXT
)`, 'id, order_id, coffee_id, coffee_name, roast, lbs, bags, price_per_lb, line_total, roasted, roasted_at, packed, packed_at');

// Seed the roastery-wide batch defaults once (55 lbs green → ~47.5/48 out).
db.prepare("INSERT OR IGNORE INTO roast_math (coffee_id, profile, green_in, roasted_out) VALUES (0,'espresso',55,47.5)").run();
db.prepare("INSERT OR IGNORE INTO roast_math (coffee_id, profile, green_in, roasted_out) VALUES (0,'filter',55,48)").run();

// Per-shop API keys are gone: every shop signs in at the portal with its own
// account, and the portal itself authenticates with PORTAL_KEY. Databases
// from the per-deployment era drop the column in place.
{
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='shops'").get();
  if (row && row.sql.includes('api_key_hash')) {
    const cols = 'id, name, email, app_url, login_username, password_hash, salt, invite_token_hash, invite_expires_at, last_auth_ok_at, last_auth_fail_at, auth_fail_count, created_at';
    db.pragma('foreign_keys = OFF');
  db.pragma('legacy_alter_table = ON'); // keep orders/price_rules FK text pointing at "shops"
    db.exec('ALTER TABLE shops RENAME TO shops_migr');
    db.exec(`CREATE TABLE shops (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      email TEXT,
      app_url TEXT,
      login_username TEXT,
      password_hash TEXT,
      salt TEXT,
      invite_token_hash TEXT,
      invite_expires_at TEXT,
      last_auth_ok_at TEXT,
      last_auth_fail_at TEXT,
      auth_fail_count INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    )`);
    db.exec(`INSERT INTO shops (${cols}) SELECT ${cols} FROM shops_migr`);
    db.exec('DROP TABLE shops_migr');
    db.pragma('legacy_alter_table = OFF');
  db.pragma('foreign_keys = ON');
    console.log('Migrated shops schema — per-shop API keys removed');
  }
}

// ─── Chain accounts: logins live apart from stores ───────────────────────────
// An OWNER login can be granted to several stores of one chain; a MANAGER
// belongs to exactly one. Existing shop logins migrate as the Owner of their
// store, then the login columns leave the shops table for good.
db.exec(`
  CREATE TABLE IF NOT EXISTS shop_logins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    email TEXT,
    role TEXT NOT NULL DEFAULT 'owner' CHECK(role IN ('owner','manager')),
    password_hash TEXT,
    salt TEXT,
    invite_token_hash TEXT,
    invite_expires_at TEXT,
    last_auth_ok_at TEXT,
    last_auth_fail_at TEXT,
    auth_fail_count INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS shop_login_access (
    login_id INTEGER NOT NULL REFERENCES shop_logins(id),
    shop_id INTEGER NOT NULL REFERENCES shops(id),
    PRIMARY KEY (login_id, shop_id)
  );
`);
{
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='shops'").get();
  if (row && row.sql.includes('login_username')) {
    const ins = db.prepare(`INSERT INTO shop_logins
      (username, email, role, password_hash, salt, invite_token_hash, invite_expires_at, last_auth_ok_at, last_auth_fail_at, auth_fail_count)
      VALUES (?,?,?,?,?,?,?,?,?,?)`);
    const grant = db.prepare('INSERT INTO shop_login_access (login_id, shop_id) VALUES (?,?)');
    for (const sh of db.prepare('SELECT * FROM shops WHERE login_username IS NOT NULL').all()) {
      const r = ins.run(sh.login_username, sh.email, 'owner', sh.password_hash, sh.salt,
        sh.invite_token_hash, sh.invite_expires_at, sh.last_auth_ok_at, sh.last_auth_fail_at, sh.auth_fail_count || 0);
      grant.run(r.lastInsertRowid, sh.id);
    }
    const cols2 = 'id, name, email, app_url, created_at';
    db.pragma('foreign_keys = OFF');
    db.pragma('legacy_alter_table = ON');
    db.exec('ALTER TABLE shops RENAME TO shops_migr2');
    db.exec(`CREATE TABLE shops (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      email TEXT,
      app_url TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )`);
    db.exec(`INSERT INTO shops (${cols2}) SELECT ${cols2} FROM shops_migr2`);
    db.exec('DROP TABLE shops_migr2');
    db.pragma('legacy_alter_table = OFF');
    db.pragma('foreign_keys = ON');
    console.log('Migrated shop logins to chain accounts (owners span stores)');
  }
}

const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const SESSION_DAYS = 30;
const money = v => `${CURRENCY}${(Math.round(v * 100) / 100).toFixed(2)}`;

// ─── Shop login credentials ──────────────────────────────────────────────────
// The hub is the identity provider for the shop portal: each shop has a login
// username (derived from its name), an email, and a password. The portal
// verifies logins against /api/portal/auth with the PORTAL_KEY credential.
const { promisify } = require('util');
const scryptAsync = promisify(crypto.scrypt);
const SHOP_PASSWORD_MIN = 8;

async function hashPassword(password, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const hash = await scryptAsync(String(password), salt, 64);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

async function verifyShopPassword(shop, password) {
  if (!shop.password_hash || !shop.salt) return false;
  const { hash } = await hashPassword(password, shop.salt);
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(shop.password_hash, 'hex'));
}

// "Boxx Kadıköy" → "boxx-kadikoy", made unique.
function genLoginUsername(name) {
  let base = String(name).toLowerCase()
    .replace(/ı/g, 'i').replace(/ğ/g, 'g').replace(/ş/g, 's').replace(/ç/g, 'c').replace(/ö/g, 'o').replace(/ü/g, 'u')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (base.length < 3) base = ('shop-' + base).replace(/-$/, '');
  let candidate = base, n = 2;
  while (db.prepare('SELECT 1 FROM shop_logins WHERE username=?').get(candidate)) candidate = `${base}-${n++}`;
  return candidate;
}

// Env values pasted into dashboards often pick up stray whitespace or
// wrapping quotes — normalize before use.
function cleanEnv(v) {
  let s = String(v || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim();
  return s;
}
const RESEND_KEY = cleanEnv(process.env.RESEND_API_KEY);

// Master credential for the Dose Portal — the single shop-app deployment that
// serves every shop. It authenticates once with this key and names the shop
// per request. Humans never hold keys: they sign in with their accounts.
const PORTAL_KEY = cleanEnv(process.env.PORTAL_KEY);

// Boot + live diagnostics: which optional config the running process actually
// has (booleans and lengths only — never values).
function storageIsPersistent() {
  try {
    const mounts = require('fs').readFileSync('/proc/self/mounts', 'utf8')
      .split('\n').map(l => l.split(' ')[1]).filter(Boolean);
    const dir = path.dirname(dbPath);
    return mounts.some(m => m !== '/' && (dir === m || dir.startsWith(m + '/')));
  } catch { return null; }
}

const configReport = () => ({
  ok: true,
  storage_persistent: process.env.NODE_ENV === 'production' ? storageIsPersistent() : true,
  email_configured: !!RESEND_KEY,
  email_key_length: RESEND_KEY.length, // Resend keys are ~36 chars — a short value means a truncated paste
  email_from_set: !!cleanEnv(process.env.HUB_EMAIL_FROM),
  reply_to_set: !!cleanEnv(process.env.HUB_REPLY_TO),
  notify_email_set: !!cleanEnv(process.env.HUB_NOTIFY_EMAIL),
  password_set: !!process.env.HUB_PASSWORD,
  portal_key_set: !!PORTAL_KEY,
  currency: CURRENCY,
});
console.log('Hub config:', JSON.stringify(configReport()));

// ─── Nightly backups ─────────────────────────────────────────────────────────
// One snapshot per LA calendar day on the hub's own volume, newest
// BACKUP_KEEP retained. db.backup() is SQLite's online backup — safe live.
const fsb = require('fs');
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(path.dirname(dbPath), 'backups');
const BACKUP_KEEP = Math.max(1, parseInt(process.env.BACKUP_KEEP, 10) || 14);
const BACKUP_RE = /^hub-\d{4}-\d{2}-\d{2}\.db$/;
const backupToday = () => new Date().toLocaleDateString('en-CA', { timeZone: process.env.HUB_TZ || 'America/Los_Angeles' });

function listBackups() {
  try { return fsb.readdirSync(BACKUP_DIR).filter(f => BACKUP_RE.test(f)).sort(); } catch { return []; }
}

async function runBackup({ force = false } = {}) {
  fsb.mkdirSync(BACKUP_DIR, { recursive: true });
  const target = path.join(BACKUP_DIR, `hub-${backupToday()}.db`);
  if (!force && fsb.existsSync(target)) return { written: false, file: path.basename(target) };
  const tmp = target + '.tmp';
  await db.backup(tmp);
  fsb.renameSync(tmp, target); // appear atomically — a download never sees a half-written file
  const files = listBackups();
  for (const f of files.slice(0, Math.max(0, files.length - BACKUP_KEEP))) fsb.unlinkSync(path.join(BACKUP_DIR, f));
  console.log(`Backup written: ${target}`);
  return { written: true, file: path.basename(target) };
}

const backupTick = () => runBackup().catch(err => console.error('BACKUP FAILED:', err.message));
backupTick();
setInterval(backupTick, 60 * 60 * 1000).unref();

function backupStatus() {
  const files = listBackups();
  if (!files.length) return { count: 0, last: null, age_hours: null };
  const last = files[files.length - 1];
  const st = fsb.statSync(path.join(BACKUP_DIR, last));
  return { count: files.length, last, age_hours: Math.round((Date.now() - st.mtimeMs) / 36e5 * 10) / 10 };
}

app.get('/api/health', async (req, res) => {
  const report = configReport();
  report.backup = backupStatus();
  report.named_accounts = hubUsersExist();
  // /api/health?probe=email — ask Resend directly whether the configured key
  // is accepted (no email is sent).
  if (req.query.probe === 'email' && RESEND_KEY) {
    try {
      const r = await fetch('https://api.resend.com/domains', { headers: { 'Authorization': `Bearer ${RESEND_KEY}` } });
      const body = await r.json().catch(() => ({}));
      if (r.ok) {
        report.email_probe = { status: r.status, message: 'ok — Resend accepts this key (full access)', domains: (body.data || []).map(d => `${d.name}: ${d.status}`) };
      } else if (/restricted to only send/i.test(body.message || '')) {
        // Sending-only keys can't list domains but CAN send — that's a pass.
        report.email_probe = { status: 200, message: 'ok — Resend accepts this key (sending-only; domain list not visible to it)' };
      } else {
        report.email_probe = { status: r.status, message: body.message || 'error' };
      }
    } catch (e) {
      report.email_probe = { status: 0, message: `Could not reach Resend: ${e.message}` };
    }
  }
  res.json(report);
});

// ─── Roastery auth (named accounts; HUB_PASSWORD bootstraps the first owner) ──
const HUB_PASSWORD = process.env.HUB_PASSWORD || '';

function safeEqual(a, b) {
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(String(a)).digest(),
    crypto.createHash('sha256').update(String(b)).digest()
  );
}

const hubUsersExist = () => db.prepare('SELECT COUNT(*) c FROM hub_users').get().c > 0;
if (!hubUsersExist() && !HUB_PASSWORD) {
  console.warn('WARNING: no hub accounts exist and HUB_PASSWORD is not set — the first owner account cannot be created until it is.');
}

const USERNAME_RE = /^[a-z0-9._-]{3,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN = 10;

function hubHashPassword(pw) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(String(pw), salt, 64, (err, dk) => err ? reject(err) : resolve(salt.toString('hex') + ':' + dk.toString('hex')));
  });
}
function hubVerifyPassword(pw, stored) {
  return new Promise((resolve, reject) => {
    const [saltHex, hashHex] = String(stored || '').split(':');
    if (!saltHex || !hashHex) return resolve(false);
    crypto.scrypt(String(pw), Buffer.from(saltHex, 'hex'), 64, (err, dk) => {
      if (err) return reject(err);
      const want = Buffer.from(hashHex, 'hex');
      resolve(want.length === dk.length && crypto.timingSafeEqual(want, dk));
    });
  });
}

// Append-only trail of everything consequential, signed by whoever did it.
function audit(req, action) {
  try {
    db.prepare('INSERT INTO audit_log (username, action) VALUES (?, ?)')
      .run((req.hubUser && req.hubUser.username) || 'system', String(action).slice(0, 400));
  } catch (err) { console.error('audit failed:', err.message); }
}

function issueToken(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+${SESSION_DAYS} days'))`)
    .run(sha256(token), userId);
  return token;
}

function purgeExpiredSessions() {
  db.prepare("DELETE FROM sessions WHERE expires_at IS NULL OR expires_at <= datetime('now')").run();
}
purgeExpiredSessions();
setInterval(purgeExpiredSessions, 6 * 60 * 60 * 1000).unref();

const loginFailures = new Map();
const LOCK_AFTER = 5;
function lockedFor(key) {
  const e = loginFailures.get(key);
  if (!e || e.count < LOCK_AFTER) return 0;
  return Math.max(0, Math.ceil((e.until - Date.now()) / 1000));
}
function recordFailure(key) {
  const e = loginFailures.get(key) || { count: 0, until: 0 };
  e.count += 1;
  if (e.count >= LOCK_AFTER) e.until = Date.now() + Math.min(15 * 60_000, 30_000 * 2 ** (e.count - LOCK_AFTER));
  loginFailures.set(key, e);
}

// Public: tells the login screen whether this hub still needs its first owner.
app.get('/api/auth-mode', (req, res) => res.json({ setup_required: !hubUsersExist() }));

// First run only: HUB_PASSWORD acts as the one-time bootstrap code to create
// the first owner account, then never logs anyone in again.
app.post('/api/setup-owner', async (req, res) => {
  try {
    if (hubUsersExist()) return res.status(400).json({ error: 'Already set up — log in with your account' });
    if (!HUB_PASSWORD) return res.status(503).json({ error: 'HUB_PASSWORD is not set on the server — it is needed once, as the bootstrap code' });
    const { username, password, bootstrap_password } = req.body || {};
    const key = `ip:${req.ip}`;
    const wait = lockedFor(key);
    if (wait > 0) return res.status(429).json({ error: `Too many attempts — try again in ${wait}s` });
    if (!safeEqual(bootstrap_password || '', HUB_PASSWORD)) {
      recordFailure(key);
      return res.status(403).json({ error: 'Wrong bootstrap code (the HUB_PASSWORD value on the server)' });
    }
    const uname = String(username || '').trim().toLowerCase();
    const mail = String((req.body || {}).email || '').trim().toLowerCase();
    if (!USERNAME_RE.test(uname)) return res.status(400).json({ error: 'Username: 3–32 chars, lowercase letters/numbers/._- only' });
    if (mail && !EMAIL_RE.test(mail)) return res.status(400).json({ error: 'That email does not look valid' });
    if (String(password || '').length < PASSWORD_MIN) return res.status(400).json({ error: `Password must be at least ${PASSWORD_MIN} characters` });
    const hash = await hubHashPassword(password);
    const r = db.prepare('INSERT INTO hub_users (username, email, password_hash, role) VALUES (?, ?, ?, ?)').run(uname, mail || null, hash, 'owner');
    loginFailures.delete(key);
    db.prepare('INSERT INTO audit_log (username, action) VALUES (?, ?)').run(uname, 'created the first owner account (bootstrap)');
    res.json({ ok: true, token: issueToken(r.lastInsertRowid), user: { username: uname, role: 'owner' }, must_change_password: false });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    if (!hubUsersExist()) return res.status(409).json({ error: 'Setup required', setup_required: true });
    const { username, password } = req.body || {};
    const uname = String(username || '').trim().toLowerCase();
    const ipKey = `ip:${req.ip}`;
    const userKey = `u:${uname}`;
    const wait = Math.max(lockedFor(ipKey), lockedFor(userKey));
    if (wait > 0) return res.status(429).json({ error: `Too many attempts — try again in ${wait}s` });
    const user = db.prepare('SELECT * FROM hub_users WHERE username=? AND active=1').get(uname);
    const okPw = user ? await hubVerifyPassword(password || '', user.password_hash) : (await hubHashPassword('timing-equalizer'), false);
    if (!okPw) {
      recordFailure(ipKey); recordFailure(userKey);
      // Wrong door: shop accounts don't log in at the hub. Signpost instead
      // of a dead 'wrong password' (the person typing already knows the name).
      if (!user) {
        const asShop = db.prepare('SELECT l.username, s.app_url FROM shop_logins l LEFT JOIN shop_login_access a ON a.login_id=l.id LEFT JOIN shops s ON s.id=a.shop_id AND s.app_url IS NOT NULL WHERE l.username=? LIMIT 1').get(uname);
        if (asShop) {
          return res.status(401).json({
            error: `This is the roastery sign-in. "${uname}" is a shop account — sign in at your shop's Dose app${asShop.app_url ? `: ${asShop.app_url}` : ' instead'}.`,
          });
        }
      }
      return res.status(401).json({ error: 'Wrong username or password' });
    }
    loginFailures.delete(ipKey); loginFailures.delete(userKey);
    db.prepare("UPDATE hub_users SET last_active_at=datetime('now') WHERE id=?").run(user.id);
    res.json({ ok: true, token: issueToken(user.id), user: { username: user.username, role: user.role }, must_change_password: !!user.must_change_password });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Email (Resend) ───────────────────────────────────────────────────────────
async function sendEmail(to, subject, html) {
  const apiKey = RESEND_KEY;
  if (!apiKey) return { sent: false, reason: 'RESEND_API_KEY not set on the hub' };
  if (!to) return { sent: false, reason: 'No recipient email registered for this shop' };
  const from = cleanEnv(process.env.HUB_EMAIL_FROM) || 'Dose Hub <onboarding@resend.dev>';
  // The from-address must live on the verified sending domain (e.g.
  // order@send.boxxcoffee.la), which usually isn't a real inbox — replies
  // route to HUB_REPLY_TO (e.g. order@boxxcoffee.la) when set.
  const replyTo = cleanEnv(process.env.HUB_REPLY_TO);
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, html, ...(replyTo ? { reply_to: [replyTo] } : {}) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { sent: false, reason: data.message || `Email provider error (${res.status})` };
    return { sent: true, to };
  } catch (err) {
    return { sent: false, reason: err.message };
  }
}

const esc = s => String(s ?? '').replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

// Email palette (mirrors the app's tokens — emails can't use CSS variables)
const EM = { ink: '#1A1916', parch: '#F5EFE3', linen: '#DDD6CC', drift: '#7A7268', graphite: '#3D3A34', olive: '#6B6E4A', mute: '#B8AFA3' };

const EMAIL_STAGES = ['Received', 'Confirmed', 'Roasted', 'Shipped'];

// The stage an order is really at — used by the Updated email so the progress
// line reflects truth rather than the email's own occasion.
function orderStage(order, items) {
  if (order.status === 'shipped' || order.status === 'delivered') return 'Shipped';
  if (items && items.length && items.every(i => i.roasted)) return 'Roasted';
  if (order.status === 'confirmed') return 'Confirmed';
  return 'Received';
}

// Received → Confirmed → Roasted → Shipped, as a table (email clients choke
// on flexbox). Olive dots for done stages, current stage bolded.
function emailProgressLine(stage) {
  const idx = EMAIL_STAGES.indexOf(stage);
  if (idx === -1) return '';
  const cells = EMAIL_STAGES.map((s, i) => {
    const done = i <= idx;
    return `<td align="center" style="padding:0;width:25%;">
      <span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${done ? EM.olive : EM.linen};"></span><br>
      <span style="font-family:monospace;font-size:9px;letter-spacing:0.12em;text-transform:uppercase;color:${i === idx ? EM.olive : done ? EM.graphite : EM.mute};${i === idx ? 'font-weight:bold;' : ''}">${s}</span>
    </td>`;
  }).join('');
  return `<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#EDE6D8;border-bottom:1px solid ${EM.linen};">
    <tr><td style="padding:12px 26px 3px;">
      <table width="100%" cellpadding="0" cellspacing="0"><tr>${cells}</tr></table>
    </td></tr><tr><td style="height:10px;"></td></tr></table>`;
}

// Typographic wordmark rather than an image: most clients block remote images
// until the reader opts in, so an image-led header would arrive broken.
function emailHeader(headline, shopLine, accent) {
  return `<div style="background:${accent || EM.ink};padding:20px 26px 18px;">
      <div style="font-family:Georgia,serif;font-size:22px;letter-spacing:0.06em;color:${EM.parch};">BOXX</div>
      <div style="font-family:monospace;font-size:9px;color:${EM.mute};letter-spacing:0.3em;text-transform:uppercase;margin-top:1px;">Coffee Roasters Co.</div>
      <div style="font-family:Georgia,serif;font-size:17px;color:${EM.parch};margin-top:14px;border-top:1px solid rgba(245,239,227,0.25);padding-top:12px;">${esc(headline)}</div>
      <div style="font-family:monospace;font-size:11px;color:${EM.mute};letter-spacing:0.14em;text-transform:uppercase;margin-top:5px;">${shopLine}</div>
    </div>`;
}

// opts: { stage: 'Received'|'Confirmed'|'Roasted'|'Shipped' (progress line;
// omit for non-status emails), accent: header color override }
function orderEmailHtml(order, items, shop, headline, sub, opts = {}) {
  const roastLabel = r =>
    r === 'espresso' ? 'Espresso Roast' : r === 'filter' ? 'Filter Roast'
    : r === 'retail_espresso' ? '12oz Bags — Espresso Roast'
    : r === 'retail_filter' ? '12oz Bags — Filter Roast' : '12oz Retail Bags';
  const qtyLabel = i => isRetail(i.roast) ? `${i.bags} bags` : `${i.lbs} lbs`;
  const unitLabel = i => isRetail(i.roast) ? `${money(i.price_per_lb)}/bag` : `${money(i.price_per_lb)}/lb`;
  const rows = items.length
    ? items.map(i =>
      `<tr>
        <td style="padding:9px 14px;border-bottom:1px solid #DDD6CC;font-family:monospace;font-size:12px;color:#3D3A34;">${esc(i.coffee_name)}<br><span style="font-size:10px;color:#7A7268;">${roastLabel(i.roast)}</span></td>
        <td style="padding:9px 14px;border-bottom:1px solid #DDD6CC;font-family:monospace;font-size:12px;color:#1A1916;text-align:right;">${qtyLabel(i)}</td>
        <td style="padding:9px 14px;border-bottom:1px solid #DDD6CC;font-family:monospace;font-size:12px;color:#7A7268;text-align:right;">${unitLabel(i)}</td>
        <td style="padding:9px 14px;border-bottom:1px solid #DDD6CC;font-family:monospace;font-size:12px;color:#1A1916;text-align:right;">${money(i.line_total)}</td>
      </tr>`).join('')
    : `<tr><td colspan="4" style="padding:9px 14px;font-family:monospace;font-size:12px;color:#3D3A34;">
        ${['espresso_lbs', 'drip_lbs', 'coldbrew_lbs', 'pourover_lbs'].filter(f => order[f] > 0).map(f => `${f.replace('_lbs', '')}: ${order[f]} lbs`).join(' · ')}
      </td></tr>`;
  const shopLine = `${esc(shop.name)} · placed ${esc(order.order_date)}${order.requested_date ? ` · requested ${esc(order.requested_date)}` : ''}`;
  return `
  <div style="max-width:560px;margin:0 auto;background:#F5EFE3;border:1px solid #DDD6CC;">
    ${emailHeader(headline, shopLine, opts.accent)}
    ${opts.stage ? emailProgressLine(opts.stage) : ''}
    ${sub ? `<div style="padding:14px 26px;font-family:monospace;font-size:12px;color:#3D3A34;line-height:1.7;border-bottom:1px solid #DDD6CC;">${esc(sub)}</div>` : ''}
    <table style="width:100%;border-collapse:collapse;">
      <thead><tr>
        ${['Coffee', 'Qty', 'Price', 'Total'].map((h, i) => `<th style="padding:9px 14px;background:#DDD6CC;font-family:monospace;font-size:10px;letter-spacing:0.16em;text-transform:uppercase;color:#7A7268;text-align:${i ? 'right' : 'left'};">${h}</th>`).join('')}
      </tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr>
        <td style="padding:11px 14px;font-family:monospace;font-size:12px;color:#1A1916;background:#DDD6CC;">Total</td>
        <td style="padding:11px 14px;font-family:monospace;font-size:12px;color:#1A1916;background:#DDD6CC;text-align:right;">${order.total_lbs} lbs</td>
        <td style="background:#DDD6CC;"></td>
        <td style="padding:11px 14px;font-family:monospace;font-size:12px;color:#1A1916;background:#DDD6CC;text-align:right;">${order.total_cost != null ? money(order.total_cost) : '—'}</td>
      </tr></tfoot>
    </table>
    ${order.notes ? `<div style="padding:14px 26px;font-family:monospace;font-size:12px;color:#3D3A34;">Notes: ${esc(order.notes)}</div>` : ''}
    <div style="padding:14px 26px;font-family:monospace;font-size:10px;color:#7A7268;border-top:1px solid #DDD6CC;line-height:1.7;">
      Dose Hub · Boxx Coffee Roasters Co. · Los Angeles, CA<br>
      Questions about this order? Just reply to this email.
    </div>
  </div>`;
}

// ─── Shop-facing catalog + order intake (used by the portal routes) ──────────
function shopCatalog(shopId) {
  const items = db.prepare('SELECT * FROM catalog').all();
  const grants = db.prepare('SELECT * FROM catalog_visibility').all();
  const rules = db.prepare('SELECT * FROM price_rules').all();
  return catalogForShop(items, shopId, grants, rules);
}

// The order-receiving core (called by the portal route): price, dedupe,
// store, email the receipt.
async function receiveShopOrder(shop, b) {
  if (!b.order_date) return { code: 400, payload: { error: 'order_date required' } };

  let priced = null;
  const legacyQty = {};
  if (Array.isArray(b.items) && b.items.length) {
    // Catalog order: hub validates visibility and computes prices itself.
    try { priced = priceOrderItems(b.items, shopCatalog(shop.id)); }
    catch (err) { return { code: 400, payload: { error: err.message } }; }
  } else {
    // Legacy pool-based order.
    for (const k of ['espresso_lbs', 'drip_lbs', 'coldbrew_lbs', 'pourover_lbs']) legacyQty[k] = Math.max(0, parseFloat(b[k]) || 0);
    if (Object.values(legacyQty).every(v => v === 0)) return { code: 400, payload: { error: 'Order has no quantities' } };
  }

  const totalLbs = priced ? priced.total_lbs
    : Math.round(Object.values(legacyQty).reduce((s, v) => s + v, 0) * 10) / 10;

  let orderId;
  try {
    const r = db.prepare(`INSERT INTO orders
      (shop_id, order_date, requested_date, espresso_lbs, drip_lbs, coldbrew_lbs, pourover_lbs, total_lbs, total_cost, notes, placed_by, source_order_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(shop.id, String(b.order_date),
        b.requested_date ? String(b.requested_date) : null,
        legacyQty.espresso_lbs || 0, legacyQty.drip_lbs || 0, legacyQty.coldbrew_lbs || 0, legacyQty.pourover_lbs || 0,
        totalLbs, priced ? priced.total_cost : null,
        b.notes ? String(b.notes).slice(0, 500) : null,
        b.placed_by ? String(b.placed_by).slice(0, 64) : null,
        b.source_order_id != null ? parseInt(b.source_order_id, 10) : null);
    orderId = r.lastInsertRowid;
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) return { code: 200, payload: { ok: true, duplicate: true } };
    throw err;
  }

  if (priced) {
    const ins = db.prepare('INSERT INTO order_items (order_id, coffee_id, coffee_name, roast, lbs, bags, price_per_lb, line_total) VALUES (?,?,?,?,?,?,?,?)');
    for (const i of priced.items) ins.run(orderId, i.coffee_id, i.coffee_name, i.roast, i.lbs, i.bags ?? null, i.price_per_lb, i.line_total);
  }

  // Receipt email to the shop's registered address; copy to the roastery.
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
  const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(orderId);
  const receipt = await sendEmail(shop.email, `Order received — ${shop.name} — ${order.order_date}`,
    orderEmailHtml(order, items, shop, 'Order Received', 'Your order has been received by the roastery. You will get another email when it is confirmed.', { stage: 'Received' }));
  if (process.env.HUB_NOTIFY_EMAIL) {
    await sendEmail(process.env.HUB_NOTIFY_EMAIL, `New order — ${shop.name} — ${order.order_date}`,
      orderEmailHtml(order, items, shop, 'New Order', null));
  }

  return { code: 200, payload: { ok: true, hub_order_id: orderId, total_lbs: totalLbs, total_cost: priced ? priced.total_cost : null, receipt } };
}

// A reset re-establishes identity — stale brute-force lockouts must not
// keep the freshly-reset password from working.
function clearShopAuthLocks(login) {
  if (login && login.username) loginFailures.delete(`shopauth:portal:${login.username}`);
}

// ─── Portal API (single-URL shop app; PORTAL_KEY master credential) ──────────
// One trusted deployment serves every shop: it authenticates with PORTAL_KEY
// and names the shop per request. Who a login belongs to is resolved HERE by
// username — the whole "right password, wrong deployment" failure class from
// per-shop URLs cannot happen.
app.use('/api/portal', (req, res, next) => {
  if (!PORTAL_KEY) return res.status(503).json({ error: 'PORTAL_KEY is not set on the hub' });
  const auth = req.get('authorization') || '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!key || !safeEqual(key, PORTAL_KEY)) return res.status(401).json({ error: 'Invalid portal key' });
  next();
});

// Portal requests name their shop by the HUB's shop id (the portal mirrors
// the roster via /api/portal/shops, so ids always agree).
function portalShop(req, res) {
  const id = parseInt(req.query.shop_id ?? (req.body || {}).shop_id, 10);
  const shop = Number.isFinite(id) ? db.prepare('SELECT * FROM shops WHERE id=?').get(id) : null;
  if (!shop) res.status(404).json({ error: 'Unknown shop_id' });
  return shop;
}

// Roster sync: everything the portal needs to mirror shops locally.
app.get('/api/portal/shops', (req, res) => {
  const logins = db.prepare(`SELECT a.shop_id, l.username, l.role, l.password_hash FROM shop_login_access a
    JOIN shop_logins l ON l.id=a.login_id`).all();
  res.json(db.prepare('SELECT * FROM shops ORDER BY id').all().map(s => ({
    id: s.id, name: s.name,
    logins: logins.filter(x => x.shop_id === s.id).map(x => ({ username: x.username, role: x.role, has_password: !!x.password_hash })),
  })));
});

// Login: the username alone decides who this is — an Owner gets every store
// of their chain, a Manager gets exactly one.
const loginShops = loginId => db.prepare(
  'SELECT s.id, s.name FROM shop_login_access a JOIN shops s ON s.id=a.shop_id WHERE a.login_id=? ORDER BY s.name').all(loginId);

app.post('/api/portal/auth', async (req, res) => {
  try {
    const username = String((req.body && req.body.username) || '').toLowerCase().trim();
    const password = (req.body && req.body.password) || '';
    const lockKey = `shopauth:portal:${username}`;
    const wait = lockedFor(lockKey);
    if (wait > 0) return res.status(429).json({ error: `Too many attempts — try again in ${wait}s` });
    const login = username ? db.prepare('SELECT * FROM shop_logins WHERE username=?').get(username) : null;
    if (login && !login.password_hash)
      return res.status(409).json({ error: 'This account has no password yet — ask the roastery to send a password invite.' });
    const okPw = login ? await verifyShopPassword(login, password) : (await hashPassword('timing-equalizer'), false);
    if (!okPw) {
      recordFailure(lockKey);
      if (login) db.prepare("UPDATE shop_logins SET last_auth_fail_at=datetime('now'), auth_fail_count=COALESCE(auth_fail_count,0)+1 WHERE id=?").run(login.id);
      // Wrong door: roastery people sign in at the hub, not the shop portal.
      if (!login && db.prepare('SELECT 1 FROM hub_users WHERE username=?').get(username)) {
        return res.status(401).json({ error: `"${username}" is a roastery account — sign in at the Dose Hub dashboard, not the shop app.` });
      }
      return res.status(401).json({ error: 'Wrong username or password' });
    }
    const shops = loginShops(login.id);
    if (!shops.length) return res.status(403).json({ error: 'This account has no store access — ask the roastery to grant it a store.' });
    loginFailures.delete(lockKey);
    db.prepare("UPDATE shop_logins SET last_auth_ok_at=datetime('now') WHERE id=?").run(login.id);
    res.json({
      ok: true, username: login.username, role: login.role, shops,
      // Pre-chain portals read a single shop — keep them working mid-deploy.
      shop_id: shops[0].id, shop_name: shops[0].name,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/portal/catalog', (req, res) => {
  const shop = portalShop(req, res);
  if (!shop) return;
  res.json({ currency: CURRENCY, shop_name: shop.name, items: shopCatalog(shop.id) });
});

app.post('/api/portal/orders', async (req, res) => {
  try {
    const shop = portalShop(req, res);
    if (!shop) return;
    const { code, payload } = await receiveShopOrder(shop, req.body || {});
    res.status(code).json(payload);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/portal/order-status', (req, res) => {
  const shop = portalShop(req, res);
  if (!shop) return;
  const ids = String(req.query.ids || '').split(',').map(s => parseInt(s, 10)).filter(Number.isFinite).slice(0, 200);
  if (!ids.length) return res.json([]);
  res.json(db.prepare(
    `SELECT source_order_id, status FROM orders WHERE shop_id=? AND source_order_id IN (${ids.map(() => '?').join(',')})`
  ).all(shop.id, ...ids));
});

app.post('/api/portal/change-password', async (req, res) => {
  try {
    const { username, current_password, new_password } = req.body || {};
    const login = db.prepare('SELECT * FROM shop_logins WHERE username=?').get(String(username || '').toLowerCase().trim());
    if (!login || !(await verifyShopPassword(login, current_password || ''))) {
      return res.status(401).json({ error: 'Current password is wrong' });
    }
    if (String(new_password || '').length < SHOP_PASSWORD_MIN)
      return res.status(400).json({ error: `Password must be at least ${SHOP_PASSWORD_MIN} characters` });
    const { salt, hash } = await hashPassword(new_password);
    db.prepare('UPDATE shop_logins SET password_hash=?, salt=? WHERE id=?').run(hash, salt, login.id);
    clearShopAuthLocks(login);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Public invite endpoints (token-authenticated, no session) ───────────────
function loginFromInviteToken(token) {
  if (!token) return null;
  return db.prepare(
    "SELECT * FROM shop_logins WHERE invite_token_hash=? AND invite_expires_at > datetime('now')"
  ).get(sha256(String(token)));
}

app.post('/api/public/invite-info', (req, res) => {
  const login = loginFromInviteToken(req.body && req.body.token);
  if (!login) return res.status(404).json({ error: 'This link is invalid or has expired — ask the roastery to send a new one.' });
  const shops = loginShops(login.id);
  res.json({
    shop_name: shops.map(x => x.name).join(' · ') || null,
    login_username: login.username, role: login.role,
    app_url: (db.prepare('SELECT s.app_url FROM shop_login_access a JOIN shops s ON s.id=a.shop_id WHERE a.login_id=? AND s.app_url IS NOT NULL LIMIT 1').get(login.id) || {}).app_url || null,
  });
});

app.post('/api/public/set-password', async (req, res) => {
  try {
    const login = loginFromInviteToken(req.body && req.body.token);
    if (!login) return res.status(404).json({ error: 'This link is invalid or has expired — ask the roastery to send a new one.' });
    const password = (req.body && req.body.password) || '';
    if (String(password).length < SHOP_PASSWORD_MIN)
      return res.status(400).json({ error: `Password must be at least ${SHOP_PASSWORD_MIN} characters` });
    const { salt, hash } = await hashPassword(password);
    db.prepare('UPDATE shop_logins SET password_hash=?, salt=?, invite_token_hash=NULL, invite_expires_at=NULL WHERE id=?')
      .run(hash, salt, login.id);
    clearShopAuthLocks(login);
    const shops = loginShops(login.id);
    db.prepare('INSERT INTO audit_log (username, action) VALUES (?, ?)')
      .run('shop', `"${login.username}" set a new password via its invite link`);
    res.json({ ok: true, login_username: login.username, shop_name: shops.map(x => x.name).join(' · ') || null });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Dashboard auth gate ──────────────────────────────────────────────────────
app.use('/api', (req, res, next) => {
  if (['/login', '/setup-owner', '/auth-mode'].includes(req.path) || req.path.startsWith('/public/') || req.path.startsWith('/portal/')) return next();
  const token = req.get('x-hub-key') || '';
  const row = token && db.prepare(
    `SELECT u.id, u.username, u.role, u.must_change_password
     FROM sessions s JOIN hub_users u ON u.id = s.user_id
     WHERE s.token=? AND s.expires_at > datetime('now') AND u.active=1`
  ).get(sha256(token));
  if (!row) return res.status(401).json({ error: 'Unauthorized' });
  req.hubUser = { id: row.id, username: row.username, role: row.role };
  db.prepare("UPDATE hub_users SET last_active_at=datetime('now') WHERE id=? AND (last_active_at IS NULL OR last_active_at < datetime('now','-5 minutes'))").run(row.id);
  // A temporary password only unlocks changing it to a real one.
  if (row.must_change_password && !['/me', '/me/password'].includes(req.path)) {
    return res.status(403).json({ error: 'Set your own password first', must_change_password: true });
  }
  next();
});

function requireOwner(req, res, next) {
  if (req.hubUser && req.hubUser.role === 'owner') return next();
  res.status(403).json({ error: 'Owner access required' });
}

// ─── Who am I / own password ─────────────────────────────────────────────────
app.get('/api/me', (req, res) => {
  const u = db.prepare('SELECT username, role, must_change_password FROM hub_users WHERE id=?').get(req.hubUser.id);
  res.json({ username: u.username, role: u.role, must_change_password: !!u.must_change_password });
});

app.post('/api/me/password', async (req, res) => {
  try {
    const { current_password, new_password } = req.body || {};
    const u = db.prepare('SELECT * FROM hub_users WHERE id=?').get(req.hubUser.id);
    if (!(await hubVerifyPassword(current_password || '', u.password_hash)))
      return res.status(401).json({ error: 'Current password is wrong' });
    if (String(new_password || '').length < PASSWORD_MIN)
      return res.status(400).json({ error: `New password must be at least ${PASSWORD_MIN} characters` });
    const hash = await hubHashPassword(new_password);
    db.prepare('UPDATE hub_users SET password_hash=?, must_change_password=0 WHERE id=?').run(hash, u.id);
    // Other sessions (e.g. someone holding the temp password) die; this one stays.
    const keep = sha256(req.get('x-hub-key') || '');
    db.prepare('DELETE FROM sessions WHERE user_id=? AND token != ?').run(u.id, keep);
    audit(req, 'changed their password');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Team management (owners) ────────────────────────────────────────────────
app.get('/api/team', requireOwner, (req, res) => {
  res.json(db.prepare('SELECT id, username, email, role, active, must_change_password, last_active_at, created_at FROM hub_users ORDER BY active DESC, username').all());
});

app.post('/api/team', requireOwner, async (req, res) => {
  try {
    const { username, role, temp_password, email } = req.body || {};
    const uname = String(username || '').trim().toLowerCase();
    const mail = String(email || '').trim().toLowerCase();
    if (!USERNAME_RE.test(uname)) return res.status(400).json({ error: 'Username: 3–32 chars, lowercase letters/numbers/._- only' });
    if (!EMAIL_RE.test(mail)) return res.status(400).json({ error: 'A valid email is required for every account' });
    if (db.prepare('SELECT id FROM hub_users WHERE email=?').get(mail)) return res.status(400).json({ error: 'That email is already attached to an account' });
    if (!['owner', 'staff'].includes(role)) return res.status(400).json({ error: 'Role must be owner or staff' });
    if (String(temp_password || '').length < PASSWORD_MIN) return res.status(400).json({ error: `Temporary password must be at least ${PASSWORD_MIN} characters` });
    if (db.prepare('SELECT id FROM hub_users WHERE username=?').get(uname)) return res.status(400).json({ error: 'That username is taken' });
    const hash = await hubHashPassword(temp_password);
    db.prepare('INSERT INTO hub_users (username, email, password_hash, role, must_change_password) VALUES (?, ?, ?, ?, 1)').run(uname, mail, hash, role);
    audit(req, `created ${role} account "${uname}" (${mail})`);
    res.json(db.prepare('SELECT id, username, email, role, active, must_change_password, last_active_at, created_at FROM hub_users WHERE username=?').get(uname));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Usernames are immutable once assigned; the attached email is fixable.
app.put('/api/team/:id/email', requireOwner, (req, res) => {
  const u = db.prepare('SELECT * FROM hub_users WHERE id=?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'No such account' });
  const mail = String((req.body || {}).email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(mail)) return res.status(400).json({ error: 'A valid email is required' });
  const dupe = db.prepare('SELECT id FROM hub_users WHERE email=? AND id != ?').get(mail, u.id);
  if (dupe) return res.status(400).json({ error: 'That email is already attached to another account' });
  db.prepare('UPDATE hub_users SET email=? WHERE id=?').run(mail, u.id);
  audit(req, `changed the email for "${u.username}" to ${mail}`);
  res.json({ ok: true });
});

app.post('/api/team/:id/reset', requireOwner, async (req, res) => {
  try {
    const u = db.prepare('SELECT * FROM hub_users WHERE id=?').get(req.params.id);
    if (!u) return res.status(404).json({ error: 'No such account' });
    const temp = String((req.body || {}).temp_password || '');
    if (temp.length < PASSWORD_MIN) return res.status(400).json({ error: `Temporary password must be at least ${PASSWORD_MIN} characters` });
    const hash = await hubHashPassword(temp);
    db.prepare('UPDATE hub_users SET password_hash=?, must_change_password=1 WHERE id=?').run(hash, u.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    loginFailures.delete(`u:${u.username}`);
    audit(req, `reset the password for "${u.username}"`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/team/:id/deactivate', requireOwner, (req, res) => {
  const u = db.prepare('SELECT * FROM hub_users WHERE id=?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'No such account' });
  if (u.id === req.hubUser.id) return res.status(400).json({ error: 'You cannot deactivate your own account' });
  const owners = db.prepare("SELECT COUNT(*) c FROM hub_users WHERE role='owner' AND active=1").get().c;
  if (u.role === 'owner' && u.active && owners <= 1) return res.status(400).json({ error: 'Cannot deactivate the last active owner' });
  db.prepare('UPDATE hub_users SET active=0 WHERE id=?').run(u.id);
  db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id); // signed out everywhere, immediately
  audit(req, `deactivated account "${u.username}"`);
  res.json({ ok: true });
});

app.post('/api/team/:id/reactivate', requireOwner, (req, res) => {
  const u = db.prepare('SELECT * FROM hub_users WHERE id=?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'No such account' });
  db.prepare('UPDATE hub_users SET active=1 WHERE id=?').run(u.id);
  audit(req, `reactivated account "${u.username}"`);
  res.json({ ok: true });
});

app.get('/api/activity', requireOwner, (req, res) => {
  const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
  res.json(db.prepare('SELECT at, username, action FROM audit_log ORDER BY id DESC LIMIT ?').all(limit));
});

// ─── Backup access (dashboard login required — registered behind the gate) ───
app.get('/api/backups', (req, res) => {
  const files = listBackups().map(f => {
    const st = fsb.statSync(path.join(BACKUP_DIR, f));
    return { file: f, bytes: st.size, modified: st.mtime.toISOString() };
  });
  res.json({ ...backupStatus(), keep: BACKUP_KEEP, files });
});

app.post('/api/backups/run', async (req, res) => {
  try { res.json(await runBackup({ force: true })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/backups/download', (req, res) => {
  const files = listBackups();
  if (!files.length) return res.status(404).json({ error: 'No backups yet' });
  const name = req.query.file && BACKUP_RE.test(req.query.file) && files.includes(req.query.file)
    ? req.query.file : files[files.length - 1];
  res.download(path.join(BACKUP_DIR, name), name);
});

// ─── Catalog management ───────────────────────────────────────────────────────
function catalogItemFull(id) {
  const item = db.prepare('SELECT * FROM catalog WHERE id=?').get(id);
  if (!item) return null;
  item.exclusive_shop_ids = db.prepare('SELECT shop_id FROM catalog_visibility WHERE coffee_id=?').all(id).map(r => r.shop_id);
  try { item.info_sections = item.info_sections ? JSON.parse(item.info_sections) : []; } catch { item.info_sections = []; }
  try { item.profile_tags = item.profile_tags ? JSON.parse(item.profile_tags) : []; } catch { item.profile_tags = []; }
  item.has_recipe = item.badge === 'Blend'
    ? !!db.prepare('SELECT 1 FROM blend_components WHERE coffee_id=? LIMIT 1').get(id) : false;
  return item;
}

// The info sheet is edited on its own — the story lives apart from pricing.
const SHEET_FACTS = ['info_country', 'info_region', 'info_producer', 'info_variety', 'info_process', 'info_altitude'];

// The cup-profile house vocabulary. Fixed on purpose: free-text tags would
// splinter into "fruity"/"fruit-forward"/"fruity!" and kill the cross-shop
// analysis. Three per coffee at most — a coffee that is everything is nothing.
// The house cup vocabulary, mined from the roastery's own product copy (doc +
// boxxcoffee.la): character, texture, and fruit-family chips — never specific
// tasting notes, which live in each coffee's notes field.
const PROFILE_VOCAB = ['Juicy', 'Winey', 'Buttery', 'Bright', 'Chocolatey', 'Clean', 'Nutty', 'Floral', 'Jammy', 'Funky',
  'Tea-like', 'Honeyed', 'Citrus', 'Stone Fruit', 'Tropical', 'Syrupy', 'Creamy', 'Balanced', 'Umami', 'Spice-forward'];
const PROFILE_MAX = 3;

app.get('/api/profile-vocab', (req, res) => res.json({ vocab: PROFILE_VOCAB, max: PROFILE_MAX }));
// Archive / restore: archived coffees vanish from every shop's price list
// instantly but keep their history (orders reference them by id). Deleting
// a catalog item is deliberately not a thing.
app.post('/api/catalog/:id/archive', requireOwner, (req, res) => {
  const item = db.prepare('SELECT * FROM catalog WHERE id=?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE catalog SET active=0 WHERE id=?').run(item.id);
  audit(req, `archived catalog item "${item.name}"`);
  res.json(catalogItemFull(item.id));
});

app.post('/api/catalog/:id/restore', requireOwner, (req, res) => {
  const item = db.prepare('SELECT * FROM catalog WHERE id=?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE catalog SET active=1 WHERE id=?').run(item.id);
  audit(req, `restored catalog item "${item.name}"`);
  res.json(catalogItemFull(item.id));
});

app.put('/api/catalog/:id/sheet', requireOwner, (req, res) => {
  const item = db.prepare('SELECT * FROM catalog WHERE id=?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {};
  const facts = {};
  for (const k of SHEET_FACTS) facts[k] = b[k] ? String(b[k]).slice(0, 160).trim() || null : null;
  const brewFilter = b.brew_filter ? String(b.brew_filter).slice(0, 1000).trim() || null : null;
  const brewEspresso = b.brew_espresso ? String(b.brew_espresso).slice(0, 1000).trim() || null : null;
  const raw = Array.isArray(b.info_sections) ? b.info_sections.slice(0, 12) : [];
  const sections = raw
    .map(x => ({ title: String((x || {}).title || '').slice(0, 120).trim(), body: String((x || {}).body || '').slice(0, 8000).trim() }))
    .filter(x => x.title || x.body);

  // Cup profile tags ride with the sheet: omitted = unchanged; [] = cleared.
  let tagsJson = item.profile_tags || null;
  if (b.profile_tags !== undefined) {
    const given = Array.isArray(b.profile_tags) ? b.profile_tags : [];
    const canon = [];
    for (const t of given) {
      const hit = PROFILE_VOCAB.find(v => v.toLowerCase() === String(t).toLowerCase().trim());
      if (!hit) return res.status(400).json({ error: `"${t}" is not in the house profile vocabulary (${PROFILE_VOCAB.join(', ')})` });
      if (!canon.includes(hit)) canon.push(hit);
    }
    if (canon.length > PROFILE_MAX) return res.status(400).json({ error: `Pick at most ${PROFILE_MAX} profile tags — a coffee that is everything is nothing` });
    tagsJson = canon.length ? JSON.stringify(canon) : null;
  }

  db.prepare(`UPDATE catalog SET info_country=?, info_region=?, info_producer=?, info_variety=?, info_process=?, info_altitude=?,
    brew_filter=?, brew_espresso=?, info_sections=?, profile_tags=? WHERE id=?`)
    .run(facts.info_country, facts.info_region, facts.info_producer, facts.info_variety, facts.info_process, facts.info_altitude,
      brewFilter, brewEspresso, sections.length ? JSON.stringify(sections) : null, tagsJson, req.params.id);
  audit(req, `updated the info sheet for "${item.name}"`);
  res.json(catalogItemFull(req.params.id));
});

app.get('/api/catalog', (req, res) => {
  res.json(db.prepare('SELECT * FROM catalog ORDER BY active DESC, name').all().map(i => catalogItemFull(i.id)));
});

// ─── Product-doc sync ────────────────────────────────────────────────────────
// One click pulls the roastery's product-pages Google Doc (the saved link —
// if it carries a ?tab= id, only that tab, e.g. the Active Coffees tab),
// parses each coffee's page, and shows a preview. Nothing is written until
// the owner applies: matched coffees get their sheets refreshed, unmatched
// ones can be created hidden (active=0, no price) so they never reach a
// shop's price list until priced and restored. Brew notes, cup profiles,
// and existing pricing are never touched.
const DOC_EXPORT_BASE = (process.env.DOC_EXPORT_BASE || 'https://docs.google.com').replace(/\/+$/, '');
const metaGet = k => (db.prepare('SELECT value FROM hub_meta WHERE key=?').get(k) || {}).value || '';
const metaSet = (k, v) => db.prepare('INSERT OR REPLACE INTO hub_meta (key, value) VALUES (?,?)').run(k, String(v));

app.get('/api/import-doc', requireOwner, (req, res) => res.json({ doc_url: metaGet('product_doc_url') }));

app.post('/api/import-doc', requireOwner, async (req, res) => {
  try {
    const b = req.body || {};
    let text = typeof b.text === 'string' ? b.text : '';
    // No link and no pasted text = the one-click sync: use the saved link.
    const docUrl = String(b.doc_url || '').trim() || (text ? '' : metaGet('product_doc_url'));
    if (!text && docUrl) {
      const m = docUrl.match(/\/document\/d\/([a-zA-Z0-9_-]{20,})/);
      if (!m) return res.status(400).json({ error: 'That does not look like a Google Doc link (expected …/document/d/…)' });
      // A ?tab= id in the saved link scopes the pull to that tab — copy the
      // URL from the browser while the Active Coffees tab is open.
      const tabM = docUrl.match(/[?&#]tab=(t\.[A-Za-z0-9_-]+)/);
      // The markdown export keeps headings; needs "anyone with the link" sharing.
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 12000);
      try {
        const r = await fetch(`${DOC_EXPORT_BASE}/document/d/${m[1]}/export?format=markdown${tabM ? `&tab=${tabM[1]}` : ''}`, {
          signal: controller.signal, redirect: 'follow',
        });
        if (!r.ok) {
          return res.status(400).json({ error: `Google would not hand the doc over (HTTP ${r.status}) — is it shared "Anyone with the link — Viewer"? You can paste the doc text instead.` });
        }
        text = await r.text();
      } catch (err) {
        return res.status(502).json({ error: `Could not reach Google Docs: ${err.message}. You can paste the doc text instead.` });
      } finally {
        clearTimeout(t);
      }
      metaSet('product_doc_url', docUrl);
    }
    if (!text.trim()) return res.status(400).json({ error: 'No saved doc link yet — give the link or paste the doc text' });
    const coffees = parseProductDoc(text).slice(0, 100);
    if (!coffees.length) return res.status(400).json({ error: 'No coffee pages found — the parser keys on your section headings (Intro, Relationship, Country, Region, Farm, Variety, Process)' });
    const items = db.prepare('SELECT id, name FROM catalog WHERE active=1').all();
    audit(req, `previewed a product-doc import (${coffees.length} coffee page${coffees.length === 1 ? '' : 's'} parsed)`);
    res.json({ coffees: coffees.map(c => ({ ...c, match_id: suggestMatch(c.title, items) })) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/import-doc/apply', requireOwner, (req, res) => {
  const given = Array.isArray((req.body || {}).items) ? req.body.items.slice(0, 100) : [];
  if (!given.length) return res.status(400).json({ error: 'Nothing selected to apply' });
  const results = [];
  for (const it of given) {
    let item = null;
    if (it && it.create_name !== undefined) {
      // New coffee from the doc: created HIDDEN (active=0, no price) so it
      // cannot appear on any shop's price list until priced and restored.
      const name = String(it.create_name || '').trim().slice(0, 120);
      if (name.length < 2) { results.push({ ok: false, error: 'Coffee name required to create' }); continue; }
      if (db.prepare('SELECT 1 FROM catalog WHERE name=?').get(name)) {
        results.push({ ok: false, error: `"${name}" already exists — match it instead` }); continue;
      }
      const r = db.prepare("INSERT INTO catalog (name, price_per_lb, active) VALUES (?, 0, 0)").run(name);
      item = db.prepare('SELECT * FROM catalog WHERE id=?').get(r.lastInsertRowid);
      audit(req, `created coffee "${name}" from the product doc (hidden until priced)`);
    } else {
      item = db.prepare('SELECT * FROM catalog WHERE id=?').get(parseInt((it || {}).coffee_id, 10) || -1);
    }
    if (!item) { results.push({ coffee_id: it && it.coffee_id, ok: false, error: 'No such coffee' }); continue; }
    const f = it.facts || {};
    const fact = v => v ? String(v).slice(0, 160).trim() || null : null;
    const sections = (Array.isArray(it.sections) ? it.sections : []).slice(0, 12)
      .map(x => ({ title: String((x || {}).title || '').slice(0, 120).trim(), body: String((x || {}).body || '').slice(0, 8000).trim() }))
      .filter(x => x.title || x.body);
    db.prepare(`UPDATE catalog SET info_country=?, info_region=?, info_producer=?, info_variety=?, info_process=?, info_altitude=?,
      info_sections=? WHERE id=?`)
      .run(fact(f.country), fact(f.region), fact(f.producer), fact(f.variety), fact(f.process), fact(f.altitude),
        sections.length ? JSON.stringify(sections) : null, item.id);
    audit(req, `imported the info sheet for "${item.name}" from the product doc`);
    results.push({ coffee_id: item.id, name: item.name, ok: true, created: !!(it && it.create_name !== undefined) });
  }
  res.json({ applied: results.filter(r => r.ok).length, results });
});

// ---------------------------------------------------------------------------
// Yield price sync. Yield (the roastery's pricing app) is the source of truth
// for the coffee list and base prices: one click reads its keyed registry
// export, matches each Active Yield coffee to a catalog coffee by name, and
// shows a preview. Nothing is written until the owner applies: matched coffees
// get their base/retail prices updated (a hidden coffee is restored when it
// gets a price), unmatched ones can be created live since they arrive priced.
// Coffees without a final price in Yield are skipped; catalog coffees missing
// from Yield are reported but never touched. Per-shop price rules, info
// sheets, cup profiles and brew notes are never touched.
const YIELD_URL = (process.env.YIELD_URL || '').replace(/\/+$/, '');
const YIELD_KEY = process.env.YIELD_KEY || '';
const cents = n => Math.round(parseFloat(n) * 100) / 100;

async function fetchYieldRegistry() {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 12000);
  try {
    const r = await fetch(`${YIELD_URL}/api/registry/export`, {
      headers: { 'x-registry-key': YIELD_KEY }, signal: controller.signal, redirect: 'follow',
    });
    let body = null;
    try { body = await r.json(); } catch { /* non-JSON answer */ }
    if (!r.ok) {
      const why = body && body.error ? body.error : `HTTP ${r.status}`;
      throw new Error(`Yield answered: ${why}`);
    }
    if (!body || !Array.isArray(body.coffees)) throw new Error('Yield answered with an unexpected shape');
    return body.coffees.slice(0, 200);
  } finally {
    clearTimeout(t);
  }
}

app.get('/api/yield/preview', requireOwner, async (req, res) => {
  if (!YIELD_URL || !YIELD_KEY) {
    return res.status(400).json({ error: 'Yield is not connected — set YIELD_URL and YIELD_KEY on the hub service' });
  }
  let rows;
  try { rows = await fetchYieldRegistry(); }
  catch (err) {
    const code = /Yield answered/.test(err.message) ? 400 : 502;
    return res.status(code).json({ error: code === 502 ? `Could not reach Yield: ${err.message}` : err.message });
  }
  const items = db.prepare('SELECT id, name, price_per_lb, retail_price, active FROM catalog').all();
  const claimed = new Set();
  const out = [];
  for (const c of rows) {
    const name = String(c.name || `${c.origin || ''} ${c.farm || ''}`).trim().slice(0, 120);
    const ws = c.final_ws_price == null ? null : cents(c.final_ws_price);
    // Yield's final_retail_price is the CONSUMER retail — it never applies
    // here. Dose is the wholesale side: a 12oz bag is billed to shops at the
    // same figure as the wholesale per-lb price.
    const retail = ws;
    if (!(ws > 0)) { out.push({ name, kind: 'skip', reason: 'No final wholesale price set in Yield' }); continue; }
    const matchId = suggestMatch(name, items.filter(i => !claimed.has(i.id)));
    const item = matchId ? items.find(i => i.id === matchId) : null;
    if (!item) { out.push({ name, kind: 'new', ws, retail }); continue; }
    claimed.add(item.id);
    const samePrice = cents(item.price_per_lb) === ws
      && item.retail_price != null && cents(item.retail_price) === ws;
    out.push({
      name, kind: samePrice && item.active ? 'same' : 'update', ws, retail,
      coffee_id: item.id, coffee_name: item.name,
      old_ws: cents(item.price_per_lb), old_retail: item.retail_price == null ? null : cents(item.retail_price),
      hidden: !item.active,
    });
  }
  const notInYield = items.filter(i => i.active && !claimed.has(i.id)).map(i => ({ id: i.id, name: i.name }));
  audit(req, `previewed a Yield price sync (${rows.length} Active coffee${rows.length === 1 ? '' : 's'} in the registry)`);
  res.json({ coffees: out, not_in_yield: notInYield });
});

app.post('/api/yield/apply', requireOwner, (req, res) => {
  const b = req.body || {};
  const updates = (Array.isArray(b.updates) ? b.updates : []).slice(0, 200);
  const creates = (Array.isArray(b.creates) ? b.creates : []).slice(0, 200);
  if (!updates.length && !creates.length) return res.status(400).json({ error: 'Nothing selected to apply' });
  const results = [];
  for (const u of updates) {
    const item = db.prepare('SELECT * FROM catalog WHERE id=?').get(parseInt(u.coffee_id, 10) || -1);
    if (!item) { results.push({ ok: false, error: 'No such coffee' }); continue; }
    const ws = cents(u.price_per_lb);
    if (!(ws > 0)) { results.push({ ok: false, error: `A price above zero is required for "${item.name}"` }); continue; }
    // Wholesale platform: the 12oz bag price always mirrors the per-lb price.
    // A priced coffee goes live: restoring here is what lets a doc-sync
    // creation (hidden, unpriced) reach shop price lists once Yield prices it.
    db.prepare('UPDATE catalog SET price_per_lb=?, retail_price=?, active=1 WHERE id=?').run(ws, ws, item.id);
    audit(req, `synced "${item.name}" from Yield (${item.price_per_lb} → ${ws}/lb${item.active ? '' : ', restored'})`);
    results.push({ ok: true, coffee_id: item.id, name: item.name, restored: !item.active });
  }
  for (const c of creates) {
    const name = String(c.name || '').trim().slice(0, 120);
    const ws = cents(c.price_per_lb);
    if (name.length < 2) { results.push({ ok: false, error: 'Coffee name required to create' }); continue; }
    if (!(ws > 0)) { results.push({ ok: false, error: `A price above zero is required for "${name}"` }); continue; }
    if (db.prepare('SELECT 1 FROM catalog WHERE name=?').get(name)) {
      results.push({ ok: false, error: `"${name}" already exists — match it instead` }); continue;
    }
    const r = db.prepare('INSERT INTO catalog (name, price_per_lb, retail_price, active) VALUES (?,?,?,1)').run(name, ws, ws);
    audit(req, `created coffee "${name}" from Yield at ${ws}/lb`);
    results.push({ ok: true, coffee_id: r.lastInsertRowid, name, created: true });
  }
  res.json({ applied: results.filter(r => r.ok).length, results });
});

// ─── Blend recipes ───────────────────────────────────────────────────────────
// A coffee with the Blend badge carries a recipe: house components (ratios
// summing to 1) plus optional client-specific roasts — a shop with its own
// composition and its own batch math. The Roast page splits demand per
// variant and weighs out each batch's green charge from the recipe.
app.get('/api/blends/:id', (req, res) => {
  const coffee = db.prepare('SELECT * FROM catalog WHERE id=?').get(parseInt(req.params.id, 10) || -1);
  if (!coffee) return res.status(404).json({ error: 'No such coffee' });
  const mathRow = p => db.prepare('SELECT green_in, roasted_out FROM roast_math WHERE coffee_id=? AND profile=?').get(coffee.id, p) || null;
  const vMath = (sid, p) => db.prepare('SELECT green_in, roasted_out FROM blend_variant_math WHERE coffee_id=? AND variant_shop_id=? AND profile=?').get(coffee.id, sid, p) || null;
  res.json({
    coffee_id: coffee.id, name: coffee.name, is_blend: coffee.badge === 'Blend',
    house: { components: blendComponents(coffee.id) || [], math: { espresso: mathRow('espresso'), filter: mathRow('filter') } },
    variants: [...blendVariantShops(coffee.id)].map(sid => ({
      shop_id: sid,
      shop_name: (db.prepare('SELECT name FROM shops WHERE id=?').get(sid) || {}).name || `shop ${sid}`,
      components: blendComponents(coffee.id, sid) || [],
      math: { espresso: vMath(sid, 'espresso'), filter: vMath(sid, 'filter') },
    })),
    // Pickable bases: any catalog coffee (archived/hidden included — a base
    // never sold on its own still counts) that is not itself a blend.
    pick_from: db.prepare('SELECT id, name, badge, active FROM catalog WHERE id != ? ORDER BY active DESC, name').all(coffee.id)
      .filter(c => c.badge !== 'Blend' && !db.prepare('SELECT 1 FROM blend_components WHERE coffee_id=? LIMIT 1').get(c.id))
      .map(c => ({ id: c.id, name: c.name, active: c.active })),
    shops: db.prepare('SELECT id, name FROM shops ORDER BY name').all(),
  });
});

app.put('/api/blends/:id', requireOwner, (req, res) => {
  const coffee = db.prepare('SELECT * FROM catalog WHERE id=?').get(parseInt(req.params.id, 10) || -1);
  if (!coffee) return res.status(404).json({ error: 'No such coffee' });
  if (coffee.badge !== 'Blend') return res.status(400).json({ error: 'Mark the coffee with the Blend badge first — recipes belong to blends' });
  const b = req.body || {};
  const house = b.house || {};
  const variants = Array.isArray(b.variants) ? b.variants.slice(0, 20) : [];

  // An empty house recipe with no variants clears the blend's recipe.
  if (!(Array.isArray(house.components) && house.components.length) && !variants.length) {
    db.prepare('DELETE FROM blend_components WHERE coffee_id=?').run(coffee.id);
    db.prepare('DELETE FROM blend_variant_math WHERE coffee_id=?').run(coffee.id);
    audit(req, `cleared the blend recipe for "${coffee.name}"`);
    return res.json({ ok: true, cleared: true });
  }

  const checkComponents = (list, label) => {
    if (!Array.isArray(list) || list.length < 2 || list.length > 8) return `${label}: 2 to 8 components required`;
    const seen = new Set();
    let sum = 0;
    for (const c of list) {
      const cid = parseInt(c && c.coffee_id, 10);
      const ratio = parseFloat(c && c.ratio);
      if (!Number.isFinite(cid)) return `${label}: every component needs a coffee`;
      if (cid === coffee.id) return `${label}: a blend cannot contain itself`;
      if (seen.has(cid)) return `${label}: the same coffee appears twice`;
      seen.add(cid);
      const comp = db.prepare('SELECT id, name, badge FROM catalog WHERE id=?').get(cid);
      if (!comp) return `${label}: component coffee not in the catalog`;
      if (comp.badge === 'Blend' || db.prepare('SELECT 1 FROM blend_components WHERE coffee_id=? LIMIT 1').get(cid))
        return `${label}: "${comp.name}" is itself a blend — blends cannot nest`;
      if (!(ratio > 0) || ratio > 1) return `${label}: each share must be between 0 and 100%`;
      sum += ratio;
    }
    if (Math.abs(sum - 1) > 0.001) return `${label}: shares must sum to 100% (got ${(sum * 100).toFixed(1)}%)`;
    return null;
  };
  const checkMath = (m, label) => {
    if (m == null) return null;
    for (const p of ['espresso', 'filter']) {
      const v = m[p];
      if (v == null || v.green_in == null || v.green_in === '') continue;
      const gi = parseFloat(v.green_in), ro = parseFloat(v.roasted_out);
      if (!(gi > 0) || !(ro > 0) || !(ro < gi)) return `${label} ${p} batch: green in must exceed roasted out, both above zero`;
    }
    return null;
  };

  let err = checkComponents(house.components, 'House recipe') || checkMath(house.math, 'House');
  if (err) return res.status(400).json({ error: err });
  const vShops = new Set();
  for (const v of variants) {
    const sid = parseInt(v && v.shop_id, 10);
    const shop = db.prepare('SELECT id, name FROM shops WHERE id=?').get(sid);
    if (!shop) return res.status(400).json({ error: 'Client roast: pick a shop' });
    if (vShops.has(sid)) return res.status(400).json({ error: `Two client roasts for ${shop.name} — one per client` });
    vShops.add(sid);
    err = checkComponents(v.components, `${shop.name} recipe`) || checkMath(v.math, shop.name);
    if (err) return res.status(400).json({ error: err });
  }

  const setMath = (v, run) => { if (v && v.green_in != null && v.green_in !== '') run(parseFloat(v.green_in), parseFloat(v.roasted_out)); };
  db.transaction(() => {
    db.prepare('DELETE FROM blend_components WHERE coffee_id=?').run(coffee.id);
    db.prepare('DELETE FROM blend_variant_math WHERE coffee_id=?').run(coffee.id);
    const ins = db.prepare('INSERT INTO blend_components (coffee_id, variant_shop_id, component_coffee_id, ratio) VALUES (?,?,?,?)');
    for (const c of house.components) ins.run(coffee.id, null, parseInt(c.coffee_id, 10), parseFloat(c.ratio));
    for (const p of ['espresso', 'filter']) {
      const v = house.math && house.math[p];
      if (v && v.green_in != null && v.green_in !== '')
        db.prepare('INSERT OR REPLACE INTO roast_math (coffee_id, profile, green_in, roasted_out) VALUES (?,?,?,?)')
          .run(coffee.id, p, parseFloat(v.green_in), parseFloat(v.roasted_out));
      else db.prepare('DELETE FROM roast_math WHERE coffee_id=? AND profile=?').run(coffee.id, p);
    }
    const insM = db.prepare('INSERT OR REPLACE INTO blend_variant_math (coffee_id, variant_shop_id, profile, green_in, roasted_out) VALUES (?,?,?,?,?)');
    for (const v of variants) {
      const sid = parseInt(v.shop_id, 10);
      for (const c of v.components) ins.run(coffee.id, sid, parseInt(c.coffee_id, 10), parseFloat(c.ratio));
      for (const p of ['espresso', 'filter']) setMath(v.math && v.math[p], (gi, ro) => insM.run(coffee.id, sid, p, gi, ro));
    }
  })();
  audit(req, `saved the blend recipe for "${coffee.name}" (${house.components.length} components${variants.length ? `, ${variants.length} client roast${variants.length === 1 ? '' : 's'}` : ''})`);
  res.json({ ok: true });
});

const BADGES = ['Blend', 'Single Origin', 'Single Farm', 'Single Lot', 'Decaf'];

function saveCatalogBody(b) {
  return {
    name: String(b.name || '').trim(),
    notes: b.notes ? String(b.notes).slice(0, 300) : null,
    price: Math.max(0, parseFloat(b.price_per_lb) || 0),
    retail: parseFloat(b.retail_price) > 0 ? Math.round(parseFloat(b.retail_price) * 100) / 100 : null,
    badge: BADGES.includes(b.badge) ? b.badge : '',
    low_stock: b.low_stock ? 1 : 0,
    visibility: b.visibility === 'exclusive' ? 'exclusive' : 'standard',
    shopIds: Array.isArray(b.exclusive_shop_ids) ? b.exclusive_shop_ids.map(n => parseInt(n, 10)).filter(Number.isFinite) : [],
    active: b.active === undefined ? 1 : (b.active ? 1 : 0),
  };
}

app.post('/api/catalog', requireOwner, (req, res) => {
  const v = saveCatalogBody(req.body || {});
  if (v.name.length < 2) return res.status(400).json({ error: 'Coffee name required' });
  const r = db.prepare('INSERT INTO catalog (name, notes, price_per_lb, retail_price, badge, low_stock, visibility, active) VALUES (?,?,?,?,?,?,?,?)')
    .run(v.name, v.notes, v.price, v.retail, v.badge, v.low_stock, v.visibility, v.active);
  const setGrants = db.prepare('INSERT INTO catalog_visibility (coffee_id, shop_id) VALUES (?,?)');
  if (v.visibility === 'exclusive') for (const sid of v.shopIds) setGrants.run(r.lastInsertRowid, sid);
  audit(req, `added catalog item "${v.name}"`);
  res.json(catalogItemFull(r.lastInsertRowid));
});

app.put('/api/catalog/:id', requireOwner, (req, res) => {
  if (!db.prepare('SELECT id FROM catalog WHERE id=?').get(req.params.id)) return res.status(404).json({ error: 'Not found' });
  const v = saveCatalogBody(req.body || {});
  if (v.name.length < 2) return res.status(400).json({ error: 'Coffee name required' });
  db.prepare('UPDATE catalog SET name=?, notes=?, price_per_lb=?, retail_price=?, badge=?, low_stock=?, visibility=?, active=? WHERE id=?')
    .run(v.name, v.notes, v.price, v.retail, v.badge, v.low_stock, v.visibility, v.active, req.params.id);
  db.prepare('DELETE FROM catalog_visibility WHERE coffee_id=?').run(req.params.id);
  if (v.visibility === 'exclusive') {
    const ins = db.prepare('INSERT INTO catalog_visibility (coffee_id, shop_id) VALUES (?,?)');
    for (const sid of v.shopIds) ins.run(req.params.id, sid);
  }
  audit(req, `updated catalog item "${v.name}"`);
  res.json(catalogItemFull(req.params.id));
});

// ─── Shops management ─────────────────────────────────────────────────────────
const publicLogin = l => ({
  id: l.id, username: l.username, email: l.email, role: l.role,
  has_password: !!l.password_hash,
  invite_pending: !!(l.invite_token_hash && !l.password_hash),
  last_auth_ok_at: l.last_auth_ok_at || null, last_auth_fail_at: l.last_auth_fail_at || null,
  auth_fail_count: l.auth_fail_count || 0,
  shop_ids: db.prepare('SELECT shop_id FROM shop_login_access WHERE login_id=?').all(l.id).map(x => x.shop_id),
});

const shopLogins = shopId => db.prepare(
  `SELECT l.* FROM shop_logins l JOIN shop_login_access a ON a.login_id=l.id
   WHERE a.shop_id=? ORDER BY l.role DESC, l.username`).all(shopId).map(publicLogin);

// The first Owner login doubles as the shop-level summary, so screens and
// checks built around "the shop's login" keep reading something true.
const shopWithStats = s => {
  const logins = shopLogins(s.id);
  const head = logins.find(l => l.role === 'owner') || logins[0] || {};
  return {
    id: s.id, name: s.name, email: s.email, app_url: s.app_url || null,
    login_username: head.username || null,
    has_password: !!head.has_password,
    invite_pending: !!head.invite_pending,
    last_auth_ok_at: head.last_auth_ok_at || null, last_auth_fail_at: head.last_auth_fail_at || null,
    auth_fail_count: head.auth_fail_count || 0,
    logins,
    created_at: s.created_at,
    orders_count: db.prepare('SELECT COUNT(*) n FROM orders WHERE shop_id=?').get(s.id).n,
    last_order_date: db.prepare('SELECT MAX(order_date) d FROM orders WHERE shop_id=?').get(s.id).d,
  };
};

app.get('/api/shops', (req, res) => {
  res.json(db.prepare('SELECT * FROM shops ORDER BY name').all().map(shopWithStats));
});

// ─── Invites ─────────────────────────────────────────────────────────────────
// The shop sets its OWN password via a single-use, 7-day invite link emailed
// to the registered address. If hub email isn't configured, the link is
// returned to the roastery dashboard to pass on manually.
function inviteEmailHtml(login, shopNames, link) {
  return `
  <div style="max-width:520px;margin:0 auto;background:#F5EFE3;border:1px solid #DDD6CC;">
    <div style="background:#1A1916;padding:22px 26px;">
      <div style="font-family:Georgia,serif;font-size:18px;color:#F5EFE3;">Welcome to Dose</div>
      <div style="font-family:monospace;font-size:11px;color:#B8AFA3;letter-spacing:0.14em;text-transform:uppercase;margin-top:6px;">${esc(shopNames)}</div>
    </div>
    <div style="padding:20px 26px;font-family:monospace;font-size:12px;color:#3D3A34;line-height:1.8;">
      Your roastery set up Dose for you. Your sign-in username is
      <strong>${esc(login.username)}</strong> — click below to choose your password.
      The link works once and expires in 7 days.
    </div>
    <div style="padding:0 26px 24px;">
      <a href="${esc(link)}" style="display:inline-block;background:#1A1916;color:#F5EFE3;font-family:monospace;font-size:11px;letter-spacing:0.16em;text-transform:uppercase;padding:12px 22px;text-decoration:none;">Set My Password</a>
    </div>
    <div style="padding:14px 26px;font-family:monospace;font-size:10px;color:#7A7268;border-top:1px solid #DDD6CC;">
      Dose Hub · Boxx Coffee Roasters Co.
    </div>
  </div>`;
}

async function createInvite(loginId, req) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare("UPDATE shop_logins SET invite_token_hash=?, invite_expires_at=datetime('now','+7 days') WHERE id=?")
    .run(sha256(token), loginId);
  const login = db.prepare('SELECT * FROM shop_logins WHERE id=?').get(loginId);
  const shopNames = loginShops(loginId).map(x => x.name).join(' · ');
  const link = `${req.protocol}://${req.get('host')}/set-password?token=${token}`;
  const email = await sendEmail(login.email, `Set your Dose password — ${shopNames || login.username}`, inviteEmailHtml(login, shopNames, link));
  return { ...email, link };
}

// The shop's primary Owner login (raw row), for the shop-level invite/reset
// endpoints that predate chain accounts.
function ownerLoginOf(shopId) {
  return db.prepare(`SELECT l.* FROM shop_logins l JOIN shop_login_access a ON a.login_id=l.id
    WHERE a.shop_id=? AND l.role='owner' ORDER BY l.id LIMIT 1`).get(shopId);
}

// Creating a shop creates its ACCOUNT: an Owner login (username from the
// name) granted to this store, with the password set by the shop itself
// through the invite link.
app.post('/api/shops', requireOwner, async (req, res) => {
  try {
    const name = String((req.body && req.body.name) || '').trim();
    const email = String((req.body && req.body.email) || '').trim() || null;
    if (name.length < 2) return res.status(400).json({ error: 'Shop name required (2+ characters)' });
    if (!email) return res.status(400).json({ error: 'Registered email required — the password invite is sent there' });
    const r = db.prepare('INSERT INTO shops (name, email) VALUES (?,?)').run(name, email);
    const login = db.prepare("INSERT INTO shop_logins (username, email, role) VALUES (?,?, 'owner')")
      .run(genLoginUsername(name), email);
    db.prepare('INSERT INTO shop_login_access (login_id, shop_id) VALUES (?,?)').run(login.lastInsertRowid, r.lastInsertRowid);
    const invite = await createInvite(login.lastInsertRowid, req);
    audit(req, `created shop "${name}"`);
    res.json({ shop: shopWithStats(db.prepare('SELECT * FROM shops WHERE id=?').get(r.lastInsertRowid)), invite });
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) return res.status(400).json({ error: 'A shop with that name already exists' });
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Add a login to a store: a Manager (this store only) or another Owner.
app.post('/api/shops/:id/logins', requireOwner, async (req, res) => {
  try {
    const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(req.params.id);
    if (!shop) return res.status(404).json({ error: 'Shop not found' });
    const role = (req.body && req.body.role) === 'owner' ? 'owner' : 'manager';
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'A valid email is required — the password invite is sent there' });
    let username = String((req.body && req.body.username) || '').trim().toLowerCase();
    if (username && !/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username))
      return res.status(400).json({ error: 'Username: 3–32 chars, lowercase letters/numbers/._- only' });
    if (!username) username = genLoginUsername(`${shop.name} ${role}`);
    if (db.prepare('SELECT 1 FROM shop_logins WHERE username=?').get(username))
      return res.status(400).json({ error: 'That username is taken' });
    const r = db.prepare('INSERT INTO shop_logins (username, email, role) VALUES (?,?,?)').run(username, email, role);
    db.prepare('INSERT INTO shop_login_access (login_id, shop_id) VALUES (?,?)').run(r.lastInsertRowid, shop.id);
    const invite = await createInvite(r.lastInsertRowid, req);
    audit(req, `added ${role} login "${username}" to "${shop.name}"`);
    res.json({ login: publicLogin(db.prepare('SELECT * FROM shop_logins WHERE id=?').get(r.lastInsertRowid)), invite });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Grant / revoke an Owner login's access to a store (chains).
app.post('/api/logins/:id/grant', requireOwner, (req, res) => {
  const login = db.prepare('SELECT * FROM shop_logins WHERE id=?').get(req.params.id);
  if (!login) return res.status(404).json({ error: 'Login not found' });
  if (login.role !== 'owner') return res.status(400).json({ error: 'Managers belong to exactly one store — add a separate manager login instead' });
  const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(parseInt((req.body || {}).shop_id, 10) || -1);
  if (!shop) return res.status(404).json({ error: 'Shop not found' });
  db.prepare('INSERT OR IGNORE INTO shop_login_access (login_id, shop_id) VALUES (?,?)').run(login.id, shop.id);
  audit(req, `granted "${login.username}" access to "${shop.name}"`);
  res.json({ login: publicLogin(db.prepare('SELECT * FROM shop_logins WHERE id=?').get(login.id)) });
});

app.post('/api/logins/:id/revoke', requireOwner, (req, res) => {
  const login = db.prepare('SELECT * FROM shop_logins WHERE id=?').get(req.params.id);
  if (!login) return res.status(404).json({ error: 'Login not found' });
  const shopId = parseInt((req.body || {}).shop_id, 10);
  const count = db.prepare('SELECT COUNT(*) n FROM shop_login_access WHERE login_id=?').get(login.id).n;
  if (count <= 1) return res.status(400).json({ error: 'That is this login\'s last store — remove the login instead if that is really the intent' });
  db.prepare('DELETE FROM shop_login_access WHERE login_id=? AND shop_id=?').run(login.id, shopId);
  const shop = db.prepare('SELECT name FROM shops WHERE id=?').get(shopId);
  audit(req, `revoked "${login.username}" from "${(shop || {}).name || shopId}"`);
  res.json({ login: publicLogin(db.prepare('SELECT * FROM shop_logins WHERE id=?').get(login.id)) });
});

// Remove a login outright. The portal drops its local access at the person's
// next login; the hub stops authenticating them immediately.
app.delete('/api/logins/:id', requireOwner, (req, res) => {
  const login = db.prepare('SELECT * FROM shop_logins WHERE id=?').get(req.params.id);
  if (!login) return res.status(404).json({ error: 'Login not found' });
  db.prepare('DELETE FROM shop_login_access WHERE login_id=?').run(login.id);
  db.prepare('DELETE FROM shop_logins WHERE id=?').run(login.id);
  audit(req, `removed ${login.role} login "${login.username}"`);
  res.json({ ok: true });
});

// Reset a login's password directly, or re-send its invite.
app.post('/api/logins/:id/reset', requireOwner, async (req, res) => {
  try {
    const login = db.prepare('SELECT * FROM shop_logins WHERE id=?').get(req.params.id);
    if (!login) return res.status(404).json({ error: 'Login not found' });
    const password = (req.body && req.body.new_password) || '';
    if (String(password).length < SHOP_PASSWORD_MIN)
      return res.status(400).json({ error: `Password must be at least ${SHOP_PASSWORD_MIN} characters` });
    const { salt, hash } = await hashPassword(password);
    db.prepare('UPDATE shop_logins SET password_hash=?, salt=? WHERE id=?').run(hash, salt, login.id);
    clearShopAuthLocks(login);
    audit(req, `reset the password for login "${login.username}"`);
    res.json({ ok: true, login_username: login.username });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/logins/:id/invite', requireOwner, async (req, res) => {
  try {
    const login = db.prepare('SELECT * FROM shop_logins WHERE id=?').get(req.params.id);
    if (!login) return res.status(404).json({ error: 'Login not found' });
    if (!login.email) return res.status(400).json({ error: 'This login has no email — set one first' });
    audit(req, `sent a password invite to login "${login.username}"`);
    res.json({ ok: true, invite: await createInvite(login.id, req) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Shop-level invite/reset (pre-chain shape): act on the store's Owner login.
app.post('/api/shops/:id/invite', requireOwner, async (req, res) => {
  try {
    const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(req.params.id);
    if (!shop) return res.status(404).json({ error: 'Shop not found' });
    const login = ownerLoginOf(shop.id);
    if (!login) return res.status(400).json({ error: 'This shop has no Owner login — add one first' });
    if (!login.email) return res.status(400).json({ error: 'Set a registered email for this shop first (Edit)' });
    audit(req, `sent a password invite for shop "${shop.name}"`);
    res.json({ ok: true, invite: await createInvite(login.id, req) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/shops/:id/reset-login', requireOwner, async (req, res) => {
  try {
    const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(req.params.id);
    if (!shop) return res.status(404).json({ error: 'Shop not found' });
    const password = (req.body && req.body.new_password) || '';
    if (String(password).length < SHOP_PASSWORD_MIN)
      return res.status(400).json({ error: `Password must be at least ${SHOP_PASSWORD_MIN} characters` });
    let login = ownerLoginOf(shop.id);
    if (!login) {
      // A store that predates logins entirely: mint its Owner on the spot.
      const r = db.prepare("INSERT INTO shop_logins (username, email, role) VALUES (?,?, 'owner')")
        .run(genLoginUsername(shop.name), shop.email);
      db.prepare('INSERT INTO shop_login_access (login_id, shop_id) VALUES (?,?)').run(r.lastInsertRowid, shop.id);
      login = db.prepare('SELECT * FROM shop_logins WHERE id=?').get(r.lastInsertRowid);
    }
    const { salt, hash } = await hashPassword(password);
    db.prepare('UPDATE shop_logins SET password_hash=?, salt=? WHERE id=?').run(hash, salt, login.id);
    clearShopAuthLocks(login);
    audit(req, `reset the shop login for "${shop.name}"`);
    res.json({ ok: true, login_username: login.username });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/shops/:id', (req, res) => {
  const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(req.params.id);
  if (!shop) return res.status(404).json({ error: 'Shop not found' });
  const name = req.body.name !== undefined ? String(req.body.name).trim() : shop.name;
  const email = req.body.email !== undefined ? (String(req.body.email).trim() || null) : shop.email;
  let appUrl = req.body.app_url !== undefined ? (String(req.body.app_url).trim().replace(/\/+$/, '') || null) : shop.app_url;
  if (appUrl && !/^https?:\/\//.test(appUrl)) return res.status(400).json({ error: 'App URL must start with https:// (or http:// for testing)' });
  if (name.length < 2) return res.status(400).json({ error: 'Shop name required' });
  db.prepare('UPDATE shops SET name=?, email=?, app_url=? WHERE id=?').run(name, email, appUrl, shop.id);
  res.json(shopWithStats(db.prepare('SELECT * FROM shops WHERE id=?').get(shop.id)));
});

// ─── Per-shop pricing rules ───────────────────────────────────────────────────
app.get('/api/shops/:id/pricing', (req, res) => {
  const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(req.params.id);
  if (!shop) return res.status(404).json({ error: 'Shop not found' });
  const rules = db.prepare('SELECT * FROM price_rules WHERE shop_id=?').all(shop.id);
  const items = db.prepare('SELECT * FROM catalog WHERE active=1 ORDER BY name').all();
  const grants = db.prepare('SELECT * FROM catalog_visibility').all();
  const effective = shopCatalog(shop.id);
  const effById = new Map(effective.map(i => [i.id, i.price_per_lb]));
  res.json({
    global_rule: rules.find(r => r.coffee_id === null) || null,
    items: items
      .filter(i => i.visibility !== 'exclusive' || grants.some(g => g.coffee_id === i.id && g.shop_id === shop.id))
      .map(i => ({
        coffee_id: i.id, name: i.name, base_price: i.price_per_lb,
        rule: rules.find(r => r.coffee_id === i.id) || null,
        effective_price: effById.get(i.id),
      })),
  });
});

// Replace-all semantics: the payload is the complete rule set for this shop.
app.put('/api/shops/:id/pricing', requireOwner, (req, res) => {
  const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(req.params.id);
  if (!shop) return res.status(404).json({ error: 'Shop not found' });
  const { global_rule, item_rules } = req.body || {};
  const valid = r => r && ['amount_off', 'percent_off', 'override'].includes(r.rule_type) && Number.isFinite(parseFloat(r.value));
  db.prepare('DELETE FROM price_rules WHERE shop_id=?').run(shop.id);
  const ins = db.prepare('INSERT INTO price_rules (shop_id, coffee_id, rule_type, value) VALUES (?,?,?,?)');
  if (valid(global_rule)) ins.run(shop.id, null, global_rule.rule_type, parseFloat(global_rule.value));
  for (const r of (Array.isArray(item_rules) ? item_rules : [])) {
    if (valid(r) && Number.isFinite(parseInt(r.coffee_id, 10))) ins.run(shop.id, parseInt(r.coffee_id, 10), r.rule_type, parseFloat(r.value));
  }
  audit(req, `changed price rules for ${shop.name}`);
  res.json({ ok: true });
});

// ─── Orders inbox ─────────────────────────────────────────────────────────────
function orderFull(o) {
  o.items = db.prepare('SELECT * FROM order_items WHERE order_id=? ORDER BY roast, coffee_name').all(o.id);
  return o;
}

app.get('/api/orders', (req, res) => {
  const clauses = [], params = [];
  if (req.query.shop_id) { clauses.push('o.shop_id=?'); params.push(req.query.shop_id); }
  if (req.query.status)  { clauses.push('o.status=?');  params.push(req.query.status); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  res.json(db.prepare(
    `SELECT o.*, s.name AS shop_name FROM orders o JOIN shops s ON s.id=o.shop_id
     ${where} ORDER BY o.received_at DESC, o.id DESC LIMIT 500`
  ).all(...params).map(orderFull));
});

app.patch('/api/orders/:id', async (req, res) => {
  const status = (req.body && req.body.status) || '';
  if (!['new', 'confirmed', 'shipped', 'delivered'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const before = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!before) return res.status(404).json({ error: 'Order not found' });
  db.prepare('UPDATE orders SET status=? WHERE id=?').run(status, req.params.id);
  const by = req.hubUser.username;
  if (status === 'confirmed' && before.status !== 'confirmed')
    db.prepare("UPDATE orders SET confirmed_by=?, confirmed_at=datetime('now') WHERE id=?").run(by, req.params.id);
  if (status === 'shipped' && before.status !== 'shipped')
    db.prepare("UPDATE orders SET shipped_by=?, shipped_at=datetime('now') WHERE id=?").run(by, req.params.id);
  if (status !== before.status) {
    const shopName = (db.prepare('SELECT name FROM shops WHERE id=?').get(before.shop_id) || {}).name || '?';
    audit(req, `${status === 'new' ? 'reopened' : status} order #${before.id} (${shopName})`);
  }

  // Confirming and shipping each notify the shop by email.
  let email = null;
  if ((status === 'confirmed' && before.status !== 'confirmed') || (status === 'shipped' && before.status !== 'shipped')) {
    const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(before.shop_id);
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
    const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(order.id);
    email = status === 'confirmed'
      ? await sendEmail(shop.email, `Order confirmed — ${shop.name} — ${order.order_date}`,
          orderEmailHtml(order, items, shop, 'Order Confirmed', 'The roastery has confirmed your order and it is being prepared.', { stage: 'Confirmed', accent: EM.olive }))
      : await sendEmail(shop.email, `Order shipped — ${shop.name} — ${order.order_date}`,
          orderEmailHtml(order, items, shop, 'Order Shipped', 'Your order is packed and on the way.', { stage: 'Shipped', accent: EM.olive }));
  }

  const updated = orderFull(db.prepare('SELECT o.*, s.name AS shop_name FROM orders o JOIN shops s ON s.id=o.shop_id WHERE o.id=?').get(req.params.id));
  res.json({ ...updated, email });
});

// Delete an order outright — for trial/test orders that shouldn't become
// history. Removes the order and its line items; stock-ledger movements from
// already-filled lines are kept (the coffee was really roasted). The shop's
// own local log keeps its copy.
app.delete('/api/orders/:id', requireOwner, (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  const shopName = (db.prepare('SELECT name FROM shops WHERE id=?').get(order.shop_id) || {}).name || '?';
  db.prepare('DELETE FROM order_items WHERE order_id=?').run(order.id);
  db.prepare('DELETE FROM orders WHERE id=?').run(order.id);
  audit(req, `deleted order #${order.id} (${shopName}, ${order.total_lbs} lbs, placed ${order.order_date})`);
  res.json({ ok: true });
});

// Roaster edits an order's quantities; the shop is notified by email.
app.put('/api/orders/:id/items', async (req, res) => {
  try {
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (['shipped', 'delivered'].includes(order.status)) return res.status(400).json({ error: 'Order already shipped — cannot edit' });
    const edits = new Map((Array.isArray(req.body.items) ? req.body.items : []).map(e => [parseInt(e.id, 10), e]));
    const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(order.id);
    if (!items.length) return res.status(400).json({ error: 'Legacy order has no editable line items' });

    const upd = db.prepare('UPDATE order_items SET lbs=?, bags=?, line_total=? WHERE id=?');
    const del = db.prepare('DELETE FROM order_items WHERE id=?');
    for (const item of items) {
      const e = edits.get(item.id);
      if (!e) continue;
      if (isRetail(item.roast)) {
        const bags = Math.max(0, Math.round(parseFloat(e.bags ?? e.qty) || 0));
        if (bags === 0) { del.run(item.id); continue; }
        upd.run(Math.round(bags * BAG_LBS * 100) / 100, bags, Math.round(bags * item.price_per_lb * 100) / 100, item.id);
      } else {
        const lbs = Math.max(0, Math.round((parseFloat(e.lbs ?? e.qty) || 0) * 10) / 10);
        if (lbs === 0) { del.run(item.id); continue; }
        upd.run(lbs, null, Math.round(lbs * item.price_per_lb * 100) / 100, item.id);
      }
    }
    const remaining = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(order.id);
    if (!remaining.length) return res.status(400).json({ error: 'An order cannot be edited down to nothing — delete-level changes need a new order' });
    const totalLbs = Math.round(remaining.reduce((s, i) => s + i.lbs, 0) * 100) / 100;
    const totalCost = Math.round(remaining.reduce((s, i) => s + i.line_total, 0) * 100) / 100;
    db.prepare('UPDATE orders SET total_lbs=?, total_cost=? WHERE id=?').run(totalLbs, totalCost, order.id);

    const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(order.shop_id);
    audit(req, `edited order #${order.id} (${shop.name}) — now ${totalLbs} lbs / ${money(totalCost)}`);
    const updated = db.prepare('SELECT * FROM orders WHERE id=?').get(order.id);
    const email = await sendEmail(shop.email, `Order updated — ${shop.name} — ${order.order_date}`,
      orderEmailHtml(updated, remaining, shop, 'Order Updated', 'The roastery adjusted your order — here is the updated summary.', { stage: orderStage(updated, remaining) }));

    res.json({ ...orderFull(db.prepare('SELECT o.*, s.name AS shop_name FROM orders o JOIN shops s ON s.id=o.shop_id WHERE o.id=?').get(order.id)), email });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Roast Program ────────────────────────────────────────────────────────────
// Confirmed orders' UNROASTED items, aggregated per COFFEE × ROAST PROFILE.
// Retail bags batch with their matching wholesale roast (that's why they
// carry a profile). A batch is a batch — the program consults the On Hand
// shelf first, then counts WHOLE batches for what's still short; whatever a
// batch produces beyond the orders goes back on the shelf.
const r2 = v => Math.round(v * 100) / 100;

// roast IN (...) per profile. Legacy 'retail' rows predate the profile split
// and get their own bucket with no batch math.
const PROFILE_ROASTS = {
  espresso: ['espresso', 'retail_espresso'],
  filter: ['filter', 'retail_filter'],
  legacy_retail: ['retail'],
};

function batchFor(coffeeId, profile, variantShopId = null) {
  if (profile === 'legacy_retail') return null;
  if (variantShopId != null) {
    const v = db.prepare('SELECT * FROM blend_variant_math WHERE coffee_id=? AND variant_shop_id=? AND profile=?')
      .get(coffeeId || -1, variantShopId, profile);
    if (v) return { green_in: v.green_in, roasted_out: v.roasted_out, own: true };
  }
  const own = db.prepare('SELECT * FROM roast_math WHERE coffee_id=? AND profile=?').get(coffeeId || -1, profile);
  const def = db.prepare('SELECT * FROM roast_math WHERE coffee_id=0 AND profile=?').get(profile);
  const b = own || def;
  return { green_in: b.green_in, roasted_out: b.roasted_out, own: !!own };
}

// Stock lives per coffee × profile × variant: a client roast's shelf line is
// that client's coffee and never fills another shop's order.
function stockLbs(coffeeId, profile, variantShopId = null) {
  const row = variantShopId == null
    ? db.prepare('SELECT COALESCE(SUM(delta_lbs),0) s FROM stock_moves WHERE coffee_id=? AND profile=? AND variant_shop_id IS NULL')
      .get(coffeeId || -1, profile)
    : db.prepare('SELECT COALESCE(SUM(delta_lbs),0) s FROM stock_moves WHERE coffee_id=? AND profile=? AND variant_shop_id=?')
      .get(coffeeId || -1, profile, variantShopId);
  return r2(row.s);
}

// The recipe for a blend × variant (null = house). Null when none is saved.
function blendComponents(coffeeId, variantShopId = null) {
  const rows = variantShopId == null
    ? db.prepare(`SELECT bc.component_coffee_id, bc.ratio, c.name FROM blend_components bc
        JOIN catalog c ON c.id = bc.component_coffee_id
        WHERE bc.coffee_id=? AND bc.variant_shop_id IS NULL ORDER BY bc.ratio DESC, c.name`).all(coffeeId)
    : db.prepare(`SELECT bc.component_coffee_id, bc.ratio, c.name FROM blend_components bc
        JOIN catalog c ON c.id = bc.component_coffee_id
        WHERE bc.coffee_id=? AND bc.variant_shop_id=? ORDER BY bc.ratio DESC, c.name`).all(coffeeId, variantShopId);
  return rows.length ? rows.map(r => ({ coffee_id: r.component_coffee_id, name: r.name, ratio: r.ratio })) : null;
}

// Which shops carry their own variant of each blend.
function blendVariantShops(coffeeId) {
  return new Set(db.prepare('SELECT DISTINCT variant_shop_id FROM blend_components WHERE coffee_id=? AND variant_shop_id IS NOT NULL')
    .all(coffeeId).map(r => r.variant_shop_id));
}

// Unroasted demand grouped by coffee × profile × blend variant: orders from
// a shop with its own client roast split into their own line, since a
// different green composition cannot share a batch.
function roastDemand() {
  const rows = db.prepare(
    `SELECT oi.coffee_id, oi.coffee_name, oi.roast, o.shop_id, SUM(oi.lbs) lbs, SUM(COALESCE(oi.bags,0)) bags,
            GROUP_CONCAT(DISTINCT o.id) order_ids, GROUP_CONCAT(DISTINCT s.name) shop_names
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     JOIN shops s ON s.id = o.shop_id
     WHERE o.status = 'confirmed' AND COALESCE(oi.roasted, 0) = 0
     GROUP BY oi.coffee_id, oi.coffee_name, oi.roast, o.shop_id`
  ).all();
  const variantCache = new Map();
  const variantsFor = cid => {
    if (!variantCache.has(cid)) variantCache.set(cid, blendVariantShops(cid));
    return variantCache.get(cid);
  };
  const byKey = new Map();
  for (const r of rows) {
    const profile = r.roast === 'retail' ? 'legacy_retail'
      : PROFILE_ROASTS.espresso.includes(r.roast) ? 'espresso' : 'filter';
    const variantShopId = variantsFor(r.coffee_id).has(r.shop_id) ? r.shop_id : null;
    const key = `${r.coffee_id}:${profile}:${variantShopId ?? 'house'}`;
    const c = byKey.get(key) || {
      coffee_id: r.coffee_id, coffee_name: r.coffee_name, profile, variant_shop_id: variantShopId,
      wholesale_lbs: 0, retail_bags: 0, retail_lbs: 0,
      orderIds: new Set(), shops: new Set(),
    };
    if (r.roast === 'espresso' || r.roast === 'filter') c.wholesale_lbs += r.lbs;
    else { c.retail_lbs += r.lbs; c.retail_bags += r.bags; }
    String(r.order_ids || '').split(',').filter(Boolean).forEach(id => c.orderIds.add(id));
    String(r.shop_names || '').split(',').filter(Boolean).forEach(s => c.shops.add(s));
    byKey.set(key, c);
  }
  return [...byKey.values()];
}

// One line's plan: owed → stock coverage → whole batches → leftover.
// mode 'stock' draws the shelf first; 'fresh' leaves it alone.
function planLine(d, mode) {
  const owed = r2(d.wholesale_lbs + d.retail_lbs);
  if (d.profile === 'legacy_retail') {
    return { owed_lbs: owed, stock_lbs: 0, from_stock: 0, short_lbs: owed, batches: null, green_in_lbs: null, expected_out_lbs: null, leftover_lbs: null };
  }
  const b = batchFor(d.coffee_id, d.profile, d.variant_shop_id ?? null);
  const stock = stockLbs(d.coffee_id, d.profile, d.variant_shop_id ?? null);
  const fromStock = mode === 'fresh' ? 0 : r2(Math.min(Math.max(0, stock), owed));
  const short = r2(Math.max(0, owed - fromStock));
  const batches = short > 0 ? Math.ceil(short / b.roasted_out - 1e-9) : 0;
  const greenIn = r2(batches * b.green_in);
  const expectedOut = r2(batches * b.roasted_out);
  return {
    owed_lbs: owed, stock_lbs: stock, from_stock: fromStock, short_lbs: short,
    batches, green_in_lbs: greenIn, expected_out_lbs: expectedOut,
    leftover_lbs: r2(stock + expectedOut - owed),
    batch_green_in: b.green_in, batch_roasted_out: b.roasted_out, own_math: b.own,
  };
}

app.get('/api/roast-program', (req, res) => {
  const lines = roastDemand()
    .map(d => ({
      coffee_id: d.coffee_id, coffee_name: d.coffee_name, profile: d.profile,
      variant_shop_id: d.variant_shop_id ?? null,
      variant_shop_name: d.variant_shop_id
        ? ((db.prepare('SELECT name FROM shops WHERE id=?').get(d.variant_shop_id) || {}).name || `shop ${d.variant_shop_id}`) : null,
      components: blendComponents(d.coffee_id, d.variant_shop_id ?? null),
      wholesale_lbs: r2(d.wholesale_lbs), retail_bags: d.retail_bags, retail_lbs: r2(d.retail_lbs),
      orders_count: d.orderIds.size, shops: [...d.shops],
      ...planLine(d, 'stock'),
      fresh: planLine(d, 'fresh'),
    }))
    .sort((a, b) => a.coffee_name.localeCompare(b.coffee_name) || a.profile.localeCompare(b.profile)
      || String(a.variant_shop_name || '').localeCompare(String(b.variant_shop_name || '')));
  const legacy = db.prepare("SELECT COUNT(*) n FROM orders WHERE status='confirmed' AND id NOT IN (SELECT DISTINCT order_id FROM order_items)").get().n;
  res.json({
    lines,
    totals: {
      owed_lbs: r2(lines.reduce((s, l) => s + l.owed_lbs, 0)),
      from_stock: r2(lines.reduce((s, l) => s + l.from_stock, 0)),
      batches: lines.reduce((s, l) => s + (l.batches || 0), 0),
      green_in_lbs: r2(lines.reduce((s, l) => s + (l.green_in_lbs || 0), 0)),
      leftover_lbs: r2(lines.reduce((s, l) => s + Math.max(0, l.leftover_lbs || 0), 0)),
    },
    legacy_orders_excluded: legacy,
  });
});

// Fill one coffee × profile line: from stock, a fresh roast, or both.
// Marks the matching items roasted (full-roasted orders get the "Roasted"
// email), logs the batch output and the order fill on the stock ledger.
app.post('/api/roast-program/fill', async (req, res) => {
  try {
    const coffeeId = parseInt((req.body || {}).coffee_id, 10);
    const profile = String((req.body || {}).profile || '');
    const mode = (req.body || {}).mode === 'fresh' ? 'fresh' : 'stock';
    const rawVariant = (req.body || {}).variant_shop_id;
    const variant = rawVariant == null ? null : (parseInt(rawVariant, 10) || null);
    if (!Number.isFinite(coffeeId) || !PROFILE_ROASTS[profile])
      return res.status(400).json({ error: 'coffee_id and profile (espresso | filter | legacy_retail) required' });

    const d = roastDemand().find(x => x.coffee_id === coffeeId && x.profile === profile
      && (x.variant_shop_id ?? null) === variant);
    if (!d) return res.status(404).json({ error: 'No unroasted items for that coffee, profile and roast variant' });
    const plan = planLine(d, mode);

    if (profile !== 'legacy_retail') {
      const variantTag = variant ? ` — ${d.variant_shop_name || (db.prepare('SELECT name FROM shops WHERE id=?').get(variant) || {}).name || 'client'} roast` : '';
      let actual = 0;
      if (plan.batches > 0) {
        actual = parseFloat((req.body || {}).actual_out_lbs);
        if (!Number.isFinite(actual) || actual <= 0) actual = plan.expected_out_lbs;
        db.prepare('INSERT INTO stock_moves (coffee_id, coffee_name, profile, delta_lbs, reason, created_by, variant_shop_id) VALUES (?,?,?,?,?,?,?)')
          .run(coffeeId, d.coffee_name, profile, r2(actual),
            `Roasted ${plan.batches} batch${plan.batches === 1 ? '' : 'es'}${mode === 'fresh' ? ' (fresh — stock left alone)' : ''}${variantTag}`, req.hubUser.username, variant);
      }
      db.prepare('INSERT INTO stock_moves (coffee_id, coffee_name, profile, delta_lbs, reason, created_by, variant_shop_id) VALUES (?,?,?,?,?,?,?)')
        .run(coffeeId, d.coffee_name, profile, -plan.owed_lbs,
          `Filled ${d.orderIds.size} order${d.orderIds.size === 1 ? '' : 's'}${plan.batches ? '' : ' from stock'}${variantTag}`, req.hubUser.username, variant);
      audit(req, `filled ${d.coffee_name} · ${profile}${variantTag} (${mode}${plan.batches ? `, ${plan.batches} batch${plan.batches === 1 ? '' : 'es'}` : ''}, ${d.orderIds.size} order${d.orderIds.size === 1 ? '' : 's'})`);
    }

    // Only the variant's own orders are marked roasted: a client-roast fill
    // never closes another shop's items, and the house fill skips shops that
    // have their own variant.
    const variantShops = blendVariantShops(coffeeId);
    const roasts = PROFILE_ROASTS[profile];
    const items = db.prepare(
      `SELECT oi.id, oi.order_id, o.shop_id FROM order_items oi JOIN orders o ON o.id = oi.order_id
       WHERE o.status='confirmed' AND oi.coffee_id=? AND oi.roast IN (${roasts.map(() => '?').join(',')})
         AND COALESCE(oi.roasted,0)=0`
    ).all(coffeeId, ...roasts)
      .filter(i => variant != null ? i.shop_id === variant : !variantShops.has(i.shop_id));
    const upd = db.prepare("UPDATE order_items SET roasted=1, roasted_at=datetime('now') WHERE id=?");
    for (const i of items) upd.run(i.id);

    const orderIds = [...new Set(items.map(i => i.order_id))];
    const emails = [];
    for (const oid of orderIds) {
      const left = db.prepare('SELECT COUNT(*) n FROM order_items WHERE order_id=? AND COALESCE(roasted,0)=0').get(oid).n;
      if (left > 0) continue;
      const order = db.prepare('SELECT * FROM orders WHERE id=?').get(oid);
      const shop = db.prepare('SELECT * FROM shops WHERE id=?').get(order.shop_id);
      const its = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(oid);
      const email = await sendEmail(shop.email, `Order roasted — ${shop.name} — ${order.order_date}`,
        orderEmailHtml(order, its, shop, 'Order Roasted',
          'Your coffee has been roasted. Packing is next — you will get another email when your order ships.', { stage: 'Roasted' }));
      emails.push({ order_id: oid, shop_name: shop.name, ...email });
    }
    res.json({
      ok: true, mode, items_roasted: items.length, orders_affected: orderIds.length,
      shops: [...d.shops], batches: plan.batches, roasted_emails: emails,
      on_hand_now: profile === 'legacy_retail' ? null : stockLbs(coffeeId, profile, variant),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Roast Math (batch sizes & drop weights) ─────────────────────────────────
app.get('/api/roast-math', (req, res) => {
  const all = db.prepare('SELECT * FROM roast_math').all();
  const pick = (cid, p) => all.find(r => r.coffee_id === cid && r.profile === p) || null;
  const strip = r => r ? { green_in: r.green_in, roasted_out: r.roasted_out } : null;
  res.json({
    defaults: { espresso: strip(pick(0, 'espresso')), filter: strip(pick(0, 'filter')) },
    coffees: db.prepare('SELECT id, name, badge FROM catalog WHERE active=1 ORDER BY name').all()
      .map(c => ({ coffee_id: c.id, name: c.name, badge: c.badge, espresso: strip(pick(c.id, 'espresso')), filter: strip(pick(c.id, 'filter')) })),
  });
});

// Replace-all semantics: defaults always present; overrides only for coffees
// that differ. green in must exceed roasted out (roasting loses weight).
app.put('/api/roast-math', (req, res) => {
  const { defaults, overrides } = req.body || {};
  const valid = b => b && Number.isFinite(parseFloat(b.green_in)) && Number.isFinite(parseFloat(b.roasted_out))
    && parseFloat(b.green_in) > 0 && parseFloat(b.roasted_out) > 0 && parseFloat(b.roasted_out) < parseFloat(b.green_in);
  for (const p of ['espresso', 'filter']) {
    if (!valid(defaults && defaults[p]))
      return res.status(400).json({ error: `Default ${p} batch needs green in > roasted out > 0` });
  }
  const put = db.prepare('INSERT OR REPLACE INTO roast_math (coffee_id, profile, green_in, roasted_out) VALUES (?,?,?,?)');
  for (const p of ['espresso', 'filter']) put.run(0, p, parseFloat(defaults[p].green_in), parseFloat(defaults[p].roasted_out));
  db.prepare('DELETE FROM roast_math WHERE coffee_id != 0').run();
  for (const o of (Array.isArray(overrides) ? overrides : [])) {
    const cid = parseInt(o.coffee_id, 10);
    if (!Number.isFinite(cid) || cid <= 0 || !['espresso', 'filter'].includes(o.profile)) continue;
    if (!valid(o)) return res.status(400).json({ error: `Override for coffee ${cid} (${o.profile}) needs green in > roasted out > 0` });
    put.run(cid, o.profile, parseFloat(o.green_in), parseFloat(o.roasted_out));
  }
  res.json({ ok: true });
});

// ─── On Hand (roasted coffee at the roastery) ────────────────────────────────
app.get('/api/on-hand', (req, res) => {
  const stock = db.prepare(
    `SELECT m.coffee_id, m.profile, m.variant_shop_id, MAX(s.name) variant_shop_name,
            MAX(m.coffee_name) coffee_name, ROUND(SUM(m.delta_lbs), 2) lbs,
            MAX(CASE WHEN m.delta_lbs > 0 THEN m.created_at END) last_roast_at
     FROM stock_moves m LEFT JOIN shops s ON s.id = m.variant_shop_id
     GROUP BY m.coffee_id, m.profile, m.variant_shop_id
     HAVING ABS(SUM(m.delta_lbs)) > 0.001 OR MAX(m.created_at) > datetime('now','-60 days')`
  ).all();
  // Committed = what confirmed unroasted demand would draw from each pile.
  const demand = roastDemand();
  const rows = stock.map(s => {
    const d = demand.find(x => x.coffee_id === s.coffee_id && x.profile === s.profile
      && (x.variant_shop_id ?? null) === (s.variant_shop_id ?? null));
    const owed = d ? r2(d.wholesale_lbs + d.retail_lbs) : 0;
    const committed = r2(Math.min(Math.max(0, s.lbs), owed));
    return { ...s, committed_lbs: committed, free_lbs: r2(s.lbs - committed) };
  }).sort((a, b) => a.coffee_name.localeCompare(b.coffee_name) || a.profile.localeCompare(b.profile)
    || String(a.variant_shop_name || '').localeCompare(String(b.variant_shop_name || '')));
  res.json({
    rows,
    total_lbs: r2(rows.reduce((s, r) => s + r.lbs, 0)),
    free_lbs: r2(rows.reduce((s, r) => s + r.free_lbs, 0)),
    moves: db.prepare(`SELECT m.*, s.name variant_shop_name FROM stock_moves m
      LEFT JOIN shops s ON s.id = m.variant_shop_id ORDER BY m.id DESC LIMIT 40`).all(),
  });
});

// Manual correction: samples, staff coffee, spillage, recounts.
app.post('/api/on-hand/adjust', (req, res) => {
  const coffeeId = parseInt((req.body || {}).coffee_id, 10);
  const profile = String((req.body || {}).profile || '');
  const delta = parseFloat((req.body || {}).delta_lbs);
  if (!Number.isFinite(coffeeId) || !['espresso', 'filter'].includes(profile) || !Number.isFinite(delta) || delta === 0)
    return res.status(400).json({ error: 'coffee_id, profile (espresso|filter) and a non-zero delta_lbs required' });
  const coffee = db.prepare('SELECT * FROM catalog WHERE id=?').get(coffeeId);
  const name = coffee ? coffee.name
    : (db.prepare('SELECT coffee_name FROM stock_moves WHERE coffee_id=? LIMIT 1').get(coffeeId) || {}).coffee_name;
  if (!name) return res.status(404).json({ error: 'Unknown coffee' });
  const rawVariant = (req.body || {}).variant_shop_id;
  const variant = rawVariant == null ? null : (parseInt(rawVariant, 10) || null);
  if (variant != null && !db.prepare('SELECT 1 FROM shops WHERE id=?').get(variant))
    return res.status(400).json({ error: 'No such shop for that roast variant' });
  const note = String((req.body || {}).note || '').slice(0, 200);
  db.prepare('INSERT INTO stock_moves (coffee_id, coffee_name, profile, delta_lbs, reason, created_by, variant_shop_id) VALUES (?,?,?,?,?,?,?)')
    .run(coffeeId, name, profile, r2(delta), `Manual adjustment${note ? ` — ${note}` : ''}`, req.hubUser.username, variant);
  audit(req, `adjusted On Hand: ${name} · ${profile} ${delta > 0 ? '+' : ''}${r2(delta)} lbs${note ? ` (${note})` : ''}`);
  res.json({ ok: true, on_hand_now: stockLbs(coffeeId, profile, variant) });
});

// Fulfillment pack tracking: tick items off as they are physically packed.
app.patch('/api/order-items/:id', (req, res) => {
  const item = db.prepare('SELECT * FROM order_items WHERE id=?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(item.order_id);
  if (order.status !== 'confirmed') return res.status(400).json({ error: 'Only items of confirmed (unshipped) orders can be packed' });
  const packed = req.body && req.body.packed ? 1 : 0;
  if (packed && !item.roasted) return res.status(400).json({ error: 'This coffee has not been roasted yet — mark it roasted in the Roast Program first' });
  db.prepare("UPDATE order_items SET packed=?, packed_at=CASE WHEN ?=1 THEN datetime('now') ELSE NULL END WHERE id=?")
    .run(packed, packed, item.id);
  res.json(orderFull(db.prepare('SELECT o.*, s.name AS shop_name FROM orders o JOIN shops s ON s.id=o.shop_id WHERE o.id=?').get(order.id)));
});

// ─── Weekly / monthly roast reports ──────────────────────────────────────────
// At the close of each week/month, roll up roasted coffee per client into
// roast_reports. Orders are kept forever — storage is tiny and history feeds
// Patterns and audits.
function generateRoastReports() {
  for (const [type, fmt] of [['week', '%Y-W%W'], ['month', '%Y-%m']]) {
    // Periods close on the roastery's calendar (HUB_TZ, default Los Angeles),
    // not UTC — otherwise a week would roll over at 4/5pm local time.
    const laToday = new Date().toLocaleDateString('en-CA', { timeZone: process.env.HUB_TZ || 'America/Los_Angeles' });
    const current = db.prepare(`SELECT strftime('${fmt}', ?) p`).get(laToday).p;
    // Reports are purely derived from orders — rebuild closed periods from
    // scratch so deleted (trial) orders drop out instead of lingering.
    db.prepare('DELETE FROM roast_reports WHERE period_type=? AND period < ?').run(type, current);
    const rows = db.prepare(
      `SELECT strftime('${fmt}', o.order_date) period, o.shop_id, s.name shop_name,
              oi.coffee_name, oi.roast, SUM(oi.lbs) lbs, SUM(oi.line_total) cost
       FROM order_items oi JOIN orders o ON o.id=oi.order_id JOIN shops s ON s.id=o.shop_id
       WHERE o.status IN ('confirmed','shipped','delivered') AND strftime('${fmt}', o.order_date) < ?
       GROUP BY period, o.shop_id, oi.coffee_name, oi.roast`
    ).all(current);
    const ins = db.prepare(
      `INSERT OR REPLACE INTO roast_reports (period_type, period, shop_id, shop_name, coffee_name, roast, lbs, cost)
       VALUES (?,?,?,?,?,?,?,?)`);
    for (const r of rows) ins.run(type, r.period, r.shop_id, r.shop_name, r.coffee_name, r.roast, Math.round(r.lbs * 100) / 100, Math.round(r.cost * 100) / 100);
  }
}
generateRoastReports();
setInterval(generateRoastReports, 12 * 60 * 60 * 1000).unref();

app.get('/api/reports', (req, res) => {
  const type = req.query.period_type === 'month' ? 'month' : 'week';
  const rows = db.prepare(
    'SELECT * FROM roast_reports WHERE period_type=? ORDER BY period DESC, shop_name, coffee_name LIMIT 1000'
  ).all(type);
  res.json({ currency: CURRENCY, rows });
});

// ─── Patterns ─────────────────────────────────────────────────────────────────
app.get('/api/analytics', (req, res) => {
  const shops = db.prepare('SELECT * FROM shops ORDER BY name').all();
  const out = shops.map(s => {
    const totals = db.prepare(
      `SELECT COUNT(*) orders_count, COALESCE(SUM(total_lbs),0) lbs, COALESCE(SUM(total_cost),0) cost,
              MIN(order_date) first_order, MAX(order_date) last_order
       FROM orders WHERE shop_id=?`).get(s.id);
    // Roast mix: items carry it directly (retail bags count with their
    // profile); legacy pool orders map espresso→espresso, rest→filter
    const mix = db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN roast IN ('espresso','retail_espresso') THEN lbs END),0) esp,
              COALESCE(SUM(CASE WHEN roast IN ('filter','retail_filter') THEN lbs END),0) flt
       FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE o.shop_id=?`).get(s.id);
    const legacy = db.prepare(
      `SELECT COALESCE(SUM(espresso_lbs),0) esp, COALESCE(SUM(drip_lbs + coldbrew_lbs + pourover_lbs),0) flt
       FROM orders WHERE shop_id=? AND id NOT IN (SELECT DISTINCT order_id FROM order_items)`).get(s.id);
    const topCoffees = db.prepare(
      `SELECT coffee_name, SUM(lbs) lbs FROM order_items oi JOIN orders o ON o.id=oi.order_id
       WHERE o.shop_id=? GROUP BY coffee_name ORDER BY lbs DESC LIMIT 3`).all(s.id);
    const dates = db.prepare('SELECT DISTINCT order_date FROM orders WHERE shop_id=? ORDER BY order_date').all(s.id).map(r => r.order_date);
    let avgInterval = null;
    if (dates.length >= 2) {
      const spanDays = (new Date(dates[dates.length - 1]) - new Date(dates[0])) / 86400000;
      avgInterval = Math.round(spanDays / (dates.length - 1) * 10) / 10;
    }
    const weekly = db.prepare(
      `SELECT strftime('%Y-%W', order_date) week, COALESCE(SUM(total_lbs),0) lbs
       FROM orders WHERE shop_id=? AND order_date >= date('now', '-84 days')
       GROUP BY week ORDER BY week`).all(s.id);
    return {
      shop_id: s.id, shop_name: s.name,
      orders_count: totals.orders_count,
      total_lbs: Math.round(totals.lbs * 10) / 10,
      total_cost: Math.round(totals.cost * 100) / 100,
      roast_mix: {
        espresso: Math.round((mix.esp + legacy.esp) * 10) / 10,
        filter: Math.round((mix.flt + legacy.flt) * 10) / 10,
      },
      top_coffees: topCoffees.map(t => ({ name: t.coffee_name, lbs: Math.round(t.lbs * 10) / 10 })),
      first_order: totals.first_order, last_order: totals.last_order,
      avg_interval_days: avgInterval,
      weekly,
    };
  });
  res.json({ currency: CURRENCY, shops: out });
});

// Full account breakdown for the Patterns drill-in: lifetime stats, roast
// mix, every coffee they buy, 12-week volume, and recent orders.
app.get('/api/analytics/shop/:id', (req, res) => {
  const s = db.prepare('SELECT * FROM shops WHERE id=?').get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Shop not found' });
  const totals = db.prepare(
    `SELECT COUNT(*) orders_count, COALESCE(SUM(total_lbs),0) lbs, COALESCE(SUM(total_cost),0) cost,
            MIN(order_date) first_order, MAX(order_date) last_order
     FROM orders WHERE shop_id=?`).get(s.id);
  const mix = db.prepare(
    `SELECT COALESCE(SUM(CASE WHEN roast IN ('espresso','retail_espresso') THEN lbs END),0) esp,
            COALESCE(SUM(CASE WHEN roast IN ('filter','retail_filter') THEN lbs END),0) flt
     FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE o.shop_id=?`).get(s.id);
  const coffees = db.prepare(
    `SELECT coffee_name, ROUND(SUM(lbs),1) lbs, ROUND(SUM(line_total),2) cost
     FROM order_items oi JOIN orders o ON o.id=oi.order_id
     WHERE o.shop_id=? GROUP BY coffee_name ORDER BY lbs DESC`).all(s.id);
  const weekly = db.prepare(
    `SELECT strftime('%Y-%W', order_date) week, COALESCE(SUM(total_lbs),0) lbs
     FROM orders WHERE shop_id=? AND order_date >= date('now', '-84 days')
     GROUP BY week ORDER BY week`).all(s.id);
  const recent = db.prepare(
    `SELECT id, order_date, requested_date, total_lbs, total_cost, status, placed_by
     FROM orders WHERE shop_id=? ORDER BY received_at DESC, id DESC LIMIT 10`).all(s.id);
  const dates = db.prepare('SELECT DISTINCT order_date FROM orders WHERE shop_id=? ORDER BY order_date').all(s.id).map(r => r.order_date);
  let avgInterval = null;
  if (dates.length >= 2) {
    const spanDays = (new Date(dates[dates.length - 1]) - new Date(dates[0])) / 86400000;
    avgInterval = Math.round(spanDays / (dates.length - 1) * 10) / 10;
  }
  res.json({
    currency: CURRENCY,
    shop: { id: s.id, name: s.name, email: s.email, created_at: s.created_at },
    orders_count: totals.orders_count,
    total_lbs: Math.round(totals.lbs * 10) / 10,
    total_cost: Math.round(totals.cost * 100) / 100,
    first_order: totals.first_order, last_order: totals.last_order,
    avg_interval_days: avgInterval,
    roast_mix: { espresso: Math.round(mix.esp * 10) / 10, filter: Math.round(mix.flt * 10) / 10 },
    coffees, weekly, recent,
  });
});

// ─── Cup-profile patterns ────────────────────────────────────────────────────
// Each shop's palate in numbers, split by roast: every pound ordered in the
// last 90 days carries its coffee's profile tags. Shares are of the shop's
// TAGGED volume within that roast; untagged coffees are excluded and named,
// so the gap is visible instead of silently skewing the read. Retail bags
// count with their roast; pre-split legacy 'retail' rows are skipped.
app.get('/api/profile-patterns', (req, res) => {
  const tagsOf = new Map();
  const untagged = [];
  for (const c of db.prepare('SELECT id, name, profile_tags, active FROM catalog').all()) {
    let tags = [];
    try { tags = c.profile_tags ? JSON.parse(c.profile_tags) : []; } catch { tags = []; }
    tagsOf.set(c.id, tags);
    if (c.active && !tags.length) untagged.push(c.name);
  }
  const rows = db.prepare(
    `SELECT o.shop_id, s.name shop_name, oi.coffee_id, oi.roast, SUM(oi.lbs) lbs
     FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN shops s ON s.id = o.shop_id
     WHERE o.order_date >= date('now', '-90 days') AND oi.roast != 'retail'
     GROUP BY o.shop_id, oi.coffee_id, oi.roast`).all();
  const byShop = new Map();
  for (const r of rows) {
    const tags = tagsOf.get(r.coffee_id) || [];
    if (!tags.length) continue;
    const pool = (r.roast === 'espresso' || r.roast === 'retail_espresso') ? 'esp' : 'fil';
    const sh = byShop.get(r.shop_id) || { shop_id: r.shop_id, shop_name: r.shop_name, esp: {}, fil: {}, esp_lbs: 0, fil_lbs: 0 };
    sh[`${pool}_lbs`] += r.lbs;
    for (const t of tags) sh[pool][t] = (sh[pool][t] || 0) + r.lbs;
    byShop.set(r.shop_id, sh);
  }
  const pct = (bucket, total) => Object.fromEntries(
    Object.entries(bucket)
      .sort((a, b) => b[1] - a[1])
      .map(([t, lbs]) => [t, { lbs: r2(lbs), share: total ? Math.round(lbs / total * 100) : 0 }]));
  res.json({
    vocab: PROFILE_VOCAB, days: 90, untagged: untagged.sort(),
    shops: [...byShop.values()]
      .sort((a, b) => a.shop_name.localeCompare(b.shop_name))
      .map(sh => ({
        shop_id: sh.shop_id, shop_name: sh.shop_name,
        esp_lbs: r2(sh.esp_lbs), fil_lbs: r2(sh.fil_lbs),
        esp: pct(sh.esp, sh.esp_lbs), fil: pct(sh.fil, sh.fil_lbs),
      })),
  });
});

// ─── Static dashboard ────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

const PORT = process.env.PORT || 3002;
app.listen(PORT, () => console.log(`Dose Hub running on port ${PORT}`));
