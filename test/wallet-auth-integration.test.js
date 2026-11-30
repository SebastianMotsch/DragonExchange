const {test,before,after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const bcrypt = require('bcrypt');
const session = require('express-session');
const {PGlite} = require('@electric-sql/pglite');
const {io:connect} = require('socket.io-client');
const {createApp} = require('../app');
const {createAuctionServer} = require('../lib/live-auctions');
const {withdraw} = require('../lib/wallet-withdrawals');
const {placeBid} = require('../lib/bidding');
const {endDueAuctions} = require('../lib/auction-deadlines');
const {settleDueAuctions} = require('../lib/auction-settlement');
let db,pool,io,base;
const cookies = {}, sockets = [];
const migrationNames = ['001_auctions.sql','002_live_bidding.sql','003_auction_deadlines.sql','004_wallet_funding.sql','005_auction_settlement.sql','006_wallet_withdrawals.sql'];
const migration = name => fs.readFileSync(path.join(__dirname,'../sql/migrations',name),'utf8');
async function request(url,body,cookie,headers={}) {
  return fetch(base+url,{method:body===undefined?'GET':'POST',redirect:'manual',headers:{'Content-Type':'application/json','X-Requested-With':'DragonExchange',...(cookie?{Cookie:cookie}:{}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
}
before(async()=>{
  db = new PGlite();
  await db.exec(fs.readFileSync(path.join(__dirname,'../sql/schema.sql'),'utf8'));
  for(const name of migrationNames) await db.exec(migration(name));
  pool = require('../scripts/pglite-pool')(db);
  // Use the unchanged production auth router against an isolated database.
  require('../db').query = pool.query.bind(pool);
  const hash = await bcrypt.hash('TestPassword123!',4);
  for(const [name,verified] of [['seller',true],['buyer',true],['pending',false],['racer',true]])
    await pool.query('INSERT INTO users(name,email,password_hash,verified) VALUES($1,$2,$3,$4)',[name,name+'@drexel.edu',hash,verified]);
  await pool.query('INSERT INTO wallets(user_id,balance_cents) VALUES(1,0),(2,10000),(4,1000)');
  const app=createApp({db:pool,configured:()=>true,sessionStore:new session.MemoryStore(),sessionSecret:'isolated-production-auth-test'});
  const live=createAuctionServer(app,pool); io=live.io;
  live.server.listen(0,'127.0.0.1');
  await new Promise(resolve=>live.server.once('listening',resolve));
  base='http://127.0.0.1:'+live.server.address().port;
});
after(async()=>{sockets.forEach(s=>s.disconnect());if(io)await new Promise(resolve=>io.close(resolve));if(db)await db.close();await require('../db').end();});

test('production login rejects unverified accounts and protects auction/wallet pages',async()=>{
  assert.equal((await request('/auth/login',{email:'pending@drexel.edu',password:'TestPassword123!'})).status,403);
  for(const page of ['/account/wallet.html','/auctions/create.html']){
    const r=await request(page);assert.equal(r.status,302);assert.match(r.headers.get('location'),/^\/auth\/login.html\?next=/);
  }
  assert.equal((await request('/api/wallet/withdrawals',{amount:'1',requestId:randomUUID()})).status,401);
});

test('real login -> create -> socket bid -> withdrawal -> ending and settlement -> logout',async()=>{
  for(const name of ['seller','buyer']) {
    const r=await request('/auth/login',{email:name+'@drexel.edu',password:'TestPassword123!'});
    assert.equal(r.status,204);cookies[name]=r.headers.get('set-cookie').split(';')[0];
    assert.equal((await request('/auth/me',undefined,cookies[name])).status,200);
  }
  const created=await request('/api/auctions',{title:'Integrated auction',description:'Real session test',category:'Books',startingPrice:'10',endsAt:new Date(Date.now()+60000).toISOString()},cookies.seller);
  assert.equal(created.status,201);
  const auction=(await created.json()).auction;
  const socket=connect(base,{transports:['websocket'],extraHeaders:{Cookie:cookies.buyer},reconnection:false});sockets.push(socket);
  await new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('connect_error',reject);});
  const ack=(event,data)=>new Promise((resolve,reject)=>socket.timeout(5000).emit(event,data,(error,result)=>error?reject(error):resolve(result)));
  assert.equal((await ack('JOIN_AUCTION_ROOM',{auctionId:auction.id})).ok,true);
  assert.equal((await ack('PLACE_BID',{auctionId:auction.id,amount:'10',requestId:randomUUID()})).ok,true);
  const operation={amount:'5',requestId:randomUUID(),userId:1};
  assert.equal((await request('/api/wallet/withdrawals',operation,cookies.buyer,{'X-Requested-With':''})).status,403);
  assert.equal((await request('/api/wallet/withdrawals',operation,cookies.buyer,{Origin:'https://other.example'})).status,403);
  const walletPage=await request('/account/wallet.html',undefined,cookies.buyer);
  assert.equal(walletPage.status,200);assert.match(await walletPage.text(),/id="withdrawal-form"/);
  let r=await request('/api/wallet/withdrawals',operation,cookies.buyer);assert.equal(r.status,200);
  r=await request('/api/wallet/withdrawals',operation,cookies.buyer);assert.equal((await r.json()).duplicate,true);
  assert.equal((await request('/api/wallet/withdrawals',{amount:'95',requestId:randomUUID()},cookies.buyer)).status,409);
  const balance=await (await request('/api/wallet',undefined,cookies.buyer)).json();
  assert.equal(balance.wallet.balance_cents,9500);assert.equal(balance.wallet.reserved_cents,1000);
  assert.equal((await (await request('/api/wallet/withdrawals',undefined,cookies.seller)).json()).withdrawals.length,0);
  // Advance only this fixture's database clock boundary without changing a bid deadline through the app.
  await pool.query('ALTER TABLE auctions DISABLE TRIGGER USER');
  await pool.query("UPDATE auctions SET created_at=clock_timestamp()-interval '1 day',ends_at=clock_timestamp()-interval '1 second' WHERE id=$1",[auction.id]);
  await pool.query("UPDATE bids SET created_at=(SELECT ends_at-interval '1 second' FROM auctions WHERE id=$1) WHERE auction_id=$1",[auction.id]);
  await pool.query('ALTER TABLE auctions ENABLE TRIGGER USER');
  await endDueAuctions(pool);await settleDueAuctions(pool);
  assert.equal((await pool.query('SELECT balance_cents FROM wallets WHERE user_id=2')).rows[0].balance_cents,8500);
  assert.equal((await pool.query('SELECT balance_cents FROM wallets WHERE user_id=1')).rows[0].balance_cents,1000);
  assert.equal((await (await request('/api/auction-history',undefined,cookies.buyer)).json()).purchases.length,1);
  const disconnected=new Promise(resolve=>socket.once('disconnect',resolve));
  assert.equal((await request('/auth/logout',{},cookies.buyer)).status,204);await disconnected;
  assert.equal((await request('/api/wallet',undefined,cookies.buyer)).status,401);
  assert.equal((await request('/api/wallet/withdrawals',{amount:'1',requestId:randomUUID()},cookies.buyer)).status,401);
});

test('withdrawal retries, invalid input, unverified users and ledger rollback',async()=>{
  for(const amount of ['0','-1','1.001','501',1]) await assert.rejects(withdraw(pool,4,{amount,requestId:randomUUID()}),{status:400});
  await assert.rejects(withdraw(pool,3,{amount:'1',requestId:randomUUID()}),{status:403});
  const operation={amount:'1',requestId:randomUUID()};
  const results=await Promise.all([withdraw(pool,4,operation),withdraw(pool,4,operation)]);
  assert.equal(results.filter(r=>r.duplicate).length,1);
  await assert.rejects(withdraw(pool,4,{...operation,amount:'2'}),{status:409});
  await assert.rejects(withdraw(pool,1,operation),{status:409});
  const failing={connect:async()=>{const c=await pool.connect();return {release:c.release,query:(sql,args)=>sql.startsWith('INSERT INTO wallet_ledger')?Promise.reject(new Error('ledger unavailable')):c.query(sql,args)};}};
  await assert.rejects(withdraw(failing,4,{amount:'1',requestId:randomUUID()}),/ledger unavailable/);
  assert.equal((await pool.query('SELECT balance_cents FROM wallets WHERE user_id=4')).rows[0].balance_cents,900);
  // Existing withdrawals must survive rerunning the migration command.
  for(const name of migrationNames) await db.exec(migration(name));
});

test('competing bid and withdrawal never spend the same available funds',async()=>{
  const auction=(await pool.query("INSERT INTO auctions(seller_id,title,description,category,starting_price_cents,ends_at) VALUES(1,'Race','Fixture','Books',800,clock_timestamp()+interval '1 hour') RETURNING id")).rows[0];
  const results=await Promise.allSettled([withdraw(pool,4,{amount:'8',requestId:randomUUID()}),placeBid(pool,4,{auctionId:auction.id,amount:'8',requestId:randomUUID()})]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const wallet=(await pool.query('SELECT * FROM wallets WHERE user_id=4')).rows[0];
  assert.ok(wallet.balance_cents>=wallet.reserved_cents);
});
