const test = require('node:test');
const assert = require('node:assert');
const { createApp } = require('./app');

test('holds, payments and admin access', async () => {
  let t = 0, n = 0, down = false;
  const S = {};
  const stripe = { checkout: { sessions: {
    create: async () => { const id = 'cs_' + ++n; return (S[id] = { id, url: 'https://pay/' + id, status: 'open', payment_status: 'unpaid' }); },
    expire: async id => { if (down || S[id].status !== 'open') throw Error('no'); S[id].status = 'expired'; },
    retrieve: async id => { if (down) throw Error('down'); return S[id]; } } },
    webhooks: { constructEvent: (raw, sig) => { if (sig !== 'ok') throw Error(); return JSON.parse(raw); } } };
  const { server, sweep } = createApp({ stripe, webhookSecret: 'w', adminPassword: 'long-password', baseUrl: 'http://x', dbFile: ':memory:', now: () => t });
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const auth = 'Basic ' + Buffer.from('a:long-password').toString('base64');
  const call = async (p, body, h = {}) => {
    const r = await fetch(base + p, body ? { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(body) } : { headers: h });
    return { code: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0], ...await r.json().catch(() => ({})) };
  };
  const admin = (p, body) => call('/api/admin/' + p, body, { authorization: auth });
  try {
    assert.equal((await call('/api/admin/state')).code, 401);
    const { showId } = await admin('shows', { starts: '2027-01-15T19:00' });
    assert.equal((await admin('seats', { showId, seats: [1, 2, 3].map(num => ({ section: 'F', row: 'A', num, price: 50 })) })).added, 3);
    const second = (await admin('shows', { starts: '2027-01-16T19:00', copyFrom: showId })).showId;
    const other = (await call('/api/state?show=' + second)).seats[0].id;
    const a = { cookie: (await call('/api/state')).cookie }, b = { cookie: (await call('/api/state')).cookie };
    const status = async i => (await call('/api/state')).seats[i - 1].status;

    await call('/api/cart/add', { seatId: 1 }, a);
    assert.equal((await call('/api/cart/add', { seatId: 1 }, b)).code, 409, 'no double hold');
    assert.equal((await call('/api/cart/checkout', {}, a)).code, 403, 'payments off');
    await admin('payments', { enabled: true });
    assert.equal((await call('/api/cart/add', { seatId: other }, a)).code, 409, 'one date per cart');
    assert.equal((await call('/api/cart/add', { seatId: other }, b)).code, 200, 'same seat, other date is separate');
    await call('/api/cart/remove', { seatId: other }, b);
    await call('/api/cart/checkout', {}, a);
    down = true; t = 180000; await sweep();
    assert.equal(await status(1), 'held', 'stays held while Stripe unreachable');
    down = false; await sweep();
    assert.equal(await status(1), 'available');
    assert.equal(S.cs_1.status, 'expired');

    await call('/api/cart/add', { seatId: 2 }, a);
    await call('/api/cart/checkout', {}, a);
    const done = Object.assign(S.cs_2, { status: 'complete', payment_status: 'paid', amount_total: 5000 });
    const ev = { type: 'checkout.session.completed', data: { object: done } };
    assert.equal((await call('/webhook', ev, { 'stripe-signature': 'bad' })).code, 400);
    await call('/webhook', ev, { 'stripe-signature': 'ok' });
    await call('/webhook', ev, { 'stripe-signature': 'ok' });
    assert.equal(await status(2), 'sold');
    assert.equal((await admin('state')).orders.length, 1);

    assert.equal((await call('/api/admin/export?show=' + showId)).code, 401);
    assert.equal((await call('/admin/export')).code, 401);
    const out = await admin('export?show=' + showId);
    assert.equal(out.seats.filter(s => s.status === 'sold' && s.code).length, 1);
    assert.equal((await admin('export?show=' + second)).seats.filter(s => s.status === 'sold').length, 0);
    assert.equal((await admin('delete-show', { showId })).code, 409, 'cannot delete a show with sales');
    await admin('show-active', { showId: second, active: false });
    assert.equal((await call('/api/cart/add', { seatId: other }, b)).code, 409, 'hidden show not on sale');

    const door = (await call('/api/state?show=' + showId)).seats;
    const free = door.find(s => s.status === 'available').id, taken = door.find(s => s.status === 'sold').id;
    assert.equal((await call('/api/admin/door-sale', { showId, seatIds: [free], method: 'cash' })).code, 401);
    assert.equal((await admin('door-sale', { showId, seatIds: [free, taken], method: 'cash' })).code, 409, 'all or nothing');
    const sale = await admin('door-sale', { showId, seatIds: [free], method: 'cash' });
    assert.equal(sale.total, 5000);
    assert.ok(sale.tickets[0].code);
    assert.equal((await call('/api/cart/add', { seatId: free }, b)).code, 409);
    assert.equal((await admin('door?show=' + showId)).totals[0].total, 5000);
    assert.equal((await admin('door-void', { orderId: 'cs_2' })).code, 400, 'online sales cannot be voided');
    await admin('door-void', { orderId: sale.orderId });
    assert.equal((await admin('door?show=' + showId)).seats.find(s => s.id === free).status, 'available');

    const jpg = Buffer.from([0xff, 0xd8, 0xff, 1, 2]).toString('base64');
    assert.equal((await call('/api/admin/image', { showId, data: jpg })).code, 401);
    assert.equal((await admin('image', { showId, data: Buffer.from('<svg onload=x>').toString('base64') })).code, 400);
    await admin('image', { showId, data: jpg, everyShow: true });
    assert.equal((await fetch(base + '/image/' + second)).headers.get('content-type'), 'image/jpeg');
    assert.ok((await call('/api/state?show=' + showId)).image);
    await admin('image', { showId, remove: true });
    assert.equal((await fetch(base + '/image/' + showId)).status, 404);

    // Paid just before expiry, webhook not yet received.
    await call('/api/cart/add', { seatId: 3 }, b);
    await call('/api/cart/checkout', {}, b);
    Object.assign(S.cs_3, { status: 'complete', payment_status: 'paid' });
    t += 180000; await sweep();
    assert.equal(await status(3), 'sold', 'paid seat is never released');
  } finally { server.close(); }
});
