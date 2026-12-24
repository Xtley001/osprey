# Read-only shadow rehearsal

These files are local preparation for a future approved Linux host with systemd, Node 22.13+ at /usr/bin/node, npm and a dedicated unprivileged osprey-shadow account. No exchange credentials or order access are needed. Keep this service separate from any CI runner, testnet runner or live account.

## Before deployment

1. Verify the archive against the separately saved checksum. Extract into a new root-owned directory under /opt/osprey named after the archive SHA-256. Use this digest for INSTANCE below. Never reuse a state directory across builds.
2. As a build user, install the locked dependencies with npm ci, including development dependencies. Keep the final checkout and node_modules read-only for osprey-shadow. Check SHA256SUMS from the root of the unpacked archive. Review REVISION.json and confirm the WASM hashes match the intended candidate.
3. Run the offline checks below from that directory. The override points only the comparison path at the candidate. Osprey still makes every decision. Do not replace the vendored production pin.

```sh
sha256sum --quiet --check SHA256SUMS
node --test tools/shadow-health.test.mjs tools/venue-week.test.mjs
OSPREY_FUNDINGKIT_WASM="$PWD/candidate/fundingkit_wasm.js" node packages/server/bin/osprey.mjs shadow-check
systemd-analyze verify ops/shadow/*.service ops/shadow/*.timer
```

## After host approval

Install the five unit templates from this directory into /etc/systemd/system, reload systemd, then enable the runner and both timers for this instance. Stop any previous instance first. Only the shadow command should run.

```sh
INSTANCE=$(basename "$PWD")
systemctl enable --now "osprey-shadow@$INSTANCE.service" "osprey-report@$INSTANCE.timer" "osprey-health@$INSTANCE.timer"
journalctl -u "osprey-shadow@$INSTANCE.service" -n 30
```

Confirm SHADOW_STARTED reports paper-only orders and no keys. Verify the host clock, disk space and restart behavior. The report timer runs at 00:10 UTC. The monitor checks every five minutes and raises SHADOW_ALERT on stale logs or missing or invalid reports after 00:30 UTC. A partial first day may fail. Route failed units and SHADOW_ALERT to the approved monitoring service and configure a separate host-down alert. No external notification destination is included.

## Evidence

Archive the revision file, archive digest, daily reports and both command outputs. Check the venue history from an operator workstation with read access through gh. Do not put GitHub credentials on the shadow host.

```sh
# On the host, from the unpacked root
node packages/server/bin/osprey.mjs shadow-week --dir "/var/lib/osprey-shadow/$INSTANCE/shadow"
# On the workstation, from Osprey
node tools/venue-week.mjs
```

Both commands inspect the last seven completed UTC days and exit nonzero unless all seven pass. Check that the campaign started before the first counted day and examine listed main revisions for relevant changes. Restart the affected clock after a relevant change. A missed night cannot be replaced with a manual run. The venue check covers the recorder and ten adapters. Other CI jobs remain independent release checks.

Only after shadow sign-off, migrate one decision at a time in the order in docs/SHADOW.md. Keep the old calculation as the test reference until all eleven pass, including the recorded scenarios, fault recovery and order invariants. Keep projection mirrors until the replacement dependency can be installed on supported platforms. Neither a timer nor a successful report authorizes cutover, publication or trading.
