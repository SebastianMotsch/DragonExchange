const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { hashResetToken } = require("../services/password-reset");

test("normal server startup connects recovery to Resend without exposing account or reset secrets", async function (t) {
  // These explicit values prevent dotenv from loading local credentials.
  process.env.DATABASE_URL = "";
  process.env.SESSION_SECRET = "";
  process.env.NODE_ENV = "test";
  process.env.APP_ORIGIN = "https://exchange.test";
  process.env.RESEND_API_KEY = "re_server_test_only";
  process.env.RESEND_FROM = "DragonExchange <auth@example.com>";

  const realFetch = globalThis.fetch;
  const deliveries = [];
  let rejectDelivery = false;
  t.mock.method(globalThis, "fetch", async function (url, options) {
    assert.equal(url, "https://api.resend.com/emails");
    deliveries.push(JSON.parse(options.body));
    return { ok: !rejectDelivery, json: async () => ({ id: "email-test-id" }) };
  });
  const app = require("../server");
  const db = require("../db");
  const storedHashes = [];
  t.mock.method(db, "query", async function (sql, values) {
    assert.match(sql, /INSERT INTO password_resets/);
    storedHashes.push(values[1]);
    return { rows: values[0] === "student@drexel.edu" ? [{ user_id: 1 }] : [] };
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = "http://127.0.0.1:" + server.address().port + "/auth/forgot-password";
  async function request(email) {
    const response = await realFetch(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email })
    });
    return { status: response.status, body: await response.json() };
  }
  try {
    const known = await request("student@drexel.edu");
    const missing = await request("missing@drexel.edu");
    assert.equal(known.status, 202);
    assert.deepEqual(known, missing);
    assert.equal(deliveries.length, 1);
    const link = deliveries[0].text.match(/https:\/\/\S+/)[0];
    const parsed = new URL(link);
    assert.equal(parsed.origin, process.env.APP_ORIGIN);
    assert.equal(parsed.pathname, "/auth/reset-password.html");
    const token = parsed.searchParams.get("token");
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.equal(storedHashes[0], hashResetToken(token));
    assert.ok(!JSON.stringify(known).includes(token));
    rejectDelivery = true;
    assert.deepEqual(await request("student@drexel.edu"), missing);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await db.end();
  }
});
