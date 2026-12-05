const resetForm = document.getElementById("reset-password-form");
const passwordInput = document.getElementById("reset-password");
const confirmInput = document.getElementById("reset-confirm-password");
const passwordError = document.getElementById("password-error");
const confirmError = document.getElementById("confirm-password-error");
const resetStatus = document.getElementById("reset-password-status");
const resetButton = document.getElementById("reset-password-submit");
const passwordRules = "Use at least 8 characters, one uppercase letter, one number, and one special character.";
const invalidLinkMessage = "This reset link is invalid or has expired. Request a new link.";
let keepFormDisabled = false;

const pageUrl = new URL(window.location.href);
let token = pageUrl.searchParams.get("token");
pageUrl.searchParams.delete("token");
window.history.replaceState(null, "", pageUrl.pathname + pageUrl.search + pageUrl.hash);

resetForm.noValidate = true;
resetForm.addEventListener("submit", submitNewPassword);
if (typeof token !== "string" || token.length !== 64 || !/^[a-f0-9]+$/.test(token)) {
  disableResetForm(invalidLinkMessage);
} else {
  checkResetLink();
}

function disableResetForm(message) {
  keepFormDisabled = true;
  resetButton.disabled = true;
  passwordInput.disabled = true;
  confirmInput.disabled = true;
  resetStatus.textContent = message;
}

async function checkResetLink() {
  resetButton.disabled = true;
  resetStatus.textContent = "Checking your reset link...";
  try {
    const response = await fetch("/auth/check-reset-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: token }),
      signal: AbortSignal.timeout(15000)
    });
    if (response.ok) {
      resetStatus.textContent = "Enter and confirm your new password.";
    } else if (response.status === 400) {
      disableResetForm(invalidLinkMessage);
    } else if (response.status === 429) {
      resetStatus.textContent = "Too many attempts with this link. Please wait 15 minutes before trying again.";
    } else {
      resetStatus.textContent = "We couldn't check this link. You can try submitting your new password again.";
    }
  } catch {
    resetStatus.textContent = "We couldn't check this link. Check your connection and try again.";
  } finally {
    if (!keepFormDisabled) {
      resetButton.disabled = false;
    }
  }
}

async function submitNewPassword(event) {
  event.preventDefault();
  if (resetButton.disabled) {
    return;
  }
  passwordError.textContent = "";
  confirmError.textContent = "";
  resetStatus.textContent = "";
  passwordInput.setAttribute("aria-invalid", "false");
  confirmInput.setAttribute("aria-invalid", "false");

  const password = passwordInput.value;
  const confirmPassword = confirmInput.value;
  const specialCharacters = "!@#$%^&*()-_=+[]{};:'\",.<>/?\\|`~";
  const hasUppercase = /[A-Z]/.test(password);
  const hasNumber = /[0-9]/.test(password);
  const hasSpecial = Array.from(password).some(character => specialCharacters.includes(character));
  if (password.length < 8 || !hasUppercase || !hasNumber || !hasSpecial) {
    passwordError.textContent = passwordRules;
  }
  if (new TextEncoder().encode(password).length > 72) {
    passwordError.textContent = "Your password is too long. Shorten it and try again.";
  }
  if (confirmPassword === "" || password !== confirmPassword) {
    confirmError.textContent = "Your passwords do not match.";
  }
  if (passwordError.textContent !== "") {
    passwordInput.setAttribute("aria-invalid", "true");
    passwordInput.focus();
    return;
  }
  if (confirmError.textContent !== "") {
    confirmInput.setAttribute("aria-invalid", "true");
    confirmInput.focus();
    return;
  }

  resetButton.disabled = true;
  resetButton.textContent = "Resetting password...";
  resetStatus.textContent = "Submitting your new password...";
  try {
    const response = await fetch("/auth/reset-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: token, password: password, confirmPassword: confirmPassword }),
      signal: AbortSignal.timeout(15000)
    });
    const result = await response.json();
    if (response.ok) {
      passwordInput.value = "";
      confirmInput.value = "";
      token = "";
      disableResetForm("Your password was reset. Log in with your new password.");
    } else if (result.code === "INVALID_RESET_TOKEN") {
      disableResetForm(invalidLinkMessage);
    } else if (result.code === "PASSWORD_TOO_LONG") {
      passwordError.textContent = "Your password is too long. Shorten it and try again.";
      passwordInput.setAttribute("aria-invalid", "true");
      passwordInput.focus();
    } else if (result.code === "PASSWORD_MISMATCH") {
      confirmError.textContent = "Your passwords do not match.";
      confirmInput.setAttribute("aria-invalid", "true");
      confirmInput.focus();
    } else if (response.status === 400 || response.status === 422) {
      passwordError.textContent = passwordRules;
      passwordInput.setAttribute("aria-invalid", "true");
      passwordInput.focus();
    } else if (response.status === 429) {
      resetStatus.textContent = "Too many attempts with this link. Please wait 15 minutes before trying again.";
    } else {
      resetStatus.textContent = "We couldn't confirm your password reset. Try logging in, or request a new link.";
    }
  } catch {
    resetStatus.textContent = "We couldn't confirm your password reset. Check your connection, then try logging in or request a new link.";
  } finally {
    resetButton.textContent = "Reset password";
    if (!keepFormDisabled) {
      resetButton.disabled = false;
    }
  }
}
