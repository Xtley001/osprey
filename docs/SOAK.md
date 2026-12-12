# Testnet soak

The soak is step 3 of the live-trading gate (PLAN A.4): run the real runner against Hyperliquid **testnet** for at least 72 hours. The run must make at least 20 entries, exits and rotations, and its balances must be reconciled against the testnet account with zero unexplained balance. Live mode will ask for the report file it produces.

The runner uses the same strategy, executor and order path as live mode. Only the API endpoints and the money are different.

## 1. Fund a testnet account

1. Use a wallet you control and keep only for testnet.
2. Open `https://app.hyperliquid-testnet.xyz` and claim mock USDC from the faucet (Portfolio → Faucet, or `/drip`). Hyperliquid's docs say the faucet only works for an address that has already deposited on mainnet. If the claim is refused, deposit a small amount on mainnet from the same address first.
3. Split the USDC between the two balances with the app's **Perps ↔ Spot transfer**. The runner shorts perps against perp margin and buys the spot hedge with spot USDC. About half in each works, for example 500 and 500.
4. Create an **API wallet** (an agent) under More → API, and authorize it for this account. Agents can trade but cannot withdraw. Store its private key in your OS keychain; **never** use the account's own key.

Don't trade this account by hand during the soak. The runner treats any position, hedge or balance change it cannot explain as a reconciliation mismatch.

## 2. Environment

The CLI reads the agent key from the environment once, then removes it from its own process environment. The key is never logged or written to disk. Load it from the keychain in the shell that starts the process:

```bash
export OSPREY_MODE=testnet
export OSPREY_STATE=$PWD/.osprey/soak-$(date +%Y%m%d).sqlite   # a fresh file per soak
export OSPREY_ACCOUNT_ADDRESS=0xYourTestnetAccount
# macOS:  security add-generic-password -s osprey-testnet-agent -a osprey -w   (once, prompts for the key)
export OSPREY_AGENT_PRIVATE_KEY="$(security find-generic-password -s osprey-testnet-agent -w)"
# Linux:  export OSPREY_AGENT_PRIVATE_KEY="$(secret-tool lookup service osprey-testnet-agent)"
export OSPREY_CAP_POSITION_USD=100       # hard caps: required, no defaults
export OSPREY_CAP_TOTAL_USD=400
export OSPREY_CAP_ORDERS_PER_MINUTE=20
export OSPREY_WEBHOOK_URL=https://...    # optional: your own alert receiver
```

`npm run osprey -- …` runs the CLI from a checkout. In testnet mode it points every Hyperliquid URL at testnet.

### Windows 11 setup and verification

In Windows PowerShell, run the following once. Enter the **public testnet account address** when asked and the approved **testnet agent private key** at the hidden password prompt. The equivalent GUI is Credential Manager → Windows Credentials → Add a generic credential. Use the same Windows login for provisioning and running the gate.

```powershell
$account = Read-Host 'Public testnet trading account address'
cmdkey.exe /generic:osprey-testnet-agent "/user:$account" /pass
```

From the checkout, allocate a fresh state path outside OneDrive. Keep this same path for the probe, verification, close, all tasks and report. The verification records live in that database.

```powershell
$repo = (Get-Location).Path
$launch = Join-Path $repo 'docs\Start-Osprey.ps1'
$state = Join-Path $env:LOCALAPPDATA ("Osprey\soak-" + [guid]::NewGuid() + ".sqlite")
& $launch -Mode testnet -State $state -Command verify-testnet -Probe '--probe'
# Confirm the probe filled both legs. After the next UTC hour and funding payment:
& $launch -Mode testnet -State $state -Command verify-testnet
# After verification passes:
& $launch -Mode testnet -State $state -Command verify-testnet -Probe '--close-probe'
```

Inspect each result before running the next command. If a signed probe times out, check fills and balances before retrying. The launcher reads the generic credential into memory and starts Node directly with the key in its initial environment. It discards the launch environment's copy immediately. Task definitions and the parent shell environment contain only nonsecret settings.

## 3. Verify the venue facts (once per account, required)

The strategy's P&L depends on two facts that only the venue can confirm: the sign of `cumFunding`, and the perp-to-spot hedge table (BTC→UBTC, ETH→UETH, SOL→USOL). The runner refuses to start until both are verified for this account.

```bash
npm run osprey -- verify-testnet --probe ETH    # opens a ~$15 hedged ETH position (a real testnet order)
# wait until the next full hour has passed: funding is paid hourly
npm run osprey -- verify-testnet                # checks network, agent, hedge aliases, cumFunding sign; records them
npm run osprey -- verify-testnet --close-probe ETH
```

Each check prints a JSON line. If `cumFundingSign` fails with `observed: "received"`, Osprey's sign constant is wrong. Its `hint` names the change: `HL_CUM_FUNDING_POSITIVE_MEANS` in `packages/engine/src/api/funding.ts`. Stop and fix it; don't trade until it passes. Close the probe before starting the soak, or the runner will report it as a position it did not open.

## 4. Start the 72h soak

Run three processes with the same environment and `OSPREY_STATE`, each under a supervisor that restarts it (systemd, Docker `--restart unless-stopped`, or `tmux` as a minimum):

```bash
npm run osprey -- run             # the runner and dashboard (http://127.0.0.1:8787/app)
npm run osprey -- watch           # an independent watchdog; add OSPREY_DEADMAN_FLATTEN=true to close at timeout
npm run osprey -- testnet-guard   # keeps Hyperliquid's dead-man switch (scheduleCancel) armed for this account
```

On Windows, register the three tasks after verification and a confirmed flat account. Run in the same PowerShell session as above. The tasks share the fixed state path and resume at sign-in. `-Restart` relaunches a process one minute after any exit and appends the exit code to `<state>.<command>.launcher.log`; Task Scheduler's own restart setting does not fire on a non-zero exit, and the guards exit until the runner has created the state file. Keep the machine awake and the owner signed in for the measurement window. Locking the session is fine.

```powershell
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
foreach ($role in 'run','watch','testnet-guard') {
    $argsForTask = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -Mode testnet -State "{1}" -Command {2} -Restart' -f $launch,$state,$role
    $action = New-ScheduledTaskAction -Execute "$PSHOME\powershell.exe" -Argument $argsForTask -WorkingDirectory $repo
    Register-ScheduledTask -TaskName "Osprey-testnet-$role" -Principal $principal -Action $action -Trigger $trigger -Settings $settings -ErrorAction Stop
}
Start-ScheduledTask -TaskName Osprey-testnet-run
# Once status shows the intended venueAccount and a fresh heartbeat:
Invoke-RestMethod http://127.0.0.1:8787/v1/engine/status
Start-ScheduledTask -TaskName Osprey-testnet-watch
Start-ScheduledTask -TaskName Osprey-testnet-testnet-guard
```

Record UTC time, heartbeat, trade counts, block status and reconciliation counters from status in `docs/soak-log.md` every few hours. Record outages and recoveries. On a mismatch, preserve the database and collect the last difference and unknown records. Leave the mismatch unacknowledged. Fix and test its cause before allocating another fresh state. Disable and stop the old tasks, then confirm no Osprey process survived (stopping a task ends PowerShell, not always its node child) and check account exposure before restarting:

```powershell
'run','watch','testnet-guard' | ForEach-Object { Disable-ScheduledTask "Osprey-testnet-$_"; Stop-ScheduledTask "Osprey-testnet-$_" }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like '*osprey.mjs*' | Select-Object ProcessId, CommandLine
```

The runner starts armed and enabled. Leave it alone for at least 72 hours. Each cycle (every 30 seconds) it does the following:

1. Re-reads the account from Hyperliquid.
2. Checks every balance change against the account's fills, funding payments and transfers.
3. Repairs hedges.
4. Then trades.

If something is unexplained, the runner sends `RECONCILE_MISMATCH` and stops opening positions. Exits and hedge repair continue. Inspect `blocked`, `stats.lastDifference` and `stats.unknownRecords` with `GET /v1/engine/status`. **Any mismatch fails the soak.** Leave it unacknowledged, fix the cause and repeat verification and the soak with a fresh `OSPREY_STATE`.

A missed heartbeat (no cycle for 90 seconds) disarms the runner. Re-arm and enable it from the dashboard once data is flowing again. The report counts missed heartbeats.

## 5. Read the report

```bash
npm run osprey -- soak-report                          # prints the criteria; exit code 1 unless all pass
npm run osprey -- soak-report --out soak-report.json   # also writes the file live mode asks for
```

This needs no keys and makes no network requests; it reads `OSPREY_STATE`. Example:

```
PASS  testnet              testnet @ https://api.hyperliquid-testnet.xyz   (required testnet mode on the testnet API)
PASS  venue facts verified cumFunding sign and hedge aliases verified   (required osprey verify-testnet passed)
PASS  duration             73.2h   (required ≥ 72h)
PASS  trades               26 (13 entries, 12 exits, 1 rotations)   (required ≥ 20)
PASS  reconciled           8712 reads, last clean 2026-12-15T09:31:02.000Z   (required clean within 1h of the last cycle)
PASS  no mismatches        0 mismatches, 0 unattributed records   (required 0)
PASS  unexplained balance  $0.000000   (required $0)

RESULT: PASS
```

## What counts as a pass

Every line must say PASS:

| Criterion | Meaning |
|---|---|
| testnet | The state file was run in testnet mode against the testnet API. |
| venue facts verified | `verify-testnet` passed for this account, within 30 days, against the sign constant in this build. |
| duration | At least 72 hours between the first and the last cycle. |
| trades | At least 20 entries + exits + rotations (A.4). With few opportunities, lower `entryThreshold` in the dashboard, or extend the soak. |
| reconciled | Balances were checked against the venue and the last clean check is within an hour of the last cycle. |
| no mismatches | No `RECONCILE_MISMATCH` during the whole soak, including acknowledged ones, and no venue record the runner could not attribute. |
| unexplained balance | The largest unexplained difference was exactly $0, and entries are not blocked. |

The tolerance for "explained" is 2×10⁻⁶ of a unit plus 10⁻⁹ relative: rounding only. A difference must persist across two reads before it counts; one read can see a balance before its record arrives. A record type the runner does not know counts immediately.

## After a pass: the mainnet canary (A.4.4)

The canary uses a **separate mainnet account** holding at most $200, a new agent key for it, and a fresh state file. Run it for 7 days:

```bash
npm run osprey -- soak-report --out soak-report.json     # in the soak environment
export OSPREY_MODE=live
export OSPREY_STATE=$PWD/.osprey/canary.sqlite
export OSPREY_ACCOUNT_ADDRESS=0xYourMainnetCanaryAccount
export OSPREY_AGENT_PRIVATE_KEY="$(security find-generic-password -s osprey-live-agent -w)"
export OSPREY_LIVE_CAP_USD=200
export OSPREY_CAP_POSITION_USD=100 OSPREY_CAP_TOTAL_USD=200 OSPREY_CAP_ORDERS_PER_MINUTE=20
export OSPREY_SOAK_REPORT=$PWD/soak-report.json
npm run osprey -- run      # in a terminal (tmux): asks you to type  LIVE <account> 200
npm run osprey -- watch    # separately; OSPREY_DEADMAN_FLATTEN=true to close at timeout
npm run osprey -- guard    # keeps the mainnet dead-man switch armed for this account
```

The live runner starts **disarmed**. In the dashboard (or `POST /v1/engine/arm`, then `POST /v1/engine/enable`), arm it first, then enable entries as a separate step. Don't raise `OSPREY_LIVE_CAP_USD` above $200 (`OSPREY_LIVE_CAP_OVERRIDE=1`) until the canary is clean and the external review in [SECURITY-REVIEW.md](./SECURITY-REVIEW.md) is done.

A pass is necessary but not sufficient for live trading. A.4 also requires a 7-day mainnet canary with a capped account, and H.4 an external review of the executor and key handling.

### Windows canary commands for the owner

After 72 hours, generate the report from the measured state in the original PowerShell session:

```powershell
$env:OSPREY_STATE = $state
node packages/server/bin/osprey.mjs soak-report --out soak-report.json
if ($LASTEXITCODE -ne 0) { throw 'Soak gate failed' }
```

After every criterion passes, retire the soak tasks and verify that their processes have exited and the dashboard port is free. For the seven-day canary, fund a separate mainnet account with at most $200 and approve a new agent. Provision this separate credential at the password prompt. Run these commands yourself from the checkout in an interactive Windows PowerShell console.

```powershell
$account = Read-Host 'Public mainnet canary account address'
cmdkey.exe /generic:osprey-live-agent "/user:$account" /pass
$state = Join-Path $env:LOCALAPPDATA ("Osprey\canary-" + [guid]::NewGuid() + ".sqlite")
$report = (Resolve-Path .\soak-report.json).Path
$launch = (Resolve-Path .\docs\Start-Osprey.ps1).Path
$state  # Copy this exact public path for the other two terminals and any restart.
& $launch -Mode live -State $state -Report $report -Command run
```

Type the displayed `LIVE <account> 200` confirmation yourself. In each of two additional PowerShell terminals in the checkout, set `$state = Read-Host 'Paste the canary state path'` using the same path, then run one command per terminal:

```powershell
& .\docs\Start-Osprey.ps1 -Mode live -State $state -Report .\soak-report.json -Command watch
& .\docs\Start-Osprey.ps1 -Mode live -State $state -Report .\soak-report.json -Command guard
```

Check the dashboard account and supervisor health before arming and enabling. Keep the account and caps in place throughout the seven days and record reconciliation and exposure before ending the run.
