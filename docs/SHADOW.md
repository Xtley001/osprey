# Shadow mode: Osprey's math beside fundingkit

Shadow mode computes every engine decision twice. Osprey's own math produces the result the runner uses. [fundingkit](https://github.com/Xtley001/fundingkit) computes the same decision beside it, and each pair is written to disk. A daily report classifies every difference. After 7 consecutive clean days, Osprey's math is replaced by fundingkit (PLAN.md, L8 switch-over checklist).

The shadow run is **read-only**: Osprey's paper runner on live Hyperliquid market data. Fills are simulated, so it loads no keys, and its fetch guard refuses Hyperliquid's order endpoint (`POST /exchange`). `osprey shadow` checks both at startup and refuses to start if either check fails:

- It refuses unless `OSPREY_MODE` is `paper` or unset.
- It refuses if any variable named like `*PRIVATE_KEY*`, `*MNEMONIC*`, `*SECRET*` or `*SEED_PHRASE*` is set.
- It installs the order-endpoint guard and proves it with a test request.
- It refuses if fundingkit (the vendored WASM build in `packages/engine/vendor/fundingkit-wasm/`) does not load.

## What is compared

| Decision | Osprey (used) | fundingkit (shadow) |
|---|---|---|
| `funding.normalize` | `rate8hEquiv = r × 8`, `annualYield = r × 8760` | `toInterval(r, "8h")`, `annualize(r, "simple")` |
| `fees.roundTrip` | `2 × (perpTaker + spotTaker)` | `roundTripCost([perp, spot] in bps, 0)` |
| `carry.projection` | `projectCarry`, `computeBreakEvenHours` | `roundTripCost`, `netCarry`, `annualize`, `breakevenHours` |
| `signal.entry` | `computeSignal` | same thresholds, `stats.persistence` |
| `signal.exit` | exit rules, `positionPnl` | same rules, `pnl.attribute` |
| `rotation` | `shouldRotate` | `breakevenHours`, `netCarry` over 24h |
| `sizing.outage` | `outageCapacityFor` | `HyperliquidMargin.requiredPerpEquity` |
| `margin.guard` | venue maintenance, entry buffer, `marginReductionFraction` | `HyperliquidMargin.maintenance`, same rule |
| `regime` | `detectRegime` | `stats.regime` |
| `circuitBreaker` | drawdown from peak | `stats.drawdown` |
| `stats.ema` | `emaFromHistory` (only when settled history is available) | `stats.ema` |

Old values come from calling the Osprey functions the live path calls, with the same inputs. Each reconstructed decision is also checked against the action the cycle actually took (`liveAgrees`). If it disagrees, that is a shadow bug, and the record is UNEXPLAINED.

Tolerances are listed per field class in `packages/engine/src/shadow/compare.ts`, each with its bound and the reason for it. Booleans, labels and counts must match exactly.

## Start, stop, check (Windows)

The tasks run from a separate checkout of `main`, so branch work in the main checkout cannot change the code mid-run. The scheduled-task pattern is the M5 one from [SOAK.md](SOAK.md): relaunch after any exit (`-Restart`), with `-ExecutionPolicy Bypass`.

```powershell
# Once: a separate worktree on main, outside OneDrive, with its own install.
git -C C:\Users\HP\OneDrive\Desktop\osprey worktree add C:\Users\HP\osprey-shadow-run origin/main
cd C:\Users\HP\osprey-shadow-run; npm ci

$repo   = 'C:\Users\HP\osprey-shadow-run'
$launch = "$repo\docs\Start-Osprey.ps1"
$state  = "$env:LOCALAPPDATA\Osprey\shadow-run\state.sqlite"
New-Item -ItemType Directory -Force (Split-Path $state) | Out-Null
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

# The shadow runner: starts at sign-in, relaunches after any exit.
$run = New-ScheduledTaskAction -Execute "$PSHOME\powershell.exe" -WorkingDirectory $repo -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -Mode shadow -State "{1}" -Command shadow -Restart' -f $launch, $state)
Register-ScheduledTask -TaskName Osprey-shadow-run -Principal $principal -Action $run -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) -Settings $settings

# The daily report: yesterday's UTC day, at 02:00 local (after UTC midnight in any zone from UTC-2 eastward; see below).
$report = New-ScheduledTaskAction -Execute "$PSHOME\powershell.exe" -WorkingDirectory $repo -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -Mode shadow -State "{1}" -Command shadow-report' -f $launch, $state)
Register-ScheduledTask -TaskName Osprey-shadow-report -Principal $principal -Action $report -Trigger (New-ScheduledTaskTrigger -Daily -At 02:00) -Settings $settings

Start-ScheduledTask Osprey-shadow-run
```

`shadow-report` with no date reports **yesterday in UTC**, the last complete day. At 02:00 local, yesterday-UTC is complete for UTC−2 and every zone east of it. West of UTC−2, set the trigger to a local time after 00:00 UTC.

**Stop.** Stopping a task ends PowerShell, but not always its node child. Stop the task, then confirm no shadow process is left:

```powershell
'run','report' | ForEach-Object { Disable-ScheduledTask "Osprey-shadow-$_"; Stop-ScheduledTask "Osprey-shadow-$_" }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like '*osprey.mjs shadow*' | ForEach-Object { Stop-Process -Id $_.ProcessId }
```

To restart, run `Enable-ScheduledTask` and then `Start-ScheduledTask`. The runner keeps its paper state and its strategy memory across restarts.

**Check.**

```powershell
Get-ScheduledTask Osprey-shadow-* | Get-ScheduledTaskInfo | Select-Object TaskName, LastRunTime, LastTaskResult, NextRunTime
$dir = "$env:LOCALAPPDATA\Osprey\shadow-run\shadow"
Get-ChildItem $dir -Filter *.jsonl | Select-Object Name, Length, LastWriteTime   # today's file grows every 30 s
Get-Content "$env:LOCALAPPDATA\Osprey\shadow-run\state.sqlite.shadow.launcher.log" -Tail 5   # restarts, if any
Start-ScheduledTask Osprey-shadow-report; Get-Content "$dir\reports\$((Get-Date).ToUniversalTime().AddDays(-1).ToString('yyyy-MM-dd')).md"
```

On Linux or macOS, run the same two commands under any supervisor. `OSPREY_MODE` must be paper or unset, and no key variable may be set.

```bash
OSPREY_STATE=~/.osprey/shadow-run/state.sqlite npm run osprey -- shadow          # long-running
OSPREY_STATE=~/.osprey/shadow-run/state.sqlite npm run osprey -- shadow-report   # daily, after 00:00 UTC
```

## Files

| Path (Windows default) | What |
|---|---|
| `%LOCALAPPDATA%\Osprey\shadow-run\state.sqlite` | Paper runner state: positions, strategy memory, events |
| `…\shadow-run\shadow\YYYY-MM-DD.jsonl` | Shadow records for one UTC day. Append-only, one JSON object per line |
| `…\shadow-run\shadow\reports\YYYY-MM-DD.md` / `.json` | The daily report |
| `…\shadow-run\state.sqlite.shadow.launcher.log` | Exit codes and restarts |

Set `OSPREY_SHADOW_DIR` to put records elsewhere. Each line is one of two kinds:

- A **record**: `{decision, subject, inputs, old, new, diff, match, error?}`. Mismatches are always written. Matches are written in full for held symbols, entry candidates, symbols the cycle acted on, and account-wide decisions.
- A **`cycle.summary`**: every comparison of the cycle, counted per decision. Most matches for the ~580 untraded symbols appear only here.

Files are capped at 64 MiB per day. Past that, only summaries and mismatches are written, and past 96 MiB nothing more is written. Records never contain keys, signatures or addresses: a record with anything that looks like one is refused, not redacted.

Report any range by hand with `npm run osprey -- shadow-report --from 2026-12-14 --to 2026-12-20`. Use `--date` for one day, `--dir` for another records directory, and `--out` for another output file.

## Reading the daily report

1. **Result.** CLEAN or NOT CLEAN, with the reasons.
2. **Per decision.** Comparisons and matches, then the mismatches in each category:
   - `rounding/float`: the same formula with different f64 rounding, a relative difference of at most 1e-9. Explained.
   - `unit/interval`: off by a unit factor (8, 24, 8760, 365, 100, 1e4, 3.6e6). Treated as a bug until a verdict is registered.
   - `formula difference`: a registered explanation with a written verdict (below). Explained.
   - `data source/timing`: the two sides saw different data, by design, with a registered verdict. Explained.
   - `UNEXPLAINED`: everything else.
3. **Formula and data differences, with verdicts.** Each one names who is right (see the next table).
4. **Worst case and an example per decision**, with the record's inputs.
5. **UNEXPLAINED and unit/interval.** The first 20, with their inputs.

Registered verdicts (`packages/engine/src/shadow/explain.ts`, each tested against real fundingkit output):

| id | Category | Verdict |
|---|---|---|
| `paper-initial-margin-buffer` | formula | Historical P1-12 records only. Paper now uses maintenance margin like testnet and live. New records declare `bufferBasis`, so a regression fails the shadow check. |
| `breakeven-nothing-to-pay-back` | formula | **Convention.** With cost ≤ 0, fundingkit returns 0 hours because there is nothing to pay back. With rate ≤ 0, Osprey returns ∞ because there is no income. No decision uses the value in that case. |
| `regime-empty-market` | formula | **Convention.** With no main-dex market data, Osprey reports NEUTRAL. fundingkit classifies an average of 0 as COLD. Keep the Osprey guard at switch-over. |
| `ema-history-gaps` | data/timing | fundingkit's EMA needs contiguous hourly observations, as its docs state. Osprey decays the weight over a gap. At switch-over, fill or split gaps before calling fundingkit. |

## What counts as a clean day

A UTC day is **clean** when its report says CLEAN:

- **Zero UNEXPLAINED** differences. A reconstructed decision that disagrees with the live action counts as UNEXPLAINED.
- **Zero `unit/interval` differences** without a registered verdict.
- **At least 90% of the expected cycles** were recorded: 2,592 of 2,880 thirty-second cycles. Restarts and short outages are fine. A day spent mostly offline proves nothing.
- The vendored fundingkit pin (`PIN.json`) did not change during the day. A new pin restarts the count.

The switch-over needs **7 consecutive clean days**.

## Check the last seven complete UTC days

Run the following command after the daily report on the host that stores the shadow data. Use the shadow directory containing the `reports` subdirectory.

```sh
npm run osprey -- shadow-week --dir /data/shadow
```

With no directory argument the command uses the same location as `shadow-report`. It reads the seven daily JSON reports ending yesterday UTC. Each day needs at least 2,592 cycles, at least one comparison, and zero unexplained or unit/interval differences. Missing, misdated and unreadable reports break the streak. Exit status 1 means the window is incomplete or failed. A scheduler can use this status to alert the operator.

Keep each candidate's reports in a separate directory. The command checks the daily evidence and cannot verify which build produced it. It never starts a runner or enables trading.

## What to do on an UNEXPLAINED difference

1. **Never** change fundingkit's formulas or Osprey's live path to make a difference disappear.
2. Take the record from the day's `.jsonl` file (the report shows its decision, subject and inputs). Reproduce it as a test, either with `shadowCycle` on those inputs or with a new scenario in `packages/server/src/shadowScenarios.ts`.
3. Decide who is right, and write it down:
   - **Osprey is wrong.** Add a numbered item to PLAN.md section A and an `it.fails` test that asserts the correct behaviour. Register an explanation with `kind: 'old engine wrong'`. If it affects live safety, stop and escalate first.
   - **fundingkit is wrong.** Write it up for the fundingkit maintainers with the record and the reproduction. Do not patch around it. The count restarts once the fix is pinned.
   - **Both are defensible.** Register a `convention` explanation that states both conventions, and document it in the table above.
   - **The shadow code is wrong.** This includes any `liveAgrees: false` record. Fix the shadow code and add the test. The count restarts.
4. Re-run the report for the affected days (`shadow-report --from … --to …`). Classification is re-done from the raw records, so a newly registered verdict re-classifies earlier days.
5. Add the record to the recorded set (a new scenario), so `npm run shadow:check -w packages/server` keeps covering it.

## Recorded-set gate (CI)

`npm run shadow:check -w packages/server` runs every recorded scenario through the paper runner on FakeHyperliquid. That is 6 price paths × 7 funding schedules, run once with shadow off and once with shadow on. The check fails on any of these:

- any UNEXPLAINED or unverdicted unit difference;
- any invariant violation;
- any byte of difference in the orders the executor received.

The `fundingkit pin` workflow also runs this check against a fresh from-source build of the pinned commit.
