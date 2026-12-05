module.exports = function requireVerified(db) {
  return async function (req, res, next) {
    if (!req.session?.userId) {
      return res.status(401).json({ error: "Log in to continue." });
    }
    try {
      const { rows: [user] } = await db.query("SELECT verified FROM users WHERE id = $1", [req.session.userId]);
      if (!user?.verified) {
        return res.status(403).json({ error: "Verify your Drexel email before using marketplace features." });
      }
      next();
    } catch {
      return res.status(503).json({ error: "Unable to check your account. Please try again." });
    }
  };
};
