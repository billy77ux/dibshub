# DibsHub: Step 1, smart contracts

Test-network escrow for idle-GPU reservations on Base Sepolia (chain ID 84532), paid in test USDC. Do not use it with
real money. The Step 2 marketplace API is in [api](api/README.md) and the Step 3 GPU
agent in [agent](agent/README.md). The Step 4 web app is in [web](web/README.md) and the Step 5 demo
agent in [demo-agent](demo-agent/README.md). See [AUDIT.md](AUDIT.md) for the review of the original draft and the remaining risks.

```
.
├── .env.example
├── .gitignore
├── .gitmodules
├── AUDIT.md
├── README.md
├── foundry.toml
├── lib/                        (Git submodules)
├── script/
│   └── DeployDibsHub.s.sol
├── src/
│   ├── GpuOptions.sol
│   └── MockUSDC.sol
└── test/
    └── GpuOptions.t.sol
```

## Install, build and test

The libraries are Git submodules pinned to forge-std v1.18.0 and OpenZeppelin Contracts v5.7.0. After cloning this repo:

```powershell
git submodule update --init --depth 1
forge build
forge test -vvv --gas-report
```

To add the libraries to a fresh project instead (run `git init` first). Downloading the full OpenZeppelin history can
take a few minutes:

```powershell
forge install foundry-rs/forge-std@v1.18.0
forge install OpenZeppelin/openzeppelin-contracts@v5.7.0
```

## Deploy and verify on Base Sepolia

1. Copy `.env.example` to `.env`. Forge reads `.env` automatically.
2. Set `ETHERSCAN_API_KEY`. Set `USDC_ADDRESS` to `0x036CbD53842c5426634e7929541eC2318f3dCF7e` for test USDC, or leave it
   empty to deploy `MockUSDC`.
3. Set `REPORTER_ADDRESS` to the wallet that will confirm deliveries. It defaults to the deployer.
4. Save your deployer key in an encrypted keystore (you are prompted for the key), then deploy. The wallet needs Base
   Sepolia ETH for gas.

```powershell
cast wallet import dibshub-deployer --interactive
forge script script/DeployDibsHub.s.sol --rpc-url base_sepolia --account dibshub-deployer --broadcast --verify
```

To sign with `DEPLOYER_PRIVATE_KEY` from `.env` instead, leave out `--account dibshub-deployer`. Leave out `--broadcast
--verify` to simulate without sending anything.

After deploying, the owner approves each operator with `setOperatorApproval(operator, true)`.
