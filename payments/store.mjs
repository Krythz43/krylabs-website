// Accounts, and what is bought from one: Google sign-in, a buyer's purchases, HoverCat's
// download, its video cashback, and the owner's own routes (review a claim, upload a build).
//
// payments/server.mjs owns the ledger, the orders and every call to Razorpay, and hands them in
// as `ctx`. This file adds the routes and the state that hang off them. Like the rest of the
// service it has no dependencies, and everything it knows is rebuilt from the ledger on start.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PRODUCTS, productFor, itemFor, rupees, cashbackFor, CASHBACK, tidyPost, postProblem, postKey, platformOf, VERSION } from './rules.mjs';
import { makeGoogleVerifier } from './google.mjs';
import { makeSessions } from './session.mjs';

// Cloudflare refuses a request body over 100 MB, so a bigger build could never arrive this way.
const MAX_BUILD = 95 * 1024 * 1024;
// An order nobody finished is offered again for this long, so a second press of Buy reopens
// the same order instead of making a second one that could also be paid.
const OPEN_FOR = 30 * 60_000;
// How often an unfinished order may be checked against Razorpay when its buyer looks at their account.
const SETTLE_EVERY = 30_000;
// How often a paid order is checked against Razorpay for a refund made outside this service.
const RECHECK_EVERY = 10 * 60_000;

export function makeStore(ctx) {
  const { env, orders, newOrder, markCaptured, record, rzp, json, readJson, badBody, rateLimited, visitorOf, safeEqual, captureIfAuthorized, matchesOrder, KEY_ID, MODE, DATA_DIR } = ctx;

  const CLIENT_ID = env.GOOGLE_CLIENT_ID || '';
  const SECRET = env.SESSION_SECRET || '';
  const enabled = Boolean(CLIENT_ID && SECRET);
  if (CLIENT_ID && SECRET.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters.');
  const ORIGINS = new Set((env.SITE_ORIGINS || 'https://krylabs.com,https://www.krylabs.com').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean));
  const SITE = [...ORIGINS][0];
  const ADMINS = new Set((env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  // For `make publish` on the Mac that builds the app: lets it upload without a browser.
  const RELEASE_TOKEN = (env.RELEASE_TOKEN || '').length >= 32 ? env.RELEASE_TOKEN : '';
  const CONTACT = env.CONTACT_EMAIL || 'info.krylabs@gmail.com';

  const sessions = enabled ? makeSessions({ secret: SECRET }) : null;
  const verifyGoogle = enabled ? makeGoogleVerifier({ clientId: CLIENT_ID, certsUrl: env.GOOGLE_CERTS_URL || undefined }) : null;

  const RELEASES = path.join(DATA_DIR, 'releases');
  fs.mkdirSync(RELEASES, { recursive: true });
  // An upload that was cut off by a restart leaves its temporary file behind.
  for (const f of fs.readdirSync(RELEASES)) if (f.startsWith('.upload-')) fs.rmSync(path.join(RELEASES, f), { force: true });

  // ---------------------------------------------------------------- state
  const users = new Map(); // sub -> { sub, email, name, picture, at }
  const codes = new Map(); // share code -> sub
  const claims = new Map(); // claim id -> { id, user, order_id, url, platform, state, at, decided_at, reason, refund_id, amount, by, busy }
  const releases = new Map(); // product id -> { current: version | null, builds: Map(version -> build) }
  const downloads = new Map(); // product id -> count
  const buying = new Map(); // "sub product" -> the order being made, so two presses share one

  // A buyer's share link carries a short code instead of their account id. It is derived, not
  // stored, so it survives a restart and cannot be turned back into the id.
  const codeOf = (sub) => crypto.createHmac('sha256', SECRET).update(`via:${sub}`).digest('hex').slice(0, 10);
  const addUser = (u) => {
    users.set(u.sub, u);
    if (enabled) codes.set(codeOf(u.sub), u.sub);
  };
  const releaseOf = (id) => {
    if (!releases.has(id)) releases.set(id, { current: null, builds: new Map() });
    return releases.get(id);
  };
  const fileOf = (id, version) => path.join(RELEASES, id, `${PRODUCTS[id].file}-${version}.dmg`);
  /** The build on sale, or null: published, and its file still where it was put. */
  const currentBuild = (id) => {
    const rel = releases.get(id);
    return (rel?.current && rel.builds.get(rel.current)) || null;
  };

  const fullyRefunded = (o) => o.refunded >= o.amount;
  /** The paid order that makes this account an owner of the product, or null. */
  const owned = (sub, id) => {
    for (const o of orders.values()) if (o.offer === id && o.user === sub && o.captured && !fullyRefunded(o)) return o;
    return null;
  };
  const claimsOf = (orderId) => [...claims.values()].filter((c) => c.order_id === orderId);
  const isAdmin = (u) => Boolean(u && ADMINS.has(u.email));

  /** Called by server.mjs for every ledger line, after it has rebuilt the orders. */
  function replay(e) {
    switch (e.event) {
      case 'user.seen':
        addUser({ sub: e.sub, email: e.email, name: e.name, picture: e.picture ?? '', at: e.at });
        break;
      case 'claim.created':
        claims.set(e.claim_id, { id: e.claim_id, user: e.user, order_id: e.order_id, url: e.url, platform: e.platform, state: 'pending', at: e.at });
        break;
      case 'claim.paid': {
        const c = claims.get(e.claim_id);
        if (c) Object.assign(c, { state: 'paid', decided_at: e.at, refund_id: e.refund_id, amount: e.amount, by: e.by });
        const o = orders.get(e.order_id);
        if (o) o.refunded = Math.max(o.refunded, e.refunded ?? e.amount ?? 0);
        break;
      }
      case 'claim.rejected': {
        const c = claims.get(e.claim_id);
        if (c) Object.assign(c, { state: 'rejected', decided_at: e.at, reason: e.reason, by: e.by });
        break;
      }
      case 'release.uploaded':
        releaseOf(e.product).builds.set(e.version, { version: e.version, size: e.size, sha256: e.sha256, at: e.at, by: e.by });
        break;
      case 'release.published':
        releaseOf(e.product).current = e.version;
        break;
      case 'release.deleted':
        releaseOf(e.product).builds.delete(e.version);
        break;
      case 'refund.seen': {
        const o = orders.get(e.order_id);
        if (o) o.refunded = Math.max(o.refunded, e.refunded ?? 0);
        break;
      }
      case 'download':
        downloads.set(e.product, (downloads.get(e.product) ?? 0) + 1);
        break;
    }
  }

  // ---------------------------------------------------------------- who is asking
  // A browser names the page a request came from in Origin on every POST and PUT. Requiring
  // ours means another site cannot make a signed-in visitor's browser act for them.
  const fromOurPages = (req) => ORIGINS.has(String(req.headers.origin || ''));
  const userOf = (req) => {
    const sub = sessions.read(req.headers.cookie);
    return (sub && users.get(sub)) || null;
  };
  /** The signed-in account behind a request that changes something, or null once it has been refused. */
  function actor(req, res) {
    if (!fromOurPages(req)) return void json(res, 403, { error: 'This request did not come from krylabs.com.' });
    const u = userOf(req);
    if (!u) return void json(res, 401, { error: 'Sign in first.' });
    return u;
  }
  /** The owner, for the admin routes: `{ by }`, or null once refused. */
  function owner(req, res, { token = false, read = false } = {}) {
    const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''))?.[1];
    if (bearer !== undefined) {
      if (token && RELEASE_TOKEN && safeEqual(bearer, RELEASE_TOKEN)) return { by: 'release token' };
      return void json(res, 403, { error: 'That token does not open this.' });
    }
    if (!read && !fromOurPages(req)) return void json(res, 403, { error: 'This request did not come from krylabs.com.' });
    const u = userOf(req);
    if (!u) return void json(res, 401, { error: 'Sign in first.' });
    if (!isAdmin(u)) return void json(res, 403, { error: 'This account is not an owner of the store.' });
    return { by: u.email };
  }

  const publicUser = (u) => ({ name: u.name, email: u.email, picture: u.picture, admin: isAdmin(u) });
  const sameEmail = (a, b) => Boolean(a && b) && a.trim().toLowerCase() === b.trim().toLowerCase();

  // ---------------------------------------------------------------- public facts
  // GET /pay/api/store: what the pages need before anyone signs in. No secrets: a Google client
  // id is public by design, like Razorpay's key id.
  function storeInfo(res) {
    const products = {};
    for (const [id, p] of Object.entries(PRODUCTS)) {
      const b = currentBuild(id);
      products[id] = {
        name: p.name,
        amount: p.paise,
        currency: p.currency,
        cashback: cashbackFor(p.paise),
        on_sale: Boolean(b),
        version: b?.version ?? null,
        size: b?.size ?? null,
      };
    }
    json(res, 200, { accounts: enabled, google_client_id: CLIENT_ID || null, mode: MODE, products });
  }

  // ---------------------------------------------------------------- sign-in
  // POST /pay/api/auth/google: { credential } → a session cookie. The credential is the ID token
  // Google's button gave the page; google.mjs checks Google signed it for this site.
  async function signIn(req, res) {
    if (!fromOurPages(req)) return json(res, 403, { error: 'This request did not come from krylabs.com.' });
    if (rateLimited('signin', visitorOf(req))) return json(res, 429, { error: 'Too many attempts. Wait a minute and try again.' });
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return badBody(res, err);
    }
    let g;
    try {
      g = await verifyGoogle(body.credential);
    } catch (err) {
      console.error(err.message);
      const down = err.why === 'could not fetch the signing keys';
      return json(res, down ? 503 : 401, { error: down ? 'Could not reach Google to check the sign-in. Try again in a minute.' : 'Google did not confirm that sign-in. Try again.' });
    }
    const before = users.get(g.sub);
    const user = { ...g, at: before?.at ?? new Date().toISOString() };
    // Written on the first sign-in and when Google's details change, not on every visit.
    if (!before || before.email !== g.email || before.name !== g.name || before.picture !== g.picture) {
      if (!(await record('user.seen', { at: user.at, sub: g.sub, email: g.email, name: g.name, picture: g.picture }))) {
        return json(res, 503, { error: 'Sign-in is down for a moment. Please try again shortly.' });
      }
    }
    addUser(user);
    res.setHeader('Set-Cookie', sessions.set(user.sub));
    json(res, 200, { user: publicUser(user) });
  }

  // POST /pay/api/auth/signout
  function signOut(req, res) {
    if (!fromOurPages(req)) return json(res, 403, { error: 'This request did not come from krylabs.com.' });
    res.setHeader('Set-Cookie', sessions.clear());
    json(res, 200, { ok: true });
  }

  // ---------------------------------------------------------------- the account
  // A payment can land without this service hearing: the buyer's tab closed before the page
  // confirmed, and the webhook was late or lost. So an unfinished order is checked with Razorpay
  // itself when its buyer comes back. Resolves to true when the order turns out to be paid.
  async function settle(order) {
    if (order.captured) return true;
    if (order.settling) return order.settling;
    if (Date.now() - (order.settled_at ?? 0) < SETTLE_EVERY) return false;
    order.settled_at = Date.now();
    order.settling = (async () => {
      try {
        const { items = [] } = await rzp(`/orders/${encodeURIComponent(order.id)}/payments`);
        const paid = items.find((p) => p.status === 'captured' && matchesOrder(p, order)) ?? items.find((p) => p.status === 'authorized' && matchesOrder(p, order));
        if (!paid) return false;
        const after = await captureIfAuthorized(paid, order);
        if (after.status !== 'captured' || !order.captured) return false;
        if (!(await record('settled', { order_id: order.id, payment_id: after.id, offer: order.offer, status: after.status, amount: after.amount, paid_at: order.paid_at }))) {
          console.error(`LEDGER: settled for ${order.id} (${after.id}) was not written`);
        }
        return true;
      } catch (err) {
        console.error(`settling ${order.id} failed:`, err.message);
        return false;
      } finally {
        order.settling = null;
      }
    })();
    return order.settling;
  }
  /** The newest order this account started for the product and has not paid, if it is recent enough. */
  // A refund made by hand in Razorpay's dashboard reaches this service through the webhook, if
  // the webhook is set to send refund events. So that a full refund closes the download either
  // way, a paid order is also checked with Razorpay itself now and then, when its buyer comes
  // for the download or opens their account. Razorpay being unreachable changes nothing.
  async function recheck(order) {
    if (!order?.captured || Date.now() - (order.checked_at ?? 0) < RECHECK_EVERY) return;
    order.checked_at = Date.now();
    try {
      const payment = await rzp(`/payments/${encodeURIComponent(order.captured)}`);
      const refunded = Number.isSafeInteger(payment.amount_refunded) ? payment.amount_refunded : 0;
      if (refunded > order.refunded) {
        order.refunded = refunded;
        await record('refund.seen', { order_id: order.id, payment_id: order.captured, refunded });
      }
    } catch (err) {
      console.error(`rechecking ${order.id} failed:`, err.message);
    }
  }

  const openOrder = (sub, id, within = OPEN_FOR) => {
    let newest = null;
    for (const o of orders.values()) {
      if (o.offer === id && o.user === sub && !o.captured && o.at && Date.now() - Date.parse(o.at) < within) newest = o;
    }
    return newest;
  };

  function purchasesOf(u) {
    const mine = [];
    for (const o of orders.values()) {
      // Offers bought before accounts existed carry the payer's email and no account.
      if (!o.captured || !(o.user === u.sub || (!o.user && sameEmail(o.email, u.email)))) continue;
      const item = itemFor(o.offer);
      mine.push({
        id: o.id,
        item: o.offer,
        name: item?.name ?? o.offer,
        amount: o.amount,
        currency: o.currency,
        at: o.paid_at ?? o.at ?? null,
        payment_id: o.captured,
        refunded: o.refunded,
        state: fullyRefunded(o) ? 'refunded' : o.refunded > 0 ? 'part_refunded' : 'paid',
        download: Boolean(productFor(o.offer) && o.user === u.sub && !fullyRefunded(o) && currentBuild(o.offer)),
      });
    }
    return mine.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }

  function cashbackOf(order) {
    const tries = claimsOf(order.id);
    const last = tries.at(-1);
    // Money already sent back outside a claim (a refund made by hand) closes the offer.
    const state = last?.state === 'paid' ? 'paid' : last?.state === 'pending' ? 'pending' : order.refunded > 0 ? 'closed' : last?.state === 'rejected' ? 'rejected' : 'open';
    return {
      amount: cashbackFor(order.amount),
      currency: order.currency,
      state,
      url: last?.url ?? null,
      platform: last?.platform ?? null,
      reason: last?.state === 'rejected' ? last.reason : null,
      at: last?.at ?? null,
      decided_at: last?.decided_at ?? null,
      tries_left: Math.max(0, CASHBACK.maxTries - tries.length),
    };
  }

  function productFacts(u, id) {
    const order = owned(u.sub, id);
    const b = currentBuild(id);
    let referred = 0;
    if (order) {
      const mine = codeOf(u.sub);
      for (const o of orders.values()) if (o.offer === id && o.captured && o.via === mine) referred += 1;
    }
    return {
      owned: Boolean(order),
      on_sale: Boolean(b),
      release: b ? { version: b.version, size: b.size, sha256: b.sha256, at: b.at } : null,
      cashback: order ? cashbackOf(order) : null,
      share: order ? { url: `${SITE}${PRODUCTS[id].page}?via=${codeOf(u.sub)}`, bought: referred } : null,
    };
  }

  // GET /pay/api/me: the signed-in account, what it has bought and what it can download.
  async function me(req, res) {
    const u = userOf(req);
    if (!u) return json(res, 401, { error: 'Not signed in.' });
    for (const id of Object.keys(PRODUCTS)) {
      // A day covers a bank transfer that took its time.
      const mine = owned(u.sub, id);
      if (mine) await recheck(mine);
      const open = !mine && openOrder(u.sub, id, 24 * 3600_000);
      if (open) await settle(open);
    }
    const products = Object.fromEntries(Object.keys(PRODUCTS).map((id) => [id, productFacts(u, id)]));
    json(res, 200, { user: publicUser(u), purchases: purchasesOf(u), products });
  }

  // ---------------------------------------------------------------- buying
  // POST /pay/api/buy: { product, via? } → a Razorpay order for it, in the buyer's name. The price
  // is the product's own, from rules.mjs. One account owns a product once.
  async function buy(req, res) {
    const u = actor(req, res);
    if (!u) return;
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return badBody(res, err);
    }
    const id = body.product;
    const product = productFor(id);
    if (!product) return json(res, 400, { error: 'That is not something sold here.' });
    if (!currentBuild(id)) return json(res, 503, { error: `${product.name} is not on sale yet.` });
    if (owned(u.sub, id)) return json(res, 409, { error: `You already own ${product.name}.`, owned: true });
    if (rateLimited('order', visitorOf(req))) return json(res, 429, { error: 'Too many attempts. Wait a minute and try again.' });

    const facts = (o) => ({ id: o.id, amount: o.amount, currency: o.currency, key_id: KEY_ID, name: product.name, prefill: { name: u.name, email: u.email } });
    const key = `${u.sub} ${id}`;
    if (buying.has(key)) {
      const o = await buying.get(key);
      return o ? json(res, 200, facts(o)) : json(res, 502, { error: 'Could not start the payment. Please try again in a minute.' });
    }

    const open = openOrder(u.sub, id);
    if (open) {
      // Paid already, but this service had not heard? Then there is nothing left to buy.
      open.settled_at = 0;
      if (await settle(open)) return json(res, 409, { error: `You already own ${product.name}.`, owned: true });
      return json(res, 200, facts(open));
    }

    // The buyer who sent them here, if the link they followed carried a real code that is not their own.
    const via = typeof body.via === 'string' && codes.has(body.via) && codes.get(body.via) !== u.sub ? body.via : undefined;
    const receipt = `krylabs_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const making = (async () => {
      try {
        const order = await rzp('/orders', {
          method: 'POST',
          body: JSON.stringify({
            amount: product.paise,
            currency: product.currency,
            receipt,
            notes: { source: `krylabs.com${product.page}`, offer: id, name: u.name, email: u.email, ...(via && { via }) },
          }),
        });
        const at = new Date().toISOString();
        const made = { at, mode: MODE, order_id: order.id, receipt, offer: id, amount: order.amount, currency: order.currency, name: u.name, email: u.email, user: u.sub, ...(via && { via }) };
        if (!(await record('order.created', made))) return null;
        const o = newOrder(order.id, order.amount, order.currency, id, { user: u.sub, email: u.email, name: u.name, via, at });
        orders.set(order.id, o);
        return o;
      } catch (err) {
        console.error('order failed:', err.message);
        void record('order.failed', { offer: id, amount: product.paise, error: err.message });
        return null;
      } finally {
        buying.delete(key);
      }
    })();
    buying.set(key, making);
    const o = await making;
    return o ? json(res, 200, facts(o)) : json(res, 502, { error: 'Could not start the payment. Please try again in a minute.' });
  }

  // ---------------------------------------------------------------- the download
  // GET /pay/api/download/<product>: the build, to an account that has paid for it and to no one
  // else. The file lives outside the site's folder, so there is no address that skips this check.
  async function download(req, res, id) {
    const product = productFor(id);
    // A person following a link gets sent somewhere useful; a script gets a status it can read.
    const browser = String(req.headers.accept || '').includes('text/html');
    const refuse = (status, error, to) => {
      if (!browser) return json(res, status, { error });
      res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' }).end();
    };
    if (!product) return json(res, 404, { error: 'Not found.' });
    const u = userOf(req);
    if (!u) return refuse(401, 'Sign in to download.', '/account/');
    await recheck(owned(u.sub, id));
    if (!owned(u.sub, id)) return refuse(403, `This account has not bought ${product.name}.`, product.page);
    const b = currentBuild(id);
    if (!b) return refuse(503, `${product.name} has no build to download yet.`, '/account/');
    if (rateLimited('download', u.sub)) return json(res, 429, { error: 'Too many downloads. Wait a minute and try again.' });

    const file = fileOf(id, b.version);
    let stat;
    try {
      stat = await fs.promises.stat(file);
    } catch {
      console.error(`DOWNLOAD: ${file} is missing`);
      return refuse(503, 'The download is missing on our side. Write to us and we will fix it.', '/account/');
    }

    // A download manager, or a browser resuming, asks for part of the file.
    let start = 0;
    let end = stat.size - 1;
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      const from = m && m[1] !== '' ? Number(m[1]) : null;
      const to = m && m[2] !== '' ? Number(m[2]) : null;
      if (!m || (from === null && to === null)) return res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
      if (from === null) start = Math.max(0, stat.size - to);
      else {
        start = from;
        if (to !== null) end = Math.min(to, stat.size - 1);
      }
      if (start > end || start >= stat.size) return res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
    }

    // Counted, and written down, once per download: not for a look at the headers, and not for
    // each part of one that is fetched in pieces.
    if (req.method === 'GET' && start === 0 && end === stat.size - 1) {
      downloads.set(id, (downloads.get(id) ?? 0) + 1);
      void record('download', { product: id, version: b.version, user: u.sub });
    }
    res.writeHead(range ? 206 : 200, {
      'Content-Type': 'application/x-apple-diskimage',
      'Content-Length': end - start + 1,
      'Content-Disposition': `attachment; filename="${product.file}-${b.version}.dmg"`,
      'Accept-Ranges': 'bytes',
      ...(range && { 'Content-Range': `bytes ${start}-${end}/${stat.size}` }),
      // Never kept by Cloudflare or a shared cache: the next person to ask must be checked too.
      'Cache-Control': 'private, no-store',
      ETag: `"${b.sha256.slice(0, 32)}"`,
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(file, { start, end });
    stream.on('error', (err) => {
      console.error('download stream failed:', err.message);
      res.destroy();
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }

  // ---------------------------------------------------------------- the cashback
  // POST /pay/api/cashback: { product, url } → a claim for the owner to look at. Nothing is
  // refunded here: a person checks the post first (see decide()).
  async function claim(req, res) {
    const u = actor(req, res);
    if (!u) return;
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return badBody(res, err);
    }
    const id = body.product ?? 'hovercat';
    const product = productFor(id);
    if (!product) return json(res, 400, { error: 'That is not something sold here.' });
    const order = owned(u.sub, id);
    if (!order) return json(res, 403, { error: `Buy ${product.name} first. The cashback is on your own purchase.` });

    const url = tidyPost(body.url);
    const problem = postProblem(url);
    if (problem) return json(res, 400, { error: problem, field: 'url' });
    if (rateLimited('claim', u.sub)) return json(res, 429, { error: 'Too many attempts. Wait a minute and try again.' });

    const tries = claimsOf(order.id);
    const last = tries.at(-1);
    if (last?.state === 'pending') return json(res, 409, { error: 'Your post is already being looked at.' });
    if (last?.state === 'paid') return json(res, 409, { error: 'Your cashback has already been paid.' });
    if (order.refunded > 0) return json(res, 409, { error: 'This purchase has already had money refunded, so there is no cashback left to claim.' });
    if (tries.length >= CASHBACK.maxTries) return json(res, 409, { error: `You have sent ${CASHBACK.maxTries} posts for this purchase. Write to ${CONTACT} and we will look again.` });
    // One post earns one cashback, whoever sends it in, and however its link is written.
    const key = postKey(url);
    for (const c of claims.values()) {
      if (postKey(c.url) === key && c.state !== 'rejected' && c.user !== u.sub) return json(res, 409, { error: 'That post has already been used for a cashback.' });
    }

    // Counted from this moment, before anything is awaited: a second request arriving while this
    // one is being written down finds a claim already waiting, so one purchase never has two.
    const c = { id: `cb_${crypto.randomBytes(5).toString('hex')}`, user: u.sub, order_id: order.id, url, platform: platformOf(url), state: 'pending', at: new Date().toISOString() };
    claims.set(c.id, c);
    if (!(await record('claim.created', { at: c.at, claim_id: c.id, user: c.user, order_id: c.order_id, url: c.url, platform: c.platform }))) {
      claims.delete(c.id);
      return json(res, 503, { error: 'Could not save that for a moment. Please try again shortly.' });
    }
    json(res, 200, { cashback: cashbackOf(order) });
  }

  // POST /pay/api/admin/claim: { id, action: 'approve' | 'reject', reason? }. Approving refunds
  // the cashback to the payment the buyer made, through Razorpay, and is the only place this
  // service sends money anywhere.
  async function decide(req, res) {
    const who = owner(req, res);
    if (!who) return;
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return badBody(res, err);
    }
    const c = typeof body.id === 'string' ? claims.get(body.id) : null;
    if (!c) return json(res, 404, { error: 'No such claim.' });
    if (c.state !== 'pending') return json(res, 409, { error: `This claim is already ${c.state}.` });
    if (c.busy) return json(res, 409, { error: 'This claim is being settled right now.' });
    const order = orders.get(c.order_id);

    if (body.action === 'reject') {
      const reason = String(body.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
      if (reason.length < 3) return json(res, 400, { error: 'Say why, in a few words. The buyer sees this.', field: 'reason' });
      const at = new Date().toISOString();
      if (!(await record('claim.rejected', { at, claim_id: c.id, order_id: c.order_id, reason, by: who.by }))) return json(res, 503, { error: 'Could not save that. Try again.' });
      Object.assign(c, { state: 'rejected', reason, decided_at: at, by: who.by });
      return json(res, 200, { claim: adminClaim(c) });
    }
    if (body.action !== 'approve') return json(res, 400, { error: 'Approve or reject.' });
    if (!order?.captured) return json(res, 409, { error: 'The purchase behind this claim has no captured payment.' });
    // One cashback for a purchase, whatever claims it has collected.
    if (claimsOf(order.id).some((other) => other.state === 'paid')) return json(res, 409, { error: 'This purchase has already had its cashback.' });
    if (order.settling_claim) return json(res, 409, { error: 'A claim on this purchase is being settled right now.' });

    // Held for the whole exchange with Razorpay, on the claim and on the purchase, so neither two
    // presses nor two claims on one purchase can refund twice.
    c.busy = true;
    order.settling_claim = true;
    try {
      const paymentId = order.captured;
      const amount = cashbackFor(order.amount);
      const payment = await rzp(`/payments/${encodeURIComponent(paymentId)}`);
      let refund;
      if ((payment.amount_refunded ?? 0) > 0) {
        // Money has already gone back on this payment. If it was this claim's refund (made
        // just before a crash, say), finish the paperwork. If not, a person has to look.
        const { items = [] } = await rzp(`/payments/${encodeURIComponent(paymentId)}/refunds`);
        refund = items.find((r) => r.notes?.claim === c.id);
        if (!refund) {
          if (payment.amount_refunded > order.refunded) {
            order.refunded = payment.amount_refunded;
            void record('refund.seen', { order_id: order.id, payment_id: paymentId, refunded: order.refunded });
          }
          return json(res, 409, { error: `${rupees(payment.amount_refunded)} has already been refunded on this payment outside this claim. Reject the claim, or settle it by hand in Razorpay.` });
        }
      } else {
        refund = await rzp(`/payments/${encodeURIComponent(paymentId)}/refund`, {
          method: 'POST',
          body: JSON.stringify({ amount, speed: 'normal', notes: { claim: c.id, reason: `${itemFor(order.offer)?.name ?? order.offer} video cashback`, post: c.url } }),
        });
      }
      order.refunded = Math.max(order.refunded, payment.amount_refunded ?? 0, refund.amount);
      Object.assign(c, { state: 'paid', refund_id: refund.id, amount: refund.amount, decided_at: new Date().toISOString(), by: who.by });
      // The money has moved either way. If this line is lost, the next approve finds the refund
      // by its claim id and does not send a second one.
      if (!(await record('claim.paid', { at: c.decided_at, claim_id: c.id, order_id: order.id, payment_id: paymentId, refund_id: refund.id, amount: refund.amount, refunded: order.refunded, by: who.by }))) {
        console.error(`LEDGER: claim.paid for ${c.id} (${refund.id}) was not written`);
      }
      return json(res, 200, { claim: adminClaim(c) });
    } catch (err) {
      console.error(`cashback for ${c.id} failed:`, err.message);
      return json(res, 502, { error: `Razorpay did not make the refund: ${err.message}` });
    } finally {
      c.busy = false;
      order.settling_claim = false;
    }
  }

  // ---------------------------------------------------------------- the owner's view
  function adminClaim(c) {
    const u = users.get(c.user);
    const o = orders.get(c.order_id);
    return {
      id: c.id,
      state: c.state,
      url: c.url,
      platform: c.platform,
      at: c.at,
      decided_at: c.decided_at ?? null,
      reason: c.reason ?? null,
      refund_id: c.refund_id ?? null,
      cashback: c.amount ?? (o ? cashbackFor(o.amount) : null),
      buyer: u ? { name: u.name, email: u.email } : null,
      order_id: c.order_id,
      payment_id: o?.captured ?? null,
      paid: o?.amount ?? null,
      bought_at: o?.paid_at ?? null,
    };
  }
  const buildsOf = (id) => {
    const rel = releaseOf(id);
    return { current: rel.current, builds: [...rel.builds.values()].sort((a, b) => String(b.at).localeCompare(String(a.at))) };
  };

  // GET /pay/api/admin: sales, claims and builds, for the owner's page.
  function overview(req, res) {
    if (!owner(req, res, { read: true })) return;
    const sales = [];
    const totals = {};
    for (const o of orders.values()) {
      if (!o.captured) continue;
      const item = itemFor(o.offer);
      const t = (totals[o.currency] ??= { paid: 0, refunded: 0, count: 0 });
      t.paid += o.amount;
      t.refunded += o.refunded;
      t.count += 1;
      sales.push({ id: o.id, item: o.offer, name: item?.name ?? o.offer, amount: o.amount, currency: o.currency, refunded: o.refunded, at: o.paid_at ?? o.at ?? null, payment_id: o.captured, buyer: { name: o.name ?? null, email: o.email ?? null }, via: o.via ?? null });
    }
    sales.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const order = { pending: 0, paid: 1, rejected: 2 };
    const all = [...claims.values()].sort((a, b) => order[a.state] - order[b.state] || String(b.at).localeCompare(String(a.at)));
    json(res, 200, {
      mode: MODE,
      totals,
      sales: sales.slice(0, 500),
      claims: all.slice(0, 500).map(adminClaim),
      releases: Object.fromEntries(Object.keys(PRODUCTS).map((id) => [id, { ...buildsOf(id), downloads: downloads.get(id) ?? 0 }])),
      accounts: users.size,
      upload: { max_bytes: MAX_BUILD, token: Boolean(RELEASE_TOKEN) },
    });
  }

  // ---------------------------------------------------------------- builds
  // A disk image made by hdiutil ends with a 512-byte trailer that starts "koly". Anything else
  // (a zip, an error page saved under the wrong name, half a file) is refused before it can
  // reach a buyer.
  async function looksLikeDmg(file, size) {
    if (size < 1024) return false;
    const fh = await fs.promises.open(file, 'r');
    try {
      const { buffer } = await fh.read(Buffer.alloc(4), 0, 4, size - 512);
      return buffer.toString('latin1') === 'koly';
    } finally {
      await fh.close();
    }
  }

  let uploading = false;
  // PUT /pay/api/admin/release?product=hovercat&version=1.1.0[&publish=1], the build as the body.
  // Written to a temporary file while its size and SHA-256 are worked out, checked, and only
  // then moved into place, so a build is either wholly there or not there at all. A new build
  // waits until it is published; buyers keep getting the current one meanwhile.
  async function upload(req, res, url) {
    const who = owner(req, res, { token: true });
    if (!who) return;
    const id = url.searchParams.get('product');
    const version = url.searchParams.get('version') ?? '';
    const product = productFor(id);
    if (!product) return json(res, 400, { error: 'Name the product, for example product=hovercat.' });
    if (!VERSION.test(version)) return json(res, 400, { error: 'Give the version as numbers and dots, for example 1.1.0.', field: 'version' });
    const rel = releaseOf(id);
    if (rel.builds.has(version)) return json(res, 409, { error: `Version ${version} is already here. Delete it first, or give this build a new version.`, field: 'version' });
    const declared = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(declared) || declared <= 0) return json(res, 411, { error: 'Send the file with its length.' });
    if (declared > MAX_BUILD) return json(res, 413, { error: `That file is ${Math.ceil(declared / 1048576)} MB. The most that can be uploaded here is ${MAX_BUILD / 1048576} MB.` });
    const want = String(req.headers['x-sha256'] || '').toLowerCase();
    if (want && !/^[a-f0-9]{64}$/.test(want)) return json(res, 400, { error: 'X-Sha256 is not a SHA-256.' });
    if (uploading) return json(res, 409, { error: 'Another upload is under way. Wait for it to finish.' });

    uploading = true;
    const tmp = path.join(RELEASES, `.upload-${crypto.randomBytes(6).toString('hex')}`);
    const discard = () => fs.promises.rm(tmp, { force: true });
    try {
      const hash = crypto.createHash('sha256');
      let size = 0;
      const out = fs.createWriteStream(tmp, { mode: 0o600 });
      try {
        await new Promise((resolve, reject) => {
          req.on('data', (chunk) => {
            size += chunk.length;
            if (size > declared || size > MAX_BUILD) return reject(Object.assign(new Error('longer than it said'), { status: 400 }));
            hash.update(chunk);
            if (!out.write(chunk)) {
              req.pause();
              out.once('drain', () => req.resume());
            }
          });
          req.on('end', () => out.end((err) => (err ? reject(err) : resolve())));
          // Closed before the whole body arrived: the sender gave up, or the line dropped.
          req.on('close', () => req.complete || reject(Object.assign(new Error('the upload was cut off'), { status: 400 })));
          req.on('error', reject);
          out.on('error', reject);
        });
      } catch (err) {
        out.destroy();
        await discard();
        console.error('upload failed:', err.message);
        if (res.writableEnded || res.destroyed) return;
        return json(res, err.status ?? 500, { error: err.status ? `The upload did not arrive whole: ${err.message}. Nothing was changed.` : 'Could not save the file. Nothing was changed.' });
      }
      const sha256 = hash.digest('hex');
      // What is on the disk, not what went past: a write that failed quietly shows up here.
      const written = (await fs.promises.stat(tmp)).size;
      if (size !== declared || written !== declared) {
        await discard();
        return json(res, 400, { error: `Only ${size} of ${declared} bytes arrived. Nothing was changed; try again.` });
      }
      if (want && want !== sha256) {
        await discard();
        return json(res, 400, { error: 'The file that arrived does not match its SHA-256, so it was damaged on the way. Nothing was changed; try again.' });
      }
      if (!(await looksLikeDmg(tmp, size))) {
        await discard();
        return json(res, 400, { error: 'That is not a macOS disk image (.dmg). Nothing was changed.' });
      }
      const final = fileOf(id, version);
      await fs.promises.mkdir(path.dirname(final), { recursive: true });
      await fs.promises.rename(tmp, final);
      const build = { version, size, sha256, at: new Date().toISOString(), by: who.by };
      if (!(await record('release.uploaded', { at: build.at, product: id, version, size, sha256, by: who.by }))) {
        await fs.promises.rm(final, { force: true });
        return json(res, 503, { error: 'Could not save the build. Nothing was changed; try again.' });
      }
      rel.builds.set(version, build);
      let published = false;
      if (url.searchParams.get('publish') === '1') published = await publish(id, version, who.by);
      return json(res, 200, { build, published, ...buildsOf(id) });
    } finally {
      uploading = false;
      // Moved into place by now if it was kept; anything still here is a file nobody wants.
      await discard().catch(() => {});
    }
  }

  async function publish(id, version, by) {
    if (!(await record('release.published', { product: id, version, by }))) return false;
    releaseOf(id).current = version;
    return true;
  }

  // POST /pay/api/admin/release: { product, version, action: 'publish' | 'delete' }.
  async function manage(req, res) {
    const who = owner(req, res, { token: true });
    if (!who) return;
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return badBody(res, err);
    }
    const id = body.product;
    if (!productFor(id)) return json(res, 400, { error: 'Name the product.' });
    const rel = releaseOf(id);
    const build = typeof body.version === 'string' ? rel.builds.get(body.version) : null;
    if (!build) return json(res, 404, { error: 'No such build.' });

    if (body.action === 'publish') {
      // Checked again at the last moment: what goes on sale is the file that was uploaded.
      try {
        const stat = await fs.promises.stat(fileOf(id, build.version));
        if (stat.size !== build.size) throw new Error('size changed');
      } catch {
        return json(res, 409, { error: 'That build\'s file is missing or has changed on the server. Upload it again.' });
      }
      if (!(await publish(id, build.version, who.by))) return json(res, 503, { error: 'Could not save that. Try again.' });
      return json(res, 200, buildsOf(id));
    }
    if (body.action === 'delete') {
      if (rel.current === build.version) return json(res, 409, { error: 'That is the build buyers download. Publish another one before deleting it.' });
      if (!(await record('release.deleted', { product: id, version: build.version, by: who.by }))) return json(res, 503, { error: 'Could not save that. Try again.' });
      rel.builds.delete(build.version);
      await fs.promises.rm(fileOf(id, build.version), { force: true });
      return json(res, 200, buildsOf(id));
    }
    return json(res, 400, { error: 'Publish or delete.' });
  }

  // ---------------------------------------------------------------- routes
  /** Answers the request if it is one of the store's, and resolves to whether it did. */
  async function handle(req, res, route, url) {
    if (route === 'GET /pay/api/store') return storeInfo(res), true;
    const mine =
      /^(POST \/pay\/api\/(auth\/google|auth\/signout|buy|cashback|admin\/claim|admin\/release)|GET \/pay\/api\/(me|admin)|PUT \/pay\/api\/admin\/release|(GET|HEAD) \/pay\/api\/download\/[a-z0-9-]+)$/.test(route);
    if (!mine) return false;
    if (!enabled) return json(res, 503, { error: 'Accounts are not set up on this server yet.' }), true;
    switch (route) {
      case 'POST /pay/api/auth/google':
        return await signIn(req, res), true;
      case 'POST /pay/api/auth/signout':
        return signOut(req, res), true;
      case 'GET /pay/api/me':
        return await me(req, res), true;
      case 'POST /pay/api/buy':
        return await buy(req, res), true;
      case 'POST /pay/api/cashback':
        return await claim(req, res), true;
      case 'GET /pay/api/admin':
        return overview(req, res), true;
      case 'POST /pay/api/admin/claim':
        return await decide(req, res), true;
      case 'PUT /pay/api/admin/release':
        return await upload(req, res, url), true;
      case 'POST /pay/api/admin/release':
        return await manage(req, res), true;
      default:
        return await download(req, res, route.split('/').pop()), true;
    }
  }

  return { enabled, replay, handle, stats: () => ({ users: users.size, claims: claims.size }) };
}
