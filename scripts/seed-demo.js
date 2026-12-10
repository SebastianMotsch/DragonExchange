// Adds demo accounts and sample items to the configured database for the final demo.
// Usage: DEMO_PASSWORD='...' npm run db:seed-demo
// Safe to run more than once: accounts are updated, items are only added once.
require("dotenv").config({ quiet: true });
const bcrypt = require("bcrypt");
const db = require("../db");
const { getPasswordError } = require("../lib/auth-validation");

const accounts = [
  { name: "Demo Seller", email: "dxseller@drexel.edu", balance: 0 },
  { name: "Demo Buyer", email: "dxbuyer@drexel.edu", balance: 50000 },
  { name: "Demo Bidder", email: "dxbidder@drexel.edu", balance: 50000 },
];

const listings = [
  ["Calculus textbook (Stewart, 8th ed.)", "Used for MATH 121/122. Some highlighting, no missing pages.", "Books", 4500],
  ["TI-84 Plus graphing calculator", "Works perfectly, new batteries included.", "Electronics", 6000],
  ["Desk lamp with USB port", "LED lamp, three brightness levels. Great for late-night studying.", "Furniture", 1500],
  ["Drexel Dragons hoodie (M)", "Navy and gold, worn a few times.", "Clothing", 2500],
];

const auctions = [
  ["Mini fridge (3.1 cu ft)", "Fits under a dorm desk. Pick up in University City.", "Furniture", 4000],
  ["Mechanical keyboard", "Hot-swappable switches, USB-C, barely used.", "Electronics", 3000],
  ["Intro to Algorithms (CLRS, 3rd ed.)", "The CS 457 classic. Clean copy.", "Books", 2000],
];

async function seed() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const password = process.env.DEMO_PASSWORD || "";
  const passwordError = getPasswordError(password);
  if (passwordError) throw new Error("Set DEMO_PASSWORD. " + passwordError.error);
  const hours = Number(process.env.DEMO_AUCTION_HOURS || 24);
  if (!(hours > 0)) throw new Error("DEMO_AUCTION_HOURS must be a positive number.");

  const hash = await bcrypt.hash(password, 12);
  const ids = {};
  for (const account of accounts) {
    const { rows: [user] } = await db.query(
      `INSERT INTO users (name, email, password_hash, verified)
       VALUES ($1, $2, $3, true)
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, verified = true
       RETURNING id`,
      [account.name, account.email, hash]
    );
    ids[account.email] = user.id;
    // Top demo wallets up to the starting balance; never lower an existing balance.
    await db.query(
      `INSERT INTO wallets (user_id, balance_cents) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET balance_cents = GREATEST(wallets.balance_cents, EXCLUDED.balance_cents)`,
      [user.id, account.balance]
    );
    console.log("Ready: " + account.email);
  }

  const sellerId = ids["dxseller@drexel.edu"];
  const { rows: [{ count: listingCount }] } = await db.query(
    "SELECT count(*)::int AS count FROM listings WHERE seller_id = $1", [sellerId]
  );
  if (listingCount === 0) {
    for (const [title, description, category, cents] of listings) {
      await db.query(
        `INSERT INTO listings (seller_id, type, title, description, category, price_cents, status)
         VALUES ($1, 'regular', $2, $3, $4, $5, 'active')`,
        [sellerId, title, description, category, cents]
      );
    }
    console.log("Added " + listings.length + " Buy Now listings.");
  } else {
    console.log("Seller already has listings; none added.");
  }

  const { rows: [{ count: auctionCount }] } = await db.query(
    "SELECT count(*)::int AS count FROM auctions WHERE seller_id = $1 AND status = 'active'", [sellerId]
  );
  if (auctionCount === 0) {
    for (const [title, description, category, cents] of auctions) {
      await db.query(
        `INSERT INTO auctions (seller_id, title, description, category, starting_price_cents, ends_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6))`,
        [sellerId, title, description, category, cents, Math.round(hours * 3600)]
      );
    }
    console.log("Added " + auctions.length + " auctions ending in " + hours + " hours.");
  } else {
    console.log("Seller already has active auctions; none added.");
  }
}

seed()
  .catch(error => {
    console.error("Demo seed failed:", error.code || "", error.message);
    process.exitCode = 1;
  })
  .finally(() => db.end());
