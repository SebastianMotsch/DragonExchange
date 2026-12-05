const { parseCents } = require('./bidding');
const { validRequest, fundingError } = require('./wallet-funding');

// Simulated withdrawals only: no Stripe payout or transfer to a bank.
async function withdraw(db, userId, data = {}) {
  const { amount, requestId } = data || {};
  const cents = parseCents(amount);
  if (!validRequest(requestId) || cents === null || cents < 100 || cents > 50000)
    throw fundingError('Enter $1-$500 and a valid request ID.');
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const user = await client.query('SELECT verified FROM users WHERE id=$1 FOR SHARE', [userId]);
    if (!user.rows[0]?.verified) throw fundingError('A verified account is required.', 403);
    await client.query('INSERT INTO wallets(user_id) VALUES($1) ON CONFLICT DO NOTHING', [userId]);
    const wallet = (await client.query('SELECT * FROM wallets WHERE user_id=$1 FOR UPDATE', [userId])).rows[0];
    // Lock the wallet before checking the operation so simultaneous retries see the commit.
    const previous = (await client.query('SELECT * FROM wallet_withdrawals WHERE id=$1', [requestId])).rows[0];
    if (previous) {
      if (previous.user_id !== userId || previous.amount_cents !== cents)
        throw fundingError('This request ID belongs to a different withdrawal.', 409);
      await client.query('COMMIT');
      return { withdrawal: previous, duplicate: true };
    }
    if (wallet.balance_cents - wallet.reserved_cents < cents)
      throw fundingError('Insufficient available funds. Money reserved for bids cannot be withdrawn.', 409);
    const result = await client.query("INSERT INTO wallet_withdrawals(id,user_id,amount_cents) VALUES($1,$2,$3) RETURNING *", [requestId,userId,cents]);
    await client.query('UPDATE wallets SET balance_cents=balance_cents-$2 WHERE user_id=$1', [userId,cents]);
    await client.query("INSERT INTO wallet_ledger(user_id,amount_cents,kind,withdrawal_id) VALUES($1,$2,'simulated_withdrawal',$3)", [userId,cents,requestId]);
    await client.query('COMMIT');
    return { withdrawal: result.rows[0], duplicate: false };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}
module.exports = { withdraw };
