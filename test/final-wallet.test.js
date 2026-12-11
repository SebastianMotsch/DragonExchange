const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const express = require('express');
const {PGlite} = require('@electric-sql/pglite');
const {Pool} = require('pg');
const live = process.env.FINAL_WALLET_DB_TEST === '1';
let db, pg, admin, server, base, schema;
const sqlFile = name => fs.readFileSync(path.join(__dirname,'../sql',name),'utf8');
before(async()=>{
  if (live) {
    require('dotenv').config({quiet:true});
    admin = new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},connectionTimeoutMillis:10000});
    schema='final_wallet_'+randomUUID().replaceAll('-','');
    await admin.query('CREATE SCHEMA '+schema);
    const pool = new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},connectionTimeoutMillis:10000,max:5});
    db={connect:async()=>{const c=await pool.connect();try{await c.query('SET search_path TO '+schema);return c;}catch(e){c.release();throw e;}},query:async(sql,args)=>{const c=await db.connect();try{return await c.query(sql,args);}finally{c.release();}},end:()=>pool.end()};
  } else {pg=new PGlite();db=require('../scripts/pglite-pool')(pg);}
  db.exec = sql => pg ? pg.exec(sql) : db.query(sql);
  const run = async name=>{let sql=sqlFile(name);if(live)sql=sql.replaceAll('public.',schema+'.');await db.exec(sql);};
  await run('schema.sql');
  for(const name of ['001_auctions.sql','002_live_bidding.sql','003_auction_deadlines.sql','004_wallet_funding.sql','005_auction_settlement.sql','006_wallet_withdrawals.sql'])await run('migrations/'+name);
  await run('purchases.sql');await run('migrations/010_purchase_ledger.sql');
  const app=express();app.use(express.json());
  // Isolated test server only; production continues using cookie sessions.
  app.use((req,res,next)=>{if(req.get('Test-User'))req.session={userId:Number(req.get('Test-User'))};next();});
  app.use('/purchases',require('../routes/purchases')({db}));
  app.use('/api/account',require('../routes/account')(db));
  app.use('/api/wallet/ledger',require('../routes/wallet-ledger')(db));
  app.use('/api/auctions',require('../routes/auctions')(db,()=>true));
  server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));base='http://127.0.0.1:'+server.address().port;
});
beforeEach(async()=>{
  await db.query('TRUNCATE users RESTART IDENTITY CASCADE');
  await db.query("INSERT INTO users(email,password_hash,verified) VALUES('seller@drexel.edu','fixture',true),('buyer@drexel.edu','fixture',true),('other@drexel.edu','fixture',false)");
  await db.query('UPDATE wallets SET balance_cents=10000,reserved_cents=2000 WHERE user_id=2');
});
after(async()=>{
  if(server)await new Promise(resolve=>server.close(resolve));
  if(pg)await pg.close();
  if(live){if(db)await db.end();if(schema&&/^final_wallet_[a-f0-9]{32}$/.test(schema))await admin.query('DROP SCHEMA '+schema+' CASCADE');if(admin)await admin.end();}
});
async function request(url,body,user=2){const r=await fetch(base+url,{method:body?'POST':'GET',headers:{'Content-Type':'application/json','X-Requested-With':'DragonExchange',...(user?{'Test-User':String(user)}:{})},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,body:await r.json()};}
async function listing(){return (await db.query("INSERT INTO listings(seller_id,title,description,category,price_cents) VALUES(1,'Book','Fixture','Books',1000) RETURNING id")).rows[0].id;}
test('purchase transfers and paired ledger commit once, retries do not spend twice',async()=>{
 const id=await listing(),body={listingId:id,expectedAmountCents:1000};
 const results=await Promise.all([request('/purchases',body),request('/purchases',body)]);
 assert.deepEqual(results.map(r=>r.status).sort(),[200,201]);
 const wallets=(await db.query('SELECT * FROM wallets ORDER BY user_id')).rows;
 assert.equal(wallets[0].balance_cents,1000);assert.equal(wallets[1].balance_cents,9000);assert.equal(wallets[1].reserved_cents,2000);
 const entries=(await db.query('SELECT * FROM wallet_ledger ORDER BY kind')).rows;
 assert.equal(entries.length,2);assert.deepEqual(entries.map(r=>r.kind),['purchase_credit','purchase_debit']);assert.equal(String(entries[0].purchase_id),String(entries[1].purchase_id));
 assert.equal((await request('/purchases/mine',undefined,1)).body.sales.length,1);
 assert.equal((await request('/api/wallet/ledger?user_id=1')).body.entries.length,1);
 assert.equal((await request('/api/wallet/ledger')).body.entries[0].kind,'purchase_debit');
 assert.equal((await request('/api/wallet/ledger',undefined,1)).body.entries[0].kind,'purchase_credit');
 assert.equal((await request('/api/wallet/ledger',undefined,3)).body.entries.length,0);
 assert.equal((await request('/api/wallet/ledger',undefined,null)).status,401);
 // Older migrations must not reject data introduced by a later one on rerun.
 await db.exec(sqlFile('migrations/005_auction_settlement.sql'));await db.exec(sqlFile('migrations/006_wallet_withdrawals.sql'));await db.exec(sqlFile('migrations/010_purchase_ledger.sql'));
});
test('ledger failure rolls back both wallets, order and sold state',async()=>{
 const id=await listing();
 await db.query("CREATE FUNCTION reject_test_ledger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture ledger failure'; END $$");
 await db.query('CREATE TRIGGER reject_test_ledger BEFORE INSERT ON wallet_ledger FOR EACH ROW EXECUTE FUNCTION reject_test_ledger()');
 try {
  assert.equal((await request('/purchases',{listingId:id,expectedAmountCents:1000})).status,500);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM purchases')).rows[0].n,0);
  assert.equal((await db.query('SELECT status FROM listings WHERE id=$1',[id])).rows[0].status,'active');
  assert.equal((await db.query('SELECT balance_cents FROM wallets WHERE user_id=2')).rows[0].balance_cents,10000);
  assert.equal((await db.query('SELECT balance_cents FROM wallets WHERE user_id=1')).rows[0].balance_cents,0);
 }finally{await db.query('DROP TRIGGER reject_test_ledger ON wallet_ledger');await db.query('DROP FUNCTION reject_test_ledger()');}
});
test('verified accounts get one zero wallet and repeated verification never resets balances',async()=>{
 assert.equal((await db.query('SELECT count(*)::int AS n FROM wallets')).rows[0].n,2);
 await db.query('UPDATE users SET verified=true WHERE id=3');
 assert.equal((await db.query('SELECT balance_cents FROM wallets WHERE user_id=3')).rows[0].balance_cents,0);
 await db.query('UPDATE users SET verified=true WHERE id=2');
 assert.equal((await db.query('SELECT balance_cents FROM wallets WHERE user_id=2')).rows[0].balance_cents,10000);
});
test('a concurrent withdrawal and purchase cannot spend the same available money',async()=>{
 const id=await listing();
 const {withdraw}=require('../lib/wallet-withdrawals');
 const results=await Promise.all([
  request('/purchases',{listingId:id,expectedAmountCents:1000}),
  withdraw(db,2,{amount:'80',requestId:randomUUID()}).then(()=>({status:200}),e=>({status:e.status})),
 ]);
 assert.equal(results.filter(r=>r.status===200||r.status===201).length,1);
 assert.equal(results.filter(r=>r.status===409).length,1);
 const wallet=(await db.query('SELECT * FROM wallets WHERE user_id=2')).rows[0];
 assert.ok(wallet.balance_cents>=wallet.reserved_cents);assert.equal(wallet.reserved_cents,2000);
});
test('bid retraction is always rejected without changing bid, hold, or version',async()=>{
 const auction=(await db.query("INSERT INTO auctions(seller_id,title,description,category,starting_price_cents,ends_at) VALUES(1,'Binding','Fixture','Books',1000,clock_timestamp()+interval '1 hour') RETURNING id")).rows[0].id;
 const {placeBid}=require('../lib/bidding');
 // placeBid targets public.auctions; the live schema check concentrates on wallet concurrency.
 if(!live)await placeBid(db,2,{auctionId:auction,amount:'10',requestId:randomUUID()});
 const before=(await db.query('SELECT * FROM auctions WHERE id=$1',[auction])).rows[0];
 const walletBefore=(await db.query('SELECT * FROM wallets WHERE user_id=2')).rows[0];
 for(const user of [1,2,3])for(let i=0;i<2;i++){
  const r=await request('/api/auctions/'+auction+'/bids/1/cancel',{},user);assert.equal(r.status,409);assert.equal(r.body.code,'BIDS_BINDING');
 }
 assert.equal((await request('/api/auctions/'+auction+'/bids/1/cancel',{},null)).status,401);
 assert.deepEqual((await db.query('SELECT * FROM auctions WHERE id=$1',[auction])).rows[0],before);
 assert.deepEqual((await db.query('SELECT * FROM wallets WHERE user_id=2')).rows[0],walletBefore);
});
