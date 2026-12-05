const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const bcrypt = require("bcrypt");
const session = require("express-session");
const { PGlite } = require("@electric-sql/pglite");
const { io: connect } = require("socket.io-client");

process.env.DATABASE_URL = "";
process.env.SESSION_SECRET = "";
process.env.RESEND_API_KEY = "";
process.env.RESEND_FROM = "";
process.env.APP_ORIGIN = "https://exchange.test";

const { createApp } = require("../app");
const { createAuctionServer } = require("../lib/live-auctions");
const productionDb = require("../db");
const originalQuery = productionDb.query;
const originalConnect = productionDb.connect;
const sql = file => readFileSync(join(__dirname, "..", file), "utf8");
const migration = sql("sql/migrations/007_email_verifications.sql");
const sent = [];
let pg, pool, app, live, base;

before(async () => {
  pg = new PGlite();
  const schema = sql("sql/schema.sql");
  await pg.exec(schema.slice(0, schema.indexOf("CREATE TABLE IF NOT EXISTS email_verifications")));
  await pg.query("INSERT INTO users (email, password_hash, verified) VALUES ('existing@drexel.edu', 'fixture', true)");
  await pg.exec(migration);
  await pg.exec(migration);
  for (const name of ["001_auctions.sql", "002_live_bidding.sql", "003_listing_photos.sql", "003_auction_deadlines.sql", "004_wallet_funding.sql", "005_auction_settlement.sql", "006_wallet_withdrawals.sql", "003_password_resets.sql"]) {
    await pg.exec(sql("sql/migrations/" + name));
  }
  await pg.exec(sql("sql/purchases.sql"));
  pool = require("../scripts/pglite-pool")(pg);
  productionDb.query = pool.query.bind(pool);
  productionDb.connect = pool.connect.bind(pool);
  app = createApp({
    db: pool,
    sessionStore: new session.MemoryStore(),
    sessionSecret: "verification-flow-test",
    configured: () => true,
    sendVerificationEmail: async (email, token) => { sent.push({ email, token }); },
    fundingOptions: {
      stripe: { checkout: { sessions: { create: () => { throw new Error("Unverified checkout must not contact Stripe"); } } } },
      webhookSecret: "test-only"
    }
  });
  live = createAuctionServer(app, pool);
  live.server.listen(0, "127.0.0.1");
  await new Promise(resolve => live.server.once("listening", resolve));
  base = "http://127.0.0.1:" + live.server.address().port;
});

after(async () => {
  if (live) await new Promise(resolve => live.io.close(resolve));
  productionDb.query = originalQuery;
  productionDb.connect = originalConnect;
  if (pg) await pg.close();
  await productionDb.end();
});

function post(path, body, cookie) {
  return fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "DragonExchange", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body)
  });
}

const registration = email => ({ name: "Test student", email, password: "Example123!" });

test("migration preserves existing users, repeats safely, and revokes Supabase browser grants", async () => {
  assert.deepEqual((await pool.query("SELECT email, verified FROM users")).rows, [
    { email: "existing@drexel.edu", verified: true }
  ]);
  await pg.exec("CREATE ROLE anon; CREATE ROLE authenticated; GRANT ALL ON email_verifications TO anon, authenticated;");
  await pg.exec(migration);
  const result = await pool.query(`SELECT relrowsecurity AS rls,
    has_table_privilege('anon', 'email_verifications', 'SELECT') AS anon_read,
    has_table_privilege('authenticated', 'email_verifications', 'SELECT') AS authenticated_read
    FROM pg_class WHERE oid = 'email_verifications'::regclass`);
  assert.deepEqual(result.rows[0], { rls: true, anon_read: false, authenticated_read: false });
});

test("registration sends a hashed, expiring token and verification enables real login", async () => {
  const account = registration(" NewStudent@DREXEL.EDU ");
  const created = await post("/auth/register", account);
  assert.equal(created.status, 201);
  const message = await created.text();
  const email = sent.at(-1);
  assert.equal(email.email, "newstudent@drexel.edu");
  assert.match(email.token, /^[a-f0-9]{64}$/);
  assert.equal(message.includes(email.token), false);
  const record = await pool.query(`SELECT token_hash, expires_at > now() AS unexpired
    FROM email_verifications JOIN users ON users.id = user_id WHERE email = $1`, [email.email]);
  assert.equal(record.rows[0].token_hash, createHash("sha256").update(email.token).digest("hex"));
  assert.equal(record.rows[0].unexpired, true);
  const credentials = { email: email.email, password: account.password };
  assert.equal((await post("/auth/login", credentials)).status, 403);
  const verified = await post("/auth/verify", { token: email.token });
  assert.equal(verified.status, 200);
  assert.equal(verified.headers.get("set-cookie"), null);
  assert.equal((await post("/auth/verify", { token: email.token })).status, 400);
  assert.equal((await post("/auth/login", credentials)).status, 204);
});

test("resend replaces previous links and expired links cannot verify an account", async () => {
  const email = "replacement@drexel.edu";
  assert.equal((await post("/auth/register", registration(email))).status, 201);
  const first = sent.at(-1).token;
  await pool.query("UPDATE email_verifications SET expires_at = now() - interval '1 second'");
  assert.equal((await post("/auth/verify", { token: first })).status, 400);
  assert.equal((await post("/auth/resend-verification", { email })).status, 202);
  const second = sent.at(-1).token;
  assert.notEqual(first, second);
  assert.equal((await post("/auth/verify", { token: first })).status, 400);
  assert.equal((await post("/auth/resend-verification", { email })).status, 202);
  const third = sent.at(-1).token;
  assert.notEqual(second, third);
  assert.equal((await post("/auth/verify", { token: second })).status, 400);
  assert.equal((await post("/auth/verify", { token: third })).status, 200);
});

test("resend hides whether an account is missing, pending, or verified", async () => {
  await post("/auth/register", registration("pending@drexel.edu"));
  const before = sent.length;
  const results = [];
  for (const email of ["pending@drexel.edu", "missing@drexel.edu", "existing@drexel.edu"]) {
    const response = await post("/auth/resend-verification", { email });
    assert.equal(response.status, 202);
    results.push(await response.text());
  }
  assert.equal(results[0], results[1]);
  assert.equal(results[1], results[2]);
  assert.equal(sent.length, before + 1);
});

test("resend limits normalized email addresses without grouping campus users by IP", async () => {
  for (let i = 0; i < 5; i++) {
    assert.equal((await post("/auth/resend-verification", { email: " LIMIT@DREXEL.EDU " })).status, 202);
  }
  const blocked = await post("/auth/resend-verification", { email: "limit@drexel.edu" });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  assert.equal((await post("/auth/resend-verification", { email: "other@drexel.edu" })).status, 202);
  for (const email of [null, 12, "student@example.com", "student@sub.drexel.edu", "student.name@drexel.edu"]) {
    assert.equal((await post("/auth/resend-verification", { email })).status, 400);
  }
});

test("failed delivery leaves a pending account that can request another email", async (t) => {
  const sender = app.locals.sendVerificationEmail;
  t.mock.method(app.locals, "sendVerificationEmail", async () => { throw new Error("private provider details"); });
  const created = await post("/auth/register", registration("retry@drexel.edu"));
  assert.equal(created.status, 201);
  const body = await created.text();
  assert.match(body, /Request a new email/);
  assert.equal(body.includes("private provider details"), false);
  assert.equal((await pool.query("SELECT verified FROM users WHERE email = 'retry@drexel.edu'")).rows[0].verified, false);
  app.locals.sendVerificationEmail = sender;
  assert.equal((await post("/auth/resend-verification", { email: "retry@drexel.edu" })).status, 202);
  assert.equal((await post("/auth/verify", { token: sent.at(-1).token })).status, 200);
});

test("resend responds before a slow provider finishes", { timeout: 3000 }, async (t) => {
  await post("/auth/register", registration("slow@drexel.edu"));
  let finish;
  const delivery = new Promise(resolve => { finish = resolve; });
  t.mock.method(app.locals, "sendVerificationEmail", () => delivery);
  try {
    assert.equal((await post("/auth/resend-verification", { email: "slow@drexel.edu" })).status, 202);
  } finally {
    finish();
  }
});

test("missing email configuration rejects registration before creating an account", async (t) => {
  const sender = app.locals.sendVerificationEmail;
  t.after(() => { app.locals.sendVerificationEmail = sender; });
  app.locals.sendVerificationEmail = undefined;
  assert.equal((await post("/auth/register", registration("disabled@drexel.edu"))).status, 503);
  assert.equal((await post("/auth/resend-verification", { email: "disabled@drexel.edu" })).status, 503);
  assert.equal((await pool.query("SELECT id FROM users WHERE email = 'disabled@drexel.edu'")).rowCount, 0);
});

test("anonymous and pending accounts cannot create listings, auctions, purchases, deposits, or bid", { timeout: 10000 }, async () => {
  const hash = await bcrypt.hash("Example123!", 4);
  const { rows: [user] } = await pool.query("INSERT INTO users (email, password_hash, verified) VALUES ('restricted@drexel.edu', $1, true) RETURNING id", [hash]);
  const login = await post("/auth/login", { email: "restricted@drexel.edu", password: "Example123!" });
  assert.equal(login.status, 204);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  // Model a stale session; authorization must recheck the database.
  await pool.query("UPDATE users SET verified = false WHERE id = $1", [user.id]);
  const actions = [
    ["/listings", { title: "Book", description: "A book", category: "Books", price: "10", verified: true, sellerId: 1 }],
    ["/api/auctions", { title: "Book", description: "A book", category: "Books", startingPrice: "10", endsAt: new Date(Date.now() + 60000).toISOString() }],
    ["/purchases", { listingId: 1, expectedAmountCents: 1000 }],
    ["/api/wallet/checkout", { amount: "10", requestId: randomUUID() }]
  ];
  for (const [path, body] of actions) {
    assert.equal((await post(path, body)).status, 401, path);
    assert.equal((await post(path, body, cookie)).status, 403, path);
  }
  for (const page of ["/listings/create.html", "/auctions/create.html", "/account/wallet.html"]) {
    assert.equal((await fetch(base + page, { redirect: "manual" })).status, 302);
    assert.equal((await fetch(base + page, { headers: { Cookie: cookie } })).status, 403);
  }
  const socket = connect(base, { transports: ["websocket"], extraHeaders: { Cookie: cookie }, reconnection: false });
  try {
    await assert.rejects(new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
    }));
  } finally {
    socket.disconnect();
  }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM listings")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM wallet_deposits")).rows[0].n, 0);

  assert.equal((await post("/auth/resend-verification", { email: "restricted@drexel.edu" })).status, 202);
  assert.equal((await post("/auth/verify", { token: sent.at(-1).token })).status, 200);
  const verifiedSocket = connect(base, { transports: ["websocket"], extraHeaders: { Cookie: cookie }, reconnection: false });
  try {
    await new Promise((resolve, reject) => {
      verifiedSocket.once("connect", resolve);
      verifiedSocket.once("connect_error", reject);
    });
  } finally {
    verifiedSocket.disconnect();
  }
  const created = await post("/listings", actions[0][1], cookie);
  assert.equal(created.status, 201);
  assert.equal((await pool.query("SELECT seller_id FROM listings")).rows[0].seller_id, user.id);
});

test("verification page is reachable with cache and referrer protections", async () => {
  const page = await fetch(base + "/auth/verify.html");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.match(await page.text(), /id="resend-form"/);
});
