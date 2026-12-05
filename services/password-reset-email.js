function createPasswordResetEmailSender({
  apiKey = process.env.RESEND_API_KEY,
  from = process.env.RESEND_FROM,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!apiKey && !from) return undefined;
  if (typeof apiKey !== "string" || !apiKey.trim() || /[\r\n]/.test(apiKey) ||
      typeof from !== "string" || !from.trim() || /[\r\n]/.test(from)) {
    throw new Error("Set both RESEND_API_KEY and RESEND_FROM to enable password recovery.");
  }

  return async function sendPasswordResetEmail(email, resetUrl) {
    try {
      const response = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + apiKey.trim(),
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: from.trim(),
          to: [email],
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
        }),
        signal: AbortSignal.timeout(10000),
        redirect: "error"
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (typeof result?.id !== "string" || !result.id) throw new Error();
      return result.id;
    } catch {
      throw new Error("Password reset email delivery failed.");
    }
  };
}

module.exports = { createPasswordResetEmailSender };
