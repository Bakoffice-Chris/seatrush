const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { ticketPdf, ticketPage } = require('./tickets');

const HOLD_MS = 180000, MAX_SEATS = 8;
class Oops extends Error { constructor(msg, code = 400) { super(msg); this.code = code; } }

function createApp({ stripe, webhookSecret, adminPassword, baseUrl, dbFile = 'seatrush.db', now = Date.now }) {
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE IF NOT EXISTS shows(id INTEGER PRIMARY KEY, starts TEXT UNIQUE, active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS seats(id INTEGER PRIMARY KEY, show_id INTEGER NOT NULL, code TEXT UNIQUE, email TEXT, section TEXT, row TEXT, num INTEGER, price INTEGER,
      status TEXT NOT NULL DEFAULT 'available', hold_id TEXT, UNIQUE(show_id,section,row,num));
    CREATE TABLE IF NOT EXISTS holds(id TEXT PRIMARY KEY, expires INTEGER, session_id TEXT, url TEXT, state TEXT DEFAULT 'open');
    CREATE TABLE IF NOT EXISTS orders(session_id TEXT PRIMARY KEY, email TEXT, total INTEGER, seats TEXT, status TEXT, created INTEGER);
    CREATE TABLE IF NOT EXISTS images(show_id INTEGER PRIMARY KEY, type TEXT, data BLOB, version TEXT);
    CREATE TABLE IF NOT EXISTS links(token TEXT PRIMARY KEY, order_id TEXT UNIQUE, emailed INTEGER);
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);`);
  if (!db.prepare('PRAGMA table_info(seats)').all().some(c => c.name === 'show_id'))
    throw new Error('This database is from the single-date version. Move it aside or set DB_FILE to a new file.');
  if (!db.prepare('PRAGMA table_info(seats)').all().some(c => c.name === 'order_id')) db.exec('ALTER TABLE seats ADD COLUMN order_id TEXT');
  if (!db.prepare('PRAGMA table_info(seats)').all().some(c => c.name === 'buyer')) db.exec(`ALTER TABLE seats ADD COLUMN buyer TEXT;
    UPDATE seats SET buyer=email, email='' WHERE order_id LIKE 'door_%';`); // door sales used to keep the name in email
  const all = (q, ...a) => db.prepare(q).all(...a);
  const get = (q, ...a) => db.prepare(q).get(...a);
  const run = (q, ...a) => db.prepare(q).run(...a);
  const setting = (k, d) => get('SELECT value FROM settings WHERE key=?', k)?.value ?? d;
  const put = (k, v) => run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, v);
  const paymentsOn = () => !!stripe && !!webhookSecret && setting('payments') === 'on';
  const label = s => `${s.section} ${s.row}-${s.num}`;
  // e.g. C-A-3-0115-1900 = Center, row A, seat 3, January 15 at 19:00. Other sections keep their full name.
  const ticketId = s => {
    const starts = get('SELECT starts FROM shows WHERE id=?', s.show_id).starts, name = s.section.trim();
    const section = /^(left|center|right)$/i.test(name) ? name[0] : name.replace(/\s+/g, '');
    return `${section}-${s.row}-${s.num}-${starts.slice(5, 7)}${starts.slice(8, 10)}-${starts.slice(11, 13)}${starts.slice(14, 16)}`.toUpperCase();
  };
  const showName = id => { const s = get('SELECT starts FROM shows WHERE id=?', id)?.starts; return s ? new Date(s + 'Z').toLocaleString('en-US',
    { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''; };

  // One operation at a time per cart, so Stripe calls cannot interleave with seat changes.
  const locks = new Map();
  function lock(id, fn) {
    const p = (locks.get(id) || Promise.resolve()).then(fn);
    const tail = p.catch(() => {}).then(() => { if (locks.get(id) === tail) locks.delete(id); });
    locks.set(id, tail);
    return p;
  }

  function fulfil(session) {
    if (session.payment_status !== 'paid') return;
    if (get('SELECT 1 FROM orders WHERE session_id=?', session.id)) return;
    const hold = get("SELECT * FROM holds WHERE session_id=? AND state='open'", session.id);
    const seats = hold ? all('SELECT * FROM seats WHERE hold_id=?', hold.id) : [];
    if (hold) {
      const buyer = String(session.collected_information?.individual_name || session.customer_details?.individual_name
        || session.customer_details?.name || '').trim().slice(0, 80);
      for (const x of seats) run("UPDATE seats SET status='sold', buyer=?, email=?, code=?, order_id=? WHERE id=?",
        buyer, session.customer_details?.email || '', crypto.randomBytes(6).toString('hex').toUpperCase(), session.id, x.id);
      run("UPDATE holds SET state='paid' WHERE id=?", hold.id);
    }
    // 'review' = money received but no matching hold. Refund or reseat by hand.
    run('INSERT INTO orders VALUES(?,?,?,?,?,?)', session.id, session.customer_details?.email || '',
      session.amount_total || 0, seats.map(x => `${showName(x.show_id)}: ${label(x)}`).join(', '), seats.length ? 'paid' : 'review', now());
    if (!hold || !seats.length) return;
    const token = crypto.randomBytes(16).toString('hex');
    run('INSERT INTO links(token,order_id) VALUES(?,?)', token, session.id);
  }

  function ticketsFor(token) {
    const link = get('SELECT * FROM links WHERE token=?', token);
    if (!link) return null;
    const tickets = all('SELECT * FROM seats WHERE order_id=? ORDER BY section,length(row),row,num', link.order_id).map(s => ({
      show: showName(s.show_id), section: s.section, row: s.row, num: s.num, buyer: s.buyer, email: s.email, code: ticketId(s),
      imageUrl: imageUrl(s.show_id), image: get('SELECT data FROM images WHERE show_id=?', s.show_id)?.data }));
    return tickets.length ? { event: setting('event', 'Event'), tickets: tickets.map(t => ({ ...t, image: t.image && Buffer.from(t.image) })) } : null;
  }
  // Makes sure a cart's Stripe session can no longer be paid. Throws if that cannot be confirmed.
  async function closeSession(hold) {
    if (!hold.session_id) return;
    try { await stripe.checkout.sessions.expire(hold.session_id); }
    catch (err) {
      const s = await stripe.checkout.sessions.retrieve(hold.session_id);
      if (s.status === 'complete') { fulfil(s); throw new Oops('Payment already submitted for this cart', 409); }
      if (s.status !== 'expired') throw err;
    }
    run('UPDATE holds SET session_id=NULL, url=NULL WHERE id=?', hold.id);
  }
  const openHold = id => get("SELECT * FROM holds WHERE id=? AND state='open'", id);
  async function release(id) {
    const hold = openHold(id);
    if (!hold) return;
    await closeSession(hold);
    run("UPDATE seats SET status='available', hold_id=NULL WHERE hold_id=? AND status='held'", id);
    run("UPDATE holds SET state='released' WHERE id=?", id);
  }
  async function sweep() {
    for (const h of all("SELECT id FROM holds WHERE state='open' AND expires<=?", now())) {
      await lock(h.id, () => release(h.id)).catch(e => console.error('release will retry:', e.message));
    }
  }

  function cartAction(cartId, action, seatId) {
    return lock(cartId, async () => {
      let hold = openHold(cartId);
      if (hold && hold.expires <= now()) { await release(cartId); hold = null; if (action !== 'add') throw new Oops('Your hold expired', 409); }
      if (action === 'add') {
        if (hold) await closeSession(hold);
        if (get('SELECT COUNT(*) n FROM seats WHERE hold_id=? AND status=?', cartId, 'held').n >= MAX_SEATS) throw new Oops(`Limit is ${MAX_SEATS} seats`);
        const seat = get('SELECT s.show_id FROM seats s JOIN shows w ON w.id=s.show_id WHERE s.id=? AND w.active=1', seatId);
        if (!seat) throw new Oops('That show is not on sale', 409);
        if (get("SELECT 1 FROM seats WHERE hold_id=? AND status='held' AND show_id<>?", cartId, seat.show_id))
          throw new Oops('Your cart has seats for another date. Check out or remove them first.', 409);
        const r = run("UPDATE seats SET status='held', hold_id=? WHERE id=? AND status='available'", cartId, seatId);
        if (!r.changes) throw new Oops('That seat was just taken', 409);
        // The timer starts with the first seat and is not extended by adding more.
        if (!hold) run(`INSERT INTO holds(id,expires,state) VALUES(?,?,'open')
          ON CONFLICT(id) DO UPDATE SET expires=excluded.expires, state='open', session_id=NULL, url=NULL`, cartId, now() + HOLD_MS);
      } else if (action === 'remove') {
        if (!hold) return;
        await closeSession(hold);
        run("UPDATE seats SET status='available', hold_id=NULL WHERE id=? AND hold_id=? AND status='held'", seatId, cartId);
        if (!get("SELECT 1 FROM seats WHERE hold_id=? AND status='held'", cartId)) await release(cartId);
      } else if (action === 'checkout') {
        if (!paymentsOn()) throw new Oops('Ticket sales are not open yet', 403);
        if (!hold) throw new Oops('Your cart is empty');
        if (hold.url) return { url: hold.url };
        const seats = all("SELECT * FROM seats WHERE hold_id=? AND status='held'", cartId);
        if (!get('SELECT 1 FROM shows WHERE id=? AND active=1', seats[0].show_id)) throw new Oops('That show is no longer on sale', 409);
        const s = await stripe.checkout.sessions.create({
          mode: 'payment',
          allowed_payment_method_types: ['card'],
          name_collection: { individual: { enabled: true } }, // required "name" field, printed on tickets
          line_items: seats.map(x => ({ quantity: 1, price_data: { currency: 'usd', unit_amount: x.price,
            product_data: { name: `${setting('event', 'Event')}, ${showName(x.show_id)}: ${label(x)}` } } })),
          metadata: { cart: cartId },
          success_url: `${baseUrl}/?paid={CHECKOUT_SESSION_ID}`,
          cancel_url: `${baseUrl}/`,
        });
        run('UPDATE holds SET session_id=?, url=? WHERE id=?', s.id, s.url, cartId);
        return { url: s.url };
      }
    });
  }

  const needShow = id => { if (!get('SELECT 1 FROM shows WHERE id=?', Number(id))) throw new Oops('Choose a show date first'); return Number(id); };
  const shows = where => all(`SELECT id, starts, active FROM shows ${where} ORDER BY starts`).map(w => ({ ...w, name: showName(w.id) }));
  function addSeats(showId, list) {
    if (!list.length || list.length > 5000) throw new Oops('Load between 1 and 5000 seats at a time');
    const clean = list.map((s, i) => {
      const section = String(s.section || '').trim(), row = String(s.row || '').trim();
      const num = Number(s.num), price = Math.round(Number(s.price) * 100);
      if (!section || !row || section.length > 40 || row.length > 10 || !Number.isInteger(num) || num < 1 || !(price >= 50 && price <= 99999999))
        throw new Oops(`Seat ${i + 1} is invalid (price must be at least $0.50)`);
      return [section, row, num, price];
    });
    let added = 0;
    db.exec('BEGIN');
    for (const c of clean) added += Number(run('INSERT OR IGNORE INTO seats(show_id,section,row,num,price) VALUES(?,?,?,?,?)', showId, ...c).changes);
    db.exec('COMMIT');
    return { added, skipped: clean.length - added };
  }

  // Door sales. Synchronous, so an online buyer cannot grab a seat midway.
  function doorSale(showId, seatIds, method, name) {
    if (!['cash', 'card', 'comp'].includes(method)) throw new Oops('Choose cash, card or comp');
    const ids = [...new Set(Array.isArray(seatIds) ? seatIds.map(Number) : [])];
    if (!ids.length || ids.length > 50) throw new Oops('Select 1 to 50 seats');
    const seats = ids.map(id => get("SELECT * FROM seats WHERE id=? AND show_id=? AND status='available'", id, showId));
    if (seats.some(s => !s)) throw new Oops('A selected seat is no longer available. Check the map and try again.', 409);
    const orderId = 'door_' + crypto.randomBytes(8).toString('hex');
    const buyer = String(name || '').trim().slice(0, 80);
    const total = method === 'comp' ? 0 : seats.reduce((t, s) => t + s.price, 0);
    db.exec('BEGIN');
    const tickets = seats.map(s => {
      const code = crypto.randomBytes(6).toString('hex').toUpperCase();
      run("UPDATE seats SET status='sold', code=?, buyer=?, email='', order_id=?, hold_id=NULL WHERE id=?", code, buyer, orderId, s.id);
      return { section: s.section, row: s.row, num: s.num, code: ticketId(s), buyer };
    });
    run('INSERT INTO orders VALUES(?,?,?,?,?,?)', orderId, buyer, total, seats.map(x => `${showName(showId)}: ${label(x)}`).join(', '), method, now());
    db.exec('COMMIT');
    return { orderId, total, image: imageUrl(showId), event: setting('event', 'Untitled event'), show: showName(showId), tickets };
  }
  function voidSale(orderId) {
    const order = get("SELECT * FROM orders WHERE session_id=? AND status IN ('cash','card','comp')", String(orderId));
    if (!order || !order.session_id.startsWith('door_')) throw new Oops('Only door sales can be voided here');
    db.exec('BEGIN');
    run("UPDATE seats SET status='available', code=NULL, buyer=NULL, email=NULL, order_id=NULL WHERE order_id=?", order.session_id);
    run("UPDATE orders SET status='void' WHERE session_id=?", order.session_id);
    db.exec('COMMIT');
  }

  const imageUrl = id => { const v = get('SELECT version FROM images WHERE show_id=?', id ?? 0)?.version; return v ? `/image/${id}?v=${v}` : null; };
  function saveImage(showId, base64, everyShow) {
    const data = Buffer.from(String(base64 || ''), 'base64');
    // Check the file's own signature rather than trusting what the browser says it is.
    const type = data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? 'image/jpeg'
      : data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png' : null;
    if (!type || data.length > 2e6) throw new Oops('Upload a JPEG or PNG under 2 MB');
    const version = crypto.createHash('sha256').update(data).digest('hex').slice(0, 12);
    for (const id of everyShow ? shows('').map(w => w.id) : [showId])
      run('INSERT OR REPLACE INTO images VALUES(?,?,?,?)', id, type, data, version);
  }

  const digest = s => crypto.createHash('sha256').update(s).digest();
  function isAdmin(req) {
    if (!adminPassword || adminPassword.length < 10) return false;
    const pass = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString().split(':').slice(1).join(':');
    return crypto.timingSafeEqual(digest(pass), digest(adminPassword));
  }
  async function body(req, max = 1e6) {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > max) throw new Oops('Request too large', 413); chunks.push(c); }
    return Buffer.concat(chunks);
  }

  const server = http.createServer(async (req, res) => {
    const send = (code, data, type = 'application/json', extra = {}) => {
      res.writeHead(code, { 'content-type': type, 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', ...extra });
      res.end(type === 'application/json' ? JSON.stringify(data) : data);
    };
    const page = name => send(200, fs.readFileSync(path.join(__dirname, 'public', name)), 'text/html; charset=utf-8');
    try {
      const url = new URL(req.url, 'http://x'), p = url.pathname, method = req.method;
      if (p === '/webhook' && method === 'POST') {
        if (!stripe || !webhookSecret) throw new Oops('Stripe not configured', 503);
        let ev;
        try { ev = stripe.webhooks.constructEvent(await body(req), req.headers['stripe-signature'], webhookSecret); }
        catch { throw new Oops('Bad signature'); }
        const s = ev.data.object;
        if (ev.type === 'checkout.session.completed') fulfil(s);
        if (ev.type === 'checkout.session.expired') {
          const h = get("SELECT * FROM holds WHERE session_id=? AND state='open'", s.id);
          if (h) await lock(h.id, async () => run('UPDATE holds SET session_id=NULL, url=NULL WHERE id=? AND session_id=?', h.id, s.id));
        }
        return send(200, { ok: true });
      }

      const mine = method === 'GET' && /^\/tickets\/([a-f0-9]{32})(\.pdf)?$/.exec(p);
      if (mine) {
        const order = ticketsFor(mine[1]);
        if (!order) throw new Oops('Tickets not found', 404);
        const privacy = { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' };
        if (!mine[2]) return send(200, ticketPage(order, mine[1]), 'text/html; charset=utf-8', privacy);
        return send(200, await ticketPdf(order), 'application/pdf', { ...privacy, 'content-disposition': 'attachment; filename="tickets.pdf"' });
      }

      const isAdminPath = p === '/admin' || p.startsWith('/admin/') || p.startsWith('/api/admin');
      if (isAdminPath && !isAdmin(req)) return send(401, { error: 'Sign in required' }, 'application/json', { 'www-authenticate': 'Basic realm="SeatRush admin"' });
      // Requiring JSON blocks cross-site form posts.
      let input = {};
      if (method === 'POST') {
        if (!(req.headers['content-type'] || '').startsWith('application/json')) throw new Oops('JSON only', 415);
        try { input = JSON.parse((await body(req, p === '/api/admin/image' ? 3e6 : 1e6)).toString() || '{}') || {}; } catch (e) { throw e instanceof Oops ? e : new Oops('Bad JSON'); }
      }

      if (method === 'GET' && p === '/') return page('index.html');
      if (method === 'GET' && (p === '/map.js' || p === '/map.css'))
        return send(200, fs.readFileSync(path.join(__dirname, 'public', p.slice(1))), p.endsWith('js') ? 'text/javascript' : 'text/css');
      const pic = method === 'GET' && /^\/image\/(\d+)$/.exec(p);
      if (pic) {
        const img = get('SELECT type,data FROM images WHERE show_id=?', Number(pic[1]));
        if (!img) throw new Oops('Not found', 404);
        return send(200, Buffer.from(img.data), img.type, { 'cache-control': 'public, max-age=31536000, immutable' });
      }
      if (method === 'GET' && p === '/admin') return page('admin.html');
      if (method === 'GET' && p === '/admin/export') return page('export.html');
      if (method === 'GET' && p === '/admin/door') return page('door.html');

      if (p === '/api/state' || p.startsWith('/api/cart/')) {
        let cartId = /(?:^|; )cart=([a-f0-9]{32})/.exec(req.headers.cookie || '')?.[1];
        const extra = {};
        if (!cartId) {
          cartId = crypto.randomBytes(16).toString('hex');
          extra['set-cookie'] = `cart=${cartId}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400${baseUrl.startsWith('https') ? '; Secure' : ''}`;
        }
        let result;
        if (method === 'POST') result = await cartAction(cartId, p.split('/').pop(), Number(input.seatId));
        await sweep();
        const paid = url.searchParams.get('paid');
        let confirmed = false, ticketUrl = null;
        if (paid && stripe) {
          const h = get('SELECT * FROM holds WHERE id=? AND session_id=?', cartId, paid);
          if (h) { if (h.state === 'open') fulfil(await stripe.checkout.sessions.retrieve(paid));
            confirmed = !!get("SELECT 1 FROM orders WHERE session_id=? AND status='paid'", paid);
            const token = get('SELECT token FROM links WHERE order_id=?', paid)?.token;
            if (token) ticketUrl = `/tickets/${token}`; }
        }
        const hold = openHold(cartId);
        const onSale = shows('WHERE active=1');
        // A cart with seats always shows its own date.
        const mineShow = hold && get("SELECT show_id FROM seats WHERE hold_id=? AND status='held'", cartId)?.show_id;
        const wanted = Number(url.searchParams.get('show') || input.showId);
        const showId = (onSale.find(w => w.id === wanted) || onSale.find(w => w.id === mineShow) || onSale[0])?.id;
        const cart = all("SELECT * FROM seats WHERE hold_id=? AND status='held'", cartId).map(s => ({ id: s.id, price: s.price, label: `${showName(s.show_id)}: ${label(s)}` }));
        const seats = all('SELECT * FROM seats WHERE show_id=? ORDER BY section,length(row),row,num', showId ?? 0).map(s => ({
          id: s.id, section: s.section, row: s.row, num: s.num, price: s.price,
          status: s.status === 'held' && s.hold_id === cartId ? 'mine' : s.status }));
        return send(200, { ...result, event: setting('event', 'Untitled event'), shows: onSale, showId, image: imageUrl(showId), cart, payments: paymentsOn(), confirmed, ticketUrl,
          secondsLeft: hold ? Math.max(0, Math.ceil((hold.expires - now()) / 1000)) : 0, seats }, 'application/json', extra);
      }

      if (p === '/api/admin/state' && method === 'GET') {
        const showId = Number(url.searchParams.get('show')) || shows('')[0]?.id || 0;
        return send(200, {
          shows: shows(''), showId, image: imageUrl(showId),
          event: setting('event', 'Untitled event'), enabled: setting('payments') === 'on',
          keyMode: !stripe ? 'missing' : (process.env.STRIPE_SECRET_KEY || '').includes('_live_') ? 'live' : 'test',
          webhook: !!webhookSecret,
          sections: all(`SELECT section, COUNT(*) total, SUM(status='available') available, SUM(status='held') held, SUM(status='sold') sold,
            MIN(price) low, MAX(price) high FROM seats WHERE show_id=? GROUP BY section`, showId),
          orders: all('SELECT o.*, l.token, l.emailed FROM orders o LEFT JOIN links l ON l.order_id=o.session_id ORDER BY o.created DESC LIMIT 100'),
        });
      }
      if (p === '/api/admin/door' && method === 'GET') {
        await sweep();
        const showId = needShow(url.searchParams.get('show'));
        return send(200, {
          seats: all('SELECT id,section,row,num,price,status FROM seats WHERE show_id=? ORDER BY section,length(row),row,num', showId),
          totals: all(`SELECT o.status method, COUNT(*) tickets, SUM(CASE WHEN o.status='comp' THEN 0 ELSE s.price END) total
            FROM seats s JOIN orders o ON o.session_id=s.order_id WHERE s.show_id=? AND s.order_id LIKE 'door_%' GROUP BY o.status`, showId),
          recent: all(`SELECT session_id id, total, seats, status FROM orders WHERE session_id IN
            (SELECT order_id FROM seats WHERE show_id=? AND order_id LIKE 'door_%') ORDER BY created DESC LIMIT 20`, showId) });
      }
      if (method === 'POST' && p === '/api/admin/door-sale') return send(200, doorSale(needShow(input.showId), input.seatIds, input.method, input.name));
      if (method === 'POST' && p === '/api/admin/door-void') { voidSale(input.orderId); return send(200, { ok: true }); }
      if (p === '/api/admin/export' && method === 'GET') {
        const showId = needShow(url.searchParams.get('show'));
        return send(200, { event: setting('event', 'Untitled event'), show: showName(showId), image: imageUrl(showId),
          seats: all('SELECT * FROM seats WHERE show_id=? ORDER BY section,length(row),row,num', showId).map(s => ({ section: s.section, row: s.row,
            num: s.num, price: s.price, status: s.status, buyer: s.buyer, email: s.email, code: s.status === 'sold' ? ticketId(s) : null })) });
      }
      if (method === 'POST' && p === '/api/admin/shows') {
        const starts = String(input.starts || '');
        if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(starts) || Number.isNaN(Date.parse(starts))) throw new Oops('Enter a date and time');
        if (get('SELECT 1 FROM shows WHERE starts=?', starts)) throw new Oops('That show date already exists');
        const from = input.copyFrom ? needShow(input.copyFrom) : 0;
        const id = Number(run('INSERT INTO shows(starts) VALUES(?)', starts).lastInsertRowid);
        run('INSERT INTO seats(show_id,section,row,num,price) SELECT ?,section,row,num,price FROM seats WHERE show_id=?', id, from);
        run('INSERT INTO images SELECT ?,type,data,version FROM images WHERE show_id=?', id, from);
        return send(200, { ok: true, showId: id });
      }
      if (method === 'POST' && p === '/api/admin/show-active') {
        const id = needShow(input.showId);
        run('UPDATE shows SET active=? WHERE id=?', input.active ? 1 : 0, id);
        if (!input.active) for (const h of all("SELECT DISTINCT hold_id id FROM seats WHERE show_id=? AND status='held'", id))
          await lock(h.id, () => release(h.id));
        return send(200, { ok: true });
      }
      if (method === 'POST' && p === '/api/admin/delete-show') {
        const id = needShow(input.showId);
        if (get("SELECT 1 FROM seats WHERE show_id=? AND status<>'available'", id)) throw new Oops('This show has held or sold seats. Hide it instead.', 409);
        run('DELETE FROM seats WHERE show_id=?', id); run('DELETE FROM shows WHERE id=?', id); run('DELETE FROM images WHERE show_id=?', id);
        return send(200, { ok: true });
      }
      if (method === 'POST' && p === '/api/admin/image') {
        const id = needShow(input.showId);
        if (input.remove) run('DELETE FROM images WHERE show_id=?', id);
        else saveImage(id, input.data, input.everyShow);
        return send(200, { ok: true });
      }
      if (method === 'POST' && p === '/api/admin/event') {
        const name = String(input.name || '').trim().slice(0, 100);
        if (!name) throw new Oops('Enter an event name');
        put('event', name); return send(200, { ok: true });
      }
      if (method === 'POST' && p === '/api/admin/seats') {
        if (!Array.isArray(input.seats)) throw new Oops('No seats supplied');
        return send(200, addSeats(needShow(input.showId), input.seats));
      }
      if (method === 'POST' && p === '/api/admin/delete-section') {
        const r = run("DELETE FROM seats WHERE show_id=? AND section=? AND status='available'", needShow(input.showId), String(input.section));
        return send(200, { deleted: Number(r.changes) });
      }
      if (method === 'POST' && p === '/api/admin/payments') {
        if (input.enabled && (!stripe || !webhookSecret)) throw new Oops('Set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET on the server first');
        put('payments', input.enabled ? 'on' : 'off');
        if (!input.enabled) for (const h of all("SELECT id FROM holds WHERE state='open' AND session_id IS NOT NULL"))
          await lock(h.id, async () => { const x = openHold(h.id); if (x) await closeSession(x); });
        return send(200, { ok: true });
      }
      throw new Oops('Not found', 404);
    } catch (err) {
      if (!(err instanceof Oops)) console.error(err);
      send(err instanceof Oops ? err.code : 500, { error: err instanceof Oops ? err.message : 'Something went wrong. Try again.' });
    }
  });
  return { server, sweep };
}
module.exports = { createApp };
