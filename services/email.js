function createEmailSender({
  apiKey = process.env.RESEND_API_KEY,
  from = process.env.RESEND_FROM,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!apiKey && !from) return undefined;
  if (typeof apiKey !== "string" || !apiKey.trim() || /[\r\n]/.test(apiKey) ||
      typeof from !== "string" || !from.trim() || /[\r\n]/.test(from)) {
    throw new Error("Set both RESEND_API_KEY and RESEND_FROM to enable email delivery.");
  }

  return async function sendEmail({ to, subject, text }) {
    try {
      const response = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + apiKey.trim(),
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ from: from.trim(), to: [to], subject, text }),
        signal: AbortSignal.timeout(10000),
        redirect: "error"
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (typeof result?.id !== "string" || !result.id) throw new Error();
      return result.id;
    } catch {
      throw new Error("Email delivery failed.");
    }
  };
}

module.exports = { createEmailSender };
