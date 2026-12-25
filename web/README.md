# DibsHub: Step 4, web app

A Next.js app for buyers, operators and the admin, on Base Sepolia (chain ID 84532) and, once set up,
Robinhood Chain Testnet (chain ID 46630), with test USDC. Do not use it with real money. It uses the Step 2 [marketplace API](../api/README.md) and does not start the Step 3
[GPU agent](../agent/README.md): an operator still runs that on the GPU machine.

| Page | Who | What |
|---|---|---|
| `/` | Everyone | Open offers, with search. No wallet needed |
| `/offers/1` | Everyone | Terms, status, history, and the next action for the connected wallet |
| `/offers/robinhood-1` | Everyone | The same for an offer on Robinhood Chain Testnet |
| `/reservations` | Buyers | Reservations, payouts waiting for withdrawal, free test USDC |
| `/operator` | Operators | Apply, register GPUs, create offers, follow them |
| `/admin` | Contract owner | Approve, reject and revoke operators, reporter status, deposit, all offers |

## How it stays safe

- **No secrets.** The app holds no private key, API key or password, and every setting in `.env.example` is public.
- **The wallet sends everything.** The API only prepares transactions. Before the wallet opens, the app checks that each
  one is the exact action clicked, on the pinned contract, with an approval for the exact amount on screen. It refuses
  anything else, so a faulty API cannot swap in another transaction.
- **Sign-in** is a free message. The session lasts 12 hours, lives in the browser tab and ends when you disconnect.
- **Pages** allow only the app's own scripts, and connections only to the API and the network's RPC server.
- Hiding a button is not the protection. The API and the contract check every permission again.

## Run it on your PC

Needs Node.js 22.18 or newer. From the project folder:

```powershell
cd web
npm install
npm run dev
```

Open `http://localhost:3001`. The live API must allow that address first. This replaces the current list, so keep your
Vercel address in it once you have one (separate them with a comma). In a second window, from the project folder:

```powershell
cd api
railway variable set 'CORS_ORIGINS=http://localhost:3001' --service api
```

On your PC, the wallet may warn that the sign-in message names another site. That is expected, because the message names
the API's `PUBLIC_URL`. On Vercel the app refuses to sign in until the two match.

## Put it on Vercel

1. Install the command line tool and sign in. A browser window opens for the sign-in.

```powershell
npm install -g vercel
vercel login
```

2. From the `web` folder, create the project. Accept the suggested settings and name it, for example, `dibshub`.

```powershell
cd web
vercel link
```

3. Publish. It prints the address. The defaults point at the live test API, so no variables are needed.

```powershell
vercel deploy --prod
```

4. Tell the API about the address, using the short one from the Vercel dashboard without a `/` at the end. It runs in the
   `api` folder, which is linked to Railway. Railway restarts the API with the new values.

```powershell
cd ..\api
railway variable set 'PUBLIC_URL=https://YOUR-APP.vercel.app' 'CORS_ORIGINS=https://YOUR-APP.vercel.app' --service api
```

5. Open the address. If a red bar mentions `CORS_ORIGINS`, step 4 has a typo or Railway is still restarting.

Vercel's preview addresses change with every deployment, so sign-in works only on the production address. To deploy from
GitHub instead, import the repository in Vercel and set **Root Directory** to `web`.

To use another API, contract or token, set the names from `.env.example` in Vercel and deploy again, for example:

```powershell
vercel env add API_URL production
```

## Add Robinhood Chain Testnet

After its [contracts](../README.md#add-robinhood-chain-testnet) and [API](../api/README.md#add-robinhood-chain-testnet)
are running, set these three in Vercel and publish again. The network menu then appears. Remove them to hide it.

```powershell
vercel env add ROBINHOOD_API_URL production
vercel env add ROBINHOOD_HUB_ADDRESS production
vercel env add ROBINHOOD_USDC_ADDRESS production
vercel deploy --prod
```

## Wallets

The app finds browser wallets such as MetaMask, Coinbase Wallet and Rabby. On a phone, open the site inside the wallet
app's own browser. WalletConnect is not included. Each wallet needs a little test ETH on the chosen network for fees.

The admin page needs the contract owner's account in your browser wallet. That account is in a Foundry keystore file, in
`$HOME\.foundry\keystores`. If your wallet can import a JSON keystore file (MetaMask: **Add account**, then import with
file type **JSON File**), choose `dibshub-deployer` and type its password in the wallet. The key then never appears on
screen. Do this only with wallets that hold test funds.

## Tests

```powershell
npm run typecheck
npm test
```

The browser test drives the production build in Microsoft Edge, against the real Step 2 API, a real Postgres and the real
contract on a local chain. Its wallet is a stand-in with throwaway keys. It needs `npm install` in `api` and `agent`, and
Foundry. It takes about five minutes, longer on a small computer, and saves pictures in `test\screenshots`:

```powershell
npm run build
npm run test:browser
```

## Known limits

- The buyer's SSH login still goes through PowerShell. The app signs the request and writes the commands, but the agent
  answers only its own address, which the operator must share.
- The GPU agent does not accept smart-contract wallets, so the access request needs a normal wallet account.
- The reporter API key for an agent is still created as described in the agent's README.
- Lists show up to 1,000 offers.
