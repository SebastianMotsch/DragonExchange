const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const bcrypt = require("bcrypt");

test("production startup wires registration and resend through the shared Resend transport", async t => {
  process.env.DATABASE_URL = "";
  process.env.SESSION_SECRET = "";
  process.env.APP_ORIGIN = "https://exchange.test";
  process.env.RESEND_API_KEY = "test-key";
  process.env.RESEND_FROM = "DragonExchange <onboarding@resend.dev>";
  const realFetch = globalThis.fetch;
  const emails = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.resend.com/emails");
    assert.equal(options.headers.Authorization, "Bearer test-key");
    emails.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ id: "test-email-id" }) };
  });
  t.mock.method(bcrypt, "hash", async () => "fixture-hash");
  const app = require("../server");
  const db = require("../db");
  const hashes = [];
  t.mock.method(db, "query", async (sql, values) => {
    if (sql.includes("INSERT INTO email_verifications")) {
      hashes.push(values[0]);
      return { rowCount: 1, rows: [] };
    }
    assert.ok(sql.includes("INSERT INTO users") || sql.startsWith("SELECT id FROM users"));
    return { rowCount: 1, rows: [{ id: 7 }] };
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (path, body) => realFetch(base + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  try {
    const created = await post("/auth/register", { name: "Student", email: "student@drexel.edu", password: "Example123!" });
    assert.equal(created.status, 201);
    const response = await created.text();
    assert.equal((await post("/auth/resend-verification", { email: "student@drexel.edu" })).status, 202);
    assert.equal(emails.length, 2);
    for (const [index, email] of emails.entries()) {
      assert.deepEqual(email.to, ["student@drexel.edu"]);
      assert.equal(email.subject, "Verify your DragonExchange email");
      const link = new URL(email.text.match(/https:\/\/\S+/)[0]);
      const token = new URLSearchParams(link.hash.slice(1)).get("token");
      assert.equal(link.origin, "https://exchange.test");
      assert.equal(link.pathname, "/auth/verify.html");
      assert.equal(link.search, "");
      assert.equal(hashes[index], createHash("sha256").update(token).digest("hex"));
      assert.equal(response.includes(token), false);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await db.end();
  }
});
