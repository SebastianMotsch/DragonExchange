const express = require("express");
const bcrypt = require("bcrypt");
const { rateLimit } = require("express-rate-limit");
const db = require("../db");
const registrationLimiter = require("../middleware/registration-limiter");
const { getEmailError, getPasswordError } = require("../lib/auth-validation");
const verification = require("../services/verification");
const router = express.Router();
const saltRounds = 12;
const maxPasswordBytes = 72;
const maxActiveRegistrations = 4;
let activeRegistrations = 0;

router.post("/register", registrationLimiter, async function (req, res) {
  if (!req.body) {
    return res.status(400).json({
      error: "Name, email, and password are required and must be text."
    });
  }

  const nameIsText = typeof req.body.name === "string";
  const emailIsText = typeof req.body.email === "string";
  const passwordIsText = typeof req.body.password === "string";

  if (!nameIsText || !emailIsText || !passwordIsText) {
    return res.status(400).json({
      error: "Name, email, and password are required and must be text."
    });
  }

  const name = req.body.name.trim();
  const email = req.body.email.trim().toLowerCase();
  const password = req.body.password;

  if (name === "") {
    return res.status(422).json({
      error: "Enter your display name."
    });
  }

  const emailError = getEmailError(email);
  if (emailError) {
    return res.status(422).json({ error: emailError });
  }

  const passwordError = getPasswordError(password);
  if (passwordError) {
    return res.status(422).json(passwordError);
  }

  if (!req.app.locals.sendVerificationEmail) {
    return res.status(503).json({ error: "Email verification is temporarily unavailable. Please try again." });
  }

  // Check capacity before starting expensive password hashing.
  if (activeRegistrations >= maxActiveRegistrations) {
    res.set("Retry-After", "1");
    return res.status(503).json({
      code: "REGISTRATION_BUSY",
      error: "Registration is busy right now. Please wait a moment and try again."
    });
  }

  // Reserve one slot until this registration finishes.
  activeRegistrations++;
  try {
    const passwordHash = await bcrypt.hash(password, saltRounds);

    const result = await db.query(
      `INSERT INTO users (name, email, password_hash, verified)
       VALUES ($1, $2, $3, false)
       ON CONFLICT (email) DO NOTHING
       RETURNING id`,
      [name, email, passwordHash]
    );

    if (result.rowCount === 0) {
      return res.status(409).json({
        error: "We couldn't create an account with this email. If you are already registered, try logging in."
      });
    }

    try {
      const token = await verification.createVerificationToken(result.rows[0].id);
      if (!token) throw new Error();
      await req.app.locals.sendVerificationEmail(email, token);
    } catch {
      return res.status(201).json({
        message: "Your account was created, but the verification email could not be sent. Request a new email on the verification page."
      });
    }
    return res.status(201).json({
      message: "Your account was created. Check your Drexel email for a verification link that expires in 30 minutes."
    });
  } catch {
    return res.status(500).json({
      error: "Registration is temporarily unavailable. Please try again."
    });
  } finally {
    activeRegistrations--;
  }
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many login attempts. Try again in 15 minutes." }
});

async function discardLoginSession(req, res) {
  const session = req.session;
  req.session = null;
  res.clearCookie("connect.sid");
  if (session) {
    await new Promise(resolve => session.destroy(resolve));
  }
}

router.post("/login", loginLimiter, async function (req, res) {
  if (!req.session) {
    return res.status(503).json({ error: "Login is temporarily unavailable." });
  }

  const { email, password } = req.body || {};
  if (typeof email !== "string" || !email.trim() ||
      typeof password !== "string" || !password ||
      Buffer.byteLength(password, "utf8") > maxPasswordBytes) {
    return res.status(400).json({ error: "Enter your Drexel email and password." });
  }

  let sessionCreated = false;
  try {
    const { rows: [user] } = await db.query(
      "SELECT id, password_hash, verified FROM users WHERE email = $1",
      [email.trim().toLowerCase()]
    );
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: "Invalid email or password." });
    }
    if (!user.verified) {
      return res.status(403).json({ error: "Verify your Drexel email before logging in." });
    }

    await new Promise((resolve, reject) => {
      req.session.regenerate(error => error ? reject(error) : resolve());
    });
    sessionCreated = true;
    req.session.userId = user.id;
    await new Promise((resolve, reject) => {
      req.session.save(error => error ? reject(error) : resolve());
    });
    const { rows: [currentUser] } = await db.query(
      "SELECT password_hash, verified FROM users WHERE id = $1 FOR SHARE",
      [user.id]
    );
    if (!currentUser || currentUser.password_hash !== user.password_hash || !currentUser.verified) {
      await discardLoginSession(req, res);
      return res.status(401).json({ error: "Invalid email or password." });
    }
    return res.sendStatus(204);
  } catch {
    if (sessionCreated) await discardLoginSession(req, res);
    return res.status(503).json({ error: "Login is temporarily unavailable." });
  }
});

router.get("/me", async function (req, res) {
  res.set("Cache-Control", "no-store");
  if (!req.session?.userId) {
    return res.status(401).json({ error: "Log in to continue." });
  }

  try {
    const { rows: [user] } = await db.query(
      "SELECT id, name, email, verified FROM users WHERE id = $1",
      [req.session.userId]
    );
    if (!user) {
      return res.status(401).json({ error: "Log in to continue." });
    }
    return res.json({ user });
  } catch {
    return res.status(503).json({ error: "Account information is unavailable." });
  }
});

router.post("/logout", async function (req, res) {
  if (req.get("X-Requested-With") !== "DragonExchange") {
    return res.status(403).json({ error: "Use the sign out button." });
  }

  const sessionId = req.sessionID;
  try {
    if (req.session) {
      await new Promise((resolve, reject) => {
        req.session.destroy(error => error ? reject(error) : resolve());
      });
    }
  } catch {
    return res.status(503).json({ error: "Could not sign out. Please try again." });
  }

  req.app.locals.io?.in("session:" + sessionId).disconnectSockets(true);
  res.clearCookie("connect.sid");
  return res.sendStatus(204);
});

const resendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  keyGenerator: req => req.verificationEmail,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many verification emails requested. Try again in 15 minutes." }
});

router.post("/resend-verification", (req, res, next) => {
  const email = req.body?.email;
  if (typeof email !== "string" || getEmailError(email.trim().toLowerCase())) {
    return res.status(400).json({ error: "Enter a valid Drexel University email address." });
  }
  req.verificationEmail = email.trim().toLowerCase();
  next();
}, resendLimiter, async function (req, res) {
  res.set("Cache-Control", "no-store");
  if (!req.app.locals.sendVerificationEmail) {
    return res.status(503).json({ error: "Email verification is temporarily unavailable. Please try again." });
  }
  let token;
  try {
    const { rows: [user] } = await db.query(
      "SELECT id FROM users WHERE email = $1 AND verified = false",
      [req.verificationEmail]
    );
    if (user) token = await verification.createVerificationToken(user.id);
  } catch {
    return res.status(503).json({ error: "Email verification is temporarily unavailable. Please try again." });
  }
  res.status(202).json({ message: "If this account needs verification, a new link will be sent to its Drexel email. Check your inbox and spam folder." });
  if (token) {
    try {
      await req.app.locals.sendVerificationEmail(req.verificationEmail, token);
    } catch {
      console.error("Verification email delivery failed.");
    }
  }
});

router.post("/verify", async function (req, res) {
  res.set("Cache-Control", "no-store");
  const invalidTokenMessage = "The verification token is invalid or expired. Request a new verification email.";
  const token = req.body?.token;
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
    return res.status(400).json({ error: invalidTokenMessage });
  }

  try {
    const verified = await verification.verifyEmailToken(token);

    if (!verified) {
      return res.status(400).json({
        error: invalidTokenMessage
      });
    }

    return res.status(200).json({
      message: "Your Drexel email has been verified."
    });
  } catch {
    return res.status(500).json({
      error: "Email verification is temporarily unavailable. Please try again."
    });
  }
});
module.exports = router;
