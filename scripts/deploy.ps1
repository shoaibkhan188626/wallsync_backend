<#
.SYNOPSIS
    WallSync backend first-deploy / redeploy helper (Windows PowerShell 5.1).

.DESCRIPTION
    Run this yourself, from your own machine and your own Cloudflare
    account. Nothing here runs until you invoke it, and no secret is
    ever echoed, stored in a file, or passed on a command line by this
    script: `wrangler secret put` prompts you directly.

    Steps, in order (the script stops at the first failure):
      1. Check local prerequisites and `wrangler whoami` (login).
      2. Find the D1 database `wallsync-db` and the KV namespace
         `WALLSYNC_CACHE`; create whichever is missing. Existing
         resources are reused, so re-running is safe (idempotent-ish).
      3. Patch wrangler.toml: replace the YOUR_D1_DATABASE_ID /
         YOUR_KV_NAMESPACE_ID placeholders with the real IDs and
         uncomment the [[d1_databases]] / [[kv_namespaces]] blocks.
         IDs are not secrets; commit the updated wrangler.toml.
      4. Apply schema.sql to the remote D1 (`npm run db:init:remote`).
         The schema uses CREATE TABLE/INDEX IF NOT EXISTS, so
         re-running it does not drop data.
      5. Prompt for the provider secrets (UNSPLASH_ACCESS_KEY and
         SMITHSONIAN_API_KEY) via `wrangler secret put` (each skipped
         if already set, unless -UpdateSecret; skip both entirely
         with -SkipSecret).
      6. Deploy (`npm run deploy`), print the workers.dev URL, try
         GET /health, and print the exact frontend next step.

    If Wrangler asks whether it should add a binding to wrangler.toml
    on your behalf (during D1/KV create), answer No: step 3 above
    patches the file, and letting Wrangler add a second block would
    duplicate the binding. If `secret put` says the Worker does not
    exist yet and offers to create it, answer Yes; the deploy in
    step 6 replaces that placeholder and keeps the secret.

.PARAMETER DryRun
    Print the exact plan and commands, then exit without contacting
    Cloudflare or changing anything. Same as -WhatIf.

.PARAMETER SkipSecret
    Do not prompt for provider secrets (e.g. they are already set, or
    you want the key-gated providers disabled for now; their adapters
    no-op without keys).

.PARAMETER UpdateSecret
    Prompt for provider secrets even if already set (rotation).

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\deploy.ps1 -WhatIf
    Dry run: show the plan only.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\deploy.ps1
    Full deploy. -ExecutionPolicy Bypass applies to this process only.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [switch]$DryRun,
    [switch]$SkipSecret,
    [switch]$UpdateSecret
)

$ErrorActionPreference = 'Stop'
# PS 5.1 defaults can negotiate old TLS for the /health check.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$RepoRoot = Split-Path -Parent $PSScriptRoot
$WranglerToml = Join-Path $RepoRoot 'wrangler.toml'
$SchemaFile = Join-Path $RepoRoot 'schema.sql'
$PackageJson = Join-Path $RepoRoot 'package.json'
$Wrangler = Join-Path $RepoRoot 'node_modules\.bin\wrangler.cmd'
$D1Name = 'wallsync-db'
$KvTitle = 'WALLSYNC_CACHE'
$SecretNames = @('UNSPLASH_ACCESS_KEY', 'SMITHSONIAN_API_KEY')
$script:LastNativeExitCode = 0

function Write-Step {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host ''
    Write-Host "==> $Message" -ForegroundColor Cyan
}

# Runs a native command, stops the script on a non-zero exit code
# (unless -AllowFailure), and returns its stdout as one string.
# Without -Quiet the output is shown live (Tee-Object) so any Wrangler
# prompt stays visible and answerable; stderr goes to the console.
function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @(),
        [switch]$Quiet,
        [switch]$AllowFailure
    )
    if ($Quiet) {
        $lines = @(& $FilePath @Arguments)
    }
    else {
        Write-Host "    $FilePath $($Arguments -join ' ')"
        & $FilePath @Arguments | Tee-Object -Variable lines | Out-Host
        $lines = @($lines)
    }
    $script:LastNativeExitCode = $LASTEXITCODE
    if ($script:LastNativeExitCode -ne 0 -and -not $AllowFailure) {
        throw "Command failed with exit code $($script:LastNativeExitCode): $FilePath $($Arguments -join ' ')"
    }
    return ($lines -join "`n")
}

# Wrangler list commands print a JSON array; tolerate any banner text
# around it by extracting the outermost [ ... ] before parsing.
function ConvertFrom-JsonArrayOutput {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return , @() }
    $start = $Text.IndexOf('[')
    $end = $Text.LastIndexOf(']')
    if ($start -lt 0 -or $end -le $start) { return , @() }
    $json = $Text.Substring($start, $end - $start + 1)
    return , @($json | ConvertFrom-Json)
}

function Get-D1DatabaseId {
    $output = Invoke-Native -FilePath $Wrangler -Arguments @('d1', 'list', '--json') -Quiet
    $databases = ConvertFrom-JsonArrayOutput -Text $output
    $match = @($databases | Where-Object { $_.name -eq $D1Name })
    if ($match.Count -gt 1) {
        throw "More than one D1 database named '$D1Name' found; resolve that in the Cloudflare dashboard first."
    }
    if ($match.Count -eq 1) { return [string]$match[0].uuid }
    return $null
}

function Get-KvNamespaceId {
    $output = Invoke-Native -FilePath $Wrangler -Arguments @('kv', 'namespace', 'list') -Quiet
    $namespaces = ConvertFrom-JsonArrayOutput -Text $output
    # Wrangler titles a new namespace "<worker>-WALLSYNC_CACHE"; a
    # dashboard-created one may be exactly "WALLSYNC_CACHE".
    $match = @($namespaces | Where-Object {
            $_.title -eq $KvTitle -or $_.title -like "*-$KvTitle"
        })
    if ($match.Count -gt 1) {
        $titles = ($match | ForEach-Object { $_.title }) -join ', '
        throw "More than one KV namespace matches '$KvTitle' ($titles); resolve that in the Cloudflare dashboard first."
    }
    if ($match.Count -eq 1) { return [string]$match[0].id }
    return $null
}

# Replaces the placeholders in wrangler.toml with the real IDs and
# uncomments exactly the two known binding blocks. If the file was
# already patched with different IDs (resource recreated), the values
# are updated in place. Anything unexpected stops the script with the
# IDs printed so they can be pasted by hand.
function Update-WranglerToml {
    param(
        [Parameter(Mandatory = $true)][string]$D1Id,
        [Parameter(Mandatory = $true)][string]$KvId
    )
    $original = [IO.File]::ReadAllText($WranglerToml)
    $text = $original
    $text = $text.Replace('YOUR_D1_DATABASE_ID', $D1Id)
    $text = $text.Replace('YOUR_KV_NAMESPACE_ID', $KvId)
    # Uncomment only the known binding lines, nothing else.
    $text = $text -replace '(?m)^# (\[\[d1_databases\]\])', '$1'
    $text = $text -replace '(?m)^# (binding = "DB")', '$1'
    $text = $text -replace '(?m)^# (database_name = "wallsync-db")', '$1'
    $text = $text -replace '(?m)^# (database_id = "[^"]*")', '$1'
    $text = $text -replace '(?m)^# (\[\[kv_namespaces\]\])', '$1'
    $text = $text -replace '(?m)^# (binding = "CACHE")', '$1'
    $text = $text -replace '(?m)^# (id = "[^"]*")', '$1'
    # Already-patched file with stale IDs: update the values.
    $text = $text -replace '(?m)^(database_id = )"[^"]*"', "`$1`"$D1Id`""
    $text = $text -replace '(?ms)(^\[\[kv_namespaces\]\].*?^id = )"[^"]*"', "`$1`"$KvId`""

    $d1Ok = $text -match ('(?m)^database_id = "' + [regex]::Escape($D1Id) + '"')
    $kvOk = $text -match ('(?m)^id = "' + [regex]::Escape($KvId) + '"')
    if (-not ($d1Ok -and $kvOk) -or $text.Contains('YOUR_D1_DATABASE_ID') -or $text.Contains('YOUR_KV_NAMESPACE_ID')) {
        throw ("Could not patch wrangler.toml automatically. Paste these IDs in by hand, " +
            "uncomment the [[d1_databases]] and [[kv_namespaces]] blocks, then re-run: " +
            "database_id = `"$D1Id`", KV id = `"$KvId`".")
    }
    if ($text -eq $original) {
        Write-Host '    wrangler.toml already contains these IDs; no change.'
        return
    }
    # UTF-8 without BOM (Set-Content -Encoding UTF8 would add one in PS 5.1).
    [IO.File]::WriteAllText($WranglerToml, $text, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host '    wrangler.toml updated with the real D1/KV IDs and bindings uncommented.'
    Write-Host '    IDs are not secrets: commit the updated wrangler.toml.'
}

# ---------------------------------------------------------------- main
foreach ($required in @($WranglerToml, $SchemaFile, $PackageJson)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "Expected file not found: $required (run this from the wallsync_backend checkout)."
    }
}
$package = [IO.File]::ReadAllText($PackageJson) | ConvertFrom-Json
foreach ($scriptName in @('db:init:remote', 'deploy')) {
    if (-not $package.scripts.PSObject.Properties[$scriptName]) {
        throw "package.json is missing the '$scriptName' script this deploy relies on."
    }
}

if ($DryRun -or $WhatIfPreference) {
    Write-Host 'DRY RUN - nothing will be created, changed, or deployed.'
    Write-Host ''
    Write-Host 'Plan:'
    Write-Host '  1. Check node/npm and node_modules, then: wrangler whoami'
    Write-Host "     (if not logged in, the script stops and tells you to run: npx wrangler login)"
    Write-Host "  2. wrangler d1 list --json        -> reuse '$D1Name' if present,"
    Write-Host "     otherwise: wrangler d1 create $D1Name"
    Write-Host "  3. wrangler kv namespace list     -> reuse '$KvTitle' if present,"
    Write-Host "     otherwise: wrangler kv namespace create $KvTitle"
    Write-Host '  4. Patch wrangler.toml placeholders with the real IDs and'
    Write-Host '     uncomment the [[d1_databases]] / [[kv_namespaces]] blocks.'
    Write-Host '  5. npm run db:init:remote         (applies schema.sql to remote D1)'
    if ($SkipSecret) {
        Write-Host "  6. Skipped (-SkipSecret): wrangler secret put for $($SecretNames -join ', ')"
    }
    else {
        foreach ($secretName in $SecretNames) {
            Write-Host "  6. wrangler secret put $secretName  (you type the value at"
            Write-Host '     Wrangler''s prompt; skipped if already set unless -UpdateSecret)'
        }
    }
    Write-Host '  7. npm run deploy, print the workers.dev URL, check /health,'
    Write-Host '     and print the frontend src/config/api.js next step.'
    Write-Host ''
    Write-Host 'Re-run without -WhatIf/-DryRun to execute.'
    return
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw 'Node.js not found on PATH. Install Node, then re-run.'
}
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
    throw 'npm not found on PATH. Install Node (includes npm), then re-run.'
}
if (-not (Test-Path -LiteralPath $Wrangler)) {
    throw "Local Wrangler not found at $Wrangler. Run 'npm install' in $RepoRoot first, then re-run."
}
if ($env:CLOUDFLARE_ACCOUNT_ID) {
    Write-Host "CLOUDFLARE_ACCOUNT_ID is set; Wrangler will use that account."
}

Push-Location $RepoRoot
try {
    Write-Step 'Checking Cloudflare login (wrangler whoami)'
    $whoami = Invoke-Native -FilePath $Wrangler -Arguments @('whoami') -Quiet -AllowFailure
    if ($script:LastNativeExitCode -ne 0 -or $whoami -match 'not authenticated|not logged in') {
        Write-Host $whoami
        throw "Not logged in to Cloudflare. Run 'npx wrangler login' in $RepoRoot, finish the browser sign-in, then re-run this script."
    }
    Write-Host $whoami
    Write-Host 'Confirm the account above is the one that should own WallSync.'

    Write-Step "D1 database '$D1Name'"
    $d1Id = Get-D1DatabaseId
    if ($d1Id) {
        Write-Host "    Already exists, reusing it. database_id = $d1Id"
    }
    elseif ($PSCmdlet.ShouldProcess($D1Name, 'wrangler d1 create')) {
        Write-Host '    If Wrangler asks to add the binding to wrangler.toml, answer No (this script patches it).'
        $createOutput = Invoke-Native -FilePath $Wrangler -Arguments @('d1', 'create', $D1Name)
        $d1Id = Get-D1DatabaseId
        if (-not $d1Id -and $createOutput -match 'database_id["'']?\s*[:=]\s*"([0-9a-fA-F-]{36})"') {
            $d1Id = $Matches[1]
        }
        if (-not $d1Id) {
            throw "D1 database '$D1Name' was created but its ID could not be read back. Run 'npx wrangler d1 list' and paste the ID into wrangler.toml by hand, then re-run."
        }
        Write-Host "    Created. database_id = $d1Id"
    }

    Write-Step "KV namespace '$KvTitle'"
    $kvId = Get-KvNamespaceId
    if ($kvId) {
        Write-Host "    Already exists, reusing it. id = $kvId"
    }
    elseif ($PSCmdlet.ShouldProcess($KvTitle, 'wrangler kv namespace create')) {
        Write-Host '    If Wrangler asks to add the binding to wrangler.toml, answer No (this script patches it).'
        $createOutput = Invoke-Native -FilePath $Wrangler -Arguments @('kv', 'namespace', 'create', $KvTitle)
        $kvId = Get-KvNamespaceId
        if (-not $kvId -and $createOutput -match '\bid\s*=\s*"([0-9a-fA-F]{32})"') {
            $kvId = $Matches[1]
        }
        if (-not $kvId) {
            throw "KV namespace '$KvTitle' was created but its ID could not be read back. Run 'npx wrangler kv namespace list' and paste the ID into wrangler.toml by hand, then re-run."
        }
        Write-Host "    Created. id = $kvId"
    }

    if (-not $d1Id -or -not $kvId) {
        throw 'D1/KV IDs are missing (creation declined or incomplete); stopping before patching wrangler.toml or deploying.'
    }

    Write-Step 'Patching wrangler.toml with the real IDs'
    if ($PSCmdlet.ShouldProcess($WranglerToml, 'replace placeholders and uncomment bindings')) {
        Update-WranglerToml -D1Id $d1Id -KvId $kvId
    }

    Write-Step 'Applying schema.sql to the remote D1 (npm run db:init:remote)'
    if ($PSCmdlet.ShouldProcess($D1Name, 'apply schema.sql remotely')) {
        Invoke-Native -FilePath 'npm.cmd' -Arguments @('run', 'db:init:remote') | Out-Null
    }

    foreach ($secretName in $SecretNames) {
        Write-Step "Secret $secretName"
        if ($SkipSecret) {
            Write-Host "    Skipped (-SkipSecret). The provider stays disabled until the secret is set."
        }
        else {
            $secretAlreadySet = $false
            if (-not $UpdateSecret) {
                # Fails before the first deploy (Worker does not exist yet);
                # that just means "not set", so failure is allowed here.
                $secretList = Invoke-Native -FilePath $Wrangler -Arguments @('secret', 'list') -Quiet -AllowFailure
                if ($script:LastNativeExitCode -eq 0 -and $secretList -match [regex]::Escape($secretName)) {
                    $secretAlreadySet = $true
                }
            }
            if ($secretAlreadySet) {
                Write-Host "    $secretName is already set; skipping. Re-run with -UpdateSecret to rotate it."
            }
            elseif ($PSCmdlet.ShouldProcess($secretName, 'wrangler secret put')) {
                Write-Host '    Wrangler will prompt for the value. It is not echoed by this'
                Write-Host '    script, not stored in any file, and not put on a command line.'
                Write-Host '    If Wrangler offers to create the Worker first, answer Yes.'
                # Direct invocation (no capture) so the prompt works normally.
                & $Wrangler secret put $secretName
                if ($LASTEXITCODE -ne 0) {
                    throw "wrangler secret put $secretName failed with exit code $LASTEXITCODE."
                }
            }
        }
    }

    Write-Step 'Deploying (npm run deploy)'
    $workerUrl = $null
    if ($PSCmdlet.ShouldProcess('wallsync-api', 'wrangler deploy')) {
        $deployOutput = Invoke-Native -FilePath 'npm.cmd' -Arguments @('run', 'deploy')
        if ($deployOutput -match 'https://[A-Za-z0-9.-]+\.workers\.dev') {
            $workerUrl = $Matches[0]
        }
    }

    Write-Step 'Done'
    if ($workerUrl) {
        Write-Host "Worker URL: $workerUrl"
        try {
            $health = Invoke-RestMethod -Uri "$workerUrl/health" -TimeoutSec 15
            Write-Host "Health check: GET $workerUrl/health -> $($health | ConvertTo-Json -Compress)"
        }
        catch {
            Write-Host "Health check did not succeed yet ($($_.Exception.Message))."
            Write-Host "Wait a minute and open $workerUrl/health in a browser."
        }
    }
    else {
        $workerUrl = 'https://<your-workers-dev-url>'
        Write-Host 'Could not parse a workers.dev URL from the deploy output above.'
        Write-Host 'Copy the URL Wrangler printed (or find it in the Cloudflare dashboard)'
        Write-Host 'and use it in the next step instead of the placeholder.'
    }
    Write-Host ''
    Write-Host 'NEXT STEP - frontend repo (WallSync app), not done by this script:'
    Write-Host '  In src/config/api.js set:'
    Write-Host ''
    Write-Host "    export const PRODUCTION_API_BASE_URL = '$workerUrl';"
    Write-Host ''
    Write-Host "  replacing 'https://YOUR-WALLSYNC-API.example.com', then commit"
    Write-Host '  and build the release app. Also commit the updated wrangler.toml'
    Write-Host '  in this backend repo if it changed.'
}
finally {
    Pop-Location
}
