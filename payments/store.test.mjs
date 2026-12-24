// End-to-end tests for the account side of the payments service (payments/store.mjs): Google
// sign-in, buying HoverCat, the gated download, uploading a build and the video cashback.
// Run with `npm test`. No network and no real keys: Razorpay and Google are both stand-ins.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'server.mjs');
const KEY_ID = 'rzp_test_unit';
const KEY_SECRET = 'unit-secret';
const WEBHOOK_SECRET = 'unit-webhook-secret';
const CLIENT = 'unit-client.apps.googleusercontent.com';
const ORIGIN = 'https://krylabs.test';
const RELEASE_TOKEN = 'unit-release-token-0123456789abcdef0123';
const PRICE = 499_00;
const HALF = 249_50;
const sign = (payload, secret = KEY_SECRET) => crypto.createHmac('sha256', secret).update(payload).digest('hex');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---- the stand-in for Google: one signing key, published the way Google publishes its own.
const google = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'unit-key-1';
const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
function idToken(person, { key = google.privateKey, kid = KID, alg = 'RS256', ...claims } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg, kid, typ: 'JWT' });
  const body = b64({ iss: 'https://accounts.google.com', aud: CLIENT, iat: now, exp: now + 3600, email_verified: true, picture: 'https://lh3.googleusercontent.com/a/unit', ...person, ...claims });
  const signature = alg === 'none' ? '' : crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url');
  return `${head}.${body}.${signature}`;
}

// ---- the stand-in for Razorpay: orders, payments, captures and refunds.
const created = [];
const payments = new Map();
const refunds = [];
let failRefund = null;
const fake = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const send = (status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'GET' && req.url === '/google/certs') {
    return send(200, { keys: [{ ...google.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' }] }, { 'Cache-Control': 'public, max-age=3600' });
  }
  const auth = Buffer.from(String(req.headers.authorization).replace(/^Basic /, ''), 'base64').toString();
  if (auth !== `${KEY_ID}:${KEY_SECRET}`) return send(401, { error: { description: 'bad auth' } });
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
  if (req.method === 'POST' && req.url === '/orders') {
    const order = { id: `order_S${created.length + 1}`, amount: body.amount, currency: body.currency, notes: body.notes };
    created.push(order);
    return send(200, order);
  }
  const o = req.url.match(/^\/orders\/([^/]+)\/payments$/);
  if (req.method === 'GET' && o) return send(200, { items: [...payments.values()].filter((p) => p.order_id === o[1]) });
  const m = req.url.match(/^\/payments\/([^/]+)(\/capture|\/refund|\/refunds)?$/);
  const payment = m && payments.get(m[1]);
  if (!payment) return send(404, { error: { description: 'not found' } });
  if (req.method === 'GET' && !m[2]) return send(200, payment);
  if (req.method === 'GET' && m[2] === '/refunds') return send(200, { items: refunds.filter((r) => r.payment_id === payment.id) });
  if (req.method === 'POST' && m[2] === '/capture') {
    if (payment.status !== 'authorized' || body.amount !== payment.amount) return send(400, { error: { description: 'cannot capture' } });
    payment.status = 'captured';
    return send(200, payment);
  }
  if (req.method === 'POST' && m[2] === '/refund') {
    if (failRefund) return send(400, { error: { description: failRefund } });
    if (payment.status !== 'captured' || body.amount + payment.amount_refunded > payment.amount) return send(400, { error: { description: 'cannot refund that much' } });
    const refund = { id: `rfnd_${refunds.length + 1}`, payment_id: payment.id, amount: body.amount, notes: body.notes, status: 'processed' };
    refunds.push(refund);
    payment.amount_refunded += body.amount;
    return send(200, refund);
  }
  return send(404, { error: { description: 'not found' } });
});

const freePort = () =>
  new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

let base;
let proc;
let dataDir;
let env;

async function start(extra = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], { env: { ...env, ...extra, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => d.toString().includes('listening') && resolve());
    child.stderr.on('data', (d) => process.env.DEBUG_SERVER && process.stderr.write(d));
    child.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
  return { child, url: `http://127.0.0.1:${port}/pay/api` };
}
const stop = (child) => new Promise((resolve) => (child.once('exit', resolve), child.kill()));
async function startServer() {
  ({ child: proc, url: base } = await start());
}

before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const upstream = `http://127.0.0.1:${fake.address().port}`;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krylabs-store-'));
  env = {
    PATH: process.env.PATH,
    RAZORPAY_KEY_ID: KEY_ID,
    RAZORPAY_KEY_SECRET: KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    RAZORPAY_API_BASE: upstream,
    DATA_DIR: dataDir,
    GOOGLE_CLIENT_ID: CLIENT,
    GOOGLE_CERTS_URL: `${upstream}/google/certs`,
    SESSION_SECRET: 'unit-session-secret-0123456789abcdef0123456789',
    SITE_ORIGINS: ORIGIN,
    ADMIN_EMAILS: 'Owner@Krylabs.test',
    RELEASE_TOKEN,
  };
  await startServer();
});

after(async () => {
  await stop(proc);
  fake.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

let ip = 0;
// A different visitor per call, so the per-visitor limits only bite where a test wants them.
async function call(method, route, { body, cookie, origin = ORIGIN, headers = {}, raw = false, at = base } = {}) {
  const res = await fetch(`${at}/${route}`, {
    method,
    redirect: 'manual',
    headers: {
      'cf-connecting-ip': `10.1.${Math.floor(++ip / 250)}.${ip % 250}`,
      ...(body !== undefined && !Buffer.isBuffer(body) && { 'Content-Type': 'application/json' }),
      ...(origin && method !== 'GET' && { Origin: origin }),
      ...(cookie && { Cookie: cookie }),
      ...headers,
    },
    body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  if (raw) return res;
  return { status: res.status, body: await res.json().catch(() => ({})), headers: res.headers };
}
const get = (route, opts) => call('GET', route, opts);
const post = (route, body, opts) => call('POST', route, { body, ...opts });

const asha = { sub: '1001', email: 'asha@example.com', name: 'Asha Rao' };
const ben = { sub: '1002', email: 'ben@example.com', name: 'Ben Ortiz' };
const chitra = { sub: '1003', email: 'chitra@example.com', name: 'Chitra Iyer' };
const dev = { sub: '1004', email: 'dev@example.com', name: 'Dev Shah' };
const esha = { sub: '1005', email: 'esha@example.com', name: 'Esha Nair' };
const owner = { sub: '1', email: 'owner@krylabs.test', name: 'The Owner' };

const cookies = new Map();
/** Signs a person in (once) and gives back the Cookie header that is them. */
async function as(person) {
  if (!cookies.has(person.sub)) {
    const res = await post('auth/google', { credential: idToken(person) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    cookies.set(person.sub, res.headers.get('set-cookie').split(';')[0]);
  }
  return cookies.get(person.sub);
}

// A disk image as far as the service can tell: some bytes, then the 512-byte "koly" trailer.
function dmg(bytes = 300_000) {
  const trailer = Buffer.alloc(512);
  trailer.write('koly', 'latin1');
  return Buffer.concat([crypto.randomBytes(bytes), trailer]);
}
const build1 = dmg();
const build2 = dmg(400_000);
const upload = (file, query, headers = { Authorization: `Bearer ${RELEASE_TOKEN}`, 'X-Sha256': sha256(file) }, opts = {}) =>
  call('PUT', `admin/release?${query}`, { body: file, headers, origin: null, ...opts });

/** Has Razorpay hold a payment for this order, as if the buyer had just paid. */
function pay(order, overrides = {}) {
  const id = `pay_${crypto.randomBytes(5).toString('hex')}`;
  payments.set(id, { id, order_id: order.id, amount: order.amount, currency: order.currency, status: 'captured', method: 'upi', amount_refunded: 0, ...overrides });
  return { razorpay_order_id: order.id, razorpay_payment_id: id, razorpay_signature: sign(`${order.id}|${id}`) };
}
/** Buys HoverCat for a person the way the page does: order, payment, confirmation. */
async function buyFor(person, extra = {}) {
  const cookie = await as(person);
  const order = await post('buy', { product: 'hovercat', ...extra }, { cookie });
  assert.equal(order.status, 200, JSON.stringify(order.body));
  const paid = pay(order.body);
  const confirmed = await post('verify', paid);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  return { cookie, order: order.body, paymentId: paid.razorpay_payment_id };
}
const webhook = (event, payment, extra = {}) => {
  const raw = JSON.stringify({ event, payload: { payment: { entity: payment }, ...extra } });
  return call('POST', 'webhook', { body: Buffer.from(raw), origin: null, headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sign(raw, WEBHOOK_SECRET) } });
};
const hovercat = async (person) => (await get('me', { cookie: await as(person) })).body.products.hovercat;

// ------------------------------------------------------------------ the shop window

test('the store names its price, and sells nothing before a build is published', async () => {
  const res = await get('store');
  assert.equal(res.status, 200);
  assert.equal(res.body.accounts, true);
  assert.equal(res.body.google_client_id, CLIENT);
  assert.deepEqual(res.body.products.hovercat, { name: 'HoverCat', amount: PRICE, currency: 'INR', cashback: HALF, on_sale: false, version: null, size: null });
  assert.equal(JSON.stringify(res.body).includes(KEY_SECRET), false);
  assert.deepEqual((await get('health')).body, { ok: true, mode: 'test', webhook: true, accounts: true });
});

// ------------------------------------------------------------------ signing in

test('signing in takes a token Google signed for this site, and nothing else', async () => {
  const refused = {
    'signed by someone else': idToken(asha, { key: stranger.privateKey }),
    'made for another site': idToken(asha, { aud: 'someone-else.apps.googleusercontent.com' }),
    'from another issuer': idToken(asha, { iss: 'https://accounts.example.com' }),
    expired: idToken(asha, { exp: Math.floor(Date.now() / 1000) - 3600 }),
    'with an unverified email': idToken(asha, { email_verified: false }),
    'with no signature': idToken(asha, { alg: 'none' }),
    'under an unknown key': idToken(asha, { kid: 'not-a-key' }),
    'that is not a token': 'hello',
  };
  for (const [what, credential] of Object.entries(refused)) {
    const res = await post('auth/google', { credential });
    assert.equal(res.status, 401, what);
    assert.equal(res.headers.get('set-cookie'), null, what);
  }
  assert.equal((await post('auth/google', {})).status, 401);

  const res = await post('auth/google', { credential: idToken(asha) });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.user, { name: 'Asha Rao', email: 'asha@example.com', picture: 'https://lh3.googleusercontent.com/a/unit', admin: false });
  const cookie = res.headers.get('set-cookie');
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/pay/api', 'Max-Age=2592000']) assert.ok(cookie.includes(flag), flag);

  const me = await get('me', { cookie: cookie.split(';')[0] });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, 'asha@example.com');
  assert.deepEqual(me.body.purchases, []);
  assert.equal(me.body.products.hovercat.owned, false);
});

test('a session cookie that was altered or made up signs nobody in', async () => {
  const cookie = await as(asha);
  const [name, value] = cookie.split('=');
  const [payload, signature] = value.split('.');
  const other = Buffer.from(JSON.stringify({ s: owner.sub, e: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
  const forged = [
    `${name}=${other}.${signature}`, // someone else's id under Asha's signature
    `${name}=${payload}.${signature.slice(0, -2)}xx`,
    `${name}=${payload}`,
    `${name}=${other}.${crypto.createHmac('sha256', 'a guess').update(other).digest('base64url')}`,
    '',
  ];
  for (const c of forged) assert.equal((await get('me', { cookie: c })).status, 401, c);
  assert.equal((await get('me', { cookie })).status, 200);
});

test('signing out clears the cookie', async () => {
  const res = await post('auth/signout', {}, { cookie: await as(asha) });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('set-cookie'), /kl_session=; Max-Age=0/);
});

test('a request that changes something must come from our own pages', async () => {
  const cookie = await as(asha);
  for (const origin of ['https://evil.example', 'https://krylabs.test.evil.example', null]) {
    assert.equal((await post('buy', { product: 'hovercat' }, { cookie, origin })).status, 403, String(origin));
    assert.equal((await post('cashback', { url: 'https://youtu.be/abc' }, { cookie, origin })).status, 403, String(origin));
    assert.equal((await post('auth/google', { credential: idToken(asha) }, { origin })).status, 403, String(origin));
    assert.equal((await post('admin/claim', { id: 'cb_x', action: 'approve' }, { cookie: await as(owner), origin })).status, 403, String(origin));
  }
  assert.equal(created.length, 0);
});

// ------------------------------------------------------------------ builds

test('nothing can be bought, or downloaded, before a build is published', async () => {
  const cookie = await as(asha);
  const res = await post('buy', { product: 'hovercat' }, { cookie });
  assert.equal(res.status, 503);
  assert.match(res.body.error, /not on sale yet/);
  assert.equal(created.length, 0);
  assert.equal((await post('buy', { product: 'hovercat' })).status, 401);
  assert.equal((await post('buy', { product: 'constructor' }, { cookie })).status, 400);
});

test('only the owner can upload a build, and only a whole disk image is kept', async () => {
  const q = 'product=hovercat&version=1.0.0';
  assert.equal((await upload(build1, q, {})).status, 403); // no cookie and no Origin
  assert.equal((await upload(build1, q, { Authorization: 'Bearer not-the-token-0123456789abcdef0123456789' })).status, 403);
  assert.equal((await upload(build1, q, {}, { cookie: await as(asha), origin: ORIGIN })).status, 403);

  const notDmg = crypto.randomBytes(50_000);
  const bad = await upload(notDmg, q);
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /not a macOS disk image/);

  const damaged = await upload(build1, q, { Authorization: `Bearer ${RELEASE_TOKEN}`, 'X-Sha256': sha256(build2) });
  assert.equal(damaged.status, 400);
  assert.match(damaged.body.error, /does not match its SHA-256/);

  assert.equal((await upload(build1, 'product=hovercat&version=../../etc')).status, 400);
  assert.equal((await upload(build1, 'product=nope&version=1.0.0')).status, 400);

  // Nothing above left a file behind.
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'releases')), []);

  const ok = await upload(build1, q);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual({ version: ok.body.build.version, size: ok.body.build.size, sha256: ok.body.build.sha256 }, { version: '1.0.0', size: build1.length, sha256: sha256(build1) });
  assert.equal(ok.body.published, false);
  assert.equal(ok.body.current, null);
  assert.equal(sha256(fs.readFileSync(path.join(dataDir, 'releases', 'hovercat', 'HoverCat-1.0.0.dmg'))), sha256(build1));

  const twice = await upload(build2, q);
  assert.equal(twice.status, 409);
  assert.equal((await get('store')).body.products.hovercat.on_sale, false);
});

test('the owner can upload from the admin page too, signed in with Google', async () => {
  const res = await upload(build2, 'product=hovercat&version=0.9.0', { 'X-Sha256': sha256(build2) }, { cookie: await as(owner), origin: ORIGIN });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.build.by, 'owner@krylabs.test');
});

test('a build goes on sale when it is published, and the one on sale cannot be deleted', async () => {
  const cookie = await as(owner);
  assert.equal((await post('admin/release', { product: 'hovercat', version: '1.0.0', action: 'publish' }, { cookie: await as(asha) })).status, 403);
  assert.equal((await post('admin/release', { product: 'hovercat', version: '7.7.7', action: 'publish' }, { cookie })).status, 404);

  const res = await post('admin/release', { product: 'hovercat', version: '1.0.0', action: 'publish' }, { cookie });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.current, '1.0.0');
  const shop = (await get('store')).body.products.hovercat;
  assert.deepEqual([shop.on_sale, shop.version, shop.size], [true, '1.0.0', build1.length]);

  assert.equal((await post('admin/release', { product: 'hovercat', version: '1.0.0', action: 'delete' }, { cookie })).status, 409);
  const gone = await post('admin/release', { product: 'hovercat', version: '0.9.0', action: 'delete' }, { cookie });
  assert.equal(gone.status, 200);
  assert.deepEqual(gone.body.builds.map((b) => b.version), ['1.0.0']);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'releases', 'hovercat')), ['HoverCat-1.0.0.dmg']);
});

// ------------------------------------------------------------------ buying and downloading

test('the download is refused to anyone who has not paid', async () => {
  const anon = await get('download/hovercat');
  assert.equal(anon.status, 401);
  const stranger = await get('download/hovercat', { cookie: await as(asha) });
  assert.equal(stranger.status, 403);
  assert.equal((await get('download/nope', { cookie: await as(asha) })).status, 404);

  // Someone following a link is sent where they can fix it, never to the file.
  const html = { Accept: 'text/html,application/xhtml+xml' };
  const a = await call('GET', 'download/hovercat', { headers: html, raw: true });
  assert.deepEqual([a.status, a.headers.get('location')], [302, '/account/']);
  const b = await call('GET', 'download/hovercat', { headers: html, cookie: await as(asha), raw: true });
  assert.deepEqual([b.status, b.headers.get('location')], [302, '/hovercat/']);
});

test('buying makes one order, in rupees, at the price the server sets', async () => {
  const cookie = await as(asha);
  const before = created.length;
  const res = await post('buy', { product: 'hovercat', amount: 1, currency: 'USD' }, { cookie });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { id: created.at(-1).id, amount: PRICE, currency: 'INR', key_id: KEY_ID, name: 'HoverCat', prefill: { name: 'Asha Rao', email: 'asha@example.com' } });
  assert.deepEqual(created.at(-1).notes, { source: 'krylabs.com/hovercat/', offer: 'hovercat', name: 'Asha Rao', email: 'asha@example.com' });

  // Pressing Buy again reopens the same order: two presses at once, or one after the other.
  const again = await Promise.all([post('buy', { product: 'hovercat' }, { cookie }), post('buy', { product: 'hovercat' }, { cookie })]);
  assert.deepEqual(again.map((r) => r.body.id), [res.body.id, res.body.id]);
  assert.equal(created.length, before + 1);

  // An order on its own opens nothing.
  assert.equal((await get('download/hovercat', { cookie })).status, 403);
});

test('two presses of Buy at the same moment still make one order', async () => {
  const cookie = await as(esha);
  const before = created.length;
  const both = await Promise.all([post('buy', { product: 'hovercat' }, { cookie }), post('buy', { product: 'hovercat' }, { cookie })]);
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  assert.equal(both[0].body.id, both[1].body.id);
  assert.equal(created.length, before + 1);
});

test('paying opens the download, byte for byte, to that account alone', async () => {
  const cookie = await as(asha);
  const order = (await post('buy', { product: 'hovercat' }, { cookie })).body;
  const paid = pay(order);
  const confirmed = await post('verify', paid);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.offer, 'hovercat');

  const me = (await get('me', { cookie })).body;
  assert.equal(me.products.hovercat.owned, true);
  assert.deepEqual(me.products.hovercat.release, { version: '1.0.0', size: build1.length, sha256: sha256(build1), at: me.products.hovercat.release.at });
  assert.equal(me.purchases.length, 1);
  assert.deepEqual(
    { ...me.purchases[0], at: null },
    { id: order.id, item: 'hovercat', name: 'HoverCat', amount: PRICE, currency: 'INR', at: null, payment_id: paid.razorpay_payment_id, refunded: 0, state: 'paid', download: true },
  );

  const file = await call('GET', 'download/hovercat', { cookie, raw: true });
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'application/x-apple-diskimage');
  assert.equal(file.headers.get('content-disposition'), 'attachment; filename="HoverCat-1.0.0.dmg"');
  assert.equal(file.headers.get('cache-control'), 'private, no-store');
  assert.equal(Number(file.headers.get('content-length')), build1.length);
  assert.equal(sha256(Buffer.from(await file.arrayBuffer())), sha256(build1));

  // A resumed download gets exactly the part it asks for.
  const part = await call('GET', 'download/hovercat', { cookie, raw: true, headers: { Range: 'bytes=1000-1999' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 1000-1999/${build1.length}`);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), build1.subarray(1000, 2000));
  const tail = await call('GET', 'download/hovercat', { cookie, raw: true, headers: { Range: 'bytes=-512' } });
  assert.equal(Buffer.from(await tail.arrayBuffer()).subarray(0, 4).toString(), 'koly');
  assert.equal((await call('GET', 'download/hovercat', { cookie, raw: true, headers: { Range: `bytes=${build1.length}-` } })).status, 416);

  // Owning it once is enough, and it is still closed to everyone else.
  const second = await post('buy', { product: 'hovercat' }, { cookie });
  assert.deepEqual([second.status, second.body.owned], [409, true]);
  assert.equal((await get('download/hovercat', { cookie: await as(ben) })).status, 403);
  assert.equal((await get('download/hovercat')).status, 401);
});

test('a payment the page never confirmed still opens the download, through the webhook', async () => {
  const cookie = await as(ben);
  const order = (await post('buy', { product: 'hovercat' }, { cookie })).body;
  const paid = pay(order);
  assert.equal((await get('download/hovercat', { cookie })).status, 403);
  // The buyer closed the tab. Razorpay's webhook is the only word that arrives.
  payments.get(paid.razorpay_payment_id).status = 'authorized';
  assert.equal((await webhook('payment.authorized', { ...payments.get(paid.razorpay_payment_id) })).status, 200);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(payments.get(paid.razorpay_payment_id).status, 'captured');
  assert.equal((await hovercat(ben)).owned, true);
  assert.equal((await get('download/hovercat', { cookie })).status, 200);
});

test('a payment nobody told us about is found when its buyer comes back', async () => {
  const cookie = await as(chitra);
  const order = (await post('buy', { product: 'hovercat' }, { cookie })).body;
  pay(order); // paid at Razorpay, and then silence: no confirmation, no webhook
  const me = (await get('me', { cookie })).body;
  assert.equal(me.products.hovercat.owned, true);
  assert.equal(me.purchases.length, 1);
  assert.equal((await get('download/hovercat', { cookie })).status, 200);
});

test('an order that was never paid is not mistaken for a purchase', async () => {
  const cookie = await as(esha);
  const order = (await post('buy', { product: 'hovercat' }, { cookie })).body;
  // Someone else's payment id, signed for this order with the wrong key, proves nothing.
  const other = pay({ ...order, id: 'order_elsewhere' });
  const forged = await post('verify', { razorpay_order_id: order.id, razorpay_payment_id: other.razorpay_payment_id, razorpay_signature: sign(`${order.id}|${other.razorpay_payment_id}`, 'a guess') });
  assert.equal(forged.status, 400);
  // A failed payment on the right order does not count either.
  pay(order, { status: 'failed' });
  assert.equal((await hovercat(esha)).owned, false);
  assert.equal((await get('download/hovercat', { cookie })).status, 403);
});

// ------------------------------------------------------------------ the video cashback

test('a cashback claim needs a purchase and a link to a real post', async () => {
  const cookie = await as(asha);
  assert.equal((await post('cashback', { url: 'https://www.instagram.com/reel/Cabc123/' }, { cookie: await as(esha) })).status, 403);
  for (const url of ['', 'not a link', 'http://instagram.com/reel/x/', 'https://example.com/my-video', 'https://www.youtube.com/', 'https://instagram.com.evil.example/reel/x', 'https://x.com/' + 'a'.repeat(400)]) {
    const res = await post('cashback', { url }, { cookie });
    assert.deepEqual([res.status, res.body.field], [400, 'url'], url);
  }
  assert.deepEqual((await hovercat(asha)).cashback, { amount: HALF, currency: 'INR', state: 'open', url: null, platform: null, reason: null, at: null, decided_at: null, tries_left: 3 });

  const res = await post('cashback', { url: '  https://www.instagram.com/reel/Cabc123/  ' }, { cookie });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.cashback.state, res.body.cashback.platform, res.body.cashback.url, res.body.cashback.amount], ['pending', 'Instagram', 'https://www.instagram.com/reel/Cabc123/', HALF]);

  // One claim at a time, and one cashback per post.
  assert.equal((await post('cashback', { url: 'https://youtu.be/second' }, { cookie })).status, 409);
  const copy = await post('cashback', { url: 'https://www.instagram.com/reel/Cabc123/' }, { cookie: await as(ben) });
  assert.equal(copy.status, 409);
  assert.match(copy.body.error, /already been used/);
  // The same post is the same post, however its link is dressed.
  for (const url of ['https://instagram.com/reel/Cabc123', 'https://m.instagram.com/reel/Cabc123/?igsh=MWx5&utm_source=share#top']) {
    assert.equal((await post('cashback', { url }, { cookie: await as(ben) })).status, 409, url);
  }
  assert.equal(refunds.length, 0);
});

test('one purchase never has two claims waiting, however fast they are sent', async () => {
  const gita = { sub: '1007', email: 'gita@example.com', name: 'Gita Menon' };
  const { cookie } = await buyFor(gita);
  const sent = await Promise.all([1, 2, 3, 4, 5].map((n) => post('cashback', { url: `https://youtu.be/gita-video-${n}` }, { cookie })));
  assert.deepEqual(sent.map((r) => r.status).sort(), [200, 409, 409, 409, 409]);
  const waiting = (await get('admin', { cookie: await as(owner) })).body.claims.filter((c) => c.buyer.email === 'gita@example.com');
  assert.equal(waiting.length, 1);
  // Turned down here so the tests that follow find the claims they expect.
  await post('admin/claim', { id: waiting[0].id, action: 'reject', reason: 'Only here to prove a point.' }, { cookie: await as(owner) });
});

test('a refund of a second payment on the order does not take the download from the one who paid', async () => {
  const hari = { sub: '1008', email: 'hari@example.com', name: 'Hari Das' };
  const { cookie, order } = await buyFor(hari);
  // A UPI request approved late, after the card had already paid: Razorpay sends it back.
  const late = { id: 'pay_lateupi01', order_id: order.id, amount: PRICE, currency: 'INR', status: 'refunded', method: 'upi', amount_refunded: PRICE };
  payments.set(late.id, late);
  assert.equal((await webhook('refund.processed', late, { refund: { entity: { id: 'rfnd_late', amount: PRICE, payment_id: late.id } } })).status, 200);
  assert.equal((await hovercat(hari)).owned, true);
  assert.equal((await get('download/hovercat', { cookie })).status, 200);
  await stop(proc);
  await startServer();
  assert.equal((await get('download/hovercat', { cookie })).status, 200);
});

test('approving a claim refunds half the price to the payment, once', async () => {
  const admin = await as(owner);
  const list = (await get('admin', { cookie: admin })).body;
  const claim = list.claims.find((c) => c.buyer.email === 'asha@example.com');
  assert.deepEqual([claim.state, claim.cashback, claim.paid, claim.platform], ['pending', HALF, PRICE, 'Instagram']);

  // Not the buyer, and not anyone without the owner's account.
  assert.equal((await post('admin/claim', { id: claim.id, action: 'approve' }, { cookie: await as(asha) })).status, 403);
  assert.equal((await post('admin/claim', { id: claim.id, action: 'approve' })).status, 401);
  assert.equal((await get('admin', { cookie: await as(asha) })).status, 403);
  assert.equal((await post('admin/claim', { id: 'cb_nope', action: 'approve' }, { cookie: admin })).status, 404);

  // Razorpay refusing (no balance, say) leaves the claim waiting, with its reason shown.
  failRefund = 'Your account does not have enough balance to carry out the refund operation.';
  const refused = await post('admin/claim', { id: claim.id, action: 'approve' }, { cookie: admin });
  assert.equal(refused.status, 502);
  assert.match(refused.body.error, /enough balance/);
  failRefund = null;
  assert.equal((await hovercat(asha)).cashback.state, 'pending');

  // Two presses of Approve make one refund.
  const both = await Promise.all([post('admin/claim', { id: claim.id, action: 'approve' }, { cookie: admin }), post('admin/claim', { id: claim.id, action: 'approve' }, { cookie: admin })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal(refunds.length, 1);
  assert.deepEqual([refunds[0].amount, refunds[0].payment_id, refunds[0].notes.claim], [HALF, claim.payment_id, claim.id]);
  assert.equal((await post('admin/claim', { id: claim.id, action: 'approve' }, { cookie: admin })).status, 409);
  assert.equal(refunds.length, 1);

  const mine = (await get('me', { cookie: await as(asha) })).body;
  assert.equal(mine.products.hovercat.cashback.state, 'paid');
  assert.deepEqual([mine.purchases[0].state, mine.purchases[0].refunded], ['part_refunded', HALF]);
  // Half back is a reward, not a return: the cat stays.
  assert.equal(mine.products.hovercat.owned, true);
  assert.equal((await get('download/hovercat', { cookie: await as(asha) })).status, 200);
  assert.equal((await post('cashback', { url: 'https://youtu.be/another' }, { cookie: await as(asha) })).status, 409);
});

test('a rejected claim says why, and the buyer can send another post', async () => {
  const admin = await as(owner);
  const cookie = await as(ben);
  await post('cashback', { url: 'https://youtu.be/bens-video' }, { cookie });
  const claim = (await get('admin', { cookie: admin })).body.claims.find((c) => c.state === 'pending');
  assert.equal((await post('admin/claim', { id: claim.id, action: 'reject', reason: ' ' }, { cookie: admin })).status, 400);
  const res = await post('admin/claim', { id: claim.id, action: 'reject', reason: 'The video is private. Make it public and send it again.' }, { cookie: admin });
  assert.equal(res.status, 200);
  const cb = (await hovercat(ben)).cashback;
  assert.deepEqual([cb.state, cb.reason, cb.tries_left], ['rejected', 'The video is private. Make it public and send it again.', 2]);
  assert.equal(refunds.length, 1);

  const again = await post('cashback', { url: 'https://youtu.be/bens-video' }, { cookie });
  assert.equal(again.status, 200);
  assert.equal(again.body.cashback.state, 'pending');
});

test('a refund whose record was lost is not sent a second time', async () => {
  const admin = await as(owner);
  const claim = (await get('admin', { cookie: admin })).body.claims.find((c) => c.state === 'pending');
  // As if an earlier approve reached Razorpay and the service died before writing it down.
  const payment = payments.get(claim.payment_id);
  refunds.push({ id: 'rfnd_lost', payment_id: payment.id, amount: HALF, notes: { claim: claim.id }, status: 'processed' });
  payment.amount_refunded = HALF;
  const before = refunds.length;
  const res = await post('admin/claim', { id: claim.id, action: 'approve' }, { cookie: admin });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.claim.state, res.body.claim.refund_id], ['paid', 'rfnd_lost']);
  assert.equal(refunds.length, before);
});

test('a claim is not paid on top of a refund made by hand', async () => {
  const admin = await as(owner);
  const cookie = await as(chitra);
  await post('cashback', { url: 'https://www.tiktok.com/@chitra/video/123' }, { cookie });
  const claim = (await get('admin', { cookie: admin })).body.claims.find((c) => c.state === 'pending');
  payments.get(claim.payment_id).amount_refunded = 100_00; // the owner refunded ₹100 in Razorpay's dashboard
  const before = refunds.length;
  const res = await post('admin/claim', { id: claim.id, action: 'approve' }, { cookie: admin });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /already been refunded/);
  assert.equal(refunds.length, before);
});

test('a purchase refunded in full no longer opens the download', async () => {
  const cookie = await as(chitra);
  assert.equal((await get('download/hovercat', { cookie })).status, 200);
  const payment = [...payments.values()].find((p) => p.order_id === (created.find((o) => o.notes.email === 'chitra@example.com').id));
  Object.assign(payment, { status: 'refunded', amount_refunded: PRICE });
  assert.equal((await webhook('refund.processed', { ...payment }, { refund: { entity: { id: 'rfnd_full', amount: PRICE, payment_id: payment.id } } })).status, 200);
  const me = (await get('me', { cookie })).body;
  assert.equal(me.products.hovercat.owned, false);
  assert.deepEqual([me.purchases[0].state, me.purchases[0].download], ['refunded', false]);
  assert.equal((await get('download/hovercat', { cookie })).status, 403);
  // A webhook that is not Razorpay's changes nothing.
  const raw = JSON.stringify({ event: 'refund.processed', payload: { payment: { entity: { ...payments.values().next().value, amount_refunded: PRICE } } } });
  const forged = await call('POST', 'webhook', { body: Buffer.from(raw), origin: null, headers: { 'x-razorpay-signature': sign(raw, 'a guess') } });
  assert.equal(forged.status, 400);
  assert.equal((await hovercat(asha)).owned, true);
});

test('a full refund made in Razorpay closes the download even when no webhook says so', async () => {
  const person = { sub: '1006', email: 'farid@example.com', name: 'Farid Khan' };
  const { cookie, paymentId } = await buyFor(person);
  // Refunded by hand in Razorpay's dashboard, on an account whose webhook sends no refund events.
  Object.assign(payments.get(paymentId), { status: 'refunded', amount_refunded: PRICE });
  assert.equal((await get('download/hovercat', { cookie })).status, 403);
  const me = (await get('me', { cookie })).body;
  assert.deepEqual([me.products.hovercat.owned, me.purchases[0].state], [false, 'refunded']);
  // And it stays closed after a restart, without asking Razorpay again.
  payments.get(paymentId).amount_refunded = 0;
  await stop(proc);
  await startServer();
  assert.equal((await get('download/hovercat', { cookie })).status, 403);
});

// ------------------------------------------------------------------ the rest of the account

test('a buyer who came through another buyer\'s link is counted for them', async () => {
  const share = (await hovercat(asha)).share;
  assert.match(share.url, /^https:\/\/krylabs\.test\/hovercat\/\?via=[a-f0-9]{10}$/);
  assert.equal(share.bought, 0);
  const via = new URL(share.url).searchParams.get('via');

  await buyFor(dev, { via });
  assert.equal(created.at(-1).notes.via, via);
  assert.equal((await hovercat(asha)).share.bought, 1);

  // Your own link, or a made-up one, credits nobody.
  const devVia = new URL((await hovercat(dev)).share.url).searchParams.get('via');
  assert.notEqual(devVia, via);
  const cookie = await as(esha);
  const order = await post('buy', { product: 'hovercat', via: 'ffffffffff' }, { cookie });
  assert.equal(created.find((o) => o.id === order.body.id).notes.via, undefined);
});

test('an offer paid for before accounts existed shows under the same email', async () => {
  const order = (await post('order', { offer: 'call', name: 'Asha Rao', email: 'Asha@Example.com', phone: '' })).body;
  const paid = pay({ ...order, currency: 'USD' });
  assert.equal((await post('verify', paid)).status, 200);
  const me = (await get('me', { cookie: await as(asha) })).body;
  assert.deepEqual(me.purchases.map((p) => [p.item, p.currency, p.download]).sort(), [['call', 'USD', false], ['hovercat', 'INR', true]]);
  assert.equal((await get('me', { cookie: await as(ben) })).body.purchases.some((p) => p.item === 'call'), false);
});

test('the owner sees sales, claims and builds; nobody else does', async () => {
  assert.equal((await get('admin')).status, 401);
  assert.equal((await get('admin', { cookie: await as(ben) })).status, 403);
  const res = await get('admin', { cookie: await as(owner) });
  assert.equal(res.status, 200);
  assert.equal(res.body.totals.INR.count, 7);
  assert.equal(res.body.totals.INR.paid, 7 * PRICE);
  assert.equal(res.body.releases.hovercat.current, '1.0.0');
  assert.ok(res.body.releases.hovercat.downloads >= 4);
  assert.deepEqual(res.body.claims.map((c) => c.state).filter((s) => s === 'paid').length, 2);
  assert.equal(res.body.sales.find((s) => s.buyer.email === 'dev@example.com').via.length, 10);
  assert.equal((await get('me', { cookie: await as(owner) })).body.user.admin, true);
});

test('a restart forgets nothing: accounts, purchases, claims and builds', async () => {
  const before = { asha: await get('me', { cookie: await as(asha) }), ben: await get('me', { cookie: await as(ben) }), chitra: await get('me', { cookie: await as(chitra) }), admin: await get('admin', { cookie: await as(owner) }) };
  await stop(proc);
  await startServer();
  const after = { asha: await get('me', { cookie: await as(asha) }), ben: await get('me', { cookie: await as(ben) }), chitra: await get('me', { cookie: await as(chitra) }), admin: await get('admin', { cookie: await as(owner) }) };
  for (const who of ['asha', 'ben', 'chitra', 'admin']) assert.deepEqual(after[who].body, before[who].body, who);
  assert.equal(after.chitra.body.products.hovercat.owned, false);
  assert.equal((await get('store')).body.products.hovercat.version, '1.0.0');

  const cookie = await as(asha);
  const file = await call('GET', 'download/hovercat', { cookie, raw: true });
  assert.equal(sha256(Buffer.from(await file.arrayBuffer())), sha256(build1));
  // And what was settled stays settled.
  const paidClaim = after.admin.body.claims.find((c) => c.state === 'paid');
  assert.equal((await post('admin/claim', { id: paidClaim.id, action: 'approve' }, { cookie: await as(owner) })).status, 409);
});

test('a newer build replaces the download once it is published', async () => {
  const res = await upload(build2, 'product=hovercat&version=1.1.0&publish=1');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.published, res.body.current], [true, '1.1.0']);
  const file = await call('GET', 'download/hovercat', { cookie: await as(asha), raw: true });
  assert.equal(file.headers.get('content-disposition'), 'attachment; filename="HoverCat-1.1.0.dmg"');
  assert.equal(sha256(Buffer.from(await file.arrayBuffer())), sha256(build2));
});

test('a build whose file has gone missing is not offered as a download', async () => {
  fs.renameSync(path.join(dataDir, 'releases', 'hovercat', 'HoverCat-1.1.0.dmg'), path.join(dataDir, 'held.dmg'));
  assert.equal((await get('download/hovercat', { cookie: await as(asha) })).status, 503);
  const res = await post('admin/release', { product: 'hovercat', version: '1.1.0', action: 'publish' }, { cookie: await as(owner) });
  assert.equal(res.status, 409);
  fs.renameSync(path.join(dataDir, 'held.dmg'), path.join(dataDir, 'releases', 'hovercat', 'HoverCat-1.1.0.dmg'));
  assert.equal((await get('download/hovercat', { cookie: await as(asha) })).status, 200);
});

test('a purchase made on live keys is not a purchase on test keys', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krylabs-store-mode-'));
  const line = (o) => JSON.stringify({ at: '2026-12-01T10:00:00.000Z', ...o }) + '\n';
  fs.writeFileSync(
    path.join(dir, 'invoice-payments.jsonl'),
    line({ event: 'user.seen', sub: asha.sub, email: asha.email, name: asha.name }) +
      line({ event: 'order.created', mode: 'live', order_id: 'order_live1', offer: 'hovercat', amount: PRICE, currency: 'INR', user: asha.sub, email: asha.email }) +
      line({ event: 'verify.ok', order_id: 'order_live1', payment_id: 'pay_live1', offer: 'hovercat', status: 'captured' }) +
      line({ event: 'user.seen', sub: ben.sub, email: ben.email, name: ben.name }) +
      line({ event: 'order.created', mode: 'test', order_id: 'order_test1', offer: 'hovercat', amount: PRICE, currency: 'INR', user: ben.sub, email: ben.email }) +
      line({ event: 'verify.ok', order_id: 'order_test1', payment_id: 'pay_test1', offer: 'hovercat', status: 'captured' }),
  );
  const { child, url } = await start({ DATA_DIR: dir });
  try {
    assert.deepEqual((await get('me', { at: url, cookie: await as(asha) })).body.purchases, []);
    assert.equal((await get('me', { at: url, cookie: await as(ben) })).body.purchases.length, 1);
  } finally {
    await stop(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('without Google set up the account routes are off, and /pay/ carries on', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krylabs-store-off-'));
  const { child, url } = await start({ DATA_DIR: dir, GOOGLE_CLIENT_ID: '', SESSION_SECRET: '' });
  try {
    assert.equal((await get('health', { at: url })).body.accounts, false);
    assert.equal((await get('store', { at: url })).body.accounts, false);
    for (const [method, route] of [['GET', 'me'], ['POST', 'buy'], ['POST', 'auth/google'], ['GET', 'download/hovercat'], ['GET', 'admin']]) {
      assert.equal((await call(method, route, { at: url, body: method === 'POST' ? {} : undefined })).status, 503, route);
    }
    assert.equal((await post('order', { offer: 'audit', name: 'Asha Rao', email: 'asha@example.com', phone: '' }, { at: url })).status, 200);
    assert.equal((await get('nope', { at: url })).status, 404);
  } finally {
    await stop(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
