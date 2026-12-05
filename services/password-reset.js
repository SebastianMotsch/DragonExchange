const crypto = require("node:crypto");
const bcrypt = require("bcrypt");

function tokenHasValidFormat(token) {
  return typeof token === "string" && token.length === 64 && /^[a-f0-9]+$/.test(token);
}

function hashResetToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

async function createResetToken(db, email) {
  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashResetToken(token);

  const result = await db.query(
    `INSERT INTO password_resets (user_id, token_hash, expires_at)
     SELECT id, $2, now() + interval '30 minutes' FROM users WHERE email = $1
     ON CONFLICT (user_id) DO UPDATE
     SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at
     RETURNING user_id`,
    [email, tokenHash]
  );

  if (result.rows.length === 0) {
    return null;
  }
  return token;
}

async function isResetTokenValid(db, token) {
  if (!tokenHasValidFormat(token)) {
    return false;
  }
  const result = await db.query(
    `SELECT user_id FROM password_resets
     WHERE token_hash = $1 AND expires_at > clock_timestamp()`,
    [hashResetToken(token)]
  );
  return result.rows.length === 1;
}

async function resetPassword(db, token, password) {
  if (!await isResetTokenValid(db, token)) {
    return null;
  }
  const passwordHash = await bcrypt.hash(password, 12);
  const client = await db.connect();

  try {
    await client.query("BEGIN");
    const reset = await client.query(
      `DELETE FROM password_resets
       WHERE token_hash = $1 AND expires_at > clock_timestamp()
       RETURNING user_id`,
      [hashResetToken(token)]
    );
    if (reset.rows.length === 0) {
      await client.query("ROLLBACK");
      return null;
    }

    const userId = reset.rows[0].user_id;
    await client.query("UPDATE users SET password_hash = $1 WHERE id = $2", [passwordHash, userId]);
    const sessions = await client.query(
      `DELETE FROM "session" WHERE sess->>'userId' = $1 RETURNING sid`,
      [String(userId)]
    );
    await client.query("COMMIT");
    return { userId: userId, sessions: sessions.rows };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { tokenHasValidFormat, hashResetToken, createResetToken, isResetTokenValid, resetPassword };
