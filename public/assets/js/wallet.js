const walletMoney = (cents) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    cents / 100,
  );
const form = document.querySelector("#funding-form"),
  message = document.querySelector("#wallet-message"),
  fundingMessage = document.querySelector("#funding-message");
let pending = null;
async function loadWallet() {
  try {
    const [balance, history] = await Promise.all([
      fetch("/api/wallet"),
      fetch("/api/wallet/deposits"),
    ]);
    const data = await balance.json();
    if (balance.status === 401) {
      location.assign('/auth/login.html?next=' + encodeURIComponent('/account/wallet.html'));
      return;
    }
    if (!balance.ok) throw new Error(data.error);
    document.querySelector("#balance-total").textContent = walletMoney(
      data.wallet.balance_cents,
    );
    document.querySelector("#balance-reserved").textContent = walletMoney(
      data.wallet.reserved_cents,
    );
    document.querySelector("#balance-available").textContent = walletMoney(
      data.wallet.available_cents,
    );
    message.textContent = "";
    if (history.ok) {
      const deposits = await history.json();
      form.querySelector("button").disabled = !deposits.fundingAvailable;
      if (!deposits.fundingAvailable)
        fundingMessage.textContent =
          "Stripe test funding has not been configured yet.";
      const target = document.querySelector("#deposits");
      target.replaceChildren();
      if (!deposits.deposits.length) target.textContent = "No deposits yet.";
      for (const deposit of deposits.deposits) {
        const row = document.createElement("p");
        row.textContent =
          walletMoney(deposit.amount_cents) +
          " — " +
          deposit.status +
          " — " +
          new Date(deposit.created_at).toLocaleString();
        target.append(row);
      }
    } else fundingMessage.textContent = "Deposit history is unavailable.";
    const ledger = await fetch('/api/wallet/ledger', {cache:'no-store'});
    const ledgerTarget = document.querySelector('#ledger');
    ledgerTarget.replaceChildren();
    if(!ledger.ok) ledgerTarget.textContent = 'Transaction history is unavailable.';
    else {
      const labels={test_deposit:'Test deposit',simulated_withdrawal:'Simulated withdrawal',auction_debit:'Auction purchase',auction_credit:'Auction sale',purchase_debit:'Fixed-price purchase',purchase_credit:'Fixed-price sale'};
      const data=await ledger.json();
      if(!data.entries.length)ledgerTarget.textContent='No transactions yet.';
      for(const entry of data.entries){
        const row=document.createElement('p');
        const debit=['simulated_withdrawal','auction_debit','purchase_debit'].includes(entry.kind);
        row.textContent=(labels[entry.kind]||'Transaction')+' - '+(debit?'-':'+')+walletMoney(entry.amount_cents)+' - '+new Date(entry.created_at).toLocaleString();
        ledgerTarget.append(row);
      }
    }
    const withdrawals = await fetch('/api/wallet/withdrawals', {cache:'no-store'});
    const withdrawalTarget = document.querySelector('#withdrawals');
    withdrawalTarget.replaceChildren();
    if (!withdrawals.ok) withdrawalTarget.textContent = 'Withdrawal history is unavailable.';
    else {
      const data = await withdrawals.json();
      if (!data.withdrawals.length) withdrawalTarget.textContent = 'No simulated withdrawals yet.';
      for (const row of data.withdrawals) {
        const entry = document.createElement('p');
        entry.textContent = walletMoney(row.amount_cents) + ' - simulated ' + row.status + ' - ' + new Date(row.created_at).toLocaleString();
        withdrawalTarget.append(entry);
      }
    }
    const transfers = document.querySelector("#auction-transfers");
    if (transfers) {
      const response = await fetch("/api/auction-history", {
        cache: "no-store",
      });
      if (!response.ok) {
        transfers.textContent = "Auction history is unavailable.";
        return;
      }
      const data = await response.json();
      transfers.replaceChildren();
      if (!data.purchases.length && !data.sales.length)
        transfers.textContent = "No completed auction purchases or sales yet.";
      for (const [kind, rows] of [
        ["Purchased", data.purchases],
        ["Sold", data.sales],
      ]) {
        for (const row of rows) {
          const entry = document.createElement("p");
          const link = document.createElement("a");
          link.href =
            "/auctions/detail.html?id=" + encodeURIComponent(row.auction_id);
          link.textContent = row.title;
          entry.append(
            kind + " ",
            link,
            " — " +
              walletMoney(row.amount_cents) +
              " — " +
              new Date(row.created_at).toLocaleString(),
          );
          transfers.append(entry);
        }
      }
    }
  } catch (error) {
    message.textContent = error.message || "Unable to load your wallet.";
  }
}
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const amount = form.elements.amount.value;
  if (pending && pending.amount !== amount) {
    fundingMessage.textContent =
      "Retry the same amount first to confirm the previous request.";
    return;
  }
  pending = pending || { amount, requestId: crypto.randomUUID() };
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const r = await fetch("/api/wallet/checkout", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "DragonExchange",
      },
      body: JSON.stringify(pending),
    });
    const result = await r.json();
    if (!r.ok) {
      if (r.status < 500) pending = null;
      throw new Error(result.error);
    }
    if (result.credited) {
      pending = null;
      await loadWallet();
      return;
    }
    const url = new URL(result.url);
    if (url.protocol !== "https:" || url.hostname !== "checkout.stripe.com")
      throw new Error("Unexpected checkout destination.");
    location.assign(url.href);
  } catch (error) {
    fundingMessage.textContent = error.message || "Unable to start checkout.";
    button.disabled = false;
  }
});
document.querySelector("#refresh-wallet").addEventListener("click", loadWallet);
if (new URLSearchParams(location.search).get("checkout") === "returned")
  fundingMessage.textContent =
    "Returned from checkout. Funds are credited only after payment confirmation. Refresh to check.";
const withdrawalForm = document.querySelector('#withdrawal-form');
const withdrawalMessage = document.querySelector('#withdrawal-message');
let pendingWithdrawal = null;
try { pendingWithdrawal = JSON.parse(sessionStorage.getItem('pendingWithdrawal')); } catch {}
if (pendingWithdrawal) withdrawalForm.elements.amount.value = pendingWithdrawal.amount;
withdrawalForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = withdrawalForm.querySelector('button');
  if (button.disabled) return;
  const amount = withdrawalForm.elements.amount.value;
  if (pendingWithdrawal && pendingWithdrawal.amount !== amount) {
    withdrawalMessage.textContent = 'Retry the previous amount first to confirm its result.';
    return;
  }
  pendingWithdrawal ||= {amount, requestId:crypto.randomUUID()};
  try { sessionStorage.setItem('pendingWithdrawal', JSON.stringify(pendingWithdrawal)); } catch {}
  button.disabled = true;
  try {
    const response = await fetch('/api/wallet/withdrawals', {
      method:'POST', headers:{'Content-Type':'application/json','X-Requested-With':'DragonExchange'},
      body:JSON.stringify(pendingWithdrawal),
    });
    const result = await response.json();
    if (response.ok || response.status < 500) {
      pendingWithdrawal = null;
      try { sessionStorage.removeItem('pendingWithdrawal'); } catch {}
    }
    if (!response.ok) throw new Error(result.error);
    withdrawalMessage.textContent = 'Simulated withdrawal completed. No money was sent to a bank.';
    withdrawalForm.reset();
    await loadWallet();
  } catch(error) { withdrawalMessage.textContent = error.message || 'Unable to confirm withdrawal. Retry the same amount.'; }
  finally { button.disabled = false; }
});
loadWallet();
