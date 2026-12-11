const {validId,snapshot}=require('./auction-state');
const {validRequest}=require('./wallet-funding');
function fail(message,status=409,code='CANCELLATION_REJECTED'){throw Object.assign(new Error(message),{status,code});}
async function cancelBids(db,userId,{auctionId,bidId,requestId}={}){
 if(!validId(auctionId)||!validId(bidId)||!validRequest(requestId))fail('Invalid auction, bid, or request ID.',400);
 const client=await db.connect();
 try{
  await client.query('BEGIN');
  const auction=(await client.query('SELECT * FROM auctions WHERE id=$1 FOR UPDATE',[auctionId])).rows[0];
  if(!auction)fail('Auction not found.',404);
  if(!(await client.query('SELECT verified FROM users WHERE id=$1',[userId])).rows[0]?.verified)fail('A verified account is required.',403);
  const previous=(await client.query('SELECT * FROM bid_cancellations WHERE id=$1',[requestId])).rows[0];
  if(previous){
   if(previous.auction_id!==Number(auctionId)||previous.bidder_id!==userId||previous.latest_bid_id!==Number(bidId))fail('This request ID belongs to another cancellation.');
   const state=await snapshot(client,auctionId,true);await client.query('COMMIT');return {ok:true,duplicate:true,state};
  }
  const latest=(await client.query('SELECT * FROM bids WHERE auction_id=$1 AND bidder_id=$2 AND cancelled_at IS NULL ORDER BY id DESC LIMIT 1',[auctionId,userId])).rows[0];
  if(!latest||latest.id!==Number(bidId))fail('Only your latest active bid can be used to cancel your bids.',409,'BID_CHANGED');
  async function checkWindow(){
   const r=await client.query("SELECT a.status='active' AND a.ends_at>clock_timestamp()+interval '5 minutes' AND b.created_at+interval '2 minutes'>clock_timestamp() AS allowed FROM auctions a JOIN bids b ON b.id=$2 WHERE a.id=$1",[auctionId,bidId]);
   if(!r.rows[0]?.allowed)fail('Cancel within 2 minutes of your latest bid, with more than 5 minutes remaining.',409,'CANCELLATION_CLOSED');
  }
  await checkWindow();
  const leading=auction.highest_bidder_id===userId;
  const replacement=leading?(await client.query('SELECT * FROM bids WHERE auction_id=$1 AND bidder_id<>$2 AND cancelled_at IS NULL ORDER BY amount_cents DESC,id ASC LIMIT 1',[auctionId,userId])).rows[0]:null;
  if(leading){
   const ids=[userId,...(replacement?[replacement.bidder_id]:[])].sort((a,b)=>a-b);
   const wallets=(await client.query('SELECT * FROM wallets WHERE user_id=ANY($1::int[]) ORDER BY user_id FOR UPDATE',[ids])).rows;
   const current=wallets.find(w=>w.user_id===userId);
   if(!current||current.reserved_cents<auction.current_bid_cents)fail('Reserved funds could not be confirmed.');
   const holds=await client.query("SELECT COALESCE(SUM(current_bid_cents),0)::bigint AS total FROM auctions WHERE highest_bidder_id=$1 AND current_bid_cents IS NOT NULL AND (status='active' OR (status='ended' AND NOT EXISTS(SELECT 1 FROM auction_settlements s WHERE s.auction_id=auctions.id)))",[userId]);
   if(Number(holds.rows[0].total)>current.reserved_cents)fail('Reserved funds could not be confirmed.');
   if(replacement){
    const next=wallets.find(w=>w.user_id===replacement.bidder_id);
    const eligible=(await client.query('SELECT verified FROM users WHERE id=$1',[replacement.bidder_id])).rows[0]?.verified;
    if(!eligible||!next||next.balance_cents-next.reserved_cents<replacement.amount_cents)
     fail('The next bidder cannot currently fund their bid. Your cancellation was not applied.',409,'REPLACEMENT_UNFUNDED');
   }
   await checkWindow();
   await client.query('UPDATE wallets SET reserved_cents=reserved_cents-$2 WHERE user_id=$1',[userId,auction.current_bid_cents]);
   if(replacement)await client.query('UPDATE wallets SET reserved_cents=reserved_cents+$2 WHERE user_id=$1',[replacement.bidder_id,replacement.amount_cents]);
  }
  await checkWindow();
  const changed=await client.query('UPDATE bids SET cancelled_at=clock_timestamp() WHERE auction_id=$1 AND bidder_id=$2 AND cancelled_at IS NULL RETURNING id',[auctionId,userId]);
  await client.query('INSERT INTO bid_cancellations(id,auction_id,bidder_id,latest_bid_id,cancelled_count,released_cents,replacement_bid_id) VALUES($1,$2,$3,$4,$5,$6,$7)',[requestId,auctionId,userId,bidId,changed.rowCount,leading?auction.current_bid_cents:0,replacement?.id||null]);
  await client.query('UPDATE auctions SET current_bid_cents=$2,highest_bidder_id=$3,bid_count=(SELECT count(*) FROM bids WHERE auction_id=$1 AND cancelled_at IS NULL),version=version+1 WHERE id=$1',[auctionId,leading?(replacement?.amount_cents??null):auction.current_bid_cents,leading?(replacement?.bidder_id??null):auction.highest_bidder_id]);
  await client.query("INSERT INTO auction_events(auction_id,kind,version) SELECT id,'BID_CANCELLED',version FROM auctions WHERE id=$1",[auctionId]);
  const state=await snapshot(client,auctionId);await client.query('COMMIT');return {ok:true,duplicate:false,state};
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}
module.exports={cancelBids};
