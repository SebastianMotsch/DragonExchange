const verifyForm = document.getElementById("verify-form");
const verifyButton = document.getElementById("verify-submit");
const verifyStatus = document.getElementById("verify-status");
const resendForm = document.getElementById("resend-form");
const resendEmail = document.getElementById("resend-email");
const resendButton = document.getElementById("resend-submit");
const resendStatus = document.getElementById("resend-status");
const token = new URLSearchParams(window.location.hash.slice(1)).get("token");

window.history.replaceState(null, "", window.location.pathname + window.location.search);
verifyForm.hidden = !token || !/^[a-f0-9]{64}$/.test(token);
if (token && verifyForm.hidden) {
  verifyStatus.textContent = "This verification link is invalid. Request a new email below.";
}

verifyForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (verifyButton.disabled || verifyForm.hidden) return;
  verifyButton.disabled = true;
  verifyStatus.textContent = "Verifying your email...";
  try {
    const response = await fetch("/auth/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(15000)
    });
    if (response.ok) {
      verifyForm.hidden = true;
      verifyStatus.textContent = "Your Drexel email has been verified. You can now log in.";
    } else {
      verifyStatus.textContent = response.status === 400
        ? "This verification link is invalid or expired. Request a new email below."
        : "Email verification is temporarily unavailable. Please try again.";
    }
  } catch {
    verifyStatus.textContent = "We couldn't confirm verification. Check your connection, then try logging in or request a new link.";
  } finally {
    verifyButton.disabled = false;
  }
});

resendForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (resendButton.disabled) return;
  const email = resendEmail.value.trim().toLowerCase();
  if (!/^[a-z0-9]+@drexel\.edu$/.test(email)) {
    resendStatus.textContent = "Enter a valid Drexel University email address.";
    resendEmail.focus();
    return;
  }
  resendButton.disabled = true;
  resendStatus.textContent = "Requesting a verification email...";
  try {
    const response = await fetch("/auth/resend-verification", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
      signal: AbortSignal.timeout(15000)
    });
    if (response.ok) {
      resendStatus.textContent = "If this account needs verification, a new link will be sent to its Drexel email. Check your inbox and spam folder.";
    } else if (response.status === 429) {
      resendStatus.textContent = "Too many verification emails requested. Try again in 15 minutes.";
    } else {
      resendStatus.textContent = "Email verification is temporarily unavailable. Please try again.";
    }
  } catch {
    resendStatus.textContent = "We couldn't confirm your request. Check your connection and try again.";
  } finally {
    resendButton.disabled = false;
  }
});
