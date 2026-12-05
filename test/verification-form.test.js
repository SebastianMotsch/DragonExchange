const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const script = readFileSync(join(__dirname, "../public/assets/js/verify-email.js"), "utf8");

function loadForm(hash = "", status = 200) {
  const elements = {};
  const requests = [];
  let historyUrl;
  for (const id of ["verify-form", "verify-submit", "verify-status", "resend-form", "resend-email", "resend-submit", "resend-status"]) {
    elements[id] = {
      value: "", hidden: false, disabled: false, textContent: "", listeners: {},
      addEventListener(event, listener) { this.listeners[event] = listener; },
      focus() {}
    };
  }
  runInNewContext(script, {
    document: { getElementById: id => elements[id] },
    window: {
      location: { hash, pathname: "/auth/verify.html", search: "" },
      history: { replaceState: (state, title, url) => { historyUrl = url; } }
    },
    URLSearchParams, AbortSignal,
    fetch: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return { ok: status >= 200 && status < 300, status };
    }
  });
  return { elements, requests, historyUrl, submit: id => elements[id].listeners.submit({ preventDefault() {} }) };
}

test("link tokens are removed from the URL and verification requires explicit confirmation", async () => {
  const token = "b".repeat(64);
  const page = loadForm("#token=" + token);
  assert.equal(page.historyUrl, "/auth/verify.html");
  assert.equal(page.requests.length, 0);
  assert.equal(page.elements["verify-form"].hidden, false);
  await page.submit("verify-form");
  assert.deepEqual(page.requests, [{ url: "/auth/verify", body: { token } }]);
  assert.equal(page.elements["verify-form"].hidden, true);
  assert.match(page.elements["verify-status"].textContent, /can now log in/);
  await page.submit("verify-form");
  assert.equal(page.requests.length, 1);
});

test("missing or malformed links leave resend available without verification requests", async () => {
  for (const hash of ["", "#token=invalid"]) {
    const page = loadForm(hash);
    assert.equal(page.elements["verify-form"].hidden, true);
    await page.submit("verify-form");
    assert.equal(page.requests.length, 0);
    page.elements["resend-email"].value = " Student@DREXEL.EDU ";
    await page.submit("resend-form");
    assert.deepEqual(page.requests, [{ url: "/auth/resend-verification", body: { email: "student@drexel.edu" } }]);
  }
});

test("expired links explain recovery and resend limits give useful feedback", async () => {
  const expired = loadForm("#token=" + "a".repeat(64), 400);
  await expired.submit("verify-form");
  assert.match(expired.elements["verify-status"].textContent, /invalid or expired/);
  assert.equal(expired.elements["verify-submit"].disabled, false);
  const limited = loadForm("", 429);
  limited.elements["resend-email"].value = "student@drexel.edu";
  await limited.submit("resend-form");
  assert.match(limited.elements["resend-status"].textContent, /15 minutes/);
  assert.equal(limited.elements["resend-submit"].disabled, false);
});
