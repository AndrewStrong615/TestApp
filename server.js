// Test Shop: the smallest app that goes through everything Liftoff checks.
// People sign up, buy Pro on Stripe Checkout (test mode only), Pro turns on
// when Stripe's webhook says the checkout was paid, and turns off again when
// the subscription is cancelled.
//
// Settings (environment variables):
//   STRIPE_SECRET_KEY      sk_test_… from Stripe. Live keys are refused.
//   STRIPE_WEBHOOK_SECRET  whsec_… from the webhook endpoint you add in Stripe.
//   PUBLIC_URL             the address people open. Not needed on Render,
//                          which sets RENDER_EXTERNAL_URL itself.
//   BREAK                  break things on purpose, to see Liftoff catch them:
//                          any of legal, webhook, unlock, lock (comma-separated).
//   PORT                   default 3000.
//   SENTRY_DSN             optional: send errors to Sentry (see instrument.js).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Stripe from 'stripe';
import * as Sentry from '@sentry/node';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const KEY = (process.env.STRIPE_SECRET_KEY || '').trim();
const WEBHOOK_SECRET = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
const BREAK = new Set((process.env.BREAK || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
const BREAKS = {
  legal: '/terms answers 404',
  webhook: 'the webhook accepts requests without a Stripe signature',
  unlock: 'paying never turns Pro on',
  lock: 'cancelling never turns Pro off',
};

const WEBHOOK_PATH = '/api/stripe/webhook';
const EVENTS = ['checkout.session.completed', 'customer.subscription.updated', 'customer.subscription.deleted'];
const PRICE_LOOKUP_KEY = 'test_shop_pro_monthly';
const TEST_KEY = /^(sk|rk)_test_/.test(KEY);
const LIVE_KEY = /^(sk|rk)_live_/.test(KEY);

// Only ever talk to Stripe with a test key. STRIPE_API_URL points the client
// at a stand-in for Stripe, for local tests only.
function stripeClient() {
  if (!TEST_KEY) return null;
  const opts = {};
  if (process.env.STRIPE_API_URL) {
    const u = new URL(process.env.STRIPE_API_URL);
    Object.assign(opts, { host: u.hostname, port: u.port, protocol: u.protocol.replace(':', '') });
  }
  return new Stripe(KEY, opts);
}
const stripe = stripeClient();

// ---------- accounts (kept in memory: a restart forgets them) ----------

const users = new Map(); // id → { id, email, salt, hash, pro, customer, subscription }
const sessions = new Map(); // cookie value → user id

const hashPassword = (password, salt) => crypto.scryptSync(password, salt, 32).toString('hex');
const findByEmail = (email) => [...users.values()].find((u) => u.email === email);
const findBySubscription = (id) => [...users.values()].find((u) => u.subscription === id);

function currentUser(req) {
  const sid = /(?:^|;\s*)sid=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || '')?.[1];
  return sid && sessions.has(sid) ? users.get(sessions.get(sid)) : null;
}

function startSession(res, req, user) {
  const sid = crypto.randomBytes(24).toString('base64url');
  sessions.set(sid, user.id);
  const secure = baseUrl(req).startsWith('https://') ? '; Secure' : '';
  res.setHeader('set-cookie', `sid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${secure}`);
}

// ---------- Stripe ----------

let pricePromise = null;
// The Pro price: $5 a month, created in Stripe the first time it's needed.
function proPrice() {
  pricePromise ||= (async () => {
    const found = await stripe.prices.list({ lookup_keys: [PRICE_LOOKUP_KEY], active: true, limit: 1 });
    if (found.data[0]) return found.data[0];
    return stripe.prices.create({
      currency: 'usd',
      unit_amount: 500,
      recurring: { interval: 'month' },
      lookup_key: PRICE_LOOKUP_KEY,
      product_data: { name: 'Test Shop Pro' },
    });
  })().catch((e) => {
    pricePromise = null;
    throw e;
  });
  return pricePromise;
}

// Pro changes only when Stripe's webhook says so, so a broken webhook shows up
// as Pro not turning on (or off), the way it would in a real app.
function applyEvent(event) {
  const obj = event?.data?.object || {};
  if (event?.type === 'checkout.session.completed') {
    if (BREAK.has('unlock')) return 'ignored (BREAK=unlock)';
    const user = users.get(obj.client_reference_id);
    if (!user) return 'no such user (the app may have restarted)';
    if (!['paid', 'no_payment_required'].includes(obj.payment_status)) return `not paid (${obj.payment_status})`;
    user.pro = true;
    user.customer = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id || null;
    user.subscription = typeof obj.subscription === 'string' ? obj.subscription : obj.subscription?.id || null;
    return `Pro on for ${user.email}`;
  }
  if (event?.type === 'customer.subscription.updated' || event?.type === 'customer.subscription.deleted') {
    if (BREAK.has('lock')) return 'ignored (BREAK=lock)';
    const user = findBySubscription(obj.id);
    if (!user) return 'no user has this subscription';
    if (event.type === 'customer.subscription.deleted' || ['canceled', 'unpaid', 'incomplete_expired'].includes(obj.status)) user.pro = false;
    else if (['active', 'trialing'].includes(obj.status)) user.pro = true;
    return `Pro ${user.pro ? 'on' : 'off'} for ${user.email}`;
  }
  return 'not used';
}

// Errors go to Sentry when it's set up (instrument.js), tagged with the signed-in user.
function captureError(e, req) {
  const user = currentUser(req);
  Sentry.withScope((scope) => {
    if (user) scope.setUser({ id: user.id });
    Sentry.captureException(e);
  });
}

// ---------- pages ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return `${proto}://${req.headers.host}`;
}

function layout(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Test Shop</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/styles.css">
</head>
<body>
<header class="top"><a class="brand" href="/">Test Shop</a><span class="mode">Stripe test mode</span></header>
<main class="wrap">
${body}
</main>
<footer class="foot"><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/setup">Setup check</a></footer>
</body>
</html>`;
}

function appPage(user, query) {
  const notice = (text) => `<p class="notice">${text} <a href="/app">Refresh</a></p>`;
  let body;
  if (user.pro) {
    body = `
<section class="card pro" data-testid="pro-active">
  <p class="eyebrow">Your plan</p>
  <h1>You're on Pro</h1>
  <p>Thanks for testing. Pro shows here only while Stripe says the subscription is active.</p>
</section>
${query.get('cancelled') ? notice('Cancelled in Stripe. Pro turns off when Stripe\'s webhook reaches the app, usually within a few seconds.') : ''}
<section class="card">
  <h2>Cancel Pro</h2>
  <p>Ends the test subscription in Stripe straight away, like a billing page would.</p>
  <form method="post" action="/cancel"><button class="secondary" data-testid="cancel-button" type="submit">Cancel Pro</button></form>
</section>`;
  } else {
    body = `
<section class="card">
  <p class="eyebrow">Your plan</p>
  <h1>Free</h1>
  <p>Pro is $5 a month. This shop only takes Stripe's test cards, so nothing is charged: pay with <code>4242 4242 4242 4242</code>, any future date and any CVC.</p>
  ${query.get('checkout') === 'done' ? notice('Payment went through. Pro turns on when Stripe\'s webhook reaches the app, usually within a few seconds.') : ''}
  <form method="post" action="/checkout"><button data-testid="upgrade-button" type="submit">Upgrade to Pro</button></form>
</section>`;
  }
  return layout('Your account', `
<p class="who">Signed in as <strong>${esc(user.email)}</strong></p>
${body}
<form method="post" action="/signout"><button class="link" type="submit">Sign out</button></form>`);
}

function problemPage(title, text) {
  return layout(title, `<section class="card"><h1>${esc(title)}</h1><p>${text}</p><p><a href="/">Back</a></p></section>`);
}

async function setupPage(req) {
  const base = baseUrl(req);
  const hook = `${base}${WEBHOOK_PATH}`;
  const rows = [];
  const row = (ok, title, detail) => rows.push(`<li class="${ok ? 'ok' : 'no'}"><span class="mark">${ok ? '✓' : '✗'}</span><div><strong>${title}</strong><p>${detail}</p></div></li>`);

  if (LIVE_KEY) row(false, 'Stripe key', 'This is a <em>live</em> key. Test Shop only runs on test keys, so it won\'t use it. Paste the <code>sk_test_…</code> key from Stripe\'s test mode instead.');
  else if (!KEY) row(false, 'Stripe key', 'Set <code>STRIPE_SECRET_KEY</code> to your Stripe test secret key (<code>sk_test_…</code>).');
  else if (!TEST_KEY) row(false, 'Stripe key', 'That doesn\'t look like a Stripe secret key. It starts with <code>sk_test_</code>.');
  else row(true, 'Stripe key', 'Test mode key set.');

  if (stripe) {
    try {
      const price = await proPrice();
      row(true, 'Pro price', `${esc(price.id)}: $${(price.unit_amount / 100).toFixed(2)} a month, created in Stripe for you.`);
    } catch (e) {
      row(false, 'Pro price', `Stripe said: ${esc(e.message)}`);
    }
    try {
      const eps = await stripe.webhookEndpoints.list({ limit: 100 });
      const ep = eps.data.find((e) => e.url === hook);
      if (!ep) row(false, 'Webhook in Stripe', `Add an endpoint in Stripe (Developers, Webhooks) for <code>${esc(hook)}</code>.`);
      else {
        const missing = (ep.enabled_events || []).includes('*') ? [] : EVENTS.filter((e) => !ep.enabled_events.includes(e));
        if (ep.status !== 'enabled') row(false, 'Webhook in Stripe', 'The endpoint is turned off in Stripe. Turn it back on.');
        else if (missing.length) row(false, 'Webhook in Stripe', `The endpoint is missing these events: <code>${missing.join('</code>, <code>')}</code>.`);
        else row(true, 'Webhook in Stripe', `Sends ${EVENTS.length} events to ${esc(hook)}.`);
      }
    } catch (e) {
      row(false, 'Webhook in Stripe', `Couldn't list webhooks: ${esc(e.message)}`);
    }
  }

  if (!WEBHOOK_SECRET) row(false, 'Webhook signing secret', 'Set <code>STRIPE_WEBHOOK_SECRET</code> to the endpoint\'s signing secret (<code>whsec_…</code>, under "Signing secret" in Stripe).');
  else if (!WEBHOOK_SECRET.startsWith('whsec_')) row(false, 'Webhook signing secret', 'That doesn\'t look like a signing secret. It starts with <code>whsec_</code>.');
  else row(true, 'Webhook signing secret', 'Set.');

  const broken = [...BREAK].filter((b) => BREAKS[b]);
  const unknown = [...BREAK].filter((b) => !BREAKS[b]);
  return layout('Setup check', `
<section class="card">
  <h1>Setup check</h1>
  <ul class="checks">${rows.join('')}</ul>
</section>
<section class="card">
  <h2>What to paste where</h2>
  <dl class="paste">
    <dt>Stripe webhook endpoint URL</dt><dd><code>${esc(hook)}</code></dd>
    <dt>Stripe webhook events</dt><dd><code>${EVENTS.join('</code> <code>')}</code></dd>
    <dt>Liftoff, Deployments card, "Already live?"</dt><dd><code>${esc(base)}</code></dd>
  </dl>
</section>
<section class="card">
  <h2>Broken on purpose</h2>
  ${broken.length ? `<ul>${broken.map((b) => `<li><code>${b}</code>: ${BREAKS[b]}</li>`).join('')}</ul>` : '<p>Nothing. Everything should pass. Set <code>BREAK</code> to see Liftoff catch a problem.</p>'}
  ${unknown.length ? `<p>Not a BREAK option, so ignored: <code>${unknown.map(esc).join('</code>, <code>')}</code>. Options: ${Object.keys(BREAKS).join(', ')}.</p>` : ''}
</section>`);
}

// ---------- server ----------

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const STATIC = new Map(fs.readdirSync(path.join(ROOT, 'public')).map((f) => [`/${f}`, path.join(ROOT, 'public', f)]));
STATIC.set('/privacy', path.join(ROOT, 'public', 'privacy.html'));
STATIC.set('/terms', path.join(ROOT, 'public', 'terms.html'));

function send(res, status, body, type = 'text/html; charset=utf-8', headers = {}) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(body);
}
const redirect = (res, to) => send(res, 303, '', 'text/plain', { location: to });

async function readBody(req, limit = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('Too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const user = currentUser(req);

  if (req.method === 'POST' && p === WEBHOOK_PATH) {
    const raw = await readBody(req);
    if (!stripe) return send(res, 503, 'Stripe is not set up on this app', 'text/plain');
    let event;
    if (BREAK.has('webhook')) {
      // Broken on purpose: trusts whatever arrives, signed or not.
      try {
        event = JSON.parse(raw.toString('utf8'));
      } catch {
        event = {};
      }
    } else {
      if (!WEBHOOK_SECRET) return send(res, 500, 'STRIPE_WEBHOOK_SECRET is not set', 'text/plain');
      try {
        event = stripe.webhooks.constructEvent(raw, req.headers['stripe-signature'] || '', WEBHOOK_SECRET);
      } catch (e) {
        return send(res, 400, `Bad signature: ${e.message}`, 'text/plain');
      }
    }
    console.log(`webhook ${event.type || '(no type)'}: ${applyEvent(event)}`);
    return send(res, 200, JSON.stringify({ received: true }), 'application/json');
  }

  if (req.method === 'POST') {
    const form = new URLSearchParams((await readBody(req, 10_000)).toString('utf8'));

    if (p === '/signup') {
      const email = String(form.get('email') || '').trim().toLowerCase();
      const password = String(form.get('password') || '');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8) {
        return send(res, 400, problemPage('Check the form', 'Use a real-looking email and a password of at least 8 characters.'));
      }
      let account = findByEmail(email);
      if (account) {
        if (hashPassword(password, account.salt) !== account.hash) return send(res, 401, problemPage('Wrong password', 'That email already has an account, and the password doesn\'t match.'));
      } else {
        const salt = crypto.randomBytes(16).toString('hex');
        account = { id: `u_${crypto.randomBytes(8).toString('hex')}`, email, salt, hash: hashPassword(password, salt), pro: false, customer: null, subscription: null };
        users.set(account.id, account);
      }
      startSession(res, req, account);
      return redirect(res, '/app');
    }

    if (p === '/signout') {
      const sid = /(?:^|;\s*)sid=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || '')?.[1];
      if (sid) sessions.delete(sid);
      res.setHeader('set-cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
      return redirect(res, '/');
    }

    if (!user) return redirect(res, '/');

    if (p === '/checkout') {
      if (LIVE_KEY) return send(res, 400, problemPage('Live key refused', 'Test Shop only runs on Stripe test keys, so it never charges a real card.'));
      if (!stripe) return send(res, 503, problemPage('Stripe isn\'t set up yet', 'Set <code>STRIPE_SECRET_KEY</code> to a Stripe test key. The <a href="/setup">setup check</a> shows what\'s missing.'));
      if (user.pro) return redirect(res, '/app');
      try {
        const price = await proPrice();
        const base = baseUrl(req);
        const session = await stripe.checkout.sessions.create({
          mode: 'subscription',
          line_items: [{ price: price.id, quantity: 1 }],
          allowed_payment_method_types: ['card'], // a plain card form, the one Liftoff's test browser fills
          customer_email: user.email,
          client_reference_id: user.id,
          success_url: `${base}/app?checkout=done`,
          cancel_url: `${base}/app`,
        });
        return redirect(res, session.url);
      } catch (e) {
        captureError(e, req);
        return send(res, 502, problemPage('Stripe said no', esc(e.message)));
      }
    }

    if (p === '/cancel') {
      if (!stripe || !user.subscription) return redirect(res, '/app');
      try {
        await stripe.subscriptions.cancel(user.subscription);
      } catch (e) {
        captureError(e, req);
        return send(res, 502, problemPage('Stripe wouldn\'t cancel', esc(e.message)));
      }
      return redirect(res, '/app?cancelled=1');
    }

    return send(res, 404, problemPage('Not found', 'There\'s nothing here.'));
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain', { allow: 'GET, HEAD, POST' });

  if (p === '/') {
    if (user) return redirect(res, '/app');
    return send(res, 200, fs.readFileSync(STATIC.get('/index.html')));
  }
  if (p === '/app') {
    if (!user) return redirect(res, '/');
    return send(res, 200, appPage(user, url.searchParams));
  }
  if (p === '/setup') return send(res, 200, await setupPage(req));
  if (p === '/terms' && BREAK.has('legal')) return send(res, 404, problemPage('Not found', 'There\'s nothing here.'));
  if (STATIC.has(p)) {
    const file = STATIC.get(p);
    return send(res, 200, fs.readFileSync(file), TYPES[path.extname(file)] || 'application/octet-stream', { 'cache-control': 'public, max-age=300' });
  }
  return send(res, 404, problemPage('Not found', 'There\'s nothing here.'));
}

http
  .createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error(e);
      captureError(e, req);
      if (!res.headersSent) send(res, e.status || 500, problemPage('Something went wrong', esc(e.message)));
      else res.end();
    });
  })
  .listen(PORT, () => {
    console.log(`Test Shop on port ${PORT}${PUBLIC_URL ? ` (${PUBLIC_URL})` : ''}`);
    if (LIVE_KEY) console.log('STRIPE_SECRET_KEY is a live key: refused. Use a test key (sk_test_…).');
    else if (!stripe) console.log('STRIPE_SECRET_KEY is not set: sign-up works, buying Pro does not.');
    else proPrice().then((p) => console.log(`Pro price ready: ${p.id}`), (e) => console.log(`Couldn't set up the Pro price yet: ${e.message}`));
    if (BREAK.size) console.log(`Broken on purpose: ${[...BREAK].map((b) => BREAKS[b] || `${b} (not an option)`).join('; ')}`);
  });
