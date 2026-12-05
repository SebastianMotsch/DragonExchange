const forgotForm = document.getElementById("forgot-password-form");
const emailInput = document.getElementById("forgot-email");
const emailError = document.getElementById("email-error");
const forgotStatus = document.getElementById("forgot-password-status");
const forgotButton = document.getElementById("forgot-password-submit");

forgotForm.noValidate = true;
forgotForm.addEventListener("submit", requestPasswordReset);

async function requestPasswordReset(event) {
  event.preventDefault();
  if (forgotButton.disabled) {
    return;
  }
  emailError.textContent = "";
  forgotStatus.textContent = "";
  emailInput.setAttribute("aria-invalid", "false");

  const email = emailInput.value.trim().toLowerCase();
  emailInput.value = email;
  if (!/^[a-z0-9]+@drexel\.edu$/.test(email)) {
    emailError.textContent = "Use a valid Drexel email with only letters and numbers before @drexel.edu.";
    emailInput.setAttribute("aria-invalid", "true");
    emailInput.focus();
    return;
  }

  forgotButton.disabled = true;
  forgotButton.textContent = "Requesting link...";
  forgotStatus.textContent = "Submitting your request...";
  try {
    const response = await fetch("/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: email }),
      signal: AbortSignal.timeout(15000)
    });
    if (response.ok) {
      forgotStatus.textContent = "If an account exists for this email, a password reset link will be sent.";
    } else if (response.status === 429) {
      forgotStatus.textContent = "Too many requests with this email. Please wait 15 minutes before trying again.";
    } else if (response.status === 400 || response.status === 422) {
      emailError.textContent = "Enter a valid Drexel email address.";
      emailInput.setAttribute("aria-invalid", "true");
      emailInput.focus();
    } else {
      forgotStatus.textContent = "Password recovery is not available right now. Please try again later.";
    }
  } catch {
    forgotStatus.textContent = "We couldn't confirm your request. Check your connection and try again.";
  } finally {
    forgotButton.disabled = false;
    forgotButton.textContent = "Request password reset";
  }
}
