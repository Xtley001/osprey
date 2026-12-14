# Run with Windows PowerShell under the identity that owns the generic credential.
# -Mode shadow (L8, docs/SHADOW.md) is read-only: it reads no credential, removes every key-like
# variable from the child's environment, and runs the paper runner with shadow records on.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('testnet','live','shadow')][string]$Mode,
    [Parameter(Mandatory)][string]$State,
    [Parameter(Mandatory)][ValidateSet('run','watch','guard','testnet-guard','verify-testnet','shadow','shadow-report')][string]$Command,
    [ValidateSet('--probe','--close-probe')][string]$Probe,
    [string]$Report,
    # Relaunch after any exit, one minute apart, for scheduled tasks. Task Scheduler's own
    # restart-on-failure fires only when a task cannot launch, not when node exits non-zero,
    # and a guard started at sign-in exits until the runner has created its state.
    [switch]$Restart
)
$ErrorActionPreference = 'Stop'
if ($Mode -eq 'live' -and ($Command -in 'verify-testnet','testnet-guard' -or !$Report -or $env:OSPREY_LIVE_CAP_OVERRIDE)) {
    throw 'Canary requires a soak report, the default cap policy and run, watch or guard.'
}
if ($Probe -and $Command -ne 'verify-testnet') { throw 'Probe requires verify-testnet.' }
if (($Mode -eq 'shadow') -xor ($Command -in 'shadow','shadow-report')) { throw 'Mode shadow runs exactly the shadow and shadow-report commands.' }
if ($Restart -and $Command -eq 'shadow-report') { throw 'shadow-report runs once per day; do not restart it.' }
if ($Restart -and ($Command -eq 'verify-testnet' -or ($Mode -eq 'live' -and $Command -eq 'run'))) {
    throw 'Restart is for unattended testnet run, watch and guard tasks only.'
}
if (![IO.Path]::IsPathRooted($State)) { throw 'Supply an absolute state path.' }

if (!('OspreyWindowsCredential' -as [type])) {
    Add-Type @'
using System;
using System.ComponentModel;
using System.Net;
using System.Runtime.InteropServices;
public static class OspreyWindowsCredential {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Credential {
        public uint Flags, Type;
        public IntPtr TargetName, Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint BlobSize;
        public IntPtr Blob;
        public uint Persist, AttributeCount;
        public IntPtr Attributes, TargetAlias, UserName;
    }
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CredRead(string target, uint type, uint flags, out IntPtr value);
    [DllImport("advapi32.dll")]
    static extern void CredFree(IntPtr value);
    public static NetworkCredential Read(string target) {
        IntPtr value;
        if (!CredRead(target, 1, 0, out value)) throw new Win32Exception();
        try {
            var c = (Credential)Marshal.PtrToStructure(value, typeof(Credential));
            return new NetworkCredential(Marshal.PtrToStringUni(c.UserName),
                Marshal.PtrToStringUni(c.Blob, checked((int)c.BlobSize / 2)));
        } finally { CredFree(value); }
    }
}
'@
}
$start = New-Object Diagnostics.ProcessStartInfo
$start.FileName = (Get-Command node.exe -CommandType Application).Source
$start.WorkingDirectory = (Resolve-Path "$PSScriptRoot\..").Path
$start.UseShellExecute = $false
$start.Arguments = "packages/server/bin/osprey.mjs $Command"
if ($Probe) { $start.Arguments += " $Probe ETH" }
$vars = $start.EnvironmentVariables
$vars['OSPREY_MODE'] = $(if ($Mode -eq 'shadow') { 'paper' } else { $Mode })
$vars['OSPREY_STATE'] = $State
$vars['HOST'] = '127.0.0.1'
$vars['OSPREY_CAP_POSITION_USD'] = '100'
$vars['OSPREY_CAP_ORDERS_PER_MINUTE'] = '20'
foreach ($name in 'VITE_HL_REST_URL','VITE_HL_WS_URL','VITE_HL_TESTNET_REST','VITE_HL_TESTNET_WS','VITE_ENABLE_TESTNET') {
    $vars.Remove($name)
}
if ($Mode -eq 'shadow') {
    # Read-only: no account, no key. osprey shadow asserts this again and refuses to start otherwise.
    $vars['OSPREY_SHADOW'] = 'on'
    $vars.Remove('OSPREY_ACCOUNT_ADDRESS')
    foreach ($name in @($vars.Keys)) { if ($name -match 'PRIVATE_KEY|MNEMONIC|SECRET|SEED_PHRASE') { $vars.Remove($name) } }
} elseif ($Mode -eq 'live') {
    $vars['OSPREY_SOAK_REPORT'] = (Resolve-Path -LiteralPath $Report).Path
    $vars['OSPREY_CAP_TOTAL_USD'] = '200'
    if ($vars['OSPREY_LIVE_CAP_USD'] -and $vars['OSPREY_LIVE_CAP_USD'] -ne '200') { throw 'Conflicting canary cap.' }
    $vars['OSPREY_LIVE_CAP_USD'] = '200'
} else {
    $vars['OSPREY_CAP_TOTAL_USD'] = '400'
}
$log = "$State.$Command.launcher.log"
while ($true) {
    if ($Mode -eq 'shadow') {
        $child = [Diagnostics.Process]::Start($start)
        $child.WaitForExit()
        $code = $child.ExitCode
        if (!$Restart) { exit $code }
        Add-Content -LiteralPath $log -Value ('{0:u} {1} exited with {2}; restarting in 60s' -f [DateTime]::UtcNow, $Command, $code)
        Start-Sleep -Seconds 60
        continue
    }
    $credential = [OspreyWindowsCredential]::Read("osprey-$Mode-agent")
    if ($credential.UserName -notmatch '^0x[0-9a-fA-F]{40}$') { throw 'Credential username must be the public trading account address.' }
    try {
        $vars['OSPREY_ACCOUNT_ADDRESS'] = $credential.UserName
        $vars['OSPREY_AGENT_PRIVATE_KEY'] = $credential.Password
        $child = [Diagnostics.Process]::Start($start)
    } finally {
        $vars.Remove('OSPREY_AGENT_PRIVATE_KEY')
        $credential = $null
    }
    $child.WaitForExit()
    $code = $child.ExitCode
    if (!$Restart) { exit $code }
    Add-Content -LiteralPath $log -Value ('{0:u} {1} exited with {2}; restarting in 60s' -f [DateTime]::UtcNow, $Command, $code)
    Start-Sleep -Seconds 60
}
