require("dotenv").config();
const { randomBytes } = require("node:crypto");
const { createPasswordResetEmailSender } = require("../services/password-reset-email");

async function main() {
  const send = createPasswordResetEmailSender();
  if (!send) throw new Error("Configure RESEND_API_KEY and RESEND_FROM in .env first.");
  const origin = new URL(process.env.APP_ORIGIN);
  if (!["http:", "https:"].includes(origin.protocol)) {
    throw new Error("Set APP_ORIGIN to an HTTP or HTTPS origin.");
  }
  const resetUrl = new URL("/auth/reset-password.html", origin);
  resetUrl.searchParams.set("token", randomBytes(32).toString("hex"));
  const id = await send("delivered@resend.dev", resetUrl.toString());
  console.log("Resend accepted the simulated password reset email. Email ID: " + id);
  console.log("Recipient: delivered@resend.dev (simulation only; no student account was changed).");
}

main().catch(function () {
  console.error("Resend check failed. Check APP_ORIGIN, RESEND_API_KEY, RESEND_FROM and your Resend dashboard.");
  process.exitCode = 1;
});
