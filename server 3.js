// DEZA LADY — сервер (Node.js 22.5+, без npm-зависимостей). Запуск: node server.js
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const E = process.env, PORT = E.PORT || 3000, PH = /^\+?[\d\s()-]{7,}$/;
const db = new DatabaseSync(E.DB_FILE || 'deza.db');
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT, phone TEXT UNIQUE, hash TEXT, role TEXT DEFAULT 'client');
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INT);
CREATE TABLE IF NOT EXISTS services(id INTEGER PRIMARY KEY, name TEXT, descr TEXT, price INT, duration INT);
CREATE TABLE IF NOT EXISTS staff(id INTEGER PRIMARY KEY, name TEXT, role TEXT, services TEXT, days TEXT, wfrom TEXT, wto TEXT, bfrom TEXT, bto TEXT);
CREATE TABLE IF NOT EXISTS closed(date TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY, name TEXT, descr TEXT, price INT, category TEXT, img TEXT);
CREATE TABLE IF NOT EXISTS appts(id INTEGER PRIMARY KEY, service_id INT, staff_id INT, date TEXT, time TEXT, dur INT, name TEXT, phone TEXT, status TEXT DEFAULT 'new', user_id INT);
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, name TEXT, phone TEXT, address TEXT, items TEXT, total INT, status TEXT DEFAULT 'new', user_id INT);`);

const q = (s, ...a) => db.prepare(s).all(...a), one = (s, ...a) => db.prepare(s).get(...a), run = (s, ...a) => db.prepare(s).run(...a);
const hash = (p, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(p, salt, 32).toString('hex');
const check = (p, h) => { const x = hash(p, h.split(':')[0]); return x.length === h.length && crypto.timingSafeEqual(Buffer.from(x), Buffer.from(h)); };
const ph = s => { const x = (s || '').trim(); return /\d/.test(x) ? x.replace(/[^\d+]/g, '') : x; };

if (!one('SELECT 1 x FROM users')) {
  if (E.NODE_ENV === 'production' && !E.ADMIN_PASS) { console.error('Задайте ADMIN_PASS перед первым запуском'); process.exit(1); }
  run('INSERT INTO users(name,phone,hash,role) VALUES(?,?,?,?)', 'Администратор', E.ADMIN_PHONE || 'admin', hash(E.ADMIN_PASS || 'deza2026'), 'admin');
  [['Классический маникюр', 'Уход за ногтями и кутикулой, покрытие на выбор', 120000, 60], ['Окрашивание волос', 'Сложное окрашивание с подбором оттенка', 450000, 150],
   ['Уход за лицом', 'Чистка, пилинг и увлажняющая маска', 300000, 90], ['Вечерний макияж', 'Макияж для события или съёмки', 250000, 60]]
    .forEach(s => run('INSERT INTO services(name,descr,price,duration) VALUES(?,?,?,?)', ...s));
  [['Дильноза', 'Стилист-колорист', '[2,4]', '[2,3,4,5,6]', '10:00', '19:00', '13:00', '14:00'], ['Малика', 'Мастер маникюра и косметолог', '[1,3,4]', '[1,2,3,4,5,6]', '09:00', '18:00', '13:00', '14:00']]
    .forEach(s => run('INSERT INTO staff(name,role,services,days,wfrom,wto,bfrom,bto) VALUES(?,?,?,?,?,?,?,?)', ...s));
  [['Сыворотка с гиалуроновой кислотой', 'Глубокое увлажнение, 30 мл', 280000, 'Уход за лицом'], ['Крем для рук с маслом ши', 'Питание и защита, 75 мл', 120000, 'Уход за руками'],
   ['Шампунь для окрашенных волос', 'Сохраняет цвет, 250 мл', 190000, 'Волосы'], ['Маска для волос', 'Восстановление структуры, 200 мл', 240000, 'Волосы'],
   ['Помада розовый беж', 'Кремовая текстура, стойкая', 210000, 'Макияж'], ['Парфюмерная вода DEZA', 'Пудровый цветочный аромат, 50 мл', 890000, 'Парфюмерия']]
    .forEach(p => run('INSERT INTO products(name,descr,price,category,img) VALUES(?,?,?,?,\'\')', ...p));
}

const notify = text => E.TG_TOKEN && E.TG_CHAT_ID && fetch(`https://api.telegram.org/bot${E.TG_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: E.TG_CHAT_ID, text }) }).catch(() => {});
const toMin = t => +t.slice(0, 2) * 60 + +t.slice(3), fmt = m => String(m / 60 | 0).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');

// Свободные слоты считаются ТОЛЬКО на сервере: график, перерыв, закрытые даты, занятость, длительность услуги.
function slots(staffId, serviceId, date) {
  const st = one('SELECT * FROM staff WHERE id=?', staffId), sv = one('SELECT * FROM services WHERE id=?', serviceId);
  if (!st || !sv || !/^\d{4}-\d\d-\d\d$/.test(date) || one('SELECT 1 x FROM closed WHERE date=?', date)) return [];
  if (!JSON.parse(st.services).includes(sv.id) || !JSON.parse(st.days).includes(new Date(date + 'T12:00:00').getDay())) return [];
  const busy = q("SELECT time,dur FROM appts WHERE staff_id=? AND date=? AND status!='cancelled'", st.id, date).map(a => [toMin(a.time), toMin(a.time) + a.dur]);
  if (st.bfrom) busy.push([toMin(st.bfrom), toMin(st.bto)]);
  const out = [];
  for (let m = toMin(st.wfrom); m + sv.duration <= toMin(st.wto); m += 30)
    if (!busy.some(([a, b]) => m < b && m + sv.duration > a) && new Date(`${date}T${fmt(m)}:00`) > new Date()) out.push(fmt(m));
  return out;
}
// Проверка + запись в одной транзакции: двойная запись невозможна.
const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
function book(b, user) {
  const sv = one('SELECT * FROM services WHERE id=?', +b.service_id);
  if (!sv || !b.name?.trim() || !PH.test(b.phone || '')) throw [400, 'Проверьте имя и телефон'];
  const id = tx(() => {
    if (!slots(+b.staff_id, sv.id, b.date).includes(b.time)) throw [409, 'Это время уже занято. Выберите другое'];
    return Number(run('INSERT INTO appts(service_id,staff_id,date,time,dur,name,phone,user_id) VALUES(?,?,?,?,?,?,?,?)', sv.id, +b.staff_id, b.date, b.time, sv.duration, b.name.trim(), b.phone.trim(), user?.id ?? null).lastInsertRowid);
  });
  notify(`🗓 Новая запись #${id}\n${b.name}, ${b.phone}\n${sv.name}\n${b.date} ${b.time}`);
  return { id, date: b.date, time: b.time };
}
function move(a, date, time) {
  if (a.status === 'cancelled') throw [400, 'Запись отменена'];
  tx(() => {
    run("UPDATE appts SET status='cancelled' WHERE id=?", a.id);
    if (!slots(a.staff_id, a.service_id, date).includes(time)) throw [409, 'Это время недоступно'];
    run("UPDATE appts SET date=?,time=?,status='new' WHERE id=?", date, time, a.id);
  });
}
const upsert = (t, cols, b) => {
  const old = b.id ? one(`SELECT * FROM ${t} WHERE id=?`, +b.id) : {};
  if (b.id && !old) throw [404, 'Не найдено'];
  const v = cols.map(c => { const x = (b[c] === undefined || b[c] === '') ? old[c] : b[c]; return ['price', 'duration'].includes(c) ? Math.max(0, Math.round(+x) || 0) : String(x ?? '').slice(0, 500); });
  if (!v[0] && !old.id) throw [400, 'Укажите название'];
  if (old.id) run(`UPDATE ${t} SET ${cols.map(c => c + '=?').join(',')} WHERE id=?`, ...v, old.id);
  else run(`INSERT INTO ${t}(${cols}) VALUES(${cols.map(() => '?')})`, ...v);
};

const APPT = 'SELECT a.*, s.name service, st.name staff FROM appts a LEFT JOIN services s ON s.id=a.service_id LEFT JOIN staff st ON st.id=a.staff_id';
const json = (res, code, d) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
const body = req => new Promise(r => { let s = ''; req.on('data', c => { s += c; if (s.length > 1e6) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(s || '{}')); } catch { r({}); } }); });
const sid = req => /sid=(\w+)/.exec(req.headers.cookie || '')?.[1];
const me = req => { const t = sid(req); return t && one('SELECT u.id,u.name,u.phone,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?', t); };
const login = (res, uid) => { const t = crypto.randomBytes(24).toString('hex'); run('INSERT INTO sessions VALUES(?,?)', t, uid); res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${E.NODE_ENV === 'production' ? '; Secure' : ''}`); json(res, 200, { ok: true }); };

const tries = new Map();
const throttle = ip => { const now = Date.now(), t = (tries.get(ip) || []).filter(x => now - x < 9e5); if (t.length >= 10) throw [429, 'Слишком много попыток. Подождите 15 минут']; t.push(now); tries.set(ip, t); };
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname, k = req.method + ' ' + p, Q = u.searchParams, ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY');
  try {
    if (!p.startsWith('/api/')) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(new URL('./index.html', import.meta.url))); }
    const b = req.method === 'POST' ? await body(req) : {}, user = me(req), ok = d => json(res, 200, d);
    const A = () => { if (user?.role !== 'admin') throw [403, 'Нет доступа']; }, U = () => { if (!user) throw [401, 'Войдите в аккаунт']; };
    switch (k) {
      case 'GET /api/data': return ok({ services: q('SELECT * FROM services'), products: q('SELECT * FROM products'), staff: q('SELECT * FROM staff').map(s => ({ ...s, services: JSON.parse(s.services), days: JSON.parse(s.days) })) });
      case 'GET /api/slots': return ok(slots(+Q.get('staff'), +Q.get('service'), Q.get('date')));
      case 'POST /api/book': return ok(book(b, user));
      case 'POST /api/order': {
        const items = (b.items || []).map(i => { const x = one('SELECT * FROM products WHERE id=?', +i.id); return x && i.qty > 0 ? { id: x.id, name: x.name, price: x.price, qty: Math.min(99, Math.floor(i.qty)) } : null; }).filter(Boolean);
        if (!items.length || !b.name?.trim() || !PH.test(b.phone || '') || !b.address?.trim()) throw [400, 'Заполните все поля'];
        const total = items.reduce((s, i) => s + i.price * i.qty, 0);
        const id = Number(run('INSERT INTO orders(name,phone,address,items,total,user_id) VALUES(?,?,?,?,?,?)', b.name.trim(), b.phone.trim(), b.address.trim(), JSON.stringify(items), total, user?.id ?? null).lastInsertRowid);
        notify(`🛍 Новый заказ #${id}\n${b.name}, ${b.phone}\n${b.address}\n${items.map(i => `${i.name} ×${i.qty}`).join(', ')}\nИтого: ${total} UZS`);
        return ok({ id, total });
      }
      case 'POST /api/register': {
        throttle(ip);
        if (!b.name?.trim() || !PH.test(b.phone || '') || (b.password || '').length < 6) throw [400, 'Проверьте данные (пароль от 6 символов)'];
        if (one('SELECT 1 x FROM users WHERE phone=?', ph(b.phone))) throw [409, 'Этот номер уже зарегистрирован'];
        const id = run('INSERT INTO users(name,phone,hash) VALUES(?,?,?)', b.name.trim(), ph(b.phone), hash(b.password)).lastInsertRowid;
        notify(`👤 Новый клиент: ${b.name}, ${b.phone}`);
        return login(res, id);
      }
      case 'POST /api/login': {
        throttle(ip);
        const x = one('SELECT * FROM users WHERE phone=?', ph(b.phone));
        if (!x || !check(b.password || '', x.hash)) throw [401, 'Неверный телефон или пароль'];
        return login(res, x.id);
      }
      case 'POST /api/logout': { const t = sid(req); if (t) run('DELETE FROM sessions WHERE token=?', t); res.setHeader('Set-Cookie', 'sid=; Max-Age=0; Path=/'); return ok({ ok: true }); }
      case 'GET /api/me': return ok(!user ? { user: null } : { user, appts: q(APPT + ' WHERE a.user_id=? ORDER BY a.date DESC,a.time DESC', user.id), orders: q('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC', user.id).map(o => ({ ...o, items: JSON.parse(o.items) })) });
      case 'POST /api/profile': {
        U(); if (!b.name?.trim() || !PH.test(b.phone || '')) throw [400, 'Проверьте данные'];
        if (one('SELECT 1 x FROM users WHERE phone=? AND id!=?', ph(b.phone), user.id)) throw [409, 'Номер занят'];
        run('UPDATE users SET name=?,phone=? WHERE id=?', b.name.trim(), ph(b.phone), user.id); return ok({ ok: true });
      }
      case 'POST /api/appt/cancel': case 'POST /api/appt/move': {
        U(); const a = one('SELECT * FROM appts WHERE id=?', +b.id);
        if (!a || (a.user_id !== user.id && user.role !== 'admin')) throw [404, 'Запись не найдена'];
        if (k.endsWith('cancel')) { run("UPDATE appts SET status='cancelled' WHERE id=?", a.id); notify(`❌ Отмена записи #${a.id}\n${a.name}, ${a.phone}\n${a.date} ${a.time}`); }
        else { move(a, b.date, b.time); notify(`🔁 Перенос записи #${a.id}\n${a.name}, ${a.phone}\n${a.date} ${a.time} → ${b.date} ${b.time}`); }
        return ok({ ok: true });
      }
      case 'GET /api/admin/all': {
        A(); const orders = q('SELECT * FROM orders ORDER BY id DESC').map(o => ({ ...o, items: JSON.parse(o.items) })), tp = {};
        orders.forEach(o => o.items.forEach(i => tp[i.name] = (tp[i.name] || 0) + i.qty));
        return ok({
          stats: { appts: one('SELECT COUNT(*) n FROM appts').n, orders: orders.length, clients: one("SELECT COUNT(*) n FROM users WHERE role='client'").n, revenue: orders.reduce((s, o) => s + o.total, 0),
            topServices: q('SELECT s.name, COUNT(*) n FROM appts a JOIN services s ON s.id=a.service_id GROUP BY s.id ORDER BY n DESC LIMIT 5'), topProducts: Object.entries(tp).sort((a, b) => b[1] - a[1]).slice(0, 5) },
          appts: q(APPT + ' ORDER BY a.date,a.time'), orders, closed: q('SELECT date FROM closed ORDER BY date').map(x => x.date)
        });
      }
      case 'POST /api/admin/appt': {
        A(); if (!['new', 'confirmed', 'cancelled'].includes(b.status)) throw [400, 'Статус?'];
        const a = one('SELECT * FROM appts WHERE id=?', +b.id); if (!a) throw [404, 'Нет записи'];
        run('UPDATE appts SET status=? WHERE id=?', b.status, a.id);
        if (b.status === 'cancelled') notify(`❌ Отмена записи #${a.id}\n${a.name}, ${a.phone}\n${a.date} ${a.time}`);
        return ok({ ok: true });
      }
      case 'POST /api/admin/order': A(); run('UPDATE orders SET status=? WHERE id=?', b.status === 'done' ? 'done' : 'new', +b.id); return ok({ ok: true });
      case 'POST /api/admin/closed': {
        A(); if (!/^\d{4}-\d\d-\d\d$/.test(b.date || '')) throw [400, 'Дата?'];
        if (one('SELECT 1 x FROM closed WHERE date=?', b.date)) run('DELETE FROM closed WHERE date=?', b.date); else run('INSERT INTO closed VALUES(?)', b.date);
        return ok({ ok: true });
      }
      case 'POST /api/admin/product': A(); upsert('products', ['name', 'descr', 'price', 'category', 'img'], b); return ok({ ok: true });
      case 'POST /api/admin/service': A(); upsert('services', ['name', 'descr', 'price', 'duration'], b); return ok({ ok: true });
      case 'POST /api/admin/product-del': A(); run('DELETE FROM products WHERE id=?', +b.id); return ok({ ok: true });
      case 'POST /api/admin/service-del': A(); run('DELETE FROM services WHERE id=?', +b.id); return ok({ ok: true });
      default: throw [404, 'Не найдено'];
    }
  } catch (e) { Array.isArray(e) ? json(res, e[0], { error: e[1] }) : (console.error(e), json(res, 500, { error: 'Ошибка сервера' })); }
}).listen(PORT, () => console.log(`DEZA LADY: http://localhost:${PORT}`));
