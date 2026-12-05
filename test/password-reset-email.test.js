const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createPasswordResetEmailSender } = require("../services/password-reset-email");

const resetUrl = "https://exchange.test/auth/reset-password.html?token=" + "a".repeat(64);
const config = { apiKey: "re_test_only", from: "DragonExchange <auth@example.com>" };

test("delivery stays disabled without credentials and rejects partial configuration", function () {
  assert.equal(createPasswordResetEmailSender({ apiKey: "", from: "" }), undefined);
  for (const settings of [
    { apiKey: "", from: config.from }, { apiKey: config.apiKey, from: "" },
    { apiKey: "  ", from: config.from }, { apiKey: config.apiKey, from: "sender\n@example.com" }
  ]) {
    assert.throws(() => createPasswordResetEmailSender(settings), /Set both RESEND_API_KEY and RESEND_FROM/);
  }
});

test("Resend receives the recipient and expiring link through an authenticated, bounded request", async function () {
  const requests = [];
  const send = createPasswordResetEmailSender({
    ...config,
    fetchImpl: async function (url, options) {
      requests.push({ url, options });
      return { ok: true, json: async () => ({ id: "email-test-id" }) };
    }
  });
  assert.equal(await send("student@drexel.edu", resetUrl), "email-test-id");
  const { url, options } = requests[0];
  assert.equal(url, "https://api.resend.com/emails");
  assert.equal(options.method, "POST");
  assert.equal(options.headers.Authorization, "Bearer " + config.apiKey);
  assert.equal(options.headers["Content-Type"], "application/json");
  assert.equal(options.redirect, "error");
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.signal.aborted, false);
  const body = JSON.parse(options.body);
  assert.equal(body.from, config.from);
  assert.deepEqual(body.to, ["student@drexel.edu"]);
  assert.equal(body.subject, "Reset your DragonExchange password");
  assert.ok(body.text.includes(resetUrl));
  assert.match(body.text, /expires in 30 minutes.*only be used once/);
  assert.match(body.text, /did not request.*ignore this email/);
});

for (const status of [401, 403, 429, 500]) {
  test("Resend HTTP " + status + " fails without exposing provider content", async function () {
    const send = createPasswordResetEmailSender({
      ...config,
      fetchImpl: async () => ({ ok: false, status, json: async () => { throw new Error(resetUrl); } })
    });
    await assert.rejects(send("student@drexel.edu", resetUrl), function (error) {
      assert.equal(error.message, "Password reset email delivery failed.");
      assert.equal(error.cause, undefined);
      assert.ok(!error.stack.includes(resetUrl));
      return true;
    });
  });
}

test("network errors, timeouts, malformed JSON and missing email IDs are sanitized", async function () {
  for (const fetchImpl of [
    async () => { throw new Error(config.apiKey + resetUrl); },
    async () => { throw new DOMException(resetUrl, "TimeoutError"); },
    async () => ({ ok: true, json: async () => { throw new SyntaxError(resetUrl); } }),
    async () => ({ ok: true, json: async () => ({ error: resetUrl }) })
  ]) {
    const send = createPasswordResetEmailSender({ ...config, fetchImpl });
    await assert.rejects(send("student@drexel.edu", resetUrl), { message: "Password reset email delivery failed." });
  }
});
