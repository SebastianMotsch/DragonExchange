require("dotenv").config();
// Render sets RENDER_EXTERNAL_URL (e.g. https://dragonexchange.onrender.com). Socket.IO and
// email links need the exact public origin, so use it when APP_ORIGIN is not set.
if (!process.env.APP_ORIGIN && process.env.RENDER_EXTERNAL_URL)
  process.env.APP_ORIGIN = process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, "");
const db = require("./db");
const { createApp } = require("./app");
const { createAuctionServer } = require("./lib/live-auctions");
const { createPasswordResetEmailSender } = require("./services/password-reset-email");
const { createVerificationEmailSender } = require("./services/verification-email");
const { createEmailSender } = require("./services/email");
const sendEmail = createEmailSender();
const app = createApp({
  db,
  sendPasswordResetEmail: createPasswordResetEmailSender({ sendEmail }),
  sendVerificationEmail: createVerificationEmailSender({ sendEmail })
});
if (require.main === module) {
  const { server } = createAuctionServer(app, db);
  const port = process.env.PORT || 3000;
  server.listen(port, () => console.log("Running on http://localhost:" + port));
  // Free hosts (e.g. Render) have no free background workers, so the deadline/settlement
  // worker can run inside the web server instead of `npm run worker:auctions`.
  if (process.env.RUN_AUCTION_WORKER === "true" && process.env.DATABASE_URL) {
    const { startDeadlineWorker } = require("./lib/auction-deadlines");
    const { settleDueAuctions } = require("./lib/auction-settlement");
    const seconds = Number(process.env.AUCTION_WORKER_SECONDS) || 60;
    startDeadlineWorker({
      db,
      intervalMs: seconds * 1000,
      afterClose: async () => {
        for (const result of await settleDueAuctions(db))
          if (result.error) console.error("Settlement pending retry:", result.error);
      },
      onRun: (count) => {
        if (count) console.log("Ended " + count + " due auctions; settlement queue processed.");
      },
      onError: (error) => console.error("Auction deadline check failed:", error.code || error.name),
    });
    console.log("Auction worker running inside the web server (checks every " + seconds + " seconds).");
  }
}
module.exports = app;
