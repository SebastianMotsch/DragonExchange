const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createVerificationEmailSender } = require("../services/verification-email");

test("verification delivery stays disabled without a shared sender and rejects unsafe origins", () => {
  assert.equal(createVerificationEmailSender(), undefined);
  for (const appOrigin of [null, "", "https://example.com/path", "https://example.com?token=x", "https://user:pass@example.com", "ftp://example.com"]) {
    assert.throws(() => createVerificationEmailSender({ sendEmail: async () => {}, appOrigin }), /Set APP_ORIGIN/);
  }
});

test("development allows HTTP and HTTPS; production requires HTTPS", t => {
  const previousMode = process.env.NODE_ENV;
  t.after(() => {
    if (previousMode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousMode;
  });
  const sendEmail = async () => {};

  process.env.NODE_ENV = "development";
  for (const appOrigin of ["http://localhost:3000", "http://192.168.1.10:3000", "https://exchange.test"]) {
    assert.doesNotThrow(() => createVerificationEmailSender({ sendEmail, appOrigin }));
  }

  process.env.NODE_ENV = "production";
  for (const appOrigin of ["http://localhost:3000", "http://exchange.test"]) {
    assert.throws(() => createVerificationEmailSender({ sendEmail, appOrigin }), /Use HTTPS in production/);
  }
  assert.doesNotThrow(() => createVerificationEmailSender({ sendEmail, appOrigin: "https://exchange.test" }));
});

test("verification email uses the shared sender with a plain text link and fragment token", async () => {
  let message;
  const send = createVerificationEmailSender({
    appOrigin: "http://localhost:3000",
    sendEmail: async value => { message = value; return "test-email-id"; }
  });
  const token = "a".repeat(64);
  assert.equal(await send("student@drexel.edu", token), "test-email-id");
  assert.equal(message.to, "student@drexel.edu");
  assert.equal(message.subject, "Verify your DragonExchange email");
  assert.ok(message.text.includes("http://localhost:3000/auth/verify.html#token=" + token));
  assert.match(message.text, /30 minutes/);
  assert.match(message.text, /only be used once/);
});

test("verification sender does not expose provider errors", async () => {
  const send = createVerificationEmailSender({
    appOrigin: "https://exchange.test",
    sendEmail: async () => { throw new Error("Private provider error"); }
  });
  await assert.rejects(send("student@drexel.edu", "a".repeat(64)), { message: "Verification email delivery failed." });
});
