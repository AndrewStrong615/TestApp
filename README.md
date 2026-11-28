# Test Shop

A tiny web app for testing [Liftoff](https://github.com/AndrewStrong615/LaunchPad) end to end. People sign up, buy "Pro" for $5 a month on Stripe Checkout, Pro turns on when Stripe's webhook says the payment went through, and turns off again when the subscription is cancelled. It has a home page, privacy and terms pages, and nothing else.

It only ever runs on **Stripe test mode**. A live Stripe key is refused, so it can't charge a real card. Hosting it on Render's free plan costs nothing.

It's one file of server code (`server.js`) and one dependency (`stripe`). Accounts are kept in memory, so they're forgotten when the app restarts. That's fine for testing.

## What Liftoff should find

With everything set up, every check Liftoff needs for "Launch certified" should pass:

| Liftoff check | What in this app makes it pass |
| --- | --- |
| The live deploy answers | Render serves the home page |
| HTTPS on, http redirects | Render does this for every `onrender.com` app |
| Privacy policy and terms | `/privacy` and `/terms` |
| No secret keys in the code | The keys live in Render's settings, not in the code |
| Webhook verifies signatures | `/api/stripe/webhook` turns away anything Stripe didn't sign |
| Purchase flow tested end to end | Sign-up, Upgrade, Stripe Checkout, Pro, cancel, Pro gone, with the test ids Liftoff's test browser looks for |

Some checks will fail, and that's expected. None of them block the certificate: it isn't on your own domain (`onrender.com`), the Stripe key is a test key, and there's no uptime monitor, Sentry, PostHog or CI. Liftoff will show it as "Static site", because the home page is a plain HTML file.

## Set it up (about 15 minutes)

You need a free Stripe account and your Render account. You don't need to activate Stripe for real payments: test mode works straight away.

**1. Get a Stripe test key.** In the Stripe dashboard, make sure you're in test mode (or a sandbox), then open Developers, API keys. Copy the **Secret key**. It starts with `sk_test_`.

You can use the same Stripe test account Liftoff uses for its own Launch Pass. A separate sandbox keeps the shop's test purchases apart from Liftoff's, but it isn't required.

**2. Put the app on Render.** In Render, choose New, Blueprint, and pick this repository. It sets up one free web service. When it asks for values:
- `STRIPE_SECRET_KEY`: the `sk_test_…` key from step 1.
- `STRIPE_WEBHOOK_SECRET`: leave it empty for now (type `later` if Render insists). You get it in step 4.

When the deploy finishes, Render shows the app's address, like `https://test-shop-abcd.onrender.com`.

**3. Open the setup check.** Go to `https://<your app>.onrender.com/setup`. It shows what's done, what's missing, and the exact webhook address to paste into Stripe. It also creates the $5 Pro price in Stripe for you.

**4. Add the webhook in Stripe.** In Stripe, open Developers, Webhooks and add an endpoint (Stripe may call it an event destination):
- URL: `https://<your app>.onrender.com/api/stripe/webhook` (copy it from the setup check)
- Events: `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`

Then copy the endpoint's **Signing secret** (it starts with `whsec_`).

**5. Give the app the signing secret.** In Render, open the service, then Environment, and set `STRIPE_WEBHOOK_SECRET` to the `whsec_…` value. Save. Render restarts the app.

**6. Check it yourself once.** Reload `/setup`: all four rows should have a tick. Then go to the home page, sign up with any email, press Upgrade to Pro and pay with the test card `4242 4242 4242 4242`, any future date and any CVC. Back in the app you should see "You're on Pro" (refresh if it takes a few seconds). Press Cancel Pro and it goes back to Free.

## Connect it to Liftoff

1. **Add the app.** In Liftoff, add an app from this repository's GitHub link (or upload a zip: on GitHub, Code, Download ZIP).
2. **Connect Stripe.** On Liftoff's Accounts page, connect Stripe with the **same** `sk_test_…` key the app uses, so Liftoff can see the app's test purchases and webhook.
3. **Tell Liftoff where it lives.** On the app's page, find the Deployments card, press "Already live?" and paste `https://<your app>.onrender.com`.
4. **Wake the app first.** Render's free plan puts the app to sleep after 15 minutes without visitors, and the first visit then takes up to a minute. Open the app in your browser before each round of checks, or Liftoff's checks may time out.
5. **Press Verify.** It's free. Hosting, HTTPS, the legal pages, the webhook and the secret-key scan should all pass.
6. **Run the purchase test.** Liftoff's own browser signs up, buys Pro with the 4242 card, cancels and checks Pro locks again. It needs the Launch Pass for the app. If Liftoff asks you to pay for the pass, only go ahead if its Checkout says test mode (then the 4242 card works). Otherwise add your GitHub login to `LIFTOFF_FREE_LOGINS` on Liftoff's Render service. If Liftoff says its test browser isn't set up, do the purchase by hand instead (step 6 above, including Cancel Pro), then press Verify: Liftoff reads the result from Stripe's records either way.
7. **Make the report.** With all of that passing, the launch report should say "Launch certified", and the badge card gives you the code for it.

## Break it on purpose

To check that Liftoff catches problems, set `BREAK` in Render's Environment to one or more of these (comma-separated), save, and run Liftoff's checks again. Remove it to go back to normal. The setup check lists what's broken.

| `BREAK=` | What breaks | What Liftoff should say |
| --- | --- | --- |
| `legal` | `/terms` answers 404 | Privacy and terms pages fail, so no certificate |
| `webhook` | The webhook accepts requests Stripe didn't sign | Webhook signature check fails, so no certificate |
| `unlock` | Paying never turns Pro on | The purchase test stops at "Pro unlocks" |
| `lock` | Cancelling never turns Pro off | The purchase test stops at "Pro locks again" |

One known gap to watch with `lock`: after the purchase test fails, pressing Verify (or making a report) can tick the purchase check again, because Stripe's records still show a paid, cancelled checkout whose webhook answered OK. Stripe can't tell that the app ignored the cancellation.

To test the leaked-key scan, add a line to any `.js` file with `sk_test_` followed by 24 letters or digits, push it, and re-import the app in Liftoff. Remove it afterwards.

## Files

```
server.js          the whole app: sign-up, Checkout, the webhook, cancel, the setup check
public/            the home page (with the sign-up form), privacy, terms, styles, og image
render.yaml        Render blueprint: one free web service
.env.example       the settings, for running it on your own computer
```

## Run it on your own computer

```
npm install
STRIPE_SECRET_KEY=sk_test_… npm start      # http://localhost:3000
```

For Stripe to reach the webhook on your computer, use the Stripe CLI: `stripe listen --forward-to localhost:3000/api/stripe/webhook`, and set `STRIPE_WEBHOOK_SECRET` to the `whsec_…` it prints.

## Settings

| Variable | What it does |
| --- | --- |
| `STRIPE_SECRET_KEY` | Stripe test secret key (`sk_test_…` or a restricted `rk_test_…`). Live keys are refused. |
| `STRIPE_WEBHOOK_SECRET` | The webhook endpoint's signing secret (`whsec_…`). |
| `PUBLIC_URL` | The address people open. Not needed on Render, which sets `RENDER_EXTERNAL_URL`. Set it if you add your own domain. |
| `BREAK` | Break things on purpose (see above). |
| `PORT` | Where to listen (default 3000; Render sets it). |
| `STRIPE_API_URL` | Only for automated tests: points the Stripe client at a stand-in for Stripe. |

The test ids Liftoff's browser uses: `signup-email`, `signup-password`, `signup-submit`, `upgrade-button`, and `pro-active` (shown only to Pro users). There's also `cancel-button` for doing it by hand.
