[CmdletBinding()]
param([switch]$PreflightOnly, [switch]$StripBudget, [switch]$InteractionOnly)

$ErrorActionPreference = 'Stop'
if ((Get-CimInstance Win32_ComputerSystem).Manufacturer -notmatch 'QEMU') {
    throw 'This fixture requires the isolated QEMU Windows guest.'
}
if (Get-Process -Name berth -ErrorAction SilentlyContinue) {
    throw 'Exit the previous Berth instance before launching the fixture.'
}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Path (Join-Path $PSScriptRoot 'GuestWindows.cs')
$null = [GuestWindows]::SetProcessDPIAware()
$root = Join-Path $env:TEMP ('berth-verify-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory $root
$env:BERTH_DATA_DIR = Join-Path $root 'data'
$gui = Join-Path $root 'berth.exe'
$cli = Join-Path $root 'berth.com'
$tracked = @{}
$build = $null
$daemon = $null
$failed = $false
$serial = New-Object System.IO.Ports.SerialPort 'COM1',115200,'None',8,'One'
$serial.Encoding = [Text.Encoding]::UTF8
$serial.WriteTimeout = 3000
$serial.Open()

function Evidence($name, $result, $data) {
    $record = @{utc=[DateTimeOffset]::UtcNow.ToString('o'); check=$name; result=$result; build=$build; data=$data}
    $line = $record | ConvertTo-Json -Depth 8 -Compress
    Add-Content -LiteralPath (Join-Path $root 'evidence.jsonl') -Value $line -Encoding UTF8
    $serial.WriteLine($line)
}

function Monitor {
    $output = & $cli monitor --top 5
    if ($LASTEXITCODE -ne 0) { throw "monitor exited $LASTEXITCODE" }
    $result = $output | ConvertFrom-Json
    if (!$result.ok -or $result.trace_id -notmatch '^[0-9a-f]{32}$') { throw 'Missing successful monitor trace' }
    return $result
}

function Windows {
    [GuestWindows]::List($daemon.Id)
}

function Window($name, $visible = $true) {
    $match = switch ($name) {
        'strip' { { $_.ClassName -eq 'BerthMonitorStrip' -and $_.Width -gt 5 } }
        'panel' { { $_.ClassName -eq 'BerthMonitorPanel' } }
        'main' { { $_.Title -eq 'Berth' -and $_.Width -gt 500 } }
        'card' { { $_.ClassName -notlike 'BerthMonitor*' -and $_.Title -like 'Berth *' -and $_.Height -gt 400 } }
    }
    Windows | Where-Object Visible -eq $visible | Where-Object -FilterScript $match | Select-Object -First 1
}

function Wait-For($description, [scriptblock]$check, $seconds = 10) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $value = & $check
        if ($value) { return $value }
        Start-Sleep -Milliseconds 250
    } while ($timer.Elapsed.TotalSeconds -lt $seconds)
    throw "Timed out waiting for $description"
}

function Click($window, $right = $false) {
    $work = [Windows.Forms.Screen]::PrimaryScreen.Bounds
    $x = [Math]::Max($work.Left + 2, [Math]::Min($work.Right - 2, $window.X + [int]($window.Width / 2)))
    [GuestWindows]::Click($x, $window.Y + [int]($window.Height / 2), $right)
}

function Step($name, [scriptblock]$body) {
    try { Evidence $name 'passed' (& $body) }
    catch {
        $script:failed = $true
        Evidence $name 'failed' @{message=$_.ToString(); windows=@(Windows)}
    }
}

function Descendants {
    $all = @(Get-CimInstance Win32_Process -Property Name,ProcessId,ParentProcessId,CreationDate)
    $parents = @($daemon.Id)
    $seen = @{}
    while ($parents.Count) {
        $next = @($all | Where-Object { $_.ParentProcessId -in $parents -and !$seen.ContainsKey($_.ProcessId) })
        foreach ($child in $next) { $seen[$child.ProcessId] = $child }
        $parents = @($next | ForEach-Object ProcessId)
    }
    $seen.Values
}

function Track($children) {
    foreach ($child in $children) { $tracked[$child.ProcessId] = [string]$child.CreationDate }
}

function RemainingChildren {
    Get-CimInstance Win32_Process -Property Name,ProcessId,CreationDate | Where-Object {
        $tracked.ContainsKey($_.ProcessId) -and $tracked[$_.ProcessId] -eq [string]$_.CreationDate
    } | Select-Object Name,ProcessId
}

function Sample($visibleWindow, [string[]]$hiddenWindows) {
    $hasHiddenWindow = { $hiddenWindows | Where-Object { Window $_ } | Select-Object -First 1 }
    $warmup = [Diagnostics.Stopwatch]::StartNew()
    do {
        if (!(Window $visibleWindow) -or (& $hasHiddenWindow)) { throw 'Unexpected window state during warmup' }
        Start-Sleep -Seconds 1
    } while ($warmup.Elapsed.TotalSeconds -lt 30)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $daemon.Refresh()
    $cpu = $daemon.TotalProcessorTime.TotalSeconds
    $memory = [Collections.Generic.List[double]]::new()
    $counts = [Collections.Generic.List[int]]::new()
    do {
        $daemon.Refresh()
        if ($daemon.HasExited -or !(Window $visibleWindow) -or (& $hasHiddenWindow)) { throw 'Window state changed during sampling' }
        $memory.Add($daemon.WorkingSet64 / 1MB)
        $children = @(Descendants)
        Track $children
        $counts.Add($children.Count)
        Start-Sleep -Seconds 3
    } while ($timer.Elapsed.TotalSeconds -lt 180)
    $daemon.Refresh()
    $seconds = $timer.Elapsed.TotalSeconds
    $stats = $memory | Measure-Object -Average -Maximum
    @{pid=$daemon.Id; seconds=$seconds; warmupSeconds=30; averageMiB=$stats.Average; peakMiB=$stats.Maximum;
        cpuPercent=100 * ($daemon.TotalProcessorTime.TotalSeconds - $cpu) / $seconds; childCounts=@($counts | Sort-Object -Unique);
        trackedPids=@($tracked.Keys)}
}

try {
    Copy-Item (Join-Path $PSScriptRoot 'berth.exe'),(Join-Path $PSScriptRoot 'berth.com') $root
    $build = @{gui=(Get-FileHash $gui).Hash; cli=(Get-FileHash $cli).Hash}
    $before = [GuestWindows]::GetForegroundWindow().ToInt64()
    $daemon = Start-Process -FilePath $gui -ArgumentList '--tray' -WorkingDirectory $root -PassThru
    $null = Wait-For 'monitor strip' { Window 'strip' } 25
    $reply = Monitor
    $work = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    Evidence 'preflight' 'passed' @{pid=$daemon.Id; dataDir=$env:BERTH_DATA_DIR; trace=$reply.trace_id;
        foregroundBefore=$before; foregroundAfter=[GuestWindows]::GetForegroundWindow().ToInt64();
        layoutFits=($work.Width -ge 1263 -and $work.Height -ge 903); workWidth=$work.Width; workHeight=$work.Height;
        windowsBuild=(Get-CimInstance Win32_OperatingSystem).BuildNumber; windows=@(Windows)}
    if ($StripBudget) {
        Evidence 'strip-budget' 'started' $null
        $stats = Sample 'strip' @('card', 'main')
        $withinBudget = $stats.cpuPercent -le 1 -and $stats.peakMiB -le 40
        Evidence 'strip-budget' $(if ($withinBudget) { 'passed' } else { 'failed' }) $stats
        $failed = $failed -or !$withinBudget
    }
    if (!$PreflightOnly) {
        Evidence 'card' 'started' $null
        Step 'card' {
            Click (Window 'strip')
            $null = Wait-For 'card opened' { Window 'card' } 25
            if ($InteractionOnly) {
                $null = Wait-For 'card WebView2 process' { Descendants | Where-Object Name -eq 'msedgewebview2.exe' } 25
                Start-Sleep -Seconds 2
                @(Windows)
            } else { Sample 'card' 'main' }
        }
        Step 'card-escape' {
            if (!(Window 'card')) {
                Click (Window 'strip')
                $null = Wait-For 'card opened before Escape' { Window 'card' } 25
            }
            $card = Window 'card'
            if ([GuestWindows]::GetForegroundWindow().ToInt64() -ne $card.Handle) { Click $card }
            $null = Wait-For 'card keyboard focus' { [GuestWindows]::GetForegroundWindow().ToInt64() -eq $card.Handle }
            [GuestWindows]::Escape()
            $null = Wait-For 'card hidden after Escape' { !(Window 'card') }
            @(Windows)
        }
        Step 'card-unload' {
            if (Window 'card') { throw 'Card must be hidden before testing idle unload' }
            Click (Window 'strip')
            $null = Wait-For 'card reopened' { Window 'card' } 20
            [GuestWindows]::Click(20, 35, $false)
            $null = Wait-For 'card hidden after focus changed' { !(Window 'card') }
            $null = Wait-For 'idle card HWND destroyed' { !(Window 'card' $true) -and !(Window 'card' $false) } 115
            $reply = Monitor
            @{pid=$daemon.Id; trace=$reply.trace_id; windows=@(Windows)}
        }
        Evidence 'main' 'started' $null
        Step 'main' {
            $strip = Wait-For 'visible strip' { Window 'strip' }
            Click $strip
            Click $strip
            $null = Wait-For 'main opened by double-click' { Window 'main' } 25
            if (Window 'card') { [GuestWindows]::Escape() }
            if ($InteractionOnly) { @(Windows) } else { Sample 'main' 'card' }
        }
        Step 'panel-after-main' {
            if (!(Window 'main')) { throw 'Main window did not open' }
            Click (Window 'strip') $true
            $panel = Wait-For 'native panel' { Window 'panel' }
            $scale = $panel.Width / 261
            [GuestWindows]::Click($panel.X + [int](153 * $scale), $panel.Y + [int](198 * $scale), $false)
            $appearance = Join-Path $env:BERTH_DATA_DIR 'state/appearance.json'
            $null = Wait-For 'floating preference on disk' {
                (Test-Path -LiteralPath $appearance) -and (Get-Content -LiteralPath $appearance -Raw | ConvertFrom-Json).status_bar
            }
            $floating = Wait-For 'floating strip' { Window 'strip' | Where-Object Owner -eq 0 }
            $work = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
            $y = $floating.Y + [int]($floating.Height / 2)
            [GuestWindows]::Drag($floating.X + [int]($floating.Width / 2), $y, $work.Right - 1, $y - 85)
            [GuestWindows]::Click(5, 5, $false)
            $tucked = Wait-For 'strip tucked at edge' { Window 'strip' | Where-Object { $_.X + $_.Width -gt $work.Right } }
            @{before=$floating; after=$tucked; appearance=(Get-Content -LiteralPath $appearance -Raw | ConvertFrom-Json)}
        }
        Step 'main-sizes' {
            if (!(Window 'main')) { throw 'Main window did not open' }
            $sizes = foreach ($size in @(@(961,621), @(1263,903))) {
                if ($work.Width -lt $size[0] -or $work.Height -lt $size[1]) {
                    Evidence 'layout-size' 'not-run' @{width=$size[0]; height=$size[1]; workWidth=$work.Width; workHeight=$work.Height}
                    continue
                }
                $main = Window 'main'
                [GuestWindows]::Resize($main.Handle, $work.Left + 4, $work.Top + 4, $size[0], $size[1])
                Wait-For 'requested window bounds' { Window 'main' | Where-Object { $_.Width -eq $size[0] -and $_.Height -eq $size[1] } }
            }
            @($sizes)
        }
    }
} catch {
    $failed = $true
    Evidence 'fixture' 'failed' @{message=$_.ToString(); stack=$_.ScriptStackTrace;
        windows=$(if ($daemon) { @(Windows) })}
} finally {
    if ($daemon -and !$daemon.HasExited) {
        Track @(Descendants)
        $strip = Window 'strip'
        if ($strip) {
            if (!(Window 'panel')) { Click $strip $true }
            $panel = Window 'panel'
            if (!$panel) { Start-Sleep -Seconds 2; $panel = Window 'panel' }
            if ($panel) {
                $scale = $panel.Width / 261
                [GuestWindows]::Click($panel.X + [int](60 * $scale), $panel.Y + $panel.Height - [int](24 * $scale), $false)
            }
        }
        $null = $daemon.WaitForExit(12000)
        $grace = [Diagnostics.Stopwatch]::StartNew()
        $remaining = @(RemainingChildren)
        while ($daemon.HasExited -and $remaining.Count -and $grace.Elapsed.TotalSeconds -lt 15) {
            Start-Sleep -Seconds 1
            $remaining = @(RemainingChildren)
        }
        $failed = $failed -or !$daemon.HasExited -or $remaining.Count -gt 0
        Evidence 'exit' $(if ($daemon.HasExited -and !$remaining.Count) { 'passed' } else { 'failed' }) @{
            pid=$daemon.Id; exited=$daemon.HasExited; trackedPids=@($tracked.Keys); remaining=$remaining;
            childExitWaitSeconds=$grace.Elapsed.TotalSeconds}
    }
    Evidence 'complete' $(if ($failed) { 'failed' } else { 'passed' }) @{directory=$root}
    $serial.Dispose()
}
if ($failed) { exit 1 }
