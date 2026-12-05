const { test, before, beforeEach, afterEach, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const bcrypt = require("bcrypt");
const { PGlite } = require("@electric-sql/pglite");
const poolFor = require("../scripts/pglite-pool");
const productionDb = require("../db");
const { createApp } = require("../app");
const createRouter = require("../routes/password-reset");
const { createResetToken, hashResetToken, isResetTokenValid } = require("../services/password-reset");

// Production auth uses the isolated database; email delivery stays mocked.
process.env.APP_ORIGIN = "https://exchange.test";
let pg, db, server, baseUrl, app, oldHash;
let deliveries, failDelivery, waitForDelivery;
const oldPassword = "OldPassword123!";
const newPassword = "NewPassword456!";

before(async function () {
  pg = new PGlite();
  await pg.exec(fs.readFileSync(path.join(__dirname, "../sql/schema.sql"), "utf8"));
  await pg.exec("CREATE ROLE anon; CREATE ROLE authenticated;");
  const migration = fs.readFileSync(path.join(__dirname, "../sql/migrations/003_password_resets.sql"), "utf8");
  await pg.exec(migration);
  await pg.exec(migration);
  db = poolFor(pg);
  productionDb.query = (...args) => db.query(...args);
  oldHash = await bcrypt.hash(oldPassword, 4);
});

beforeEach(async function () {
  await db.query('DELETE FROM "session"');
  await db.query("DELETE FROM listings");
  await db.query("DELETE FROM users");
  await db.query(
    `INSERT INTO users(id, email, password_hash, verified) VALUES
     (1, 'student@drexel.edu', $1, true), (2, 'other@drexel.edu', $1, true)`, [oldHash]
  );
  deliveries = [];
  failDelivery = false;
  waitForDelivery = null;

  app = createApp({
    db: db,
    sessionStore: new PgSession({ pool: db, pruneSessionInterval: false }),
    sessionSecret: "password-recovery-test-only",
    configured: function () { return true; },
    sendPasswordResetEmail: async function (email, resetUrl) {
      if (waitForDelivery) await waitForDelivery;
      if (failDelivery) {
        throw new Error("Test delivery failed");
      }
      deliveries.push({ email: email, resetUrl: resetUrl });
    }
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise(function (resolve) { server.once("listening", resolve); });
  baseUrl = "http://127.0.0.1:" + server.address().port;
});

afterEach(async function () {
  if (server) await new Promise(function (resolve) { server.close(resolve); });
});
after(async function () {
  if (pg) await pg.close();
  await productionDb.end();
});

async function post(route, body, cookie) {
  return fetch(baseUrl + "/auth/" + route, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body)
  });
}
async function requestToken(email = "student@drexel.edu") {
  const response = await post("forgot-password", { email: email });
  assert.equal(response.status, 202);
  const delivery = deliveries[deliveries.length - 1];
  return new URL(delivery.resetUrl).searchParams.get("token");
}
async function reset(token, password = newPassword, cookie) {
  return post("reset-password", { token: token, password: password, confirmPassword: password }, cookie);
}
async function login(email = "student@drexel.edu", password = oldPassword) {
  const response = await post("login", { email: email, password: password });
  assert.equal(response.status, 204);
  return response.headers.get("set-cookie").split(";")[0];
}
async function currentPasswordHash() {
  return (await db.query("SELECT password_hash FROM users WHERE id = 1")).rows[0].password_hash;
}

test("requests normalize email, use the trusted origin and hide account existence", async function () {
  const known = await post("forgot-password", { email: " STUDENT@DREXEL.EDU " });
  const missing = await post("forgot-password", { email: "missing@drexel.edu" });
  assert.equal(known.status, 202);
  assert.equal(missing.status, 202);
  assert.deepEqual(await known.json(), await missing.json());
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].email, "student@drexel.edu");
  assert.equal(new URL(deliveries[0].resetUrl).origin, "https://exchange.test");
  assert.equal(known.headers.get("cache-control"), "no-store");
});

test("only a random token's hash and a 30-minute expiry are stored", async function () {
  const token = await requestToken();
  assert.match(token, /^[a-f0-9]{64}$/);
  const stored = (await db.query("SELECT * FROM password_resets")).rows[0];
  assert.deepEqual(Object.keys(stored).sort(), ["expires_at", "token_hash", "user_id"]);
  assert.equal(stored.token_hash, hashResetToken(token));
  assert.notEqual(stored.token_hash, token);
  const remaining = new Date(stored.expires_at).getTime() - Date.now();
  assert.ok(remaining > 29 * 60 * 1000 && remaining <= 30 * 60 * 1000);
  assert.equal((await post("check-reset-token", { token: token })).status, 200);
});

test("a newer request replaces the previous token", async function () {
  const first = await requestToken();
  const second = await requestToken();
  assert.notEqual(first, second);
  assert.equal(await isResetTokenValid(db, first), false);
  assert.equal(await isResetTokenValid(db, second), true);
  assert.equal((await reset(first)).status, 400);
  assert.equal((await db.query("SELECT * FROM password_resets")).rows.length, 1);
});

test("missing/non-text/invalid emails cannot create reset records", async function () {
  for (const email of [undefined, null, 123, [], {}, "", "student@example.com", "a.b@drexel.edu", "a+b@drexel.edu", "two words@drexel.edu"]) {
    const response = await post("forgot-password", { email: email });
    assert.ok(response.status === 400 || response.status === 422);
  }
  assert.equal(deliveries.length, 0);
  assert.equal((await db.query("SELECT * FROM password_resets")).rows.length, 0);
});

test("missing, malformed and unknown tokens cannot check or reset a password", async function (t) {
  const hashing = t.mock.method(bcrypt, "hash");
  for (const token of [undefined, null, [], 123, "", "a".repeat(63), "a".repeat(64) + "\n", "z".repeat(64), "b".repeat(64)]) {
    const response = await post("check-reset-token", { token: token });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "INVALID_RESET_TOKEN");
    assert.equal((await reset(token)).status, 400);
  }
  assert.equal(hashing.mock.callCount(), 0);
  assert.equal(await currentPasswordHash(), oldHash);
});

test("expired tokens fail without hashing or changing the password", async function (t) {
  const token = await requestToken();
  await db.query("UPDATE password_resets SET expires_at = now() - interval '1 second'");
  const hashing = t.mock.method(bcrypt, "hash");
  assert.equal((await post("check-reset-token", { token: token })).status, 400);
  assert.equal((await reset(token)).status, 400);
  assert.equal(hashing.mock.callCount(), 0);
  assert.equal(await currentPasswordHash(), oldHash);
});

test("registration's password policy also applies to resets", async function () {
  const token = await requestToken();
  for (const password of ["", "Abc1!", "example123!", "ExamplePass!", "Example123", "Example123 "]) {
    const response = await reset(token, password);
    assert.equal(response.status, 422);
    assert.match((await response.json()).error, /8 characters/);
  }
  assert.equal(await currentPasswordHash(), oldHash);
  assert.equal(await isResetTokenValid(db, token), true);
});

test("password length feedback works for ASCII and multi-byte characters", async function () {
  const token = await requestToken();
  for (const password of ["A1!" + "a".repeat(70), "A1!" + "\u00e9".repeat(35), "A1!" + "\u{1f600}".repeat(18)]) {
    const response = await reset(token, password);
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), {
      code: "PASSWORD_TOO_LONG", error: "Your password is too long. Shorten it and try again."
    });
  }
  assert.equal(await currentPasswordHash(), oldHash);
});

test("reset requires text passwords and matching confirmation", async function () {
  const token = await requestToken();
  for (const body of [
    { token: token },
    { token: token, password: 123, confirmPassword: newPassword },
    { token: token, password: newPassword, confirmPassword: [] }
  ]) {
    assert.equal((await post("reset-password", body)).status, 400);
  }
  const mismatch = await post("reset-password", { token: token, password: newPassword, confirmPassword: "Different123!" });
  assert.equal(mismatch.status, 422);
  assert.equal((await mismatch.json()).code, "PASSWORD_MISMATCH");
  assert.equal(await isResetTokenValid(db, token), true);
});

test("valid reset hashes with cost 12, rejects the old password, and cannot be reused", async function () {
  const token = await requestToken();
  const response = await reset(token);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { message: "Your password was reset. Log in with your new password." });
  const stored = await currentPasswordHash();
  assert.equal(bcrypt.getRounds(stored), 12);
  assert.equal(await bcrypt.compare(newPassword, stored), true);
  assert.equal(await bcrypt.compare(oldPassword, stored), false);
  assert.equal((await post("login", { email: "student@drexel.edu", password: oldPassword })).status, 401);
  await login("student@drexel.edu", newPassword);
  assert.equal((await reset(token)).status, 400);
  assert.equal((await post("check-reset-token", { token: token })).status, 400);
  assert.equal((await db.query("SELECT * FROM password_resets")).rows.length, 0);
  assert.equal((await db.query("SELECT verified FROM users WHERE id = 1")).rows[0].verified, true);
});

test("a password at bcrypt's exact limit is accepted unchanged", async function () {
  const token = await requestToken();
  const password = " A1!" + "a".repeat(68);
  assert.equal((await reset(token, password)).status, 200);
  assert.equal(await bcrypt.compare(password, await currentPasswordHash()), true);
});

test("reset preserves the account identity and its marketplace listings", async function () {
  const accountBefore = await db.query("SELECT id, email, name, verified, created_at FROM users ORDER BY id");
  const listingBefore = await db.query(
    `INSERT INTO listings (seller_id, title, description, category, price_cents)
     VALUES (1, 'Textbook', 'Existing account listing', 'Books', 1200) RETURNING *`
  );
  const token = await requestToken();
  assert.equal((await reset(token)).status, 200);
  assert.deepEqual((await db.query("SELECT id, email, name, verified, created_at FROM users ORDER BY id")).rows, accountBefore.rows);
  assert.deepEqual((await db.query("SELECT * FROM listings")).rows, listingBefore.rows);
  assert.equal(await bcrypt.compare(newPassword, await currentPasswordHash()), true);
});

test("reset revokes all target sessions, clears its browser cookie and disconnects their sockets", async function () {
  const firstCookie = await login();
  const secondCookie = await login();
  const otherCookie = await login("other@drexel.edu");
  const beforeReset = await db.query(`SELECT sid FROM "session" WHERE sess->>'userId' = '1'`);
  assert.equal(beforeReset.rows.length, 2);
  const disconnected = [];
  app.locals.io = {
    in: function (room) {
      return { disconnectSockets: function (close) { assert.equal(close, true); disconnected.push(room); } };
    }
  };
  const token = await requestToken();
  const response = await reset(token, newPassword, firstCookie);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("set-cookie"), /connect\.sid=;/);
  assert.deepEqual(disconnected.sort(), beforeReset.rows.map(function (row) { return "session:" + row.sid; }).sort());
  for (const cookie of [firstCookie, secondCookie]) {
    assert.equal((await fetch(baseUrl + "/auth/me", { headers: { Cookie: cookie } })).status, 401);
  }
  assert.equal((await fetch(baseUrl + "/auth/me", { headers: { Cookie: otherCookie } })).status, 200);
  assert.equal((await db.query(`SELECT * FROM "session" WHERE sess->>'userId' = '1'`)).rows.length, 0);
});

test("a login that checked the old password cannot survive a concurrent reset", async function (t) {
  const token = await requestToken();
  const comparePassword = bcrypt.compare;
  let resumeLogin, passwordChecked;
  const paused = new Promise(resolve => { resumeLogin = resolve; });
  const checked = new Promise(resolve => { passwordChecked = resolve; });
  t.mock.method(bcrypt, "compare", async function (password, hash) {
    const matches = await comparePassword(password, hash);
    if (password === oldPassword && hash === oldHash) {
      passwordChecked();
      await paused;
    }
    return matches;
  });

  const pendingLogin = post("login", { email: "student@drexel.edu", password: oldPassword });
  try {
    await checked;
    assert.equal((await reset(token)).status, 200);
  } finally {
    resumeLogin();
  }

  const response = await pendingLogin;
  assert.equal(response.status, 401);
  assert.match(response.headers.get("set-cookie"), /connect\.sid=;/);
  assert.equal((await db.query(`SELECT * FROM "session" WHERE sess->>'userId' = '1'`)).rows.length, 0);
  const cookie = await login("student@drexel.edu", newPassword);
  assert.equal((await fetch(baseUrl + "/auth/me", { headers: { Cookie: cookie } })).status, 200);
});

test("a failed final login check discards the new session", async function (t) {
  const query = productionDb.query;
  let reads = 0;
  t.mock.method(productionDb, "query", async function (sql, values) {
    reads++;
    if (reads === 2) throw new Error("Test login recheck failure");
    return query(sql, values);
  });
  const response = await post("login", { email: "student@drexel.edu", password: oldPassword });
  assert.equal(response.status, 503);
  assert.match(response.headers.get("set-cookie"), /connect\.sid=;/);
  assert.equal((await db.query(`SELECT * FROM "session" WHERE sess->>'userId' = '1'`)).rows.length, 0);
});

test("simultaneous submissions can consume the token only once", async function () {
  const token = await requestToken();
  const responses = await Promise.all([reset(token), reset(token)]);
  assert.deepEqual(responses.map(function (response) { return response.status; }).sort(), [200, 400]);
});

test("expiry is checked again if a token expires during hashing", async function (t) {
  const token = await requestToken();
  t.mock.method(bcrypt, "hash", async function () {
    await db.query("UPDATE password_resets SET expires_at = now() - interval '1 second'");
    return oldHash;
  });
  assert.equal((await reset(token)).status, 400);
  assert.equal(await currentPasswordHash(), oldHash);
});

test("session deletion failure rolls back the password change and token consumption", async function (t) {
  await login();
  const token = await requestToken();
  const originalConnect = db.connect;
  t.mock.method(db, "connect", async function () {
    const client = await originalConnect();
    return {
      release: client.release,
      query: function (sql, values) {
        if (sql.includes('DELETE FROM "session"')) throw new Error("Test database failure");
        return client.query(sql, values);
      }
    };
  });
  const response = await reset(token);
  assert.equal(response.status, 503);
  assert.equal(await currentPasswordHash(), oldHash);
  assert.equal(await isResetTokenValid(db, token), true);
  assert.equal((await db.query('SELECT * FROM "session"')).rows.length, 1);
});

test("request limits group normalized email addresses without grouping campus IPs", async function () {
  for (let i = 0; i < 5; i++) {
    assert.equal((await post("forgot-password", { email: " STUDENT@DREXEL.EDU " })).status, 202);
  }
  const blocked = await post("forgot-password", { email: "student@drexel.edu" });
  assert.equal(blocked.status, 429);
  assert.ok(blocked.headers.get("retry-after"));
  assert.equal((await post("forgot-password", { email: "other@drexel.edu" })).status, 202);
  assert.equal((await post("forgot-password", { email: "missing@drexel.edu" })).status, 202);
});

test("link checks and reset attempts share a per-token rate limit", async function () {
  const token = await requestToken();
  for (let i = 0; i < 10; i++) {
    assert.equal((await post("check-reset-token", { token: token })).status, 200);
  }
  assert.equal((await reset(token)).status, 429);
  const secondToken = await requestToken("other@drexel.edu");
  assert.equal((await post("check-reset-token", { token: secondToken })).status, 200);
});

test("delivery errors do not reveal whether an account exists", async function () {
  failDelivery = true;
  const known = await post("forgot-password", { email: "student@drexel.edu" });
  const missing = await post("forgot-password", { email: "missing@drexel.edu" });
  assert.equal(known.status, 202);
  assert.equal(missing.status, 202);
  assert.deepEqual(await known.json(), await missing.json());
});

test("database failures keep the generic request response and never send a link", async function (t) {
  const originalQuery = db.query;
  t.mock.method(db, "query", async function (sql, values) {
    if (sql.includes("INSERT INTO password_resets")) throw new Error("Test lookup failure");
    return originalQuery(sql, values);
  });
  const known = await post("forgot-password", { email: "student@drexel.edu" });
  const missing = await post("forgot-password", { email: "missing@drexel.edu" });
  assert.equal(known.status, 202);
  assert.equal(missing.status, 202);
  assert.deepEqual(await known.json(), await missing.json());
  assert.equal(deliveries.length, 0);
  assert.equal((await db.query("SELECT * FROM password_resets")).rows.length, 0);
});

test("a slow email provider does not delay the generic request response", async function () {
  let finishDelivery;
  waitForDelivery = new Promise(function (resolve) { finishDelivery = resolve; });
  try {
    const response = await fetch(baseUrl + "/auth/forgot-password", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "student@drexel.edu" }), signal: AbortSignal.timeout(3000)
    });
    assert.equal(response.status, 202);
    assert.equal(deliveries.length, 0);
    const missing = await post("forgot-password", { email: "missing@drexel.edu" });
    assert.equal(missing.status, 202);
    assert.deepEqual(await response.json(), await missing.json());
  } finally {
    finishDelivery();
    await new Promise(function (resolve) { setImmediate(resolve); });
  }
});

test("simultaneous password hashing is bounded and releases capacity afterward", async function (t) {
  const token = await requestToken();
  let finishHashing, fourStarted;
  const held = new Promise(function (resolve) { finishHashing = resolve; });
  const started = new Promise(function (resolve) { fourStarted = resolve; });
  let hashingCount = 0;
  t.mock.method(bcrypt, "hash", async function () {
    hashingCount++;
    if (hashingCount === 4) fourStarted();
    await held;
    return oldHash;
  });
  const pending = [reset(token), reset(token), reset(token), reset(token)];
  try {
    await started;
    const busy = await reset(token);
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get("retry-after"), "1");
    assert.equal(hashingCount, 4);
  } finally {
    finishHashing();
    await Promise.all(pending);
  }
  const nextToken = await createResetToken(db, "student@drexel.edu");
  assert.equal((await reset(nextToken)).status, 200);
});

test("unconfigured delivery reports unavailable without creating or exposing tokens", async function () {
  const unconfigured = express();
  unconfigured.use(express.json());
  unconfigured.use("/auth", createRouter(db));
  const local = unconfigured.listen(0, "127.0.0.1");
  await new Promise(function (resolve) { local.once("listening", resolve); });
  try {
    for (const email of ["student@drexel.edu", "missing@drexel.edu"]) {
      const response = await fetch("http://127.0.0.1:" + local.address().port + "/auth/forgot-password", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: email })
      });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "Password recovery is not available yet. Please try again later." });
    }
    assert.equal((await db.query("SELECT * FROM password_resets")).rows.length, 0);
  } finally {
    await new Promise(function (resolve) { local.close(resolve); });
  }
});

test("missing or unsafe APP_ORIGIN disables recovery before creating a token", async function () {
  const savedOrigin = process.env.APP_ORIGIN;
  const savedMode = process.env.NODE_ENV;
  try {
    const origins = [undefined, "", "not-a-url", "ftp://exchange.test", "https://user:pass@exchange.test",
      "https://exchange.test/path", "https://exchange.test?query=1", "https://exchange.test#fragment", "http://exchange.test"];
    for (const [index, origin] of origins.entries()) {
      if (origin === undefined) delete process.env.APP_ORIGIN;
      else process.env.APP_ORIGIN = origin;
      process.env.NODE_ENV = "production";
      assert.equal((await post("forgot-password", { email: "student" + index + "@drexel.edu" })).status, 503);
      assert.equal(deliveries.length, 0);
      assert.equal((await db.query("SELECT * FROM password_resets")).rows.length, 0);
    }
  } finally {
    process.env.APP_ORIGIN = savedOrigin;
    if (savedMode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedMode;
  }
});

test("reset records cascade on account deletion and are private to the backend", async function () {
  await createResetToken(db, "student@drexel.edu");
  for (const role of ["anon", "authenticated"]) {
    assert.equal((await db.query("SELECT has_table_privilege($1, 'password_resets', 'SELECT') AS allowed", [role])).rows[0].allowed, false);
    assert.equal((await db.query("SELECT has_table_privilege($1, 'session', 'SELECT') AS allowed", [role])).rows[0].allowed, false);
  }
  await db.query("GRANT SELECT ON password_resets TO anon");
  await db.query("SET ROLE anon");
  try {
    assert.equal((await db.query("SELECT * FROM password_resets")).rows.length, 0);
  } finally {
    await db.query("RESET ROLE");
    await db.query("REVOKE SELECT ON password_resets FROM anon");
  }
  await db.query("DELETE FROM users WHERE id = 1");
  assert.equal((await db.query("SELECT * FROM password_resets")).rows.length, 0);
});

test("reset page suppresses referrers and caching", async function () {
  const response = await fetch(baseUrl + "/auth/reset-password.html");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("cache-control"), "no-store");
});
