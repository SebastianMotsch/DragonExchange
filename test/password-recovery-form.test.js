const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { runInNewContext } = require("node:vm");
const testToken = "a".repeat(64);

// Exercise the real browser scripts with the small DOM interface they use.
async function loadForm(page, responses = [], query = "?token=" + testToken) {
  const elements = {};
  const requests = [];
  let focused, address;
  const ids = page === "forgot-password" ? [
    "forgot-password-form", "forgot-email", "email-error", "forgot-password-status", "forgot-password-submit"
  ] : [
    "reset-password-form", "reset-password", "reset-confirm-password", "password-error",
    "confirm-password-error", "reset-password-status", "reset-password-submit"
  ];
  for (const id of ids) {
    elements[id] = {
      value: "", textContent: "", disabled: false, listeners: {}, attributes: {},
      setAttribute: function (name, value) { this.attributes[name] = value; },
      addEventListener: function (name, callback) { this.listeners[name] = callback; },
      focus: function () { focused = id; }
    };
  }
  runInNewContext(fs.readFileSync(path.join(__dirname, "../public/assets/js/" + page + ".js"), "utf8"), {
    document: { getElementById: function (id) { return elements[id]; } },
    window: {
      location: { href: "https://exchange.test/auth/" + page + ".html" + query },
      history: { replaceState: function (state, title, url) { address = url; } }
    },
    URL: URL, TextEncoder: TextEncoder, AbortSignal: AbortSignal,
    fetch: async function (url, options) {
      requests.push({ url: url, body: JSON.parse(options.body) });
      const response = responses.shift() || { status: 200, body: {} };
      if (response.networkError) throw new Error("Test network failure");
      return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        json: async function () {
          if (response.body === null) throw new SyntaxError("Test non-JSON response");
          return response.body || {};
        }
      };
    }
  });
  await new Promise(function (resolve) { setImmediate(resolve); });
  return {
    elements: elements, requests: requests,
    focused: function () { return focused; },
    address: function () { return address; },
    submit: function () { return elements[page + "-form"].listeners.submit({ preventDefault: function () {} }); }
  };
}

test("forgot-password validates email before making a request", async function () {
  const form = await loadForm("forgot-password");
  for (const email of ["", "student@example.com", "a.b@drexel.edu", "a+b@drexel.edu"]) {
    form.elements["forgot-email"].value = email;
    await form.submit();
    assert.equal(form.requests.length, 0);
    assert.equal(form.focused(), "forgot-email");
    assert.equal(form.elements["forgot-email"].attributes["aria-invalid"], "true");
  }
});

test("forgot-password normalizes email and shows a generic response", async function () {
  const form = await loadForm("forgot-password", [{ status: 202 }]);
  form.elements["forgot-email"].value = " STUDENT@DREXEL.EDU ";
  await form.submit();
  assert.equal(form.requests[0].url, "/auth/forgot-password");
  assert.equal(form.requests[0].body.email, "student@drexel.edu");
  assert.equal(form.elements["forgot-password-status"].textContent, "If an account exists for this email, a password reset link will be sent.");
  assert.equal(form.elements["forgot-password-submit"].disabled, false);
});

for (const response of [{ status: 429 }, { status: 503 }, { networkError: true }]) {
  test("forgot-password handles unavailable requests: " + JSON.stringify(response), async function () {
    const form = await loadForm("forgot-password", [response]);
    form.elements["forgot-email"].value = "student@drexel.edu";
    await form.submit();
    assert.equal(form.elements["forgot-password-submit"].disabled, false);
    assert.ok(form.elements["forgot-password-status"].textContent.length > 0);
    assert.doesNotMatch(form.elements["forgot-password-status"].textContent, /will be sent/);
  });
}

test("a missing or malformed reset link disables submission without a request", async function () {
  for (const query of ["", "?token=bad", "?token=" + "z".repeat(64)]) {
    const form = await loadForm("reset-password", [], query);
    await form.submit();
    assert.equal(form.requests.length, 0);
    assert.equal(form.elements["reset-password-submit"].disabled, true);
    assert.match(form.elements["reset-password-status"].textContent, /invalid or has expired/);
  }
});

test("the reset token is removed from the address bar and checked using POST", async function () {
  const form = await loadForm("reset-password");
  assert.equal(form.address(), "/auth/reset-password.html");
  assert.equal(form.requests[0].url, "/auth/check-reset-token");
  assert.equal(form.requests[0].body.token, testToken);
  assert.equal(form.elements["reset-password-submit"].disabled, false);
});

test("an expired link disables the reset form", async function () {
  const form = await loadForm("reset-password", [{ status: 400 }]);
  assert.equal(form.elements["reset-password-submit"].disabled, true);
  assert.equal(form.elements["reset-password"].disabled, true);
  assert.equal(form.elements["reset-confirm-password"].disabled, true);
  assert.match(form.elements["reset-password-status"].textContent, /Request a new link/);
});

for (const password of ["", "Abc1!", "example123!", "ExamplePass!", "Example123", "A1!" + "a".repeat(70), "A1!" + "\u{1f600}".repeat(18)]) {
  test("reset rejects an invalid password locally: " + password.length + " characters", async function () {
    const form = await loadForm("reset-password");
    form.elements["reset-password"].value = password;
    form.elements["reset-confirm-password"].value = password;
    await form.submit();
    assert.equal(form.requests.length, 1); // Initial link check only.
    assert.equal(form.focused(), "reset-password");
    assert.equal(form.elements["reset-password"].attributes["aria-invalid"], "true");
    assert.ok(form.elements["password-error"].textContent.length > 0);
    assert.doesNotMatch(form.elements["password-error"].textContent, /byte/i);
  });
}

test("password confirmation must match before submission", async function () {
  const form = await loadForm("reset-password");
  form.elements["reset-password"].value = "NewPassword123!";
  form.elements["reset-confirm-password"].value = "Different123!";
  await form.submit();
  assert.equal(form.requests.length, 1);
  assert.equal(form.focused(), "reset-confirm-password");
  assert.equal(form.elements["confirm-password-error"].textContent, "Your passwords do not match.");
});

test("successful reset sends the original password and clears/disables the form", async function () {
  const form = await loadForm("reset-password");
  const password = " NewPassword123!";
  form.elements["reset-password"].value = password;
  form.elements["reset-confirm-password"].value = password;
  await form.submit();
  assert.equal(form.requests[1].url, "/auth/reset-password");
  assert.deepEqual(form.requests[1].body, { token: testToken, password: password, confirmPassword: password });
  assert.equal(form.elements["reset-password"].value, "");
  assert.equal(form.elements["reset-confirm-password"].value, "");
  assert.equal(form.elements["reset-password-submit"].disabled, true);
  assert.equal(form.elements["reset-password-status"].textContent, "Your password was reset. Log in with your new password.");
});

test("a token expiring before submission disables the form", async function () {
  const form = await loadForm("reset-password", [{ status: 200 }, { status: 400, body: { code: "INVALID_RESET_TOKEN" } }]);
  form.elements["reset-password"].value = "NewPassword123!";
  form.elements["reset-confirm-password"].value = "NewPassword123!";
  await form.submit();
  assert.equal(form.elements["reset-password-submit"].disabled, true);
  assert.match(form.elements["reset-password-status"].textContent, /invalid or has expired/);
});

for (const response of [{ status: 429 }, { status: 503 }, { status: 500, body: null }, { networkError: true }]) {
  test("reset failures keep the form available without claiming success: " + JSON.stringify(response), async function () {
    const form = await loadForm("reset-password", [{ status: 200 }, response]);
    form.elements["reset-password"].value = "NewPassword123!";
    form.elements["reset-confirm-password"].value = "NewPassword123!";
    await form.submit();
    assert.equal(form.elements["reset-password-submit"].disabled, false);
    assert.equal(form.elements["reset-password"].value, "NewPassword123!");
    assert.ok(form.elements["reset-password-status"].textContent.length > 0);
    assert.doesNotMatch(form.elements["reset-password-status"].textContent, /was reset/);
  });
}
