const $ = s => document.querySelector(s);
const app = $('#app');
let me = null, tab = 'home', customers = [], dash = null, photos = [];
const THEMES = [['petrol', '石油绿', '#177245'], ['blue', '经典蓝', '#1d6fd1'], ['dark', '深色', '#2b343c'],
  ['mint', '清新绿', '#0aa06e'], ['orange', '暖橙', '#e8760a'], ['pink', '草莓粉', '#e7548c']];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => '¥' + Number(n || 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
let unit = localStorage.getItem('unit') || 'kg';
const unitLabel = () => unit === 'kg' ? '公斤' : '吨';
const qtyNum = n => unit === 'kg' ? Number(n || 0) * 1000 : Number(n || 0);
const qtyFmt = n => qtyNum(n).toLocaleString('zh-CN', { maximumFractionDigits: 3 });
const tons = n => qtyFmt(n) + ' ' + unitLabel();
const priceFmt = n => n == null ? '—' : (unit === 'kg' ? Number(n) / 1000 : Number(n)).toLocaleString('zh-CN', { maximumFractionDigits: 4 });
function setUnit(u) { unit = u; localStorage.setItem('unit', u); render(); }
const unitPicker = () => `<div class="chips"><button class="${unit === 'kg' ? 'active' : ''}" onclick="setUnit('kg')">公斤</button><button class="${unit === 'ton' ? 'active' : ''}" onclick="setUnit('ton')">吨</button></div>`;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 2600); }
async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const data = await r.json().catch(() => ({}));
  if (!r.ok && !data.warnings) throw new Error(data.error || ('请求失败 ' + r.status));
  return { status: r.status, data };
}
const post = (p, body) => api(p, { method: 'POST', body: JSON.stringify(body) }).then(r => r.data);
function setTheme(name, save = true) {
  document.body.dataset.theme = name; localStorage.setItem('theme', name);
  if (save && me) post('/api/theme', { theme: name }).catch(() => {});
}
setTheme(localStorage.getItem('theme') || 'petrol', false);
const themePicker = () => `<div class="grid">${THEMES.map(([k, label, color]) =>
  `<button class="theme-dot" style="background:${color}" onclick="setTheme('${k}');toast('已换成${label}')">${label}</button>`).join('')}</div>`;

async function boot() {
  const { data } = await api('/api/setup-status');
  me = data.user;
  if (data.needs_setup) return renderSetup();
  if (!me) return renderLogin();
  if (me.theme) setTheme(me.theme, false);
  $('#who').textContent = me.username + (me.role === 'admin' ? '（管理员）' : '（客户）');
  $('#tabs').hidden = false;
  document.querySelectorAll('.admin-only').forEach(el => el.style.display = me.role === 'admin' ? '' : 'none');
  customers = (await api('/api/customers')).data.customers;
  render();
}
function renderSetup() {
  $('#tabs').hidden = true;
  app.innerHTML = `<div class="card"><h2>首次使用：创建管理员（老板）账号</h2>
    <label>用户名</label><input id="u" autocomplete="username">
    <label>密码（至少 6 位）</label><input id="pw" type="password" autocomplete="new-password">
    <label>期初库存（吨，可填 0）</label><input id="opening" type="number" step="any" value="0">
    <button class="bigbtn primary" onclick="doSetup()">创建并进入</button>
    <h3>换主题</h3>${themePicker()}</div>`;
}
async function doSetup() {
  try { await post('/api/setup', { username: $('#u').value.trim(), password: $('#pw').value, opening_tons: $('#opening').value }); boot(); }
  catch (e) { toast(e.message); }
}
function renderLogin() {
  $('#tabs').hidden = true;
  app.innerHTML = `<div class="card"><h2>登录</h2>
    <label>用户名</label><input id="u" autocomplete="username">
    <label>密码</label><input id="pw" type="password" autocomplete="current-password">
    <button class="bigbtn primary" onclick="doLogin()">登 录</button>
    <h3>换主题</h3>${themePicker()}</div>`;
}
async function doLogin() {
  try { await post('/api/login', { username: $('#u').value.trim(), password: $('#pw').value }); boot(); }
  catch (e) { toast(e.message); }
}
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => { tab = b.dataset.tab; render(); });
function render() {
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  ({ home: renderHome, record: () => renderRecord('out'), ledger: renderLedger, stats: renderStats, more: renderMore })[tab]();
}
const statCard = (k, v) => `<div class="card stat"><div class="k">${k}</div><div class="v">${v}</div></div>`;

async function renderHome() {
  dash = (await api('/api/dashboard')).data;
  if (dash.role === 'customer') {
    app.innerHTML = `<div class="card"><div class="muted">今日发价</div><div class="big">${priceFmt(dash.sell_price)} 元/${unitLabel()}</div></div>
      <div class="grid">${statCard('累计出库', tons(dash.my_out_tons))}${statCard('累计金额', money(dash.my_out_amount))}</div>
      <div class="card"><h3>我的最近记录</h3>${txTable(dash.recent)}</div>`;
    return;
  }
  const low = dash.low_stock_threshold > 0 && dash.inventory_tons < dash.low_stock_threshold;
  app.innerHTML = `
    <div class="card"><div class="muted">当前库存 ${low ? '⚠️ 低库存' : ''}</div><div class="big">${tons(dash.inventory_tons)}</div>
      <div class="muted">今日进价 ${priceFmt(dash.price.cost_price)} 元/${unitLabel()} · 发价 ${priceFmt(dash.price.sell_price)} 元/${unitLabel()}</div></div>
    <div class="grid"><button class="bigbtn out" onclick="renderRecord('out')">➖ 记出库</button>
      <button class="bigbtn in" onclick="renderRecord('in')">➕ 记入库</button></div><br>
    <div class="grid">${statCard('今日出库', tons(dash.day.out_tons) + '<br>' + money(dash.day.out_amount))}
      ${statCard('今日入库', tons(dash.day.in_tons) + '<br>' + money(dash.day.in_amount))}
      ${statCard('本月结余', money(dash.month.balance))}${statCard('本年结余', money(dash.year.balance))}</div>
    <div class="card"><h3>最近记录</h3>${txTable(dash.recent)}</div>`;
}
function txTable(rows) {
  if (!rows.length) return '<p class="muted">暂无记录</p>';
  return `<table><tr><th>日期</th><th>类型/客户</th><th>${unitLabel()}</th><th>金额</th></tr>${rows.map(t =>
    `<tr><td>${t.date.slice(5)}</td><td>${t.type === 'in' ? '入库' : esc(t.customer_name || '出库')}${t.plate ? '<br><span class="muted">' + esc(t.plate) + '</span>' : ''}</td>
     <td class="${t.type === 'in' ? 'pos' : 'neg'}">${t.type === 'in' ? '+' : '−'}${qtyFmt(t.tons)}</td><td>${money(t.amount)}</td></tr>`).join('')}</table>`;
}

async function renderRecord(type) {
  tab = 'record';
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === 'record'));
  if (!dash) dash = (await api('/api/dashboard')).data;
  photos = [];
  const priceRaw = type === 'in' ? dash.price.cost_price : dash.price.sell_price; const price = priceRaw == null ? null : (unit === 'kg' ? priceRaw / 1000 : priceRaw);
  app.innerHTML = `<div class="chips">
      <button class="${type === 'out' ? 'active' : ''}" onclick="renderRecord('out')">记出库</button>
      <button class="${type === 'in' ? 'active' : ''}" onclick="renderRecord('in')">记入库</button></div>
    <div class="card"><h2>${type === 'out' ? '出库' : '入库'}</h2>${unitPicker()}
    <label>日期</label><input id="f-date" type="date" value="${dash.today}">
    ${type === 'out' ? `<label>客户</label><div class="row"><select id="f-customer">
      ${customers.map(c => `<option value="${c.id}" data-plate="${esc(c.plate)}">${esc(c.name)}</option>`).join('')}</select>
      <button style="flex:0 0 110px" onclick="addCustomer()">＋新客户</button></div>
      <label>车牌号</label><input id="f-plate" placeholder="如 粤B12345">` : ''}
    <label>数量（${unitLabel()}）</label><input id="f-tons" type="number" step="any" inputmode="decimal" oninput="calcAmount()">
    <label>${type === 'in' ? '进价' : '发价'}（元/${unitLabel()}）</label><input id="f-price" type="number" step="any" inputmode="decimal" value="${price ?? ''}" oninput="calcAmount()">
    <label>金额（自动算，可改）</label><input id="f-amount" type="number" step="any" inputmode="decimal">
    <label>照片（油表 / 客户 / 单据）</label>
    <input id="f-photo" type="file" accept="image/*" capture="environment" multiple onchange="onPhotos(this)">
    <div id="photo-preview"></div>
    <button onclick="ocrFill()" style="width:100%">📷 识别照片填表（核对后再保存）</button>
    <label style="display:block;margin-top:14px">备注</label><input id="f-note">
    <div id="warn-box"></div>
    <button class="bigbtn primary" onclick="saveTx('${type}',false)">保 存</button></div>`;
  const sel = $('#f-customer');
  if (sel) { const sync = () => { $('#f-plate').value = sel.selectedOptions[0]?.dataset.plate || ''; }; sel.onchange = sync; sync(); }
}
function calcAmount() { const t = parseFloat($('#f-tons').value), p = parseFloat($('#f-price').value);
  if (t > 0 && p > 0) $('#f-amount').value = Math.round(t * p * 100) / 100; }
function addCustomer() {
  return new Promise(resolve => {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:99;display:flex;align-items:center;justify-content:center;padding:20px';
    box.innerHTML = '<div style="background:#fff;border-radius:16px;padding:20px;width:100%;max-width:340px"><div style="font-size:18px;font-weight:700;margin-bottom:12px">新客户名称</div><input id="nc-name" style="width:100%;font-size:18px;padding:12px;box-sizing:border-box"><div style="display:flex;gap:10px;margin-top:16px"><button id="nc-cancel" style="flex:1;padding:12px">取消</button><button id="nc-ok" class="primary" style="flex:1;padding:12px">添加</button></div></div>';
    document.body.appendChild(box);
    const input = box.querySelector('#nc-name'); input.focus();
    box.querySelector('#nc-cancel').onclick = () => { box.remove(); resolve(); };
    box.querySelector('#nc-ok').onclick = async () => {
      const name = input.value.trim(); if (!name) return;
      const { id } = await post('/api/customers', { name });
      customers = (await api('/api/customers')).data.customers;
      box.remove(); toast('客户已添加');
      if ($('#f-customer')) renderRecord('out').then(() => { $('#f-customer').value = id; });
      resolve();
    };
  });
}
function onPhotos(input) {
  photos = [];
  [...input.files].slice(0, 4).forEach(f => { const img = new Image(), url = URL.createObjectURL(f);
    img.onload = () => { const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
      const c = document.createElement('canvas'); c.width = img.width * scale; c.height = img.height * scale;
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      photos.push(c.toDataURL('image/jpeg', 0.82));
      $('#photo-preview').innerHTML = photos.map(p => `<img class="thumb" src="${p}">`).join(''); };
    img.src = url; });
}
async function ocrFill() {
  if (!photos.length) return toast('先拍一张单据/油表照片');
  try { const { fields } = await post('/api/ocr', { image: photos[0] });
    if (fields.date) $('#f-date').value = fields.date;
    if (fields.plate && $('#f-plate')) $('#f-plate').value = fields.plate;
    if (fields.tons) $('#f-tons').value = fields.tons;
    if (fields.unit_price) $('#f-price').value = fields.unit_price;
    if (fields.amount) $('#f-amount').value = fields.amount; else calcAmount();
    toast('已识别填入，请核对后再保存');
  } catch (e) { toast(e.message); }
}
async function saveTx(type, confirm) {
  const q = parseFloat($('#f-tons').value), pr = parseFloat($('#f-price').value);
  const body = { type, date: $('#f-date').value, tons: unit === 'kg' ? q / 1000 : q, unit_price: unit === 'kg' ? pr * 1000 : pr,
    amount: $('#f-amount').value, note: $('#f-note').value, photos, confirm,
    customer_id: $('#f-customer')?.value || null, plate: $('#f-plate')?.value || '' };
  const { status, data } = await api('/api/transactions', { method: 'POST', body: JSON.stringify(body) });
  if (status === 409 && data.warnings) {
    $('#warn-box').innerHTML = `<div class="warn"><b>⚠️ 请确认：</b><br>${data.warnings.map(esc).join('<br>')}<br><br>
      <div class="row"><button class="primary" onclick="saveTx('${type}',true)">确认无误，继续保存</button>
      <button onclick="document.getElementById('warn-box').innerHTML=''">返回修改</button></div></div>`;
    return;
  }
  toast('保存成功，库存 ' + tons(data.inventory_tons)); dash = null; tab = 'home'; render();
}

async function renderLedger() {
  const rows = (await api('/api/transactions')).data.transactions;
  const tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  app.innerHTML = `<div class="card"><h2>账本</h2>${unitPicker()}
    ${me.role === 'admin' ? `<div class="warn"><b>批量修改</b>：勾选记录后可改日期；如果数量当时是按公斤填的（如 195），点“按公斤修正”会自动换算，金额不变。<br>
    <div class="row" style="margin-top:10px"><input type="date" id="bulk-date" value="${tomorrow}">
    <button class="primary" style="flex:0 0 130px" onclick="bulkTx(false)">改到这个日期</button></div>
    <button style="width:100%;margin-top:10px" onclick="bulkTx(true)">改日期 + 按公斤修正数量</button></div>` : ''}
    <input id="kw" placeholder="搜索客户 / 车牌 / 备注" oninput="filterLedger()">
    <div id="ledger-list">${ledgerRows(rows)}</div></div>`;
  window._ledger = rows;
}
function ledgerRows(rows) {
  if (!rows.length) return '<p class="muted">暂无记录</p>';
  return rows.map(t => `<div style="border-bottom:1px solid var(--line);padding:12px 0">
    ${me.role === 'admin' ? `<input type="checkbox" class="tx-check" value="${t.id}" style="width:22px;height:22px;vertical-align:middle"> ` : ''}<b>${t.date}</b> ${t.type === 'in' ? '<span class="pos">入库</span>' : '<span class="neg">出库</span> ' + esc(t.customer_name || '')}
    ${t.plate ? '· ' + esc(t.plate) : ''}<br>${tons(t.tons)} × ${priceFmt(t.unit_price)} 元/${unitLabel()} = <b>${money(t.amount)}</b>
    ${t.note ? '<br><span class="muted">' + esc(t.note) + '</span>' : ''}
    ${me.role === 'admin' ? `<button class="danger" style="float:right;padding:6px 12px" onclick="delTx(${t.id})">删除</button>` : ''}
    ${t.photos && t.photos !== '[]' ? '<br>' + JSON.parse(t.photos).map(p => `<img class="thumb" src="${p}">`).join('') : ''}</div>`).join('');
}
function filterLedger() { const kw = $('#kw').value.trim();
  $('#ledger-list').innerHTML = ledgerRows(window._ledger.filter(t => !kw || (t.customer_name || '').includes(kw) || (t.plate || '').includes(kw) || (t.note || '').includes(kw))); }
async function bulkTx(fixKg) {
  const ids = [...document.querySelectorAll('.tx-check:checked')].map(c => +c.value);
  if (!ids.length) return toast('先勾选要改的记录');
  if (!confirm('把选中的 ' + ids.length + ' 条记录改到 ' + $('#bulk-date').value + (fixKg ? '，并按公斤修正数量' : '') + '？')) return;
  await post('/api/transactions/bulk', { ids, date: $('#bulk-date').value, fix_kg: fixKg });
  dash = null; toast('已修改'); renderLedger();
}
async function delTx(id) { if (!confirm('删除这条记录？')) return;
  await api('/api/transactions/' + id, { method: 'DELETE' }); dash = null; renderLedger(); }

let statsPeriod = 'month';
async function renderStats() {
  const s = (await api('/api/summary?period=' + statsPeriod)).data;
  const max = Math.max(1, ...s.daily.map(d => Math.max(d.in_tons, d.out_tons)));
  app.innerHTML = `<div class="chips">${[['day', '日'], ['week', '周'], ['month', '月'], ['year', '年']].map(([k, label]) =>
    `<button class="${statsPeriod === k ? 'active' : ''}" onclick="statsPeriod='${k}';renderStats()">${label}</button>`).join('')}</div>
    <div class="grid">${statCard('入库', tons(s.in_tons) + '<br>' + money(s.in_amount))}
    ${statCard('出库', tons(s.out_tons) + '<br>' + money(s.out_amount))}
    ${statCard('结余', money(s.balance))}${statCard('当前库存', tons(s.inventory_tons))}</div>
    <div class="card"><h3>每日出入库（${unitLabel()}）</h3>${s.daily.length ? s.daily.map(d =>
      `<div class="row" style="margin:6px 0"><span style="flex:0 0 52px">${d.date.slice(5)}</span>
       <div style="flex:1"><div style="height:14px;border-radius:7px;background:var(--accent);width:${d.out_tons / max * 100}%"></div>
       <div style="height:14px;border-radius:7px;background:var(--accent2);opacity:.55;width:${d.in_tons / max * 100}%"></div></div>
       <span style="flex:0 0 130px;text-align:right">出${qtyFmt(d.out_tons)} 入${qtyFmt(d.in_tons)}</span></div>`).join('') : '<p class="muted">本期暂无数据</p>'}</div>
    ${s.by_customer.length ? `<div class="card"><h3>按客户汇总（出库）</h3><table><tr><th>客户</th><th>${unitLabel()}</th><th>金额</th><th>笔数</th></tr>
      ${s.by_customer.map(c => `<tr><td>${esc(c.name)}</td><td>${qtyFmt(c.out_tons)}</td><td>${money(c.out_amount)}</td><td>${c.cnt}</td></tr>`).join('')}</table></div>` : ''}
    ${me.role === 'admin' ? `<div class="card"><h3>月末对账</h3><div class="row">
      <input type="month" id="rec-month" value="${s.from.slice(0, 7)}"><button class="primary" style="flex:0 0 120px" onclick="reconcile()">对账</button></div>
      <div id="rec-out"></div></div>` : ''}`;
}
async function reconcile() {
  const r = (await api('/api/reconcile?month=' + $('#rec-month').value)).data;
  $('#rec-out').innerHTML = `<table>
    <tr><td>期初库存</td><td>${tons(r.opening_tons)}</td></tr><tr><td>本月入库</td><td>${tons(r.in_tons)} · ${money(r.in_amount)}</td></tr>
    <tr><td>本月出库</td><td>${tons(r.out_tons)} · ${money(r.out_amount)}</td></tr>
    <tr><td>期末库存</td><td><b>${tons(r.closing_tons)}</b></td></tr><tr><td>本月结余</td><td><b>${money(r.balance)}</b></td></tr></table>`;
}

async function renderMore() {
  const admin = me.role === 'admin';
  let accounts = [], prices = [];
  if (admin) accounts = (await api('/api/accounts')).data.accounts;
  prices = (await api('/api/prices')).data.prices;
  app.innerHTML = `
    <div class="card"><h2>数量单位</h2>${unitPicker()}<p class="muted">记账、库存、统计和油价都会按所选单位显示，1 吨 = 1000 公斤，金额不变。</p></div>
    <div class="card"><h2>换主题</h2>${themePicker()}</div>
    ${admin ? `<div class="card"><h2>每日油价</h2>
      <label>日期</label><input id="p-date" type="date" value="${dash?.today || ''}">
      <div class="row"><div><label>进价（元/${unitLabel()}）</label><input id="p-cost" type="number" step="any"></div>
      <div><label>发价（元/${unitLabel()}）</label><input id="p-sell" type="number" step="any"></div></div>
      <button class="bigbtn primary" onclick="savePrice()">保存油价</button>
      <table><tr><th>日期</th><th>进价</th><th>发价</th></tr>
      ${prices.slice(0, 14).map(p => `<tr><td>${p.date}</td><td>${priceFmt(p.cost_price)}</td><td>${priceFmt(p.sell_price)}</td></tr>`).join('')}</table></div>
    <div class="card"><h2>客户管理</h2>
      ${customers.map(c => `<div class="row" style="padding:8px 0;border-bottom:1px solid var(--line)"><span>${esc(c.name)} ${c.plate ? '· ' + esc(c.plate) : ''}<br><span class="muted">累计 ${tons(c.out_tons)} · ${money(c.out_amount)}</span></span></div>`).join('') || '<p class="muted">暂无客户</p>'}
      <button style="width:100%;margin-top:12px" onclick="addCustomer().then(renderMore)">＋ 添加客户</button></div>
    <div class="card"><h2>账号管理</h2>
      ${accounts.map(a => `<div class="row" style="padding:8px 0;border-bottom:1px solid var(--line)"><span>${esc(a.username)}（${a.role === 'admin' ? '管理员' : '客户 · ' + esc(a.customer_name || '')}）</span>
        ${a.id !== me.id ? `<button class="danger" style="flex:0 0 90px" onclick="delAccount(${a.id})">删除</button>` : ''}</div>`).join('')}
      <h3>开通新账号</h3><label>用户名</label><input id="a-user">
      <label>密码</label><input id="a-pw" type="password">
      <label>类型</label><select id="a-role" onchange="document.getElementById('a-cust-wrap').style.display=this.value==='customer'?'':'none'">
        <option value="customer">客户</option><option value="admin">管理员</option></select>
      <div id="a-cust-wrap"><label>绑定客户</label><select id="a-cust">
        ${customers.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></div>
      <button class="bigbtn primary" onclick="addAccount()">开通账号</button></div>
    <div class="card"><h2>Excel 导入 / 导出</h2>
      <button class="bigbtn primary" onclick="location.href='/api/export.xlsx'">⬇️ 导出 Excel（三张表）</button>
      <label style="display:block;margin-top:16px">导入 Excel（出入库记录 / 客户 / 油价）</label>
      <input type="file" accept=".xlsx" onchange="importXlsx(this)"><div id="import-out"></div></div>
    <div class="card"><h2>库存设置</h2>
      <label>期初库存（${unitLabel()}）</label><input id="s-opening" type="number" step="any" value="${qtyNum(dash?.opening_tons ?? 0)}">
      <label>低库存提醒线（${unitLabel()}，0=关闭）</label><input id="s-low" type="number" step="any" value="${qtyNum(dash?.low_stock_threshold ?? 0)}">
      <button class="bigbtn primary" onclick="saveSettings()">保存设置</button></div>` : ''}
    <div class="card"><button class="bigbtn danger" onclick="logout()">退出登录</button></div>`;
}
async function savePrice() { const cv = v => v === '' ? '' : (unit === 'kg' ? parseFloat(v) * 1000 : v);
  await post('/api/prices', { date: $('#p-date').value, cost_price: cv($('#p-cost').value), sell_price: cv($('#p-sell').value) });
  dash = null; toast('油价已保存'); renderMore(); }
async function addAccount() { try { await post('/api/accounts', { username: $('#a-user').value.trim(), password: $('#a-pw').value,
  role: $('#a-role').value, customer_id: $('#a-cust')?.value }); toast('账号已开通'); renderMore(); } catch (e) { toast(e.message); } }
async function delAccount(id) { if (!confirm('删除该账号？')) return; await api('/api/accounts/' + id, { method: 'DELETE' }); renderMore(); }
async function importXlsx(input) { const f = input.files[0]; if (!f) return;
  const r = await fetch('/api/import', { method: 'POST', body: f }); const d = await r.json();
  $('#import-out').innerHTML = r.ok ? `<div class="warn">导入完成：记录 ${d.transactions} 笔，油价 ${d.prices} 条，新客户 ${d.customers} 个${d.skipped.length ? '<br>跳过 ' + d.skipped.length + ' 行（缺日期/吨数/客户）' : ''}</div>` : `<div class="warn">${esc(d.error)}</div>`;
  customers = (await api('/api/customers')).data.customers; dash = null; }
async function saveSettings() { const cv = v => unit === 'kg' ? parseFloat(v || 0) / 1000 : v;
  await post('/api/settings', { opening_tons: cv($('#s-opening').value), low_stock: cv($('#s-low').value) });
  dash = null; toast('设置已保存'); }
async function logout() { await post('/api/logout', {}); location.reload(); }
boot().catch(e => { app.innerHTML = '<div class="card">加载失败：' + esc(e.message) + '</div>'; });
