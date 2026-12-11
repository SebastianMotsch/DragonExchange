# DragonExchange

A Drexel student marketplace using Express, plain HTML/CSS/JavaScript, and Supabase-hosted Postgres.

## Run with Supabase

```bash
npm ci
npm run db:migrate
npm start
```

Before migrating, copy `.env.example` to the Git-ignored `.env` and set:

- `DATABASE_URL`: Supabase Dashboard > Connect. Direct works with IPv6; session pooler also works from IPv4 networks. Replace the password placeholder and percent-encode reserved characters.
- `SESSION_SECRET`: a long random value. Generate one with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
- `PORT`: defaults to 3000.
- `APP_ORIGIN`: the exact website origin, such as `http://localhost:3000` locally or `https://example.com` when deployed. Required for email links; omit paths and trailing slashes.
- `NODE_ENV=production` on an HTTPS deployment enables Secure session cookies. The app trusts one proxy hop in production; match this to the hosting topology.

Apply `sql/schema.sql` once for a new project before `npm run db:migrate`. Migrations create the auction, bid, and wallet structures without clearing existing data. They expect the existing integer `users.id` and boolean `users.verified`.

Open http://localhost:3000. `/health` checks the app; `/health/db` queries the configured database. Credentials remain on the server; no Supabase service key is needed in the browser.

## Resend setup

Use Resend's [Free plan](https://resend.com/pricing) for verification and password-reset emails. Set `RESEND_API_KEY` and `RESEND_FROM="DragonExchange <onboarding@resend.dev>"` in `.env`, then restart the server.

Run `npm run email:test` for a simulated email test.

This setup is for development. A verified sending domain and a real Drexel inbox test are still pending for issue #17.

## Accounts and auction creation

Verified Drexel accounts can log in at `/auth/login.html` and sign out from the navigation. New accounts must verify their email first.

A verified seller opens Sell > Auction, supplies title, description, category, starting price, and a future deadline, and submits. The backend derives the seller from `req.session.userId` and rechecks verification. The saved auction opens on its detail page and is returned by the auction listing API. The homepage searches both fixed-price listings and active auctions.

Prices are stored as integer cents. The form converts local deadlines to UTC; database timestamps include time zones. Invalid fields return readable errors. Photo uploads, condition fields, fixed-price listings, and listing editing remain in their respective team branches/stories.

## Live bidding

The implementation adapts the professor's `../ws/ws/src/server.js` and `game.html` pattern: `createServer(app)`, `new Server(server)`, `socket.join(room)`, and `io.to(room).emit(...)`.

It uses Socket.IO's WebSocket transport and shares Express's Postgres-backed login session. Session and verification checks reject unauthorized handshakes. Browser origins must match the app origin. Active sockets recheck session validity and verification. Signing out immediately disconnects the session's sockets.

- `JOIN_AUCTION_ROOM { auctionId }` joins `auction:<id>` and acknowledges with current database state.
- `LEAVE_AUCTION_ROOM` unsubscribes.
- `PLACE_BID { auctionId, amount, requestId }` uses a decimal amount string and a UUID request ID. Its private acknowledgement reports acceptance or rejection.
- `BID_ACCEPTED` broadcasts committed public auction state only to that room. `AUCTION_STATE` periodically reconciles missed updates and deadline status.

The client subscribes then reconciles state by version, reconnects with capped backoff/jitter, and disables bidding while disconnected. Retrying an unconfirmed bid reuses its request ID to avoid creating a second bid.

Each bid uses one database transaction/client: lock the auction, then affected wallets in user-ID order; validate the deadline, account, price, ownership, and available balance; reserve/release funds; record the bid; update the public state; commit; broadcast. The seller cannot bid on their own auction. The first bid must meet the starting price. Following bids currently require the auction's `min_increment_cents` (default 100 cents); the documented project minimum is $1.00.

The final bid insert captures database time once and uses that same value for both the deadline check and the stored acceptance timestamp. A bid that becomes late after an earlier check is rejected and its wallet changes roll back. A bid accepted before the deadline remains eligible if its transaction finishes afterward; the auction lock prevents closing from racing its commit.

A leading bid reserves funds. Being outbid releases the prior hold, while raising your own leading bid holds only the extra amount. Different auctions cannot spend the same available funds. Wallets default to zero; there is no public balance-edit or free-funding endpoint. A separate test-funding page now credits signed Stripe sandbox payments; simulated withdrawals remove only available funds and record an idempotent ledger entry. Fixed-price purchases also transfer balances and write paired ledger entries atomically. Timed bid cancellation releases the cancelling leader's hold and reserves the restored bidder's funds atomically. It never refunds a completed purchase or settlement.

Bid throttling is in-process (one attempt per user per 500ms). Bid broadcasts use the existing single-backend setup. Deadline, cancellation, and settlement events are saved in Postgres and relayed to connected viewers. An expired auction rejects bids even if the worker is down. Ending queues a job; the worker's settlement phase consumes the winning hold and transfers the internal demo balance.

## Deadline worker (#25)

Run the web app and the independent worker in separate terminals:

```bash
npm run db:migrate
npm start
```

```bash
npm run worker:auctions
```

The worker checks immediately on startup, then every minute. It locks overdue active auctions with `FOR UPDATE SKIP LOCKED`, persists `ended`/an end timestamp, increments the version, and writes an event plus a unique pending settlement job in one transaction. It then processes pending settlements, including backlog when no new auction ended. Overlapping ticks are coalesced, multiple workers do not close/charge the same auction twice, and restarts catch missed deadlines.

The web server checks saved events for viewed rooms every two seconds and sends `AUCTION_ENDED`, `AUCTION_CANCELLED`, or `AUCTION_SETTLED`. Reconnecting viewers also receive the current snapshot and can fetch the settlement result. Events use per-auction versions so out-of-order commits from different workers cannot be skipped. These are in-page notifications, not email or OS push messages.

Supported flow: immediate start `active → ended → settled` for a sold auction. A no-bid auction stays `ended` with a completed `no_bids` result and no payment. No future-start scheduling or automatic deadline extension is offered. The verified owner may cancel an active auction with zero bids through the detail page; the row is retained. Bid cancellation is allowed within 2 minutes of the bidder's latest bid and only with more than 5 minutes remaining. Sellers cannot cancel while active bids remain. Price and deadline remain locked after any bid, including cancelled bids. A database trigger prevents changing starting price/deadline after any bid.

### Atomic settlement (#11)

Apply migration `005_auction_settlement.sql` with `npm run db:migrate` and restart the app and worker. The same `npm run worker:auctions` command now handles both closing and settlement; both local demo commands do too.

For each job, settlement locks the auction first, then its job, then buyer/seller wallets in user-ID order, matching bid lock order. It verifies that the highest accepted bid was on time and matches the final auction state, the winner is eligible, and the corresponding funds remain reserved. One transaction records the unique auction sale, debits the winner, consumes only that auction's hold, credits the seller, inserts paired debit/credit ledger entries, completes the job, and saves the final event. Other auction holds are preserved. This never calls Stripe or charges a card.

Duplicate/restarted workers cannot transfer twice: row locking plus unique auction-settlement and ledger references protect the operation. Failed transactions roll back every money/history write and leave the job pending with a safe error code and retry delay (30 seconds increasing to a 5-minute cap). Missing/corrupt funds, an ineligible winner, inconsistent bid state, or an after-deadline bid require review; a lower bidder is not silently promoted because their funds were already released. The page shows pending retry instead of a completed sale.

Completed auction sales live in `auction_settlements`, independently of Steven's fixed-price `purchases` table. Signed-in users can view their auction purchases/sales and updated balances on the Wallet page. `GET /api/auction-history` is owner-scoped; `GET /api/auctions/:id/settlement` returns the public outcome without exposing buyer/seller account IDs. The dashboard also displays completed auction purchases/sales. An ended auction is shown as pending until its settlement transaction commits.

To demo: create an auction ending shortly, place a bid from another browser account, and wait up to a minute after the deadline. Both detail pages should show settled; the winner's total and reserved balances decrease by the price, the seller's total increases by that price, and both get an auction history entry. Refresh or restart the worker to verify there is no second charge. Repeat without bids: no money or financial ledger entries should change.

## Stripe test funding

Open `/account/wallet.html` to view total/reserved/available balance and the latest 20 deposits. The funding button stays disabled until both server secrets are configured:

```dotenv
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
APP_ORIGIN=http://localhost:3000
```

Install the Stripe CLI, then use this project's helper to forward sandbox events:

```bash
npm run stripe:listen
```

The helper reads this project's test API key, starts the listener, and saves its signing secret to the Git-ignored `.env` without printing either secret. No separate CLI login is required. Keep the listener running and restart `npm start` after it reports ready. On Windows it also finds a WinGet-installed CLI if the current terminal has an old PATH. Use the sandbox key from Stripe's API keys page. Live keys are refused. This flow uses hosted Checkout; no card data passes through our application. Sandbox test payments do not move real money.

The verified owner chooses $1–$500. `POST /api/wallet/checkout` creates a pending deposit and an idempotent Stripe Checkout Session. The return URL never credits funds. The raw-body webhook verifies Stripe's signature, retrieves the session, checks test mode/payment/amount/currency/account, then atomically credits the wallet and a unique deposit ledger entry. Duplicate events cannot credit twice. Checkout requests are rate-limited and a lost response can be retried with the same UUID.

Use Stripe's documented test card `4242 4242 4242 4242`, a future expiry, and any three-digit CVC in hosted test Checkout. Confirm credited status on the wallet page and in Stripe's sandbox. Failures/unpaid or cancelled sessions remain pending and give no balance credit. Expired Checkout sessions require a new request.

Stripe account credentials are not in this repository. Automated tests use provider stubs and the Stripe SDK's real signature verifier. A real Stripe sandbox checkout and signed webhook delivery were verified in the opt-in isolated demo: a $10 payment credited the buyer once, and replaying its completion event did not credit twice. Production login/logout are now merged and use the same session as auctions and wallets. Verification and password reset use the configured Resend sender; actual delivery to a Drexel inbox must be checked with the deployed configuration. Funding is disabled in the default isolated demo.

### Optional isolated Stripe checkout test

To test real Stripe sandbox events with isolated demo accounts, run these in separate terminals:

```bash
npm run stripe:listen:demo
```

```bash
npm run demo:funding
```

Wait for the listener to save its secret before starting the funding demo. Open http://127.0.0.1:3001, use a seeded demo account, then open /account/wallet.html. This opt-in mode reads only the Stripe secrets from .env and uses a temporary local database; it explicitly disables the shared database connection. Normal demo mode still disables Stripe funding.

Complete the hosted checkout manually with Stripe's test card. A $10 deposit increases the buyer's initial $1,000 demo balance to $1,010 after the webhook arrives. Keep both commands running until verification finishes; restarting the demo discards pending deposits and balances. Stripe controls the available payment methods through its Dashboard; the deprecated `payment_method_types` creation parameter is not sent.

References: [Stripe fulfillment](https://docs.stripe.com/checkout/fulfillment), [webhook signatures](https://docs.stripe.com/webhooks/signature), [sandbox testing](https://docs.stripe.com/testing).

## Manual demo without shared data

```bash
npm run demo:auctions
```

Open http://127.0.0.1:3001. This separate loopback-only server uses an in-memory Postgres database and a demo-only cookie-login adapter, not your Supabase credentials. The demo login page, session endpoints, and account controls live under `scripts/`; they do not change Edric's production auth files.

| Account | Password | Initial demo balance |
| --- | --- | --- |
| seller@drexel.edu | DemoPass123! | $0 |
| buyer@drexel.edu | DemoPass123! | $1,000 |
| other@drexel.edu | DemoPass123! | $1,000 |

These known credentials exist only in the temporary local demo. Use separate browser profiles (or normal/private windows) for separate users:

1. Log in as seller, open Sell > Auction, and create an auction with a future deadline.
2. Open its detail URL as buyer and other. Place competing bids and confirm both windows update without refreshing.
3. Check the available/reserved amounts after an outbid, refresh to verify persistence, and try a bid above the available balance.
4. Log out and confirm the protected Sell page redirects to Login.

Ctrl+C stops the server and discards demo data. Use the three seeded accounts; registration is not part of this demo. They are explicitly verified test fixtures. The demo includes an in-memory minute-based deadline worker; create an auction ending shortly and watch the detail page close without refreshing. Its regular-listing API is disabled to keep the demo away from the shared database.

## API and access boundaries

- `GET /api/auctions`: most recent 50 non-cancelled auctions.
- `GET /api/auctions/:id`: public auction details or 404.
- `POST /api/auctions`: verified-session creation; JSON and `X-Requested-With: DragonExchange` required.
- `GET /api/wallet`: current session's total, reserved, and available balance.
- `POST /auth/register`: creates an account pending email verification.
- `POST /auth/login`: starts a session for a verified account.

RLS is enabled on auctions, bids, and wallets with no browser API policies. All feature access goes through Express/Socket.IO and a trusted owner/BYPASSRLS database connection. Do not expose that connection or enable permissive CORS. Express sessions are not Supabase Auth JWTs; this implementation does not use Supabase Realtime.

## Verification

```bash
npm test
```

Tests run without Supabase using isolated PGlite databases, real migrations, HTTP requests, bcrypt, cookie sessions, and multiple Socket.IO clients. Edric's registration tests run unchanged. Auction tests use the demo auth adapter to cover authenticated creation, invalid input, ownership/verification, handshake rejection, room isolation, concurrent spending, duplicate requests, holds, reconnect state, logout, and RLS. PGlite serializes its single connection; true multi-connection locking must also be checked against Postgres.

The auction/database work was additionally checked against shared Supabase using temporary verified test accounts, an auth adapter, real HTTP sessions, socket broadcasts, and competing Postgres transactions. The test fixtures were removed afterward. Browser checks used demo auth and covered creation, two competing bidders, refresh, logout, and mobile layout.

Final policy: a bidder can cancel all their bids within 2 minutes of their latest active bid, while more than 5 minutes remain. Cancellation is rejected if the highest remaining bidder cannot fund their restored bid. Auction ending, settlement, purchases, withdrawals and cancellations use compatible auction/wallet locks.

### Simulated withdrawals and real login

Apply migration 006 with npm run db:migrate. The wallet page requires a verified login and provides simulated withdrawals of $1-$500. These complete immediately inside one database transaction; they never create a Stripe payout or send money to a bank. Rejected requests make no balance change. Retrying the same request ID returns the original result. Available funds exclude active bid reservations, and wallet locking serializes withdrawals against bids and settlement. Recent withdrawals are visible only to their owner.

To test a withdrawal:

1. Log in with a verified account and open **Dashboard > Add funds** to reach the Wallet page.
2. Find **Simulate a withdrawal**. Enter $1-$500, no more than the **Available** balance, and choose **Withdraw demo funds**.
3. Confirm the success message, reduced total/available balance, and a new entry under **Recent simulated withdrawals** and **Recent transactions**. No Stripe checkout or bank details are involved.
4. Try an amount above the available balance. It must be rejected without changing the balance or history. Money reserved for bids stays reserved.

Simulated withdrawals work without Stripe credentials or a webhook listener. Stripe setup is required for deposits. If a withdrawal response is interrupted, retry the same amount so the saved request can be confirmed without a second debit.

The production-auth integration test uses the unchanged auth router, bcrypt, session cookies and Socket.IO against an isolated database. It checks creation, bidding, withdrawal, deadline settlement and logout disconnects. To use the real app, sign in with an existing verified account; new registrations still depend on the team's email-verification delivery work. No public verification bypass is added.

Live verification: migration 006 was applied after Supabase resumed, and concurrent withdrawal/retry tests passed. The prior tenant/user error is resolved.

## Final auction and wallet checks

After the first bid, bids require a $1.00 increase. A bidder may cancel all their bids within 2 minutes of their latest bid, only with more than 5 minutes remaining (database time). The auction page provides a Cancel all my bids button beside the latest eligible bid. If the leader cancels, the highest remaining uncancelled bidder must still be verified and have enough available funds; otherwise cancellation is rejected without changes. All of the cancelling user's active bids are marked cancelled, their hold is released if they led, the replacement hold is acquired, the auction price/count/version is recalculated, and an audit row plus committed live event are saved atomically. No lower unfunded bid is silently skipped. Repeated request IDs return the original result; a cancelled bid request cannot create a new bid.

Migration 010 creates missing zero-balance wallets for verified users, initializes wallets for newly verified users, and adds unique paired fixed-price purchase ledger entries. Run npm run db:migrate before deploying this change. The runner also applies sql/purchases.sql. Older migrations preserve the later ledger kinds when rerun. Existing historical purchases are retained; no balances or historical ledger entries are invented by backfill. Wallet transaction history is owner-only. Withdrawals remain explicitly simulated; there is no bank payout.

Validation: npm test checks isolated databases. To test the purchase ledger, concurrent retries, rollback, wallet initialization and timed bid-cancellation rules against a disposable schema in the configured Supabase database, set FINAL_WALLET_DB_TEST=1 and run node --test test/final-wallet.test.js. The test removes its schema afterward.

Final demo: sign in as a verified seller, create an auction ending shortly, and bid from another verified account in a separate browser profile. Confirm the reservation, $1 minimum increment, and timed-cancellation notice. At the deadline, the dashboard must say pending until settlement commits, then show the winner and completed purchase/sale. Verify buyer/seller balances and history; restart the worker and confirm no second transfer. Test a no-bid auction, a wallet-funded fixed-price purchase, and a simulated withdrawal. For local Stripe deposits keep npm run stripe:listen running and restart the app after it saves the signing secret. For Render, configure a Stripe sandbox webhook for /api/wallet/webhook and use its own signing secret, rather than a localhost listener secret.

Migration 011 adds cancellation timestamps/audit records and the BID_CANCELLED event. Apply it before deploying the cancellation code. Cancelled bids are excluded from settlement but retained in bid history. Cancellation never changes wallet total balances: it releases/reserves available funds. Bids outside the cancellation window remain binding.
