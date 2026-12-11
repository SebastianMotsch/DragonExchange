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
    db={connect:async()=>{const c=await pool.connect();try{await c.query('SET search_path TO '+schema);return {query:(sql,args)=>c.query(sql.replaceAll('public.',schema+'.'),args),release:()=>c.release()};}catch(e){c.release();throw e;}},query:async(sql,args)=>{const c=await db.connect();try{return await c.query(sql,args);}finally{c.release();}},end:()=>pool.end()};
  } else {pg=new PGlite();db=require('../scripts/pglite-pool')(pg);}
  db.exec = sql => pg ? pg.exec(sql) : db.query(sql);
  const run = async name=>{let sql=sqlFile(name);if(live)sql=sql.replaceAll('public.',schema+'.');await db.exec(sql);};
  await run('schema.sql');
  for(const name of ['001_auctions.sql','002_live_bidding.sql','003_auction_deadlines.sql','004_wallet_funding.sql','005_auction_settlement.sql','006_wallet_withdrawals.sql'])await run('migrations/'+name);
  await run('purchases.sql');await run('migrations/010_purchase_ledger.sql');
  await run('migrations/011_bid_cancellation.sql');
  const app=express();app.use(express.json());
  // Isolated test server only; production continues using cookie sessions.
  app.use((req,res,next)=>{if(req.get('Test-User'))req.session={userId:Number(req.get('Test-User'))};next();});
  app.use('/purchases',require('../routes/purchases')({db}));
  app.use('/api/account',require('../routes/account')(db));
  app.use('/api/auction-history',require('../routes/auction-history')(db));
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
test('bid cancellation releases the hold once and a cancelled request cannot create a new bid',async()=>{
 const auction=(await db.query("INSERT INTO auctions(seller_id,title,description,category,starting_price_cents,ends_at) VALUES(1,'Binding','Fixture','Books',1000,clock_timestamp()+interval '1 hour') RETURNING id")).rows[0].id;
 const {placeBid}=require('../lib/bidding');
 const bidRequest={auctionId:auction,amount:'10',requestId:randomUUID()};await placeBid(db,2,bidRequest);
 const bids=await request('/api/auctions/'+auction+'/my-bids');const bidId=bids.body.bids[0].id;assert.equal(bids.body.bids[0].can_cancel,true);
 const url='/api/auctions/'+auction+'/bids/'+bidId+'/cancel',operation={requestId:randomUUID()};
 assert.equal((await request(url,operation,1)).status,409);
 assert.equal((await request(url,operation,3)).status,403);
 assert.equal((await request(url,operation,null)).status,401);
 const results=await Promise.all([request(url,operation),request(url,operation)]);assert.equal(results[0].status,200);assert.equal(results[1].status,200);assert.equal(results.filter(r=>r.body.duplicate).length,1);
 const wallet=(await db.query('SELECT * FROM wallets WHERE user_id=2')).rows[0];assert.equal(wallet.reserved_cents,2000);assert.equal(wallet.balance_cents,10000);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM bid_cancellations')).rows[0].n,1);
 assert.equal((await db.query('SELECT bid_count FROM auctions WHERE id=$1',[auction])).rows[0].bid_count,0);
 assert.equal((await placeBid(db,2,bidRequest)).cancelled,true);
 assert.equal((await request('/api/account/bids')).body.bids[0].outcome,'retracted');
});
async function cancellationFixture(){
 await db.query('UPDATE users SET verified=true WHERE id=3');await db.query('UPDATE wallets SET balance_cents=10000 WHERE user_id=3');
 const id=(await db.query("INSERT INTO auctions(seller_id,title,description,category,starting_price_cents,ends_at) VALUES(1,'Cancellation','Fixture','Books',1000,clock_timestamp()+interval '1 hour') RETURNING id")).rows[0].id;
 const {placeBid}=require('../lib/bidding');
 await placeBid(db,2,{auctionId:id,amount:'10',requestId:randomUUID()});await placeBid(db,3,{auctionId:id,amount:'11',requestId:randomUUID()});
 return {id,bidId:(await db.query('SELECT MAX(id)::int AS id FROM bids WHERE auction_id=$1',[id])).rows[0].id};
}
test('leading retraction atomically restores an affordable previous bidder and preserves all audit rows',async()=>{
 const {id,bidId}=await cancellationFixture();const {cancelBids}=require('../lib/bid-cancellation');
 const result=await cancelBids(db,3,{auctionId:id,bidId,requestId:randomUUID()});assert.equal(result.state.current_bid_cents,1000);assert.equal(result.state.bid_count,1);
 const wallets=(await db.query('SELECT * FROM wallets ORDER BY user_id')).rows;assert.equal(wallets[1].reserved_cents,3000);assert.equal(wallets[2].reserved_cents,0);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM bids')).rows[0].n,2);
 assert.equal((await db.query('SELECT cancelled_count FROM bid_cancellations')).rows[0].cancelled_count,1);
 // Settlement must charge the replacement, never the cancelled higher bid.
 await db.query('ALTER TABLE auctions DISABLE TRIGGER USER');await db.query("UPDATE auctions SET created_at=clock_timestamp()-interval '2 days',ends_at=clock_timestamp()-interval '1 minute',status='ended' WHERE id=$1",[id]);await db.query('ALTER TABLE auctions ENABLE TRIGGER USER');
 await db.query("UPDATE bids SET created_at=clock_timestamp()-interval '1 hour' WHERE auction_id=$1",[id]);await db.query('INSERT INTO auction_settlement_jobs(auction_id) VALUES($1)',[id]);
 assert.equal((await require('../lib/auction-settlement').settleAuction(db,id)).status,'completed');
 assert.equal((await db.query('SELECT buyer_id FROM auction_settlements WHERE auction_id=$1',[id])).rows[0].buyer_id,2);
});
test('unfunded replacement, cancellation cutoff, stale bids and non-owner requests change nothing',async()=>{
 const {id,bidId}=await cancellationFixture();const {cancelBids}=require('../lib/bid-cancellation');
 await db.query('UPDATE wallets SET balance_cents=reserved_cents WHERE user_id=2');
 await assert.rejects(cancelBids(db,3,{auctionId:id,bidId,requestId:randomUUID()}),{code:'REPLACEMENT_UNFUNDED'});
 assert.equal((await db.query('SELECT highest_bidder_id FROM auctions WHERE id=$1',[id])).rows[0].highest_bidder_id,3);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM bid_cancellations')).rows[0].n,0);
 await assert.rejects(cancelBids(db,2,{auctionId:id,bidId,requestId:randomUUID()}),{code:'BID_CHANGED'});
 await db.query("UPDATE bids SET created_at=clock_timestamp()-interval '2 minutes' WHERE id=$1",[bidId]);
 await assert.rejects(cancelBids(db,3,{auctionId:id,bidId,requestId:randomUUID()}),{code:'CANCELLATION_CLOSED'});
 await db.query('UPDATE bids SET created_at=clock_timestamp() WHERE id=$1',[bidId]);
 await db.query('ALTER TABLE auctions DISABLE TRIGGER USER');await db.query("UPDATE auctions SET ends_at=clock_timestamp()+interval '5 minutes' WHERE id=$1",[id]);await db.query('ALTER TABLE auctions ENABLE TRIGGER USER');
 await assert.rejects(cancelBids(db,3,{auctionId:id,bidId,requestId:randomUUID()}),{code:'CANCELLATION_CLOSED'});
});
test('outbid user can retract all their bids without touching another bidder reservation',async()=>{
 const {id}=await cancellationFixture();const bidId=(await db.query('SELECT id FROM bids WHERE bidder_id=2')).rows[0].id;
 await require('../lib/bid-cancellation').cancelBids(db,2,{auctionId:id,bidId,requestId:randomUUID()});
 assert.equal((await db.query('SELECT reserved_cents FROM wallets WHERE user_id=3')).rows[0].reserved_cents,1100);
 assert.equal((await db.query('SELECT highest_bidder_id FROM auctions WHERE id=$1',[id])).rows[0].highest_bidder_id,3);
});
test('cancellation racing with a new bid keeps the accepted leader fully reserved',async()=>{
 const {id,bidId}=await cancellationFixture();
 const results=await Promise.allSettled([
  require('../lib/bid-cancellation').cancelBids(db,3,{auctionId:id,bidId,requestId:randomUUID()}),
  require('../lib/bidding').placeBid(db,2,{auctionId:id,amount:'12',requestId:randomUUID()}),
 ]);
 assert.ok(results.every(r=>r.status==='fulfilled'));
 const auction=(await db.query('SELECT * FROM auctions WHERE id=$1',[id])).rows[0];assert.equal(auction.current_bid_cents,1200);assert.equal(auction.highest_bidder_id,2);
 assert.equal((await db.query('SELECT reserved_cents FROM wallets WHERE user_id=2')).rows[0].reserved_cents,3200);
 assert.equal((await db.query('SELECT reserved_cents FROM wallets WHERE user_id=3')).rows[0].reserved_cents,0);
});
test('self-raises are cancelled together and price/deadline stay immutable after retraction',async()=>{
 const id=(await db.query("INSERT INTO auctions(seller_id,title,description,category,starting_price_cents,ends_at) VALUES(1,'All bids','Fixture','Books',1000,clock_timestamp()+interval '1 hour') RETURNING id")).rows[0].id;
 for(const amount of ['10','11'])await require('../lib/bidding').placeBid(db,2,{auctionId:id,amount,requestId:randomUUID()});
 const bidId=(await db.query('SELECT MAX(id)::int AS id FROM bids')).rows[0].id;
 await require('../lib/bid-cancellation').cancelBids(db,2,{auctionId:id,bidId,requestId:randomUUID()});
 assert.equal((await db.query('SELECT cancelled_count FROM bid_cancellations')).rows[0].cancelled_count,2);
 await assert.rejects(db.query('UPDATE auctions SET starting_price_cents=2000 WHERE id=$1',[id]),{code:'23514'});
 assert.equal((await db.query('SELECT reserved_cents FROM wallets WHERE user_id=2')).rows[0].reserved_cents,2000);
});
async function deadlineFixture(){
 return (await db.query("INSERT INTO auctions(seller_id,title,description,category,starting_price_cents,ends_at) VALUES(1,'Deadline race','Fixture','Books',1000,clock_timestamp()+interval '1 hour') RETURNING id")).rows[0].id;
}
function delayedBidPool(id,{beforeInsert=false,afterInsert=false}={}){
 return {connect:async()=>{
  const client=await db.connect();
  return {release:()=>client.release(),query:async(sql,args)=>{
   if(sql.startsWith('SELECT ends_at > clock_timestamp() AS open')){
    await client.query("UPDATE auctions SET ends_at=clock_timestamp()+interval '2 seconds' WHERE id=$1",[id]);
    const result=await client.query(sql,args);assert.equal(result.rows[0].open,true);
    if(beforeInsert)await client.query('SELECT pg_sleep(2.1)');
    return result;
   }
   const result=await client.query(sql,args);
   if(afterInsert&&sql.includes('WITH acceptance AS MATERIALIZED')){
    assert.equal(result.rows.length,1);await client.query('SELECT pg_sleep(2.1)');
   }
   return result;
  }};
 }};
}
test('deadline passing after the last precheck rejects the insert and rolls back its reservation',async()=>{
 const id=await deadlineFixture();
 await assert.rejects(require('../lib/bidding').placeBid(delayedBidPool(id,{beforeInsert:true}),2,{auctionId:id,amount:'10',requestId:randomUUID()}),{code:'AUCTION_ENDED'});
 assert.equal((await db.query('SELECT count(*)::int AS n FROM bids WHERE auction_id=$1',[id])).rows[0].n,0);
 const auction=(await db.query('SELECT * FROM auctions WHERE id=$1',[id])).rows[0];assert.equal(auction.bid_count,0);assert.equal(auction.current_bid_cents,null);
 assert.equal((await db.query('SELECT reserved_cents FROM wallets WHERE user_id=2')).rows[0].reserved_cents,2000);
});
test('bid accepted before close can commit after close and still settle once with both histories',async()=>{
 const id=await deadlineFixture(),operation={auctionId:id,amount:'10',requestId:randomUUID()};
 const result=await require('../lib/bidding').placeBid(delayedBidPool(id,{afterInsert:true}),2,operation);assert.equal(result.ok,true);
 const timing=(await db.query('SELECT b.created_at<a.ends_at AS accepted_on_time,clock_timestamp()>a.ends_at AS deadline_passed FROM bids b JOIN auctions a ON a.id=b.auction_id WHERE a.id=$1',[id])).rows[0];
 assert.deepEqual(timing,{accepted_on_time:true,deadline_passed:true});
 await require('../lib/auction-deadlines').endDueAuctions(db);
 const {settleAuction}=require('../lib/auction-settlement');assert.equal((await settleAuction(db,id)).status,'completed');assert.equal((await settleAuction(db,id)).duplicate,true);
 assert.equal((await db.query('SELECT balance_cents FROM wallets WHERE user_id=2')).rows[0].balance_cents,9000);
 assert.equal((await db.query('SELECT reserved_cents FROM wallets WHERE user_id=2')).rows[0].reserved_cents,2000);
 assert.equal((await db.query('SELECT balance_cents FROM wallets WHERE user_id=1')).rows[0].balance_cents,1000);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM wallet_ledger WHERE auction_id=$1',[id])).rows[0].n,2);
 assert.equal((await request('/api/account/bids')).body.bids[0].outcome,'won');
 assert.equal((await request('/api/account/auctions',undefined,1)).body.auctions[0].status,'settled');
 assert.equal((await request('/api/auction-history')).body.purchases[0].auction_id,id);
 assert.equal((await request('/api/auction-history',undefined,1)).body.sales[0].auction_id,id);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM auction_settlements WHERE auction_id=$1 AND buyer_id=2 AND seller_id=1',[id])).rows[0].n,1);
});
