// End-to-end smoke test: boots server on a temp data dir and exercises the API.
const { spawn } = require('node:child_process'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { readXlsx, writeXlsx } = require('../src/xlsx');
const PORT = 3199, BASE = `http://127.0.0.1:${PORT}`;
let cookie = '', failures = 0;
const check = (name, cond, extra = '') => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' ' + extra : '')); if (!cond) failures++; };
async function call(method, p, body, raw) {
  const r = await fetch(BASE + p, { method, headers: { Cookie: cookie, ...(raw ? {} : { 'Content-Type': 'application/json' }) },
    body: raw ? body : body ? JSON.stringify(body) : undefined });
  const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, data: ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) };
}
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'youku-'));
  const srv = spawn(process.execPath, ['src/server.js'], { cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT, DATA_DIR: dir, DATABASE_URL: process.env.SMOKE_DATABASE_URL || '' }, stdio: 'pipe' });
  try {
    for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
    check('healthz + setup status', (await call('GET', '/api/setup-status')).data.needs_setup === true);
    check('setup admin (opening 100t)', (await call('POST', '/api/setup', { username: 'boss', password: 'secret1', opening_tons: 100 })).status === 200);
    const cust = (await call('POST', '/api/customers', { name: '张三车队', plate: '粤B12345' })).data;
    check('create customer', !!cust.id);
    await call('POST', '/api/prices', { date: new Date().toISOString().slice(0, 10), cost_price: 6500, sell_price: 6900 });
    const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
    let r = await call('POST', '/api/transactions', { type: 'in', date: today, tons: 50, unit_price: 6500 });
    check('inbound 50t, inventory 150', r.data.inventory_tons === 150, JSON.stringify(r.data));
    r = await call('POST', '/api/transactions', { type: 'out', date: today, customer_id: cust.id, plate: '粤B12345', tons: 10, unit_price: 6900 });
    check('outbound 10t auto amount 69000, inventory 140', r.data.amount === 69000 && r.data.inventory_tons === 140);
    r = await call('POST', '/api/transactions', { type: 'out', date: today, customer_id: cust.id, tons: 10, unit_price: 6900 });
    check('duplicate same-day same-tons warning 409', r.status === 409 && r.data.warnings.length > 0, JSON.stringify(r.data.warnings));
    r = await call('POST', '/api/transactions', { type: 'out', date: today, customer_id: cust.id, tons: 9999, unit_price: 6900 });
    check('insufficient inventory warning', r.status === 409 && r.data.warnings.some(w => w.includes('库存不足')));
    r = await call('POST', '/api/transactions', { type: 'out', date: '2020-01-01', customer_id: cust.id, tons: 1, unit_price: 20000 });
    check('old date + price deviation warnings', r.status === 409 && r.data.warnings.length >= 2, JSON.stringify(r.data.warnings));
    const dash = (await call('GET', '/api/dashboard')).data;
    check('dashboard inventory/month', dash.inventory_tons === 140 && dash.month.out_tons === 10);
    const sum = (await call('GET', '/api/summary?period=month')).data;
    check('summary by customer', sum.by_customer[0].out_amount === 69000);
    const rec = (await call('GET', '/api/reconcile?month=' + today.slice(0, 7))).data;
    check('reconcile closing 140', rec.closing_tons === 140, JSON.stringify(rec));
    // customer account isolation
    await call('POST', '/api/accounts', { username: 'zhangsan', password: 'secret2', role: 'customer', customer_id: cust.id });
    const adminCookie = cookie; cookie = '';
    await call('POST', '/api/login', { username: 'zhangsan', password: 'secret2' });
    const cdash = (await call('GET', '/api/dashboard')).data;
    check('customer sees only own, no cost/inventory', cdash.my_out_tons === 10 && cdash.inventory_tons === undefined && cdash.price === undefined);
    check('customer blocked from admin API', (await call('GET', '/api/accounts')).status === 403);
    check('customer ledger only own outbound', (await call('GET', '/api/transactions')).data.transactions.every(t => t.type === 'out'));
    cookie = adminCookie;
    // Excel export -> parse -> re-import into same DB counts rows
    const exp = await call('GET', '/api/export.xlsx');
    const sheets = readXlsx(exp.data);
    check('export xlsx 3 sheets', sheets.length === 3 && sheets[0].rows.length === 3, sheets.map(s => s.name + ':' + s.rows.length).join(' '));
    const imp = await call('POST', '/api/import', writeXlsx([
      { name: '出入库记录', rows: [['类型', '日期', '客户', '车牌号', '吨数', '单价', '金额', '备注'],
        ['出库', today, '李四', '粤C99999', 5, 6900, 34500, '导入测试'], ['出库', today, '', '', 5, 6900, 0, '缺客户应跳过']] },
      { name: '油价', rows: [['日期', '进价', '发价'], [today, 6400, 6800]] }]), true);
    check('import xlsx (1 tx, 1 price, 1 skipped)', imp.data.transactions === 1 && imp.data.prices === 1 && imp.data.skipped.length === 1, JSON.stringify(imp.data));
    check('inventory after import 135', (await call('GET', '/api/dashboard')).data.inventory_tons === 135);
    const imported = (await call('GET', '/api/transactions')).data.transactions.find(t => t.note === '导入测试');
    const bulk = await call('POST', '/api/transactions/bulk', { ids: [imported.id], date: today, fix_kg: false });
    check('bulk update date', bulk.status === 200 && bulk.data.updated === 1, JSON.stringify(bulk.data));
    check('ocr unconfigured -> 501 honest', (await call('POST', '/api/ocr', { image: 'data:image/jpeg;base64,AAAA' })).status === 501);
    check('frontend served', (await (await fetch(BASE + '/')).text()).includes('油库账通'));
    check('wrong password rejected', (cookie = '', (await call('POST', '/api/login', { username: 'boss', password: 'wrong' })).status === 401));
  } finally { srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
  console.log(failures ? `\n${failures} FAILURES` : '\nALL PASS');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
