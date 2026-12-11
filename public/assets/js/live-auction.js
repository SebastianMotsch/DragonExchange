// Same client pattern as the professor's game.html: io(), emit(), on().
function startLiveAuction(id, initial) {
  const status = document.querySelector("#live-status");
  const form = document.querySelector("#bid-form");
  const button = form.querySelector("button");
  const amount = form.querySelector("input");
  const feedback = document.querySelector("#bid-status");
  const walletText = document.querySelector("#wallet-status");
  let state = initial,
    ready = false,
    pending = null;
  const cancelButton = document.querySelector("#cancel-auction");
  async function refreshManagement() {
    if (!cancelButton) return;
    try {
      const r = await fetch("/api/auctions/" + id + "/manage");
      cancelButton.hidden = !r.ok || !(await r.json()).canCancel;
    } catch {
      cancelButton.hidden = true;
    }
  }
  if (cancelButton)
    cancelButton.addEventListener("click", async () => {
      if (
        !confirm(
          "Cancel this auction? It will be removed from the marketplace.",
        )
      )
        return;
      cancelButton.disabled = true;
      try {
        const r = await fetch("/api/auctions/" + id + "/cancel", {
          method: "POST",
          headers: { "X-Requested-With": "DragonExchange" },
        });
        const result = await r.json();
        if (!r.ok) throw new Error(result.error);
        feedback.textContent = "Auction cancelled.";
        cancelButton.hidden = true;
      } catch (error) {
        feedback.textContent = error.message;
      } finally {
        cancelButton.disabled = false;
      }
    });
  refreshManagement();
  let cancellationPending=null;
  async function refreshMyBids(){
    const target=document.querySelector('#my-auction-bids');
    if(!target)return;
    try {
      const response=await fetch('/api/auctions/'+id+'/my-bids',{cache:'no-store'});
      if(!response.ok){target.textContent=response.status===401?'Log in to view or cancel your bids.':'Your bids are unavailable.';return;}
      const data=await response.json();target.replaceChildren();
      if(!data.bids.length)target.textContent='No bids yet.';
      for(const bid of data.bids){
        const row=document.createElement('p');
        row.textContent='$'+(bid.amount_cents/100).toFixed(2)+' - '+new Date(bid.created_at).toLocaleString()+(bid.cancelled_at?' - cancelled':'');
        if(bid.can_cancel||cancellationPending?.bidId===bid.id){
          const cancel=document.createElement('button');cancel.type='button';cancel.textContent='Cancel all my bids';
          cancel.addEventListener('click',async()=>{
            if(pending){feedback.textContent='Confirm your pending bid before cancelling.';return;}
            if(!cancellationPending&&!confirm('Cancel all your bids in this auction? Your previous bids will not be restored.'))return;
            cancellationPending ||= {bidId:bid.id,requestId:crypto.randomUUID()};cancel.disabled=true;
            try{
              const r=await fetch('/api/auctions/'+id+'/bids/'+cancellationPending.bidId+'/cancel',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'DragonExchange'},body:JSON.stringify({requestId:cancellationPending.requestId})});
              const result=await r.json();
              if(r.ok||r.status<500)cancellationPending=null;
              if(!r.ok)throw new Error(result.error);
              apply(result.state);feedback.textContent='Your bids were cancelled.';await balance();await refreshMyBids();
            }catch(error){feedback.textContent=error.message||'Result not confirmed. Retry cancellation to check it safely.';cancel.disabled=false;}
          });row.append(' ',cancel);
        }
        target.append(row);
      }
    }catch{target.textContent='Your bids are unavailable.';}
  }
  refreshMyBids();
  const cancellationTimer=setInterval(refreshMyBids,10000);
  window.addEventListener('pagehide',()=>clearInterval(cancellationTimer),{once:true});
  let checkingSettlement = false;
  async function refreshSettlement() {
    if (
      checkingSettlement ||
      state.status === "active" ||
      state.status === "cancelled"
    )
      return;
    checkingSettlement = true;
    try {
      const response = await fetch("/api/auctions/" + id + "/settlement", {
        cache: "no-store",
      });
      if (response.ok) {
        const { settlement } = await response.json();
        apply({ ...state, settlement });
      }
    } catch {
    } finally {
      checkingSettlement = false;
    }
  }
  refreshSettlement();
  function apply(next) {
    if (Number(next.id) !== Number(id) || next.version < state.version) return;
    state = { ...next, settlement: next.settlement || state.settlement };
    const target = document.querySelector("#auction-detail");
    target.replaceChildren();
    renderAuction(target, state, true);
    amount.min = (
      (state.current_bid_cents === null
        ? state.starting_price_cents
        : state.current_bid_cents + state.min_increment_cents) / 100
    ).toFixed(2);
    button.disabled = !ready || state.status !== "active";
    if (state.status !== "active") {
      status.textContent =
        state.status === "cancelled"
          ? "This auction was cancelled."
          : state.settlement?.outcome === "no_bids"
            ? "Auction ended with no bids. No payment was made."
            : state.status === "settled"
              ? "Auction settled. Bidding is closed."
              : state.settlement?.retrying
              ? "Settlement is pending retry. No transfer was completed."
                : "Auction ended. Bidding is closed; settlement is pending.";
      if (cancelButton) cancelButton.hidden = true;
    }
  }
  async function balance() {
    try {
      const response = await fetch("/api/wallet");
      if (!response.ok) return;
      const { wallet } = await response.json();
      walletText.textContent =
        "Available: " +
        money(wallet.available_cents) +
        " · Reserved: " +
        money(wallet.reserved_cents);
    } catch {}
  }
  const socket = io({
    transports: ["websocket"],
    reconnectionDelay: 1000,
    reconnectionDelayMax: 30000,
    randomizationFactor: 0.5,
    autoConnect: false,
  });
  socket.on("BID_ACCEPTED", (next) => {
    apply(next);
    balance();
    refreshManagement();
  });
  socket.on('BID_CANCELLED',next=>{
    apply(next);balance();refreshMyBids();refreshManagement();
  });
  socket.on("AUCTION_ENDED", (next) => {
    apply(next);
    balance();
    refreshSettlement();
  });
  socket.on("AUCTION_SETTLED", (next) => {
    apply(next);
    balance();
  });
  socket.on("AUCTION_CANCELLED", (next) => {
    apply(next);
    balance();
  });
  socket.on("AUCTION_STATE", (next) => {
    apply(next);
    balance();
    refreshSettlement();
  });
  socket.on("connect", () => {
    ready = false;
    button.disabled = true;
    status.textContent = "Synchronizing auction…";
    socket
      .timeout(10000)
      .emit("JOIN_AUCTION_ROOM", { auctionId: id }, (error, result) => {
        if (error || !result?.ok) {
          socket.disconnect();
          status.textContent =
            result?.error || "Unable to synchronize. Refresh to retry.";
          return;
        }
        ready = true;
        document.querySelector("#bid-login").hidden = true;
        apply(result.state);
        balance();
        refreshSettlement();
        if (state.status === "active")
          status.textContent = "Live updates connected.";
      });
  });
  socket.on("disconnect", () => {
    ready = false;
    button.disabled = true;
    status.textContent = "Disconnected. Waiting to reconnect…";
  });
  socket.on("connect_error", () => {
    ready = false;
    button.disabled = true;
    status.textContent =
      "Live bidding requires a verified login. Log in, then refresh this page.";
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!ready || state.status !== "active") return;
    if(cancellationPending){feedback.textContent='Confirm your pending cancellation before placing another bid.';return;}
    if (pending && pending.amount !== amount.value) {
      feedback.textContent =
        "Retry the unchanged bid first so its result can be confirmed.";
      return;
    }
    pending = pending || {
      auctionId: id,
      amount: amount.value,
      requestId: crypto.randomUUID(),
    };
    button.disabled = true;
    feedback.textContent = "Submitting bid…";
    socket.timeout(10000).emit("PLACE_BID", pending, (error, result) => {
      button.disabled = !ready || state.status !== "active";
      if (error) {
        feedback.textContent =
          "Result not confirmed. Retry the same bid to check it safely.";
        return;
      }
      if (result?.ok) {
        apply(result.state);
        feedback.textContent = result.cancelled ? "This bid was previously cancelled." : "Bid accepted.";
      } else feedback.textContent = result?.error || "Bid rejected.";
      pending = null;
      balance();
      refreshMyBids();
    });
  });
  socket.connect();
}
