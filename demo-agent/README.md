# DibsHub: Step 5, demo agent

A program that rents GPU time by itself, within a spending limit that you set. It finds the cheapest suitable offer,
reserves it, pays, runs one command on the GPU over SSH and writes a receipt. Test network only (Base Sepolia).

It follows fixed rules. There is no AI model in it, so nothing it reads can talk it into spending more.

## The spending limit

| Layer | What it stops | Who enforces it |
|---|---|---|
| `BUDGET_USDC`, `MAX_RENTAL_USDC` | Choosing or paying for anything above the limits | The agent, before it reserves and again before each payment |
| API key cap | Preparing payments above the budget | The marketplace API |
| **The wallet's balance** | **Everything else, including a bug or a stolen key** | **The blockchain** |

**The wallet's balance is the only absolute limit.** Give the agent its own wallet, with no more USDC than the budget.

- The full price (fee and rental) counts from before the reservation until it is certain that it will not be spent.
- The amount used is counted from the contract. Deleting the agent's files does not reset it. It covers everything this
  wallet ever paid on DibsHub.
- Refunds are **not** added back to the budget.
- The agent only signs `reserve`, `redeem` and `settleNotDelivered` on the pinned contract, and approvals for the exact
  payment. It refuses anything else and stops, even if the API asks for it.
- A transaction that could cost more than 0.0005 ETH in network fees is not sent.

## Tests (PowerShell)

Needs Node.js 22.18 or newer and Foundry. Nothing here touches Base Sepolia.

```powershell
cd "$HOME\dibshub\demo-agent"
npm ci
npm run typecheck
npm run test:unit
```

The full suite rents from the real API, Postgres, contract and Step 3 GPU agent on a local chain, with a simulated GPU:

```powershell
$env:Path += ";$HOME\.foundry\bin"
forge build --root ..
npm ci --prefix ../api
npm ci --prefix ../agent
npm test
```

## Set it up on Base Sepolia (PowerShell)

**1. Create the agent's wallet.** Choose a new password. `cast` shows the address, which is safe to share.

```powershell
$env:Path += ";$HOME\.foundry\bin"
cast wallet new "$HOME\.foundry\keystores" dibshub-demo-agent
```

**2. Give it a little ETH for fees and exactly the budget in test USDC**, from the owner wallet:

```powershell
$agent = cast wallet address --account dibshub-demo-agent
$rpc = "https://sepolia.base.org"
cast send $agent --value 0.00001ether --rpc-url $rpc --account dibshub-deployer
cast send 0x5924d25cAEA4b2eC50510110f39dc0b55C29ae69 "mint(address,uint256)" $agent 25000000 --rpc-url $rpc --account dibshub-deployer
```

**3. Set the limits.**

```powershell
Copy-Item .env.example .env
notepad .env
```

**4. Create the agent's API key.** It is saved in `data`, which Git ignores, and is not shown. It works for 30 days.

```powershell
npm run setup
```

Run this again after you raise the budget or when the key expires. It replaces the old key.

**5. See what the agent would do.** This never buys anything.

```powershell
npm run plan
```

## Live simulation

The operator needs an offer and a running GPU agent. In a second window, do steps 1, 2 and 3 of the live simulation in
[the Step 3 README](../agent/README.md#live-simulation-on-base-sepolia-powershell). If the GPU is already registered, take
its `gpuId` from the error message. Then create an offer, but do **not** reserve it:

```powershell
$start = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() + 600
$offer = Invoke-Dibs $owner "/v1/offers" @{ gpuId = $gpuId; rentalPrice = "10000000"; reservationFee = "1000000"; startTime = $start; endTime = $start + 600 }
Send-DibsTransactions $ownerAccount $offer
```

Start the GPU agent there with step 5 of that README. Back in this window, start the demo agent before the offer begins:

```powershell
npm start
```

It pays right away, runs the job when access opens, and ends by itself after the rental is settled, about 20 minutes later.
Then look at the receipt in `data\receipts` and at what is left:

```powershell
npm run status
```

## Stop it

Ctrl+C stops the agent after its current step. A paid rental continues without it; `npm start` picks it up again. If the
agent stays off after reserving and before paying, the reservation fee is lost at the start time.

To block all further payments through the API, also while the agent is running:

```powershell
npm run revoke
```

This does not take back a transaction that was already sent.

## Limits of this version

- One rental at a time, and it pays the rental right after the reservation.
- The marketplace does not say where an operator's GPU agent is, so `ACCESS_URL` is a setting.
- If the connection breaks during the job, the agent runs the command again from the start.
- The agent trusts `RPC_URL` for the state of the contract. The wallet's balance still limits it if that server lies.
- Anyone can mint MockUSDC. The agent has no code to do it, but someone with its wallet key could.
