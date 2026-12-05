const express = require("express");
const { rateLimit } = require("express-rate-limit");
const { getEmailError, getPasswordError } = require("../lib/auth-validation");
const {
  tokenHasValidFormat, hashResetToken, createResetToken, isResetTokenValid, resetPassword
} = require("../services/password-reset");

function createResetUrl() {
  try {
    const origin = new URL(process.env.APP_ORIGIN);
    if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password ||
        origin.pathname !== "/" || origin.search || origin.hash ||
        (process.env.NODE_ENV === "production" && origin.protocol !== "https:")) {
      return null;
    }
    return new URL("/auth/reset-password.html", origin);
  } catch {
    return null;
  }
}

module.exports = function createPasswordResetRouter(db, sendPasswordResetEmail) {
  const router = express.Router();
  let activeResets = 0;
  const invalidToken = {
    code: "INVALID_RESET_TOKEN",
    error: "This reset link is invalid or has expired. Request a new link."
  };

  router.use(function (req, res, next) {
    res.set("Cache-Control", "no-store");
    next();
  });

  // Count by email/token so students sharing campus Wi-Fi have separate limits.
  const requestLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: function (req) { return req.body.email; },
    message: { error: "Too many requests with this email. Please wait 15 minutes before trying again." }
  });
  const tokenLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: function (req) { return hashResetToken(req.body.token); },
    message: { error: "Too many attempts with this link. Please wait 15 minutes before trying again." }
  });

  function validateEmail(req, res, next) {
    if (!req.body || typeof req.body.email !== "string") {
      return res.status(400).json({ error: "Enter your Drexel email address." });
    }
    req.body.email = req.body.email.trim().toLowerCase();
    const error = getEmailError(req.body.email);
    if (error) {
      return res.status(422).json({ error: error });
    }
    next();
  }

  function validateToken(req, res, next) {
    if (!req.body || !tokenHasValidFormat(req.body.token)) {
      return res.status(400).json(invalidToken);
    }
    next();
  }

  router.post("/forgot-password", validateEmail, requestLimiter, async function (req, res) {
    const resetUrl = createResetUrl();
    if (!resetUrl || typeof sendPasswordResetEmail !== "function") {
      return res.status(503).json({ error: "Password recovery is not available yet. Please try again later." });
    }
    let token;
    try {
      token = await createResetToken(db, req.body.email);
    } catch {

    }
    res.status(202).json({
      message: "If an account exists for this email, a password reset link will be sent."
    });
    if (!token) return;

    resetUrl.searchParams.set("token", token);
    try {
      await sendPasswordResetEmail(req.body.email, resetUrl.toString());
    } catch {
  
    }
  });

  router.post("/check-reset-token", validateToken, tokenLimiter, async function (req, res) {
    try {
      if (!await isResetTokenValid(db, req.body.token)) {
        return res.status(400).json(invalidToken);
      }
      return res.json({ message: "You can choose a new password." });
    } catch {
      return res.status(503).json({ error: "We couldn't check this link. Please try again." });
    }
  });

  router.post("/reset-password", validateToken, tokenLimiter, async function (req, res) {
    if (typeof req.body.password !== "string" || typeof req.body.confirmPassword !== "string") {
      return res.status(400).json({ error: "Enter and confirm your new password." });
    }
    const passwordError = getPasswordError(req.body.password);
    if (passwordError) {
      return res.status(422).json(passwordError);
    }
    if (req.body.password !== req.body.confirmPassword) {
      return res.status(422).json({ code: "PASSWORD_MISMATCH", error: "Your passwords do not match." });
    }
    if (activeResets >= 4) {
      res.set("Retry-After", "1");
      return res.status(503).json({ error: "Password reset is busy. Please wait a moment and try again." });
    }

    activeResets++;
    try {
      const result = await resetPassword(db, req.body.token, req.body.password);
      if (!result) {
        return res.status(400).json(invalidToken);
      }
      if (req.session && String(req.session.userId) === String(result.userId)) {
        req.session = null;
        res.clearCookie("connect.sid", { path: "/" });
      }
      if (req.app.locals.io) {
        for (const session of result.sessions) {
          req.app.locals.io.in("session:" + session.sid).disconnectSockets(true);
        }
      }
      return res.json({ message: "Your password was reset. Log in with your new password." });
    } catch {
      return res.status(503).json({ error: "We couldn't confirm your password reset. Try logging in, or request a new link." });
    } finally {
      activeResets--;
    }
  });

  return router;
};
