<#
.SYNOPSIS
Baut die APK zur aktuellen Version und haengt sie an das GitHub-Release.

.DESCRIPTION
Der Signaturschluessel bleibt auf diesem Rechner - deshalb baut kein
GitHub-Workflow die App, sondern dieses Skript. Ablauf:

 1. VERSION (Repo) und die Version in app.json muessen gleich sein.
 2. Das Release vX.Y.Z muss es auf GitHub schon geben (gh, auch als Entwurf).
 3. build-apk.ps1 baut und signiert die APK - ohne fest eingebaute
    Serveradresse, die App fragt beim ersten Start danach.
 4. Die fertige APK wird geprueft: Paketname, Versionsname und das
    Signaturzertifikat. Steht in keystore.properties eine Zeile
    certSha256=<64 Hex> (oder kommt -Zertifikat), muss es genau dieses sein.
 5. Upload als finanzplaner-X.Y.Z.apk an das Release.

Danach findet der Update-Dienst die APK am Release (infra/update/), und die
App bietet sie an, sobald der Server dieselbe Version eingespielt hat.

.PARAMETER Zertifikat
SHA-256 des erwarteten Signaturzertifikats (64 Hex-Zeichen, Doppelpunkte
erlaubt). Vorgabe: certSha256 aus keystore.properties.

.PARAMETER OhneBuild
Die schon gebaute build/finanzplaner-X.Y.Z.apk pruefen und hochladen.

.PARAMETER Ersetzen
Eine bereits angehaengte APK gleichen Namens ueberschreiben.

.PARAMETER NurPruefen
Alles pruefen, aber nichts hochladen (mit -OhneBuild: eine fertige APK
kontrollieren).
#>
[CmdletBinding()]
param(
    [string]$Zertifikat = '',
    [switch]$OhneBuild,
    [switch]$Ersetzen,
    [switch]$NurPruefen
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$mobileRoot = Split-Path $PSScriptRoot -Parent
$repoRoot = Split-Path (Split-Path $mobileRoot -Parent) -Parent

# --------------------------------------------------------------------------
# Version
# --------------------------------------------------------------------------

$version = (Get-Content (Join-Path $repoRoot 'VERSION') -Raw).Trim()
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "VERSION enthaelt keine Version X.Y.Z: '$version'" }
$appJson = Get-Content (Join-Path $mobileRoot 'app.json') -Raw | ConvertFrom-Json
if ($appJson.expo.version -ne $version) {
    throw "app.json hat Version $($appJson.expo.version), VERSION sagt $version - erst angleichen."
}
$paket = $appJson.expo.android.package
$tag = "v$version"
$name = "finanzplaner-$version.apk"
Write-Host "Version $version, Paket $paket"

# --------------------------------------------------------------------------
# Release auf GitHub
# --------------------------------------------------------------------------

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { throw "gh (GitHub CLI) nicht gefunden." }
$releaseJson = & gh release view $tag --json tagName,isDraft,assets 2>$null
if ($LASTEXITCODE -ne 0 -or -not $releaseJson) {
    throw "Release $tag gibt es auf GitHub noch nicht - erst anlegen (als Entwurf genuegt)."
}
$release = $releaseJson | ConvertFrom-Json
$vorhanden = @($release.assets | Where-Object { $_.name -eq $name })
if ($vorhanden.Count -gt 0 -and -not $Ersetzen -and -not $NurPruefen) {
    throw "$name haengt schon an $tag. Zum Ueberschreiben -Ersetzen angeben."
}

# --------------------------------------------------------------------------
# Bauen
# --------------------------------------------------------------------------

$apk = Join-Path $mobileRoot "build\$name"
if (-not $OhneBuild) {
    & (Join-Path $PSScriptRoot 'build-apk.ps1')
}
if (-not (Test-Path $apk)) { throw "APK nicht gefunden: $apk" }

# --------------------------------------------------------------------------
# Pruefen
# --------------------------------------------------------------------------

if (-not $env:JAVA_HOME) {
    $jdk = Get-ChildItem "$env:LOCALAPPDATA\Programs\Eclipse Adoptium" -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^jdk-17' } | Select-Object -First 1
    if (-not $jdk) { throw "JAVA_HOME ist nicht gesetzt und kein JDK 17 gefunden." }
    $env:JAVA_HOME = $jdk.FullName
}
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { "$env:LOCALAPPDATA\Android\Sdk" }
$buildTools = Get-ChildItem (Join-Path $sdk 'build-tools') -Directory -ErrorAction SilentlyContinue |
    Sort-Object { [version]($_.Name -replace '[^\d.].*$', '') } | Select-Object -Last 1
if (-not $buildTools) { throw "Android build-tools nicht gefunden unter $sdk." }
$aapt2 = Join-Path $buildTools.FullName 'aapt2.exe'
$apksigner = Join-Path $buildTools.FullName 'apksigner.bat'

$badging = (& $aapt2 dump badging $apk | Select-Object -First 1)
if ($badging -notmatch "name='([^']+)' versionCode='(\d+)' versionName='([^']+)'") {
    throw "Paketangaben der APK nicht lesbar: $badging"
}
$apkPaket, $versionCode, $versionName = $Matches[1], $Matches[2], $Matches[3]
if ($apkPaket -ne $paket) { throw "Die APK ist $apkPaket, erwartet $paket." }
if ($versionName -ne $version) { throw "Die APK traegt Version $versionName, erwartet $version." }

$signatur = & $apksigner verify --print-certs $apk
if ($LASTEXITCODE -ne 0) { throw "Signaturpruefung fehlgeschlagen." }
$digests = @($signatur | Select-String 'certificate SHA-256 digest: ([0-9a-f]{64})' |
    ForEach-Object { $_.Matches[0].Groups[1].Value })
if ($digests.Count -ne 1) { throw "Erwartet genau ein Signaturzertifikat, gefunden: $($digests.Count)." }

if (-not $Zertifikat) {
    $props = Join-Path $mobileRoot 'keystore.properties'
    if (Test-Path $props) {
        $zeile = Get-Content $props | Where-Object { $_ -match '^\s*certSha256\s*=' } | Select-Object -First 1
        if ($zeile) { $Zertifikat = ($zeile -split '=', 2)[1].Trim() }
    }
}
if ($Zertifikat) {
    $erwartet = ($Zertifikat -replace ':', '').ToLowerInvariant()
    if ($digests[0] -ne $erwartet) {
        throw ("Die APK ist mit einem anderen Schluessel signiert ($($digests[0])) als erwartet " +
            "($erwartet). Sie liesse sich nicht als Update installieren - nicht hochladen.")
    }
    Write-Host "Signatur: erwarteter Schluessel"
} else {
    Write-Warning ("Kein erwartetes Zertifikat festgelegt (certSha256 in keystore.properties). " +
        "Geprueft ist nur, dass die APK gueltig signiert ist: $($digests[0])")
}

# --------------------------------------------------------------------------
# Hochladen
# --------------------------------------------------------------------------

$hash = (Get-FileHash $apk -Algorithm SHA256).Hash.ToLowerInvariant()
if ($NurPruefen) {
    Write-Host ""
    Write-Host "Geprueft, nicht hochgeladen: $name (versionCode $versionCode)"
    Write-Host "SHA-256: $hash"
    return
}

$argumente = @('release', 'upload', $tag, $apk)
if ($Ersetzen) { $argumente += '--clobber' }
& gh @argumente
if ($LASTEXITCODE -ne 0) { throw "Upload an $tag fehlgeschlagen." }

Write-Host ""
Write-Host "Fertig: $name an $tag (versionCode $versionCode)"
Write-Host "SHA-256: $hash"
