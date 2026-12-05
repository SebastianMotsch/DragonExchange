const { createEmailSender } = require("./email");

function createPasswordResetEmailSender({ sendEmail, ...config } = {}) {
  const send = sendEmail || createEmailSender(config);
  if (!send) return undefined;

  return async function sendPasswordResetEmail(email, resetUrl) {
    try {
      return await send({
        to: email,
        subject: "Reset your DragonExchange password",
        text: [
          "We received a request to reset your DragonExchange password.",
          "",
          "Choose a new password using this link:",
          resetUrl,
          "",
          "This link expires in 30 minutes and can only be used once.",
          "If you did not request a password reset, you can ignore this email."
        ].join("\n")
      });
    } catch {
      throw new Error("Password reset email delivery failed.");
    }
  };
}

module.exports = { createPasswordResetEmailSender };
