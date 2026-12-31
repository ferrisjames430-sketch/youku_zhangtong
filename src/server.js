// 油库账通 cloud version — Node >=22.
// Database: external PostgreSQL (e.g. Neon free) when DATABASE_URL is set, so data
// survives Render free-tier spin-down/redeploy; local SQLite file otherwise (dev/tests).
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { writeXlsx, readXlsx } = require('./xlsx');

const PORT = +(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const USE_PG = !!process.env.DATABASE_URL;
let db = null, pool = null;
const txStore = new AsyncLocalStorage(); // holds the pg client during import transaction

const SCHEMA_SQLITE = `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS customers(id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT DEFAULT '', plate TEXT DEFAULT '', note TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN('admin','customer')), customer_id INTEGER REFERENCES customers(id), theme TEXT DEFAULT 'petrol', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS transactions(id INTEGER PRIMARY KEY, type TEXT NOT NULL CHECK(type IN('in','out')), date TEXT NOT NULL,
  customer_id INTEGER REFERENCES customers(id), plate TEXT DEFAULT '', tons REAL NOT NULL, unit_price REAL NOT NULL, amount REAL NOT NULL,
  photos TEXT DEFAULT '[]', note TEXT DEFAULT '', created_by INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS daily_prices(date TEXT PRIMARY KEY, cost_price REAL, sell_price REAL);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS audit_logs(id INTEGER PRIMARY KEY, account_id INTEGER, action TEXT, detail TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);`;
// Postgres: SERIAL ids, DOUBLE PRECISION money/tons, BIGINT epoch ms, date kept as TEXT
// ('YYYY-MM-DD' strings everywhere, same as SQLite) so API payloads are identical.
const SCHEMA_PG = `
CREATE TABLE IF NOT EXISTS customers(id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT DEFAULT '', plate TEXT DEFAULT '', note TEXT DEFAULT '', created_at TEXT DEFAULT (CURRENT_TIMESTAMP::text));
CREATE TABLE IF NOT EXISTS accounts(id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN('admin','customer')), customer_id INTEGER REFERENCES customers(id), theme TEXT DEFAULT 'petrol', created_at TEXT DEFAULT (CURRENT_TIMESTAMP::text));
CREATE TABLE IF NOT EXISTS transactions(id SERIAL PRIMARY KEY, type TEXT NOT NULL CHECK(type IN('in','out')), date TEXT NOT NULL,
  customer_id INTEGER REFERENCES customers(id), plate TEXT DEFAULT '', tons DOUBLE PRECISION NOT NULL, unit_price DOUBLE PRECISION NOT NULL, amount DOUBLE PRECISION NOT NULL,
  photos TEXT DEFAULT '[]', note TEXT DEFAULT '', created_by INTEGER, created_at TEXT DEFAULT (CURRENT_TIMESTAMP::text));
CREATE TABLE IF NOT EXISTS daily_prices(date TEXT PRIMARY KEY, cost_price DOUBLE PRECISION, sell_price DOUBLE PRECISION);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL, expires_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS audit_logs(id SERIAL PRIMARY KEY, account_id INTEGER, action TEXT, detail TEXT, created_at TEXT DEFAULT (CURRENT_TIMESTAMP::text));`;

async function initDb() {
  if (USE_PG) {
    const { Pool } = require('pg');
    const url = process.env.DATABASE_URL;
    const ssl = /sslmode=disable/.test(url) ? false
      : (/sslmode=(require|prefer|verify)/.test(url) || /neon\.tech/.test(url)) ? { rejectUnauthorized: false } : undefined;
    pool = new Pool({ connectionString: url, ssl, max: 5, idleTimeoutMillis: 30000 });
    await pool.query(SCHEMA_PG);
  } else {
    const { DatabaseSync } = require('node:sqlite');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    db = new DatabaseSync(path.join(DATA_DIR, 'youku.db'));
    db.exec(SCHEMA_SQLITE);
  }
}
const ready = initDb();
ready.catch(e => console.error('database init failed:', e.message));

// Async DB helpers with one SQL dialect: '?' placeholders everywhere; converted to
// $1..$n for Postgres. await run() resolves { lastInsertRowid, changes } on both backends.
const ID_TABLES = new Set(['accounts', 'customers', 'transactions', 'audit_logs']);
function pgSql(sql) {
  let i = 0, out = sql.replace(/\?/g, () => '$' + (++i));
  const m = /^\s*INSERT INTO (\w+)/i.exec(out);
  if (m && ID_TABLES.has(m[1].toLowerCase()) && !/RETURNING/i.test(out)) out += ' RETURNING id';
  return out;
}
async function pgQuery(sql, params) {
  const exec = txStore.getStore() || pool;
  return exec.query(pgSql(sql), params.map(v => v === undefined ? null : v));
}
const q = async (sql, ...p) => USE_PG ? (await pgQuery(sql, p)).rows : db.prepare(sql).all(...p);
const one = async (sql, ...p) => USE_PG ? (await pgQuery(sql, p)).rows[0] : db.prepare(sql).get(...p);
const run = async (sql, ...p) => {
  if (!USE_PG) { const r = db.prepare(sql).run(...p); return { lastInsertRowid: Number(r.lastInsertRowid), changes: Number(r.changes) }; }
  const r = await pgQuery(sql, p);
  return { lastInsertRowid: r.rows[0] ? Number(r.rows[0].id) : null, changes: r.rowCount };
};
async function withTransaction(fn) {
  if (!USE_PG) { db.exec('BEGIN'); try { const v = await fn(); db.exec('COMMIT'); return v; }
    catch (e) { db.exec('ROLLBACK'); throw e; } }
  const client = await pool.connect();
  try { await client.query('BEGIN'); const v = await txStore.run(client, fn); await client.query('COMMIT'); return v; }
  catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}
const audit = async (uid, action, detail) => await run('INSERT INTO audit_logs(account_id,action,detail) VALUES(?,?,?)', uid || null, action, String(detail || ''));
const hashPass = pw => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); };
function verifyPass(pw, stored) { const [salt, h] = String(stored).split(':'); if (!salt || !h) return false;
  const calc = crypto.scryptSync(pw, salt, 64); return crypto.timingSafeEqual(calc, Buffer.from(h, 'hex')); }
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); // Asia/Shanghai date
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };
const round2 = n => Math.round(n * 100) / 100;

async function inventory() { const r = await one(`SELECT COALESCE(SUM(CASE type WHEN 'in' THEN tons ELSE -tons END),0) inv,
  COALESCE(SUM(CASE type WHEN 'in' THEN amount ELSE 0 END),0) in_amt, COALESCE(SUM(CASE type WHEN 'out' THEN amount ELSE 0 END),0) out_amt FROM transactions`);
  const opening = num((await one("SELECT value FROM settings WHERE key='opening_tons'") || {}).value) || 0;
  return { inventory_tons: round2(opening + r.inv), opening_tons: opening, in_amount: round2(r.in_amt), out_amount: round2(r.out_amt) }; }

async function warningsFor(tx) {
  const w = [];
  if (!(tx.tons > 0)) w.push('吨数必须大于 0');
  if (tx.type === 'out' && tx.tons > (await inventory()).inventory_tons) w.push(`库存不足：当前库存 ${(await inventory()).inventory_tons} 吨`);
  const days = (Date.parse(today()) - Date.parse(tx.date)) / 864e5;
  if (Math.abs(days) > 30) w.push('日期超出近 30 天，请确认');
  const recent = (await q(`SELECT unit_price FROM transactions WHERE type=? ORDER BY date DESC, id DESC LIMIT 20`, tx.type)).map(r => r.unit_price).filter(p => p > 0);
  if (recent.length && tx.unit_price > 0) { const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
    if (tx.unit_price < avg * 0.5 || tx.unit_price > avg * 1.5) w.push(`价格偏离近期均价 ${round2(avg)} 超过 ±50%`); }
  if (tx.type === 'out' && tx.customer_id) {
    const hist = (await q(`SELECT tons FROM transactions WHERE type='out' AND customer_id=?`, tx.customer_id)).map(r => r.tons);
    if (hist.length) { const avg = hist.reduce((a, b) => a + b, 0) / hist.length;
      if (tx.tons > avg * 3) w.push(`该客户单次用量超过历史均值 ${round2(avg)} 吨的 3 倍`); }
    if (await one(`SELECT id FROM transactions WHERE type='out' AND customer_id=? AND date=? AND tons=?`, tx.customer_id, tx.date, tx.tons))
      w.push('同一客户当天已有相同吨数记录，可能重复');
  }
  return w;
}

async function summary(from, to, customerId) {
  const cond = ['date>=?', 'date<=?'], p = [from, to];
  if (customerId) { cond.push('customer_id=?'); p.push(customerId); }
  const r = await one(`SELECT COALESCE(SUM(CASE type WHEN 'in' THEN tons ELSE 0 END),0) in_tons,
    COALESCE(SUM(CASE type WHEN 'out' THEN tons ELSE 0 END),0) out_tons,
    COALESCE(SUM(CASE type WHEN 'in' THEN amount ELSE 0 END),0) in_amt,
    COALESCE(SUM(CASE type WHEN 'out' THEN amount ELSE 0 END),0) out_amt, COUNT(*) cnt
    FROM transactions WHERE ${cond.join(' AND ')}`, ...p);
  return { from, to, in_tons: round2(r.in_tons), out_tons: round2(r.out_tons), in_amount: round2(r.in_amt),
    out_amount: round2(r.out_amt), balance: round2(r.out_amt - r.in_amt), count: Number(r.cnt), ...(await inventory()) };
}
function periodRange(kind, ref) {
  const d = new Date((ref || today()) + 'T00:00:00Z'), iso = x => x.toISOString().slice(0, 10);
  if (kind === 'day') return [iso(d), iso(d)];
  if (kind === 'week') { const day = (d.getUTCDay() + 6) % 7; const mon = new Date(d - day * 864e5); return [iso(mon), iso(new Date(+mon + 6 * 864e5))]; }
  if (kind === 'month') return [iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1))), iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)))];
  if (kind === 'year') return [`${d.getUTCFullYear()}-01-01`, `${d.getUTCFullYear()}-12-31`];
  return ['0000-01-01', '9999-12-31'];
}

// ---------- HTTP helpers ----------
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': buf.length, ...extra }); res.end(buf);
}
const err = (res, code, msg) => send(res, code, { error: msg });
function readBody(req, limit = 12 * 1024 * 1024) { return new Promise((resolve, reject) => {
  const chunks = []; let size = 0;
  req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject); }); }
async function jsonBody(req) { const b = await readBody(req); return b.length ? JSON.parse(b.toString('utf8')) : {}; }
async function auth(req) {
  const m = /(?:^|;\s*)session=([a-f0-9]{64})/.exec(req.headers.cookie || ''); if (!m) return null;
  const th = crypto.createHash('sha256').update(m[1]).digest('hex');
  const s = await one('SELECT * FROM sessions WHERE token_hash=? AND expires_at>?', th, Date.now()); if (!s) return null;
  return await one('SELECT id,username,role,customer_id,theme FROM accounts WHERE id=?', s.account_id) || null;
}
async function newSession(res, accountId) {
  const token = crypto.randomBytes(32).toString('hex');
  await run('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)',
    crypto.createHash('sha256').update(token).digest('hex'), accountId, Date.now() + 30 * 864e5);
  return { 'Set-Cookie': `session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 86400}` };
}

const PUBLIC = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

async function handle(req, res) {
  const url = new URL(req.url, 'http://x'), p = url.pathname, method = req.method;
  try {
    await ready;
    if (p === '/healthz') return send(res, 200, { ok: true });
    if (!p.startsWith('/api/')) { // static frontend (SPA fallback)
      const file = path.join(PUBLIC, p === '/' ? 'index.html' : p.replace(/\.\.+/g, ''));
      if (fs.existsSync(file) && fs.statSync(file).isFile()) return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
      return send(res, 200, fs.readFileSync(path.join(PUBLIC, 'index.html')), MIME['.html']);
    }
    const me = await auth(req);
    const needAdmin = () => { if (!me) { err(res, 401, '请先登录'); return true; } if (me.role !== 'admin') { err(res, 403, '需要管理员权限'); return true; } return false; };

    if (p === '/api/setup-status') return send(res, 200, { needs_setup: !await one('SELECT id FROM accounts LIMIT 1'), user: me });
    if (p === '/api/setup' && method === 'POST') {
      if (await one('SELECT id FROM accounts LIMIT 1')) return err(res, 409, '已初始化');
      const { username, password, opening_tons } = await jsonBody(req);
      if (!username || !password || password.length < 6) return err(res, 400, '用户名必填，密码至少 6 位');
      const id = (await run('INSERT INTO accounts(username,pass_hash,role) VALUES(?,?,?)', username, hashPass(password), 'admin')).lastInsertRowid;
      if (opening_tons !== undefined) await run("INSERT INTO settings(key,value) VALUES('opening_tons',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(num(opening_tons) || 0));
      await audit(id, 'setup', username);
      return send(res, 200, { ok: true }, 'application/json; charset=utf-8', await newSession(res, Number(id)));
    }
    if (p === '/api/login' && method === 'POST') {
      const { username, password } = await jsonBody(req);
      const acc = await one('SELECT * FROM accounts WHERE username=?', username || '');
      if (!acc || !verifyPass(password || '', acc.pass_hash)) return err(res, 401, '用户名或密码错误');
      return send(res, 200, { user: { id: acc.id, username: acc.username, role: acc.role, customer_id: acc.customer_id, theme: acc.theme } },
        'application/json; charset=utf-8', await newSession(res, acc.id));
    }
    if (p === '/api/logout' && method === 'POST') {
      const m = /(?:^|;\s*)session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
      if (m) await run('DELETE FROM sessions WHERE token_hash=?', crypto.createHash('sha256').update(m[1]).digest('hex'));
      return send(res, 200, { ok: true }, 'application/json; charset=utf-8', { 'Set-Cookie': 'session=; HttpOnly; Path=/; Max-Age=0' });
    }
    if (!me) return err(res, 401, '请先登录');
    if (p === '/api/me') return send(res, 200, { user: me, today: today() });
    if (p === '/api/theme' && method === 'POST') { const { theme } = await jsonBody(req);
      await run('UPDATE accounts SET theme=? WHERE id=?', String(theme || 'petrol').slice(0, 20), me.id); return send(res, 200, { ok: true }); }

    // ----- dashboard / summaries -----
    if (p === '/api/dashboard') {
      const t = today(), price = await one('SELECT * FROM daily_prices WHERE date=?', t) || {};
      if (me.role === 'customer') {
        const mine = await summary('0000-01-01', '9999-12-31', me.customer_id);
        return send(res, 200, { role: 'customer', today: t, sell_price: price.sell_price ?? null,
          my_out_tons: mine.out_tons, my_out_amount: mine.out_amount, my_count: mine.count,
          recent: await q(`SELECT t.*,c.name customer_name FROM transactions t LEFT JOIN customers c ON c.id=t.customer_id
            WHERE t.type='out' AND t.customer_id=? ORDER BY t.date DESC,t.id DESC LIMIT 20`, me.customer_id) });
      }
      const [mf, mt] = periodRange('month', t);
      return send(res, 200, { role: 'admin', today: t, price, ...(await inventory()),
        day: await summary(t, t), week: await summary(...periodRange('week', t)), month: await summary(mf, mt), year: await summary(...periodRange('year', t)),
        low_stock_threshold: num((await one("SELECT value FROM settings WHERE key='low_stock'") || {}).value) || 0,
        recent: await q(`SELECT t.*,c.name customer_name FROM transactions t LEFT JOIN customers c ON c.id=t.customer_id ORDER BY t.date DESC,t.id DESC LIMIT 20`) });
    }
    if (p === '/api/summary') {
      const kind = url.searchParams.get('period') || 'month';
      const [from, to] = url.searchParams.get('from') ? [url.searchParams.get('from'), url.searchParams.get('to') || today()] : periodRange(kind, url.searchParams.get('ref'));
      const cid = me.role === 'customer' ? me.customer_id : (url.searchParams.get('customer_id') || null);
      const byCustomer = me.role === 'admin' ? await q(`SELECT c.id,c.name,COALESCE(SUM(t.tons),0) out_tons,COALESCE(SUM(t.amount),0) out_amount,COUNT(t.id) cnt
        FROM customers c LEFT JOIN transactions t ON t.customer_id=c.id AND t.type='out' AND t.date>=? AND t.date<=? GROUP BY c.id ORDER BY out_amount DESC`, from, to) : [];
      const daily = await q(`SELECT date,SUM(CASE type WHEN 'in' THEN tons ELSE 0 END) in_tons,SUM(CASE type WHEN 'out' THEN tons ELSE 0 END) out_tons,
        SUM(CASE type WHEN 'in' THEN amount ELSE 0 END) in_amt,SUM(CASE type WHEN 'out' THEN amount ELSE 0 END) out_amt
        FROM transactions WHERE date>=? AND date<=? ${cid ? 'AND customer_id=?' : ''} GROUP BY date ORDER BY date`, ...(cid ? [from, to, cid] : [from, to]));
      return send(res, 200, { ...(await summary(from, to, cid)), by_customer: byCustomer.map(c => ({ ...c, cnt: Number(c.cnt) })), daily });
    }
    if (p === '/api/reconcile') { // month-end reconciliation
      if (needAdmin()) return;
      const ref = url.searchParams.get('month') || today().slice(0, 7);
      const [from, to] = periodRange('month', ref + '-01');
      const before = (await one(`SELECT COALESCE(SUM(CASE type WHEN 'in' THEN tons ELSE -tons END),0) v FROM transactions WHERE date<?`, from)).v;
      const s = await summary(from, to);
      return send(res, 200, { month: ref, opening_tons: round2(s.opening_tons + before), ...s,
        closing_tons: round2(s.opening_tons + before + s.in_tons - s.out_tons) });
    }

    // ----- customers & accounts -----
    if (p === '/api/customers' && method === 'GET') {
      if (me.role === 'customer') return send(res, 200, { customers: await q('SELECT * FROM customers WHERE id=?', me.customer_id) });
      return send(res, 200, { customers: await q(`SELECT c.*,COALESCE(SUM(t.tons),0) out_tons,COALESCE(SUM(t.amount),0) out_amount
        FROM customers c LEFT JOIN transactions t ON t.customer_id=c.id AND t.type='out' GROUP BY c.id ORDER BY c.name`) });
    }
    if (p === '/api/customers' && method === 'POST') { if (needAdmin()) return;
      const { name, phone, plate, note } = await jsonBody(req); if (!name) return err(res, 400, '客户名必填');
      const id = (await run('INSERT INTO customers(name,phone,plate,note) VALUES(?,?,?,?)', name, phone || '', plate || '', note || '')).lastInsertRowid;
      await audit(me.id, 'customer.create', name); return send(res, 200, { id: Number(id) }); }
    const custMatch = /^\/api\/customers\/(\d+)$/.exec(p);
    if (custMatch && (method === 'PUT' || method === 'DELETE')) { if (needAdmin()) return;
      if (method === 'DELETE') { await run('DELETE FROM customers WHERE id=?', +custMatch[1]); }
      else { const { name, phone, plate, note } = await jsonBody(req);
        await run('UPDATE customers SET name=?,phone=?,plate=?,note=? WHERE id=?', name, phone || '', plate || '', note || '', +custMatch[1]); }
      return send(res, 200, { ok: true }); }
    if (p === '/api/accounts' && method === 'GET') { if (needAdmin()) return;
      return send(res, 200, { accounts: await q(`SELECT a.id,a.username,a.role,a.customer_id,c.name customer_name FROM accounts a LEFT JOIN customers c ON c.id=a.customer_id`) }); }
    if (p === '/api/accounts' && method === 'POST') { if (needAdmin()) return;
      const { username, password, role, customer_id } = await jsonBody(req);
      if (!username || !password || password.length < 6) return err(res, 400, '用户名必填，密码至少 6 位');
      if (role === 'customer' && !customer_id) return err(res, 400, '客户账号需绑定客户');
      try { const id = (await run('INSERT INTO accounts(username,pass_hash,role,customer_id) VALUES(?,?,?,?)',
        username, hashPass(password), role === 'admin' ? 'admin' : 'customer', customer_id || null)).lastInsertRowid;
        await audit(me.id, 'account.create', username); return send(res, 200, { id: Number(id) }); }
      catch (e) { return err(res, 409, '用户名已存在'); } }
    const accMatch = /^\/api\/accounts\/(\d+)$/.exec(p);
    if (accMatch && method === 'DELETE') { if (needAdmin()) return;
      if (+accMatch[1] === me.id) return err(res, 400, '不能删除自己');
      await run('DELETE FROM accounts WHERE id=?', +accMatch[1]); return send(res, 200, { ok: true }); }

    // ----- transactions -----
    if (p === '/api/transactions' && method === 'GET') {
      const cond = [], params = [];
      if (me.role === 'customer') { cond.push("t.type='out'", 't.customer_id=?'); params.push(me.customer_id); }
      for (const [key, sql] of [['type', 't.type=?'], ['customer_id', 't.customer_id=?'], ['from', 't.date>=?'], ['to', 't.date<=?']]) {
        const v = url.searchParams.get(key); if (v && !(me.role === 'customer' && key === 'customer_id')) { cond.push(sql); params.push(v); } }
      const kw = url.searchParams.get('q');
      if (kw) { cond.push('(c.name LIKE ? OR t.plate LIKE ? OR t.note LIKE ?)'); params.push(`%${kw}%`, `%${kw}%`, `%${kw}%`); }
      const rows = await q(`SELECT t.*,c.name customer_name FROM transactions t LEFT JOIN customers c ON c.id=t.customer_id
        ${cond.length ? 'WHERE ' + cond.join(' AND ') : ''} ORDER BY t.date DESC,t.id DESC LIMIT 500`, ...params);
      return send(res, 200, { transactions: rows });
    }
    if (p === '/api/transactions' && method === 'POST') { if (needAdmin()) return;
      const b = await jsonBody(req);
      const tx = { type: b.type === 'in' ? 'in' : 'out', date: b.date || today(), customer_id: b.customer_id || null,
        plate: b.plate || '', tons: num(b.tons), unit_price: num(b.unit_price), note: b.note || '',
        photos: Array.isArray(b.photos) ? b.photos.slice(0, 4).filter(x => typeof x === 'string' && x.startsWith('data:image/') && x.length < 3e6) : [] };
      if (!/^\d{4}-\d{2}-\d{2}$/.test(tx.date)) return err(res, 400, '日期格式错误');
      if (tx.type === 'out' && !tx.customer_id) return err(res, 400, '出库需选择客户');
      if (isNaN(tx.tons) || isNaN(tx.unit_price)) return err(res, 400, '吨数和单价必填');
      tx.amount = b.amount !== undefined && b.amount !== '' && !isNaN(num(b.amount)) ? round2(num(b.amount)) : round2(tx.tons * tx.unit_price);
      const w = await warningsFor(tx);
      if (w.length && !b.confirm) return send(res, 409, { warnings: w });
      const id = (await run(`INSERT INTO transactions(type,date,customer_id,plate,tons,unit_price,amount,photos,note,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        tx.type, tx.date, tx.customer_id, tx.plate, tx.tons, tx.unit_price, tx.amount, JSON.stringify(tx.photos), tx.note, me.id)).lastInsertRowid;
      await audit(me.id, 'tx.create', `${tx.type} ${tx.date} ${tx.tons}t ¥${tx.amount}`);
      return send(res, 200, { id: Number(id), amount: tx.amount, ...(await inventory()) }); }
    if (p === '/api/transactions/bulk' && method === 'POST') { if (needAdmin()) return;
      const b = await jsonBody(req);
      const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter(Number.isInteger) : [];
      if (!ids.length) return err(res, 400, '未选择记录');
      if (b.date && !/^\d{4}-\d{2}-\d{2}$/.test(b.date)) return err(res, 400, '日期格式错误');
      for (const id of ids) {
        const old = await one('SELECT * FROM transactions WHERE id=?', id); if (!old) continue;
        const tons = b.fix_kg ? old.tons / 1000 : old.tons;
        const unitPrice = b.fix_kg ? old.unit_price * 1000 : old.unit_price;
        await run('UPDATE transactions SET date=?,tons=?,unit_price=? WHERE id=?', b.date || old.date, tons, unitPrice, id);
      }
      await audit(me.id, 'tx.bulk', `${ids.length} date=${b.date || ''} fix_kg=${!!b.fix_kg}`);
      return send(res, 200, { ok: true, updated: ids.length }); }
    const txMatch = /^\/api\/transactions\/(\d+)$/.exec(p);
    if (txMatch && method === 'DELETE') { if (needAdmin()) return;
      await run('DELETE FROM transactions WHERE id=?', +txMatch[1]); await audit(me.id, 'tx.delete', txMatch[1]); return send(res, 200, { ok: true }); }
    if (txMatch && method === 'PUT') { if (needAdmin()) return;
      const b = await jsonBody(req), old = await one('SELECT * FROM transactions WHERE id=?', +txMatch[1]);
      if (!old) return err(res, 404, '记录不存在');
      const tx = { ...old, date: b.date || old.date, customer_id: b.customer_id ?? old.customer_id, plate: b.plate ?? old.plate,
        tons: num(b.tons ?? old.tons), unit_price: num(b.unit_price ?? old.unit_price), note: b.note ?? old.note };
      tx.amount = b.amount !== undefined && b.amount !== '' ? round2(num(b.amount)) : round2(tx.tons * tx.unit_price);
      await run('UPDATE transactions SET date=?,customer_id=?,plate=?,tons=?,unit_price=?,amount=?,note=? WHERE id=?',
        tx.date, tx.customer_id, tx.plate, tx.tons, tx.unit_price, tx.amount, tx.note, +txMatch[1]);
      await audit(me.id, 'tx.update', txMatch[1]); return send(res, 200, { ok: true, amount: tx.amount }); }

    // ----- daily prices / settings -----
    if (p === '/api/prices' && method === 'GET') {
      const rows = await q('SELECT * FROM daily_prices ORDER BY date DESC LIMIT 90');
      return send(res, 200, { prices: me.role === 'customer' ? rows.map(r => ({ date: r.date, sell_price: r.sell_price })) : rows }); }
    if (p === '/api/prices' && method === 'POST') { if (needAdmin()) return;
      const { date, cost_price, sell_price } = await jsonBody(req);
      await run('INSERT INTO daily_prices(date,cost_price,sell_price) VALUES(?,?,?) ON CONFLICT(date) DO UPDATE SET cost_price=excluded.cost_price,sell_price=excluded.sell_price',
        date || today(), cost_price === '' ? null : num(cost_price), sell_price === '' ? null : num(sell_price));
      return send(res, 200, { ok: true }); }
    if (p === '/api/settings' && method === 'POST') { if (needAdmin()) return;
      const b = await jsonBody(req);
      for (const k of ['opening_tons', 'low_stock']) if (b[k] !== undefined)
        await run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, String(num(b[k]) || 0));
      return send(res, 200, { ok: true, ...(await inventory()) }); }
    if (p === '/api/audit') { if (needAdmin()) return;
      return send(res, 200, { logs: await q('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100') }); }

    // ----- OCR hook: set OCR_API_URL to a service accepting {image:dataURL} returning
    // {date,plate,tons,unit_price,amount,customer_name}. Result is only a suggestion;
    // the frontend fills the form and the operator confirms before saving. -----
    if (p === '/api/ocr' && method === 'POST') { if (needAdmin()) return;
      const { image } = await jsonBody(req);
      if (!image || !String(image).startsWith('data:image/')) return err(res, 400, '请上传照片');
      if (!process.env.OCR_API_URL) return send(res, 501, { error: '未配置 OCR 服务（设置环境变量 OCR_API_URL），请手动填写，照片已附上' });
      const r = await fetch(process.env.OCR_API_URL, { method: 'POST', headers: { 'Content-Type': 'application/json',
        ...(process.env.OCR_API_KEY ? { Authorization: 'Bearer ' + process.env.OCR_API_KEY } : {}) }, body: JSON.stringify({ image }) });
      if (!r.ok) return err(res, 502, 'OCR 服务返回错误 ' + r.status);
      return send(res, 200, { fields: await r.json() }); }

    // ----- Excel export / import (3 sheets: 出入库记录 / 客户 / 油价) -----
    if (p === '/api/export.xlsx') { if (needAdmin()) return;
      const txs = await q(`SELECT t.*,c.name customer_name FROM transactions t LEFT JOIN customers c ON c.id=t.customer_id ORDER BY t.date,t.id`);
      const buf = writeXlsx([
        { name: '出入库记录', rows: [['类型', '日期', '客户', '车牌号', '吨数', '单价', '金额', '备注'],
          ...txs.map(t => [t.type === 'in' ? '入库' : '出库', t.date, t.customer_name || '', t.plate, t.tons, t.unit_price, t.amount, t.note])] },
        { name: '客户', rows: [['客户名', '电话', '车牌号', '备注'], ...(await q('SELECT * FROM customers ORDER BY id')).map(c => [c.name, c.phone, c.plate, c.note])] },
        { name: '油价', rows: [['日期', '进价', '发价'], ...(await q('SELECT * FROM daily_prices ORDER BY date')).map(r => [r.date, r.cost_price, r.sell_price])] }]);
      await audit(me.id, 'export', txs.length + ' rows');
      return send(res, 200, buf, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        { 'Content-Disposition': `attachment; filename="youku-${today()}.xlsx"` }); }
    if (p === '/api/import' && method === 'POST') { if (needAdmin()) return;
      const buf = await readBody(req, 20 * 1024 * 1024);
      let sheets;
      try { sheets = readXlsx(buf); } catch (e) { return err(res, 400, '无法解析该 Excel 文件'); }
      const report = { customers: 0, transactions: 0, prices: 0, skipped: [] };
      const custByName = async name => { let c = await one('SELECT id FROM customers WHERE name=?', name);
        if (!c) { c = { id: Number((await run('INSERT INTO customers(name) VALUES(?)', name)).lastInsertRowid) }; report.customers++; } return c.id; };
      try {
        await withTransaction(async () => {
        for (const sheet of sheets) {
          const [head, ...rows] = sheet.rows; if (!head) continue;
          const col = {}; head.forEach((h, i) => col[String(h).trim()] = i);
          for (const r of rows) {
            if (!r.some(v => v !== '' && v !== undefined)) continue;
            if ('客户名' in col && !('类型' in col)) { if (r[col['客户名']]) { const id = await custByName(String(r[col['客户名']]));
              await run('UPDATE customers SET phone=?,plate=?,note=? WHERE id=?', String(r[col['电话']] ?? ''), String(r[col['车牌号']] ?? ''), String(r[col['备注']] ?? ''), id); } }
            else if ('进价' in col || '发价' in col) { const date = normDate(r[col['日期']]);
              if (date) { await run('INSERT INTO daily_prices(date,cost_price,sell_price) VALUES(?,?,?) ON CONFLICT(date) DO UPDATE SET cost_price=excluded.cost_price,sell_price=excluded.sell_price',
                date, num(r[col['进价']]) || null, num(r[col['发价']]) || null); report.prices++; } }
            else if ('类型' in col) {
              const type = String(r[col['类型']]).includes('入') ? 'in' : 'out', date = normDate(r[col['日期']]);
              const tons = num(r[col['吨数']]), price = num(r[col['单价']]) || 0;
              const amount = num(r[col['金额']]) || round2(tons * price);
              const cname = String(r[col['客户']] ?? '').trim();
              if (!date || isNaN(tons) || (type === 'out' && !cname)) { report.skipped.push(`${sheet.name}: ${r.join(',')}`); continue; }
              await run(`INSERT INTO transactions(type,date,customer_id,plate,tons,unit_price,amount,note,created_by) VALUES(?,?,?,?,?,?,?,?,?)`,
                type, date, cname ? await custByName(cname) : null, String(r[col['车牌号']] ?? ''), tons, price, amount, String(r[col['备注']] ?? ''), me.id);
              report.transactions++;
            }
          }
        }
        });
      } catch (e) { return err(res, 400, '导入失败：' + e.message); }
      await audit(me.id, 'import', JSON.stringify(report));
      return send(res, 200, report); }

    return err(res, 404, 'not found');
  } catch (e) { console.error(e); return err(res, 500, e.message || 'server error'); }
}
function normDate(v) { // accept YYYY-MM-DD, YYYY/MM/DD, Excel serial
  if (typeof v === 'number' && v > 20000) return new Date(Date.UTC(1899, 11, 30) + v * 864e5).toISOString().slice(0, 10);
  const m = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(String(v || ''));
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null;
}

if (require.main === module) ready.then(() => http.createServer(handle).listen(PORT,
  () => console.log(`油库账通 listening on :${PORT}, db=${USE_PG ? 'postgres (DATABASE_URL)' : DATA_DIR}`)))
  .catch(e => { console.error('database init failed:', e.message); process.exit(1); });
module.exports = { handle, get db() { return db; }, get pool() { return pool; } };
