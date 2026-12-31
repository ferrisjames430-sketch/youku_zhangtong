// 油库账通 cloud version — zero-dependency Node >=22 (node:sqlite, node:http, node:crypto).
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { writeXlsx, readXlsx } = require('./xlsx');

const PORT = +(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'youku.db'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN('admin','customer')), customer_id INTEGER REFERENCES customers(id), theme TEXT DEFAULT 'petrol', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS customers(id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT DEFAULT '', plate TEXT DEFAULT '', note TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS transactions(id INTEGER PRIMARY KEY, type TEXT NOT NULL CHECK(type IN('in','out')), date TEXT NOT NULL,
  customer_id INTEGER REFERENCES customers(id), plate TEXT DEFAULT '', tons REAL NOT NULL, unit_price REAL NOT NULL, amount REAL NOT NULL,
  photos TEXT DEFAULT '[]', note TEXT DEFAULT '', created_by INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS daily_prices(date TEXT PRIMARY KEY, cost_price REAL, sell_price REAL);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS audit_logs(id INTEGER PRIMARY KEY, account_id INTEGER, action TEXT, detail TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);`);
// accounts references customers before it exists on first run: sqlite tolerates forward refs in CREATE.

const q = (sql, ...p) => db.prepare(sql).all(...p);
const one = (sql, ...p) => db.prepare(sql).get(...p);
const run = (sql, ...p) => db.prepare(sql).run(...p);
const audit = (uid, action, detail) => run('INSERT INTO audit_logs(account_id,action,detail) VALUES(?,?,?)', uid || null, action, String(detail || ''));
const hashPass = pw => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); };
function verifyPass(pw, stored) { const [salt, h] = String(stored).split(':'); if (!salt || !h) return false;
  const calc = crypto.scryptSync(pw, salt, 64); return crypto.timingSafeEqual(calc, Buffer.from(h, 'hex')); }
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); // Asia/Shanghai date
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };
const round2 = n => Math.round(n * 100) / 100;

function inventory() { const r = one(`SELECT COALESCE(SUM(CASE type WHEN 'in' THEN tons ELSE -tons END),0) inv,
  COALESCE(SUM(CASE type WHEN 'in' THEN amount ELSE 0 END),0) in_amt, COALESCE(SUM(CASE type WHEN 'out' THEN amount ELSE 0 END),0) out_amt FROM transactions`);
  const opening = num((one("SELECT value FROM settings WHERE key='opening_tons'") || {}).value) || 0;
  return { inventory_tons: round2(opening + r.inv), opening_tons: opening, in_amount: round2(r.in_amt), out_amount: round2(r.out_amt) }; }

function warningsFor(tx) {
  const w = [];
  if (!(tx.tons > 0)) w.push('吨数必须大于 0');
  if (tx.type === 'out' && tx.tons > inventory().inventory_tons) w.push(`库存不足：当前库存 ${inventory().inventory_tons} 吨`);
  const days = (Date.parse(today()) - Date.parse(tx.date)) / 864e5;
  if (Math.abs(days) > 30) w.push('日期超出近 30 天，请确认');
  const recent = q(`SELECT unit_price FROM transactions WHERE type=? ORDER BY date DESC, id DESC LIMIT 20`, tx.type).map(r => r.unit_price).filter(p => p > 0);
  if (recent.length && tx.unit_price > 0) { const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
    if (tx.unit_price < avg * 0.5 || tx.unit_price > avg * 1.5) w.push(`价格偏离近期均价 ${round2(avg)} 超过 ±50%`); }
  if (tx.type === 'out' && tx.customer_id) {
    const hist = q(`SELECT tons FROM transactions WHERE type='out' AND customer_id=?`, tx.customer_id).map(r => r.tons);
    if (hist.length) { const avg = hist.reduce((a, b) => a + b, 0) / hist.length;
      if (tx.tons > avg * 3) w.push(`该客户单次用量超过历史均值 ${round2(avg)} 吨的 3 倍`); }
    if (one(`SELECT id FROM transactions WHERE type='out' AND customer_id=? AND date=? AND tons=?`, tx.customer_id, tx.date, tx.tons))
      w.push('同一客户当天已有相同吨数记录，可能重复');
  }
  return w;
}

function summary(from, to, customerId) {
  const cond = ['date>=?', 'date<=?'], p = [from, to];
  if (customerId) { cond.push('customer_id=?'); p.push(customerId); }
  const r = one(`SELECT COALESCE(SUM(CASE type WHEN 'in' THEN tons ELSE 0 END),0) in_tons,
    COALESCE(SUM(CASE type WHEN 'out' THEN tons ELSE 0 END),0) out_tons,
    COALESCE(SUM(CASE type WHEN 'in' THEN amount ELSE 0 END),0) in_amt,
    COALESCE(SUM(CASE type WHEN 'out' THEN amount ELSE 0 END),0) out_amt, COUNT(*) cnt
    FROM transactions WHERE ${cond.join(' AND ')}`, ...p);
  return { from, to, in_tons: round2(r.in_tons), out_tons: round2(r.out_tons), in_amount: round2(r.in_amt),
    out_amount: round2(r.out_amt), balance: round2(r.out_amt - r.in_amt), count: r.cnt, ...inventory() };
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
function auth(req) {
  const m = /(?:^|;\s*)session=([a-f0-9]{64})/.exec(req.headers.cookie || ''); if (!m) return null;
  const th = crypto.createHash('sha256').update(m[1]).digest('hex');
  const s = one('SELECT * FROM sessions WHERE token_hash=? AND expires_at>?', th, Date.now()); if (!s) return null;
  return one('SELECT id,username,role,customer_id,theme FROM accounts WHERE id=?', s.account_id) || null;
}
function newSession(res, accountId) {
  const token = crypto.randomBytes(32).toString('hex');
  run('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)',
    crypto.createHash('sha256').update(token).digest('hex'), accountId, Date.now() + 30 * 864e5);
  return { 'Set-Cookie': `session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 86400}` };
}

const PUBLIC = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

async function handle(req, res) {
  const url = new URL(req.url, 'http://x'), p = url.pathname, method = req.method;
  try {
    if (p === '/healthz') return send(res, 200, { ok: true });
    if (!p.startsWith('/api/')) { // static frontend (SPA fallback)
      const file = path.join(PUBLIC, p === '/' ? 'index.html' : p.replace(/\.\.+/g, ''));
      if (fs.existsSync(file) && fs.statSync(file).isFile()) return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
      return send(res, 200, fs.readFileSync(path.join(PUBLIC, 'index.html')), MIME['.html']);
    }
    const me = auth(req);
    const needAdmin = () => { if (!me) { err(res, 401, '请先登录'); return true; } if (me.role !== 'admin') { err(res, 403, '需要管理员权限'); return true; } return false; };

    if (p === '/api/setup-status') return send(res, 200, { needs_setup: !one('SELECT id FROM accounts LIMIT 1'), user: me });
    if (p === '/api/setup' && method === 'POST') {
      if (one('SELECT id FROM accounts LIMIT 1')) return err(res, 409, '已初始化');
      const { username, password, opening_tons } = await jsonBody(req);
      if (!username || !password || password.length < 6) return err(res, 400, '用户名必填，密码至少 6 位');
      const id = run('INSERT INTO accounts(username,pass_hash,role) VALUES(?,?,?)', username, hashPass(password), 'admin').lastInsertRowid;
      if (opening_tons !== undefined) run("INSERT OR REPLACE INTO settings(key,value) VALUES('opening_tons',?)", String(num(opening_tons) || 0));
      audit(id, 'setup', username);
      return send(res, 200, { ok: true }, 'application/json; charset=utf-8', newSession(res, Number(id)));
    }
    if (p === '/api/login' && method === 'POST') {
      const { username, password } = await jsonBody(req);
      const acc = one('SELECT * FROM accounts WHERE username=?', username || '');
      if (!acc || !verifyPass(password || '', acc.pass_hash)) return err(res, 401, '用户名或密码错误');
      return send(res, 200, { user: { id: acc.id, username: acc.username, role: acc.role, customer_id: acc.customer_id, theme: acc.theme } },
        'application/json; charset=utf-8', newSession(res, acc.id));
    }
    if (p === '/api/logout' && method === 'POST') {
      const m = /(?:^|;\s*)session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
      if (m) run('DELETE FROM sessions WHERE token_hash=?', crypto.createHash('sha256').update(m[1]).digest('hex'));
      return send(res, 200, { ok: true }, 'application/json; charset=utf-8', { 'Set-Cookie': 'session=; HttpOnly; Path=/; Max-Age=0' });
    }
    if (!me) return err(res, 401, '请先登录');
    if (p === '/api/me') return send(res, 200, { user: me, today: today() });
    if (p === '/api/theme' && method === 'POST') { const { theme } = await jsonBody(req);
      run('UPDATE accounts SET theme=? WHERE id=?', String(theme || 'petrol').slice(0, 20), me.id); return send(res, 200, { ok: true }); }

    // ----- dashboard / summaries -----
    if (p === '/api/dashboard') {
      const t = today(), price = one('SELECT * FROM daily_prices WHERE date=?', t) || {};
      if (me.role === 'customer') {
        const mine = summary('0000-01-01', '9999-12-31', me.customer_id);
        return send(res, 200, { role: 'customer', today: t, sell_price: price.sell_price ?? null,
          my_out_tons: mine.out_tons, my_out_amount: mine.out_amount, my_count: mine.count,
          recent: q(`SELECT t.*,c.name customer_name FROM transactions t LEFT JOIN customers c ON c.id=t.customer_id
            WHERE t.type='out' AND t.customer_id=? ORDER BY t.date DESC,t.id DESC LIMIT 20`, me.customer_id) });
      }
      const [mf, mt] = periodRange('month', t);
      return send(res, 200, { role: 'admin', today: t, price, ...inventory(),
        day: summary(t, t), week: summary(...periodRange('week', t)), month: summary(mf, mt), year: summary(...periodRange('year', t)),
        low_stock_threshold: num((one("SELECT value FROM settings WHERE key='low_stock'") || {}).value) || 0,
        recent: q(`SELECT t.*,c.name customer_name FROM transactions t LEFT JOIN customers c ON c.id=t.customer_id ORDER BY t.date DESC,t.id DESC LIMIT 20`) });
    }
    if (p === '/api/summary') {
      const kind = url.searchParams.get('period') || 'month';
      const [from, to] = url.searchParams.get('from') ? [url.searchParams.get('from'), url.searchParams.get('to') || today()] : periodRange(kind, url.searchParams.get('ref'));
      const cid = me.role === 'customer' ? me.customer_id : (url.searchParams.get('customer_id') || null);
      const byCustomer = me.role === 'admin' ? q(`SELECT c.id,c.name,COALESCE(SUM(t.tons),0) out_tons,COALESCE(SUM(t.amount),0) out_amount,COUNT(t.id) cnt
        FROM customers c LEFT JOIN transactions t ON t.customer_id=c.id AND t.type='out' AND t.date>=? AND t.date<=? GROUP BY c.id ORDER BY out_amount DESC`, from, to) : [];
      const daily = q(`SELECT date,SUM(CASE type WHEN 'in' THEN tons ELSE 0 END) in_tons,SUM(CASE type WHEN 'out' THEN tons ELSE 0 END) out_tons,
        SUM(CASE type WHEN 'in' THEN amount ELSE 0 END) in_amt,SUM(CASE type WHEN 'out' THEN amount ELSE 0 END) out_amt
        FROM transactions WHERE date>=? AND date<=? ${cid ? 'AND customer_id=?' : ''} GROUP BY date ORDER BY date`, ...(cid ? [from, to, cid] : [from, to]));
      return send(res, 200, { ...summary(from, to, cid), by_customer: byCustomer, daily });
    }
    if (p === '/api/reconcile') { // month-end reconciliation
      if (needAdmin()) return;
      const ref = url.searchParams.get('month') || today().slice(0, 7);
      const [from, to] = periodRange('month', ref + '-01');
      const before = one(`SELECT COALESCE(SUM(CASE type WHEN 'in' THEN tons ELSE -tons END),0) v FROM transactions WHERE date<?`, from).v;
      const s = summary(from, to);
      return send(res, 200, { month: ref, opening_tons: round2(s.opening_tons + before), ...s,
        closing_tons: round2(s.opening_tons + before + s.in_tons - s.out_tons) });
    }

    // ----- customers & accounts -----
    if (p === '/api/customers' && method === 'GET') {
      if (me.role === 'customer') return send(res, 200, { customers: q('SELECT * FROM customers WHERE id=?', me.customer_id) });
      return send(res, 200, { customers: q(`SELECT c.*,COALESCE(SUM(t.tons),0) out_tons,COALESCE(SUM(t.amount),0) out_amount
        FROM customers c LEFT JOIN transactions t ON t.customer_id=c.id AND t.type='out' GROUP BY c.id ORDER BY c.name`) });
    }
    if (p === '/api/customers' && method === 'POST') { if (needAdmin()) return;
      const { name, phone, plate, note } = await jsonBody(req); if (!name) return err(res, 400, '客户名必填');
      const id = run('INSERT INTO customers(name,phone,plate,note) VALUES(?,?,?,?)', name, phone || '', plate || '', note || '').lastInsertRowid;
      audit(me.id, 'customer.create', name); return send(res, 200, { id: Number(id) }); }
    const custMatch = /^\/api\/customers\/(\d+)$/.exec(p);
    if (custMatch && (method === 'PUT' || method === 'DELETE')) { if (needAdmin()) return;
      if (method === 'DELETE') { run('DELETE FROM customers WHERE id=?', +custMatch[1]); }
      else { const { name, phone, plate, note } = await jsonBody(req);
        run('UPDATE customers SET name=?,phone=?,plate=?,note=? WHERE id=?', name, phone || '', plate || '', note || '', +custMatch[1]); }
      return send(res, 200, { ok: true }); }
    if (p === '/api/accounts' && method === 'GET') { if (needAdmin()) return;
      return send(res, 200, { accounts: q(`SELECT a.id,a.username,a.role,a.customer_id,c.name customer_name FROM accounts a LEFT JOIN customers c ON c.id=a.customer_id`) }); }
    if (p === '/api/accounts' && method === 'POST') { if (needAdmin()) return;
      const { username, password, role, customer_id } = await jsonBody(req);
      if (!username || !password || password.length < 6) return err(res, 400, '用户名必填，密码至少 6 位');
      if (role === 'customer' && !customer_id) return err(res, 400, '客户账号需绑定客户');
      try { const id = run('INSERT INTO accounts(username,pass_hash,role,customer_id) VALUES(?,?,?,?)',
        username, hashPass(password), role === 'admin' ? 'admin' : 'customer', customer_id || null).lastInsertRowid;
        audit(me.id, 'account.create', username); return send(res, 200, { id: Number(id) }); }
      catch (e) { return err(res, 409, '用户名已存在'); } }
    const accMatch = /^\/api\/accounts\/(\d+)$/.exec(p);
    if (accMatch && method === 'DELETE') { if (needAdmin()) return;
      if (+accMatch[1] === me.id) return err(res, 400, '不能删除自己');
      run('DELETE FROM accounts WHERE id=?', +accMatch[1]); return send(res, 200, { ok: true }); }

    // ----- transactions -----
    if (p === '/api/transactions' && method === 'GET') {
      const cond = [], params = [];
      if (me.role === 'customer') { cond.push("t.type='out'", 't.customer_id=?'); params.push(me.customer_id); }
      for (const [key, sql] of [['type', 't.type=?'], ['customer_id', 't.customer_id=?'], ['from', 't.date>=?'], ['to', 't.date<=?']]) {
        const v = url.searchParams.get(key); if (v && !(me.role === 'customer' && key === 'customer_id')) { cond.push(sql); params.push(v); } }
      const kw = url.searchParams.get('q');
      if (kw) { cond.push('(c.name LIKE ? OR t.plate LIKE ? OR t.note LIKE ?)'); params.push(`%${kw}%`, `%${kw}%`, `%${kw}%`); }
      const rows = q(`SELECT t.*,c.name customer_name FROM transactions t LEFT JOIN customers c ON c.id=t.customer_id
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
      const w = warningsFor(tx);
      if (w.length && !b.confirm) return send(res, 409, { warnings: w });
      const id = run(`INSERT INTO transactions(type,date,customer_id,plate,tons,unit_price,amount,photos,note,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        tx.type, tx.date, tx.customer_id, tx.plate, tx.tons, tx.unit_price, tx.amount, JSON.stringify(tx.photos), tx.note, me.id).lastInsertRowid;
      audit(me.id, 'tx.create', `${tx.type} ${tx.date} ${tx.tons}t ¥${tx.amount}`);
      return send(res, 200, { id: Number(id), amount: tx.amount, ...inventory() }); }
    if (p === '/api/transactions/bulk' && method === 'POST') { if (needAdmin()) return;
      const b = await jsonBody(req);
      const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter(Number.isInteger) : [];
      if (!ids.length) return err(res, 400, '未选择记录');
      if (b.date && !/^\d{4}-\d{2}-\d{2}$/.test(b.date)) return err(res, 400, '日期格式错误');
      for (const id of ids) {
        const old = one('SELECT * FROM transactions WHERE id=?', id); if (!old) continue;
        const tons = b.fix_kg ? old.tons / 1000 : old.tons;
        const unitPrice = b.fix_kg ? old.unit_price * 1000 : old.unit_price;
        run('UPDATE transactions SET date=?,tons=?,unit_price=? WHERE id=?', b.date || old.date, tons, unitPrice, id);
      }
      audit(me.id, 'tx.bulk', `${ids.length} date=${b.date || ''} fix_kg=${!!b.fix_kg}`);
      return send(res, 200, { ok: true, updated: ids.length }); }
    const txMatch = /^\/api\/transactions\/(\d+)$/.exec(p);
    if (txMatch && method === 'DELETE') { if (needAdmin()) return;
      run('DELETE FROM transactions WHERE id=?', +txMatch[1]); audit(me.id, 'tx.delete', txMatch[1]); return send(res, 200, { ok: true }); }
    if (txMatch && method === 'PUT') { if (needAdmin()) return;
      const b = await jsonBody(req), old = one('SELECT * FROM transactions WHERE id=?', +txMatch[1]);
      if (!old) return err(res, 404, '记录不存在');
      const tx = { ...old, date: b.date || old.date, customer_id: b.customer_id ?? old.customer_id, plate: b.plate ?? old.plate,
        tons: num(b.tons ?? old.tons), unit_price: num(b.unit_price ?? old.unit_price), note: b.note ?? old.note };
      tx.amount = b.amount !== undefined && b.amount !== '' ? round2(num(b.amount)) : round2(tx.tons * tx.unit_price);
      run('UPDATE transactions SET date=?,customer_id=?,plate=?,tons=?,unit_price=?,amount=?,note=? WHERE id=?',
        tx.date, tx.customer_id, tx.plate, tx.tons, tx.unit_price, tx.amount, tx.note, +txMatch[1]);
      audit(me.id, 'tx.update', txMatch[1]); return send(res, 200, { ok: true, amount: tx.amount }); }

    // ----- daily prices / settings -----
    if (p === '/api/prices' && method === 'GET') {
      const rows = q('SELECT * FROM daily_prices ORDER BY date DESC LIMIT 90');
      return send(res, 200, { prices: me.role === 'customer' ? rows.map(r => ({ date: r.date, sell_price: r.sell_price })) : rows }); }
    if (p === '/api/prices' && method === 'POST') { if (needAdmin()) return;
      const { date, cost_price, sell_price } = await jsonBody(req);
      run('INSERT INTO daily_prices(date,cost_price,sell_price) VALUES(?,?,?) ON CONFLICT(date) DO UPDATE SET cost_price=excluded.cost_price,sell_price=excluded.sell_price',
        date || today(), cost_price === '' ? null : num(cost_price), sell_price === '' ? null : num(sell_price));
      return send(res, 200, { ok: true }); }
    if (p === '/api/settings' && method === 'POST') { if (needAdmin()) return;
      const b = await jsonBody(req);
      for (const k of ['opening_tons', 'low_stock']) if (b[k] !== undefined)
        run('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', k, String(num(b[k]) || 0));
      return send(res, 200, { ok: true, ...inventory() }); }
    if (p === '/api/audit') { if (needAdmin()) return;
      return send(res, 200, { logs: q('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100') }); }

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
      const txs = q(`SELECT t.*,c.name customer_name FROM transactions t LEFT JOIN customers c ON c.id=t.customer_id ORDER BY t.date,t.id`);
      const buf = writeXlsx([
        { name: '出入库记录', rows: [['类型', '日期', '客户', '车牌号', '吨数', '单价', '金额', '备注'],
          ...txs.map(t => [t.type === 'in' ? '入库' : '出库', t.date, t.customer_name || '', t.plate, t.tons, t.unit_price, t.amount, t.note])] },
        { name: '客户', rows: [['客户名', '电话', '车牌号', '备注'], ...q('SELECT * FROM customers ORDER BY id').map(c => [c.name, c.phone, c.plate, c.note])] },
        { name: '油价', rows: [['日期', '进价', '发价'], ...q('SELECT * FROM daily_prices ORDER BY date').map(r => [r.date, r.cost_price, r.sell_price])] }]);
      audit(me.id, 'export', txs.length + ' rows');
      return send(res, 200, buf, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        { 'Content-Disposition': `attachment; filename="youku-${today()}.xlsx"` }); }
    if (p === '/api/import' && method === 'POST') { if (needAdmin()) return;
      const buf = await readBody(req, 20 * 1024 * 1024);
      let sheets;
      try { sheets = readXlsx(buf); } catch (e) { return err(res, 400, '无法解析该 Excel 文件'); }
      const report = { customers: 0, transactions: 0, prices: 0, skipped: [] };
      const custByName = name => { let c = one('SELECT id FROM customers WHERE name=?', name);
        if (!c) { c = { id: Number(run('INSERT INTO customers(name) VALUES(?)', name).lastInsertRowid) }; report.customers++; } return c.id; };
      db.exec('BEGIN');
      try {
        for (const sheet of sheets) {
          const [head, ...rows] = sheet.rows; if (!head) continue;
          const col = {}; head.forEach((h, i) => col[String(h).trim()] = i);
          for (const r of rows) {
            if (!r.some(v => v !== '' && v !== undefined)) continue;
            if ('客户名' in col && !('类型' in col)) { if (r[col['客户名']]) { const id = custByName(String(r[col['客户名']]));
              run('UPDATE customers SET phone=?,plate=?,note=? WHERE id=?', String(r[col['电话']] ?? ''), String(r[col['车牌号']] ?? ''), String(r[col['备注']] ?? ''), id); } }
            else if ('进价' in col || '发价' in col) { const date = normDate(r[col['日期']]);
              if (date) { run('INSERT INTO daily_prices(date,cost_price,sell_price) VALUES(?,?,?) ON CONFLICT(date) DO UPDATE SET cost_price=excluded.cost_price,sell_price=excluded.sell_price',
                date, num(r[col['进价']]) || null, num(r[col['发价']]) || null); report.prices++; } }
            else if ('类型' in col) {
              const type = String(r[col['类型']]).includes('入') ? 'in' : 'out', date = normDate(r[col['日期']]);
              const tons = num(r[col['吨数']]), price = num(r[col['单价']]) || 0;
              const amount = num(r[col['金额']]) || round2(tons * price);
              const cname = String(r[col['客户']] ?? '').trim();
              if (!date || isNaN(tons) || (type === 'out' && !cname)) { report.skipped.push(`${sheet.name}: ${r.join(',')}`); continue; }
              run(`INSERT INTO transactions(type,date,customer_id,plate,tons,unit_price,amount,note,created_by) VALUES(?,?,?,?,?,?,?,?,?)`,
                type, date, cname ? custByName(cname) : null, String(r[col['车牌号']] ?? ''), tons, price, amount, String(r[col['备注']] ?? ''), me.id);
              report.transactions++;
            }
          }
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); return err(res, 400, '导入失败：' + e.message); }
      audit(me.id, 'import', JSON.stringify(report));
      return send(res, 200, report); }

    return err(res, 404, 'not found');
  } catch (e) { console.error(e); return err(res, 500, e.message || 'server error'); }
}
function normDate(v) { // accept YYYY-MM-DD, YYYY/MM/DD, Excel serial
  if (typeof v === 'number' && v > 20000) return new Date(Date.UTC(1899, 11, 30) + v * 864e5).toISOString().slice(0, 10);
  const m = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(String(v || ''));
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null;
}

if (require.main === module) http.createServer(handle).listen(PORT, () => console.log(`油库账通 listening on :${PORT}, data=${DATA_DIR}`));
module.exports = { handle, db };
