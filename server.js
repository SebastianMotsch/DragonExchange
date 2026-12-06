require("dotenv").config();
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
}
module.exports = app;
