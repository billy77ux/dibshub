# DibsHub: Step 3, GPU agent

Runs on the machine that holds the GPU. It watches the marketplace API for paid rentals of that GPU and handles each one
from start to end. Test network only.

1. **Health check.** While idle, it checks the machine and takes a rental only when nothing is wrong.
2. **Prepare.** 15 minutes before the start it boots a new VM and tests the GPU inside it.
3. **Open access.** At the start time it opens the SSH port for the buyer's key only, then reports the delivery.
4. **Meter.** Every 5 seconds it checks the machine and records usage.
5. **Revoke.** At the end time the port closes, open sessions are cut and the VM is switched off.
6. **Report and wipe.** It reports the result, deletes the VM and its disk key, and overwrites GPU memory. **If the wipe
   cannot be confirmed, the GPU takes no more rentals.**

If the machine, GPU, internet connection or agent is down for more than 2 minutes, the rental ends as failed from the last
healthy moment, and the contract refunds the rest pro rata. An outage of the API alone does not count: access still ends on
time and the result is reported later. Nothing inside the VM is trusted when judging failures, so a buyer cannot switch
the VM off to get a refund.

## Two things to know first

- **The agent's API key is powerful.** The deployed API only accepts reports from a `reporter:write` key, which the contract
  owner issues and which covers *every* offer. Run the agent only on a machine you control. Do not give this key to outside
  operators: they could confirm their own deliveries. Supporting them needs a change to the API, with keys limited to one GPU.
- **Buyers contact the agent directly.** The deployed API has no place to exchange SSH keys, so the agent has its own small
  endpoint, `POST /access`. The buyer signs the request with the wallet that paid.

## Try it without a GPU (PowerShell)

Needs Node.js 22.18 or newer. The demo runs entirely on this computer and takes about 30 seconds.

```powershell
cd "$HOME\dibshub\agent"
npm ci
npm run demo
npm run demo -- failure
```

## Tests (PowerShell)

```powershell
npm run typecheck
npm run test:unit
```

The full suite also runs the agent against the real Step 2 API, Postgres and the real contract on a local chain. It needs
Foundry, and `npm ci` in the `api` folder:

```powershell
$env:Path += ";$HOME\.foundry\bin"
forge build --root ..
npm ci --prefix ../api
npm test
```

## Live simulation on Base Sepolia (PowerShell)

This makes a real reservation on the test network and serves it with a simulated GPU. You need the contract owner's
keystore and a second keystore for the buyer, both with a little Base Sepolia ETH. The owner also plays the operator.

A simulation only serves GPUs whose registered model starts with `SIMULATED`, and a real agent refuses those.

**1. Paste these helpers.** `cast` asks for the keystore password whenever a wallet signs.

<!-- helpers -->
```powershell
$env:Path += ";$HOME\.foundry\bin"
$api = "https://api-production-087a674f.up.railway.app"
$rpc = "https://sepolia.base.org"

function Invoke-Dibs($Session, $Path, $Body = @{}) {
  $headers = @{ Authorization = "Bearer $($Session.token)"; "Idempotency-Key" = [guid]::NewGuid().ToString() }
  Invoke-RestMethod "$api$Path" -Method Post -ContentType "application/json" -Headers $headers -Body ($Body | ConvertTo-Json)
}
function Open-DibsSession($Account) {
  $address = cast wallet address --account $Account
  $challenge = Invoke-RestMethod "$api/v1/auth/challenge" -Method Post -ContentType "application/json" -Body (@{ address = $address } | ConvertTo-Json)
  $signature = cast wallet sign $challenge.message --account $Account
  Invoke-RestMethod "$api/v1/auth/session" -Method Post -ContentType "application/json" -Body (@{ challengeId = $challenge.challengeId; signature = $signature } | ConvertTo-Json)
}
function Send-DibsTransactions($Account, $Response) {
  foreach ($tx in $Response.transactions) {
    Write-Host $tx.description
    cast send $tx.to $tx.data --rpc-url $rpc --account $Account | Select-String "^status"
  }
}
```

**2. Sign in.** Use your own keystore names.

<!-- sign-in -->
```powershell
$ownerAccount = "dibshub-deployer"
$buyerAccount = "dibshub-buyer"
$owner = Open-DibsSession $ownerAccount
$buyer = Open-DibsSession $buyerAccount
```

If you have no buyer wallet yet, create it first with `cast wallet new "$HOME\.foundry\keystores" dibshub-buyer`.

**3. Approve the operator, mint test USDC and register the simulated GPU.** If the API answers `already_approved` or
`gpu_already_registered`, that part was done before; the second error also shows the `gpuId`.

<!-- register -->
```powershell
Send-DibsTransactions $ownerAccount (Invoke-Dibs $owner "/v1/admin/operators/$($owner.address)/approve")
$usdc = (Invoke-RestMethod "$api/v1/config").usdc
cast send $usdc "mint(address,uint256)" $owner.address 100000000 --rpc-url $rpc --account $ownerAccount | Select-String "^status"
cast send $usdc "mint(address,uint256)" $buyer.address 100000000 --rpc-url $rpc --account $ownerAccount | Select-String "^status"
$gpuId = (Invoke-Dibs $owner "/v1/gpus" @{ hardwareId = "SIM-1"; model = "SIMULATED RTX 4090"; memoryGb = 24; region = "test" }).gpuId
```

**4. Create an offer, reserve it and pay for it.** It starts in 10 minutes and lasts 10. The marketplace shows each step
after about 15 seconds, so the script waits in between. Finish this step before the start time.

<!-- rent -->
```powershell
$start = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() + 600
$offer = Invoke-Dibs $owner "/v1/offers" @{ gpuId = $gpuId; rentalPrice = "10000000"; reservationFee = "1000000"; startTime = $start; endTime = $start + 600 }
Send-DibsTransactions $ownerAccount $offer
Start-Sleep 20
$offerId = (Invoke-RestMethod "$api/v1/offers?operator=$($owner.address)").offers[-1].offerId
Send-DibsTransactions $buyerAccount (Invoke-Dibs $buyer "/v1/offers/$offerId/reserve")
Send-DibsTransactions $buyerAccount (Invoke-Dibs $buyer "/v1/offers/$offerId/redeem")
```

**5. Start the agent.** The key goes straight into this window's memory. It is not shown or saved, and it expires after a day.

<!-- start -->
```powershell
$env:DIBSHUB_API_KEY = (Invoke-Dibs $owner "/v1/api-keys" @{ name = "simulated GPU agent"; scopes = @("reporter:write"); expiresAt = (Get-Date).ToUniversalTime().AddDays(1).ToString("yyyy-MM-ddTHH:mm:ssZ") }).key
$env:OPERATOR_ADDRESS = $owner.address
$env:GPU_ID = $gpuId
"Offer $offerId"
npm run check
npm start
```

**6. Ask for access as the buyer**, in a second PowerShell window. Fill in the first two lines.

<!-- access -->
```powershell
$offerId = "1"
$buyerAccount = "dibshub-buyer"
$env:Path += ";$HOME\.foundry\bin"
$hub = Invoke-RestMethod "https://api-production-087a674f.up.railway.app/v1/config"
ssh-keygen -t ed25519 -f "$HOME\.ssh\dibshub_test"
$key = ((Get-Content "$HOME\.ssh\dibshub_test.pub") -split " ")[0..1] -join " "
$issued = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$message = "DibsHub SSH access | chain $($hub.chainId) | contract $($hub.hub) | offer $offerId | key $key | issued $issued"
$signature = cast wallet sign $message --account $buyerAccount
$request = @{ offerId = $offerId; sshPublicKey = $key; issuedAt = $issued; signature = $signature } | ConvertTo-Json
```

Send it now, and again after the start time until `status` is `open`. A signed request works for 10 minutes; after that,
run the block above again from the `$issued` line.

<!-- ask -->
```powershell
$access = Invoke-RestMethod "http://127.0.0.1:8787/access" -Method Post -ContentType "application/json" -Body $request
$access
```

Then connect. The first line saves the VM's identity, so SSH can detect an impostor. Try `nvidia-smi`, and stay connected
to see access end.

<!-- connect -->
```powershell
"[$($access.ssh.host)]:$($access.ssh.port) $($access.ssh.hostKey)" | Out-File "$HOME\.ssh\dibshub_known_hosts" -Encoding ascii
ssh -p $access.ssh.port -i "$HOME\.ssh\dibshub_test" -o "UserKnownHostsFile=$HOME\.ssh\dibshub_known_hosts" "$($access.ssh.user)@$($access.ssh.host)"
```

The agent's log ends with `Settled on chain as Completed`, and the usage receipt is in `data\receipts`. Press Ctrl+C to
stop the agent, then remove the key from the window:

```powershell
Remove-Item Env:DIBSHUB_API_KEY
```

## What a real GPU test machine must have

| | Required |
|---|---|
| Machine | A dedicated physical PC or server that you own or fully rent, with no important data and nothing else running. Not Windows, WSL or an ordinary cloud VM |
| Processor | Intel with VT-x **and VT-d**, or AMD with AMD-V **and AMD-Vi (IOMMU)**, both switched on in the BIOS. 8 or more free threads |
| GPU for rent | One NVIDIA GPU, RTX 20 series or newer, 8 GB or more. An RTX 3090, 4090 or A-series is a good first choice. **Avoid the RTX 5090 and RTX PRO 6000 for now:** there are reports of them hanging after VM use until the power is cycled |
| Display | A second one, such as integrated graphics, selected as primary in the BIOS. The rented GPU cannot drive the machine's screen |
| Isolation | The GPU alone in its IOMMU group. This depends on the motherboard; workstation and server boards are the safest choice |
| Memory | 48 GB for the default 32 GB VM. Always at least 4 GB more than the VM |
| Disk | 300 GB free on an SSD for the default 200 GB VM. Swap off |
| System | Ubuntu Server 24.04, Node.js 24 or newer installed as `/usr/bin/node` (Ubuntu's own package is too old; use NodeSource), root access, clock synchronized |
| Network | Wired, 100 Mbit/s or more, one TCP port reachable from the internet for SSH. A router needs a port forward for it |

This version handles one GPU per machine.

To check a machine's isolation before you commit to it, run this on it and look at the GPU's group. Only the GPU's own
functions and PCI bridges may be in it. No output means that the IOMMU is off.

```bash
for d in /sys/kernel/iommu_groups/*/devices/*; do echo "$(basename "$(dirname "$(dirname "$d")")") $(lspci -nns "${d##*/}")"; done | sort -n
```

### How a real rental is isolated

- **VM:** a new KVM virtual machine per rental, which gets the whole GPU through VFIO. No containers or shared folders.
- **Network:** the VM reaches the public internet only. The machine itself, the local network, IPv6 and outgoing mail are
  blocked. Buyers get in only through the agent's port.
- **Disk:** encrypted with a new key that exists only in memory. The key is destroyed at the end.
- **GPU memory:** overwritten and read back in samples before each rental and after it. At least 90% must be covered; the
  NVIDIA driver keeps the rest for itself, so this is not a complete guarantee.
- **Backup timer:** a system timer switches the VM off 30 seconds after the end, even if the agent is not running.

It does not protect against a buyer who alters the GPU's firmware, or against an operator who looks into the VM from the
host. Do not rent it to strangers or put valuable data on it before a professional review.

### Set it up from Windows (PowerShell)

Replace the address. The setup script reserves the GPU, creates the VM network and builds the VM image.

```powershell
$gpuHost = "you@192.0.2.10"
cd "$HOME\dibshub"
git archive --format=tar --output "$HOME\dibshub-agent.tar" HEAD agent
scp "$HOME\dibshub-agent.tar" "${gpuHost}:"
ssh -t $gpuHost "sudo mkdir -p /opt/dibshub && sudo tar -xf dibshub-agent.tar -C /opt/dibshub && lspci -Dnn | grep -i nvidia"
```

Use the GPU's address from that output, the one that ends in `.0`:

```powershell
ssh -t $gpuHost "cd /opt/dibshub/agent && sudo npm ci --omit=dev && sudo bash host/setup.sh 0000:01:00.0"
```

Turn swap off for good and restart:

```powershell
ssh -t $gpuHost "sudo swapoff -a && sudo sed -i '/\sswap\s/ s/^#*/#/' /etc/fstab && sudo reboot"
```

Register the GPU with its real model name, as in step 3 above, but not starting with `SIMULATED`. Then open the settings
file on the machine:

```powershell
ssh -t $gpuHost "sudo nano /etc/dibshub/agent.env"
```

```
MODE=gpu
OPERATOR_ADDRESS=0x...
GPU_ID=0x...
PCI_ADDRESS=0000:01:00.0
DATA_DIR=/var/lib/dibshub
BIND_HOST=0.0.0.0
PUBLIC_HOST=your.public.address
SSH_PORT=2222
```

Create a `reporter:write` key as in step 5 and copy it to the clipboard with `$env:DIBSHUB_API_KEY | Set-Clipboard`. This
command asks for it without showing it, and stores it encrypted for this machine only:

```powershell
ssh -t $gpuHost "sudo mkdir -p /etc/credstore.encrypted && sudo systemd-ask-password -n 'API key:' | sudo systemd-creds encrypt --name=dibshub-api-key - /etc/credstore.encrypted/dibshub-api-key"
```

Start the agent and follow its log. It should say `Health check passed`; otherwise it names what is missing.

```powershell
Set-Clipboard " "
ssh -t $gpuHost "sudo cp /opt/dibshub/agent/host/dibshub-agent.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now dibshub-agent && sudo journalctl -fu dibshub-agent"
```

**Access requests over the internet need HTTPS.** Port 8787 is plain HTTP and only listens on the machine itself. To let
remote buyers use it, run an HTTPS proxy such as Caddy there that forwards to `127.0.0.1:8787`. Without HTTPS, someone in
between could answer with the address of their own machine. Buyers connect to port 2222 directly.
