function createVerificationEmailSender({ sendEmail, appOrigin = process.env.APP_ORIGIN } = {}) {
  if (!sendEmail) return undefined;
  let origin;
  try {
    origin = new URL(appOrigin);
    const localHttp = origin.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
    if (origin.origin !== appOrigin || (!localHttp && origin.protocol !== "https:")) {
      throw new Error();
    }
  } catch {
    throw new Error("Set APP_ORIGIN to the HTTPS public origin, or an HTTP localhost origin for development.");
  }

  return async function sendVerificationEmail(email, token) {
    const link = new URL("/auth/verify.html", origin);
    link.hash = new URLSearchParams({ token }).toString();
    try {
      return await sendEmail({
        to: email,
        subject: "Verify your DragonExchange email",
        text: [
          "Verify your Drexel email to finish creating your DragonExchange account:",
          "",
          link.href,
          "",
          "This link expires in 30 minutes and can only be used once.",
          "If you did not create an account, you can ignore this email."
        ].join("\n")
      });
    } catch {
      throw new Error("Verification email delivery failed.");
    }
  };
}

module.exports = { createVerificationEmailSender };
