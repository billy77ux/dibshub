# DibsHub: Step 2, marketplace API

Node.js, TypeScript and Postgres API for the `GpuOptions` contract on Base Sepolia, or on Robinhood Chain Testnet. Test networks only.

| | |
|---|---|
| GpuOptions | `0xf96bf61D588C819334bf577372FB977793552BBc` |
| MockUSDC | `0x5924d25cAEA4b2eC50510110f39dc0b55C29ae69` |
| First block | 75986643 |

## How it works

- **Users keep their keys.** The API checks a request against the contract's rules and returns unsigned `transactions`.
  The caller's own wallet signs and sends them in order. The only key on the server is the reporter wallet's.
- **The chain is the source of truth.** Contract events are copied into Postgres every 4 seconds, 5 blocks behind the
  tip. Nothing counts as approved, reserved or paid until its event is indexed. Recent blocks are fetched again on every
  pass, so reorganisations and incomplete RPC answers correct themselves.
- **Writes are idempotent.** Every authenticated `POST` needs an `Idempotency-Key` header, such as a UUID. Sending the
  same request again within 24 hours returns the first response. Failed requests are not stored and can be retried.
- **Amounts** are strings in USDC base units: `"5000000"` is 5 USDC. **Times** are unix seconds.

## Sign-in and API keys

A person signs a message with their wallet and gets a 12-hour session. A session can create API keys for agents. Each
key belongs to that wallet and has scopes, an expiry of at most 365 days and, for payments, a spending cap.

| Scope | Allows |
|---|---|
| `account:read` | See the wallet's reservations, spending and pending payouts |
| `offers:write` | Register GPUs, create and cancel offers |
| `reservations:write` | Reserve and redeem, within `spendCap` |
| `settlements:write` | Settle after a timeout, withdraw pending payouts |
| `reporter:write` | Confirm delivery, report failure, verify completion. Only the contract owner can issue it |

The cap covers reservation fees and rentals over the key's whole life. An amount is held when the payment is prepared,
becomes spent when it happens on chain, and is released once the contract can no longer accept it. Refunds are not added
back.

**The cap limits what the API prepares, not the wallet itself.** An agent that holds the wallet's private key can call the
contract directly. Give each agent its own wallet with only the USDC it may spend. Revoking a key does not cancel a
transaction it already received.

## Endpoints

| Method and path | Access |
|---|---|
| `GET /health`, `GET /v1/config` | Public |
| `GET /v1/offers`, `GET /v1/offers/:id` | Public |
| `POST /v1/auth/challenge`, `POST /v1/auth/session` | Public |
| `DELETE /v1/auth/session` | Session |
| `GET`, `POST /v1/api-keys`, `DELETE /v1/api-keys/:id` | Session |
| `GET`, `POST /v1/operators/application` | Session |
| `GET /v1/admin/operators` | Owner session |
| `POST /v1/admin/operators/:address/approve`, `/revoke`, `/reject` | Owner session |
| `POST /v1/admin/deposit-bps`, `GET`, `POST /v1/admin/reporter` | Owner session |
| `GET`, `POST /v1/gpus` | `offers:write` |
| `POST /v1/offers`, `POST /v1/offers/:id/cancel` | `offers:write` |
| `POST /v1/offers/:id/reserve`, `/redeem` | `reservations:write` |
| `GET /v1/reservations`, `GET /v1/account` | `account:read` |
| `POST /v1/offers/:id/settle`, `POST /v1/withdrawals` | `settlements:write` |
| `POST /v1/offers/:id/reports/delivery`, `/failure`, `/completion` | `reporter:write` |
| `GET /v1/offers/:id/reports` | `reporter:write` |
| `GET /v1/gpus/:gpuId/bookings?operator=&from=&to=` | none. Live offers for one GPU, asked by the API of another network |

`GET /v1/offers` lists reservable offers only. It leaves out offers whose GPU is not registered and offers that
double-book a GPU. Add `?reservable=false` to see everything on chain.

Report endpoints answer `202` with a job. The server sends the transaction from the reporter wallet, and `GET .../reports`
shows whether it was confirmed.

## Test (PowerShell)

Needs Node.js 22.18 or newer and Foundry. The tests start a temporary Postgres and a local chain, deploy the real
contract, and remove everything afterwards. They use random keys and never touch Base Sepolia.

```powershell
$env:Path += ";$HOME\.foundry\bin"
cd "$HOME\dibshub"
forge build
cd api
npm ci
npm run typecheck
npm test
```

## Create the reporter wallet (PowerShell)

The contract currently uses the owner's wallet as the reporter. The API refuses to send reports until this is changed.

1. Create the wallet in an encrypted keystore. You choose a password, and it prints the address.

   ```powershell
   cast wallet new "$HOME\.foundry\keystores" dibshub-reporter
   ```

2. Put the address in a variable. It asks for the password.

   ```powershell
   $reporter = cast wallet address --account dibshub-reporter
   ```

3. Send the reporter a little Base Sepolia ETH for gas, from a faucet or another test wallet.

4. Make it the reporter. Use the keystore name of the owner's wallet, `0xCc98f98FF3614D130A8739413AD5666Dc020e143`.

   ```powershell
   cast send 0xf96bf61D588C819334bf577372FB977793552BBc "setReporter(address)" $reporter --rpc-url https://sepolia.base.org --account dibshub-deployer
   ```

5. Check it. This should print the new address.

   ```powershell
   cast call 0xf96bf61D588C819334bf577372FB977793552BBc "reporter()(address)" --rpc-url https://sepolia.base.org
   ```

## Deploy on Railway (PowerShell)

The `Dockerfile` runs database migrations and then starts the API. Run these in the `api` folder.

```powershell
cd "$HOME\dibshub\api"
npm install -g @railway/cli
railway login
railway init --name dibshub
railway add --database postgres
railway add --service api
railway link
```

In `railway link`, choose the `dibshub` project and the `api` service. Then set the variables. The single quotes matter:
they stop PowerShell from changing `${{...}}`.

```powershell
railway variable set 'DATABASE_URL=${{Postgres.DATABASE_URL}}' 'RPC_URL=https://sepolia.base.org' 'TRUST_PROXY=true' 'PORT=3000' --service api --skip-deploys
```

Copy the reporter key straight from the keystore to Railway, without showing it or saving it in a file:

```powershell
[regex]::Match((cast wallet decrypt-keystore dibshub-reporter), '0x[0-9a-fA-F]{64}').Value | railway variable set REPORTER_PRIVATE_KEY --stdin --service api --skip-deploys
```

Create the public address, then use it in place of `YOUR-DOMAIN`:

```powershell
railway domain --service api --port 3000
railway variable set 'PUBLIC_URL=https://YOUR-DOMAIN' --service api --skip-deploys
railway up --service api
```

Check it. `reporter` should be your reporter wallet, and `indexLagSeconds` should settle below about 30.

```powershell
$api = "https://YOUR-DOMAIN"
Invoke-RestMethod "$api/health"
Invoke-RestMethod "$api/v1/config"
railway logs --service api
```

To deploy from GitHub instead, connect the repository to the `api` service and set its Root Directory to `/api`. In the
service settings you can also set the healthcheck path to `/health`.

## Add Robinhood Chain Testnet

One API serves one network, so this is a second service with its own database. Deploy the contracts first, as the
[project README](../README.md#add-robinhood-chain-testnet) describes. In the `api` folder:

```powershell
railway add --database postgres
railway add --service api-robinhood
```

Railway gives the second database its own name, shown in the dashboard, such as `Postgres-AbCd`. Use it below. Never
point both services at one database: the API refuses to start on another contract's data. `START_BLOCK` is the block of
the deployment.

```powershell
railway variable set 'DATABASE_URL=${{Postgres-AbCd.DATABASE_URL}}' 'CHAIN_ID=46630' 'HUB_ADDRESS=0x...' 'USDC_ADDRESS=0x...' 'START_BLOCK=...' 'TRUST_PROXY=true' 'PORT=3000' 'PUBLIC_URL=https://dibshub.vercel.app' 'CORS_ORIGINS=https://dibshub.vercel.app' --service api-robinhood --skip-deploys
[regex]::Match((cast wallet decrypt-keystore dibshub-reporter), '0x[0-9a-fA-F]{64}').Value | railway variable set REPORTER_PRIVATE_KEY --stdin --service api-robinhood --skip-deploys
railway domain --service api-robinhood --port 3000
```

Tell each API about the other, so that a GPU is not booked twice. Publish both, the existing one first:

```powershell
railway variable set 'PEER_API_URLS=https://EXISTING-API-DOMAIN' --service api-robinhood --skip-deploys
railway up --service api
railway up --service api-robinhood
railway variable set 'PEER_API_URLS=https://NEW-API-DOMAIN' --service api
```

## Sign in and create an agent key (PowerShell)

```powershell
$account = "dibshub-deployer"
$address = cast wallet address --account $account
$challenge = Invoke-RestMethod "$api/v1/auth/challenge" -Method Post -ContentType "application/json" -Body (@{ address = $address } | ConvertTo-Json)
$signature = cast wallet sign $challenge.message --account $account
$session = Invoke-RestMethod "$api/v1/auth/session" -Method Post -ContentType "application/json" -Body (@{ challengeId = $challenge.challengeId; signature = $signature } | ConvertTo-Json)
```

This key can spend up to 50 USDC for 30 days:

```powershell
$headers = @{ Authorization = "Bearer $($session.token)"; "Idempotency-Key" = [guid]::NewGuid().ToString() }
$body = @{ name = "demo agent"; scopes = @("account:read", "reservations:write"); spendCap = "50000000"; expiresAt = (Get-Date).ToUniversalTime().AddDays(30).ToString("yyyy-MM-ddTHH:mm:ssZ") } | ConvertTo-Json
$key = Invoke-RestMethod "$api/v1/api-keys" -Method Post -ContentType "application/json" -Headers $headers -Body $body
```

`$key.key` holds the API key. It is only returned once, so store it in a password manager.
