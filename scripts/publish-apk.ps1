# Выложить подписанный apps/android/Redline.apk как обновление для всех установленных приложений.
# Приложение (Updater.kt) смотрит https://chat.redline.surf/download/android/latest.json и ставит новое само.
#   .\scripts\publish-apk.ps1 -Notes "что нового"           — только канал автообновления
#   .\scripts\publish-apk.ps1 -Notes "…" -Download          — плюс кнопка «Скачать приложение» (download/redline.apk)
param(
    [string]$Notes = '',
    [switch]$Download
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$apk = Join-Path $root 'apps\android\Redline.apk'
$gradle = Get-Content (Join-Path $root 'apps\android\app\build.gradle') -Raw
$code = [int]([regex]::Match($gradle, 'versionCode\s+(\d+)').Groups[1].Value)
$name = [regex]::Match($gradle, "versionName\s+'([^']+)'").Groups[1].Value
if (-not (Test-Path $apk)) { throw "Нет $apk — сначала apps\android\sign.ps1" }
if ((Get-Item $apk).LastWriteTime -lt (Get-Item (Join-Path $root 'apps\android\app\build.gradle')).LastWriteTime) {
    throw 'Redline.apk старше build.gradle — пересоберите (sign.ps1), иначе выложится не та версия'
}
$sha = (Get-FileHash $apk -Algorithm SHA256).Hash.ToLower()
$file = "redline-$code.apk"
$json = [ordered]@{ versionCode = $code; versionName = $name; apk = $file; sha256 = $sha; notes = $Notes } | ConvertTo-Json -Compress
$tmp = Join-Path $env:TEMP 'redline-latest.json'
[IO.File]::WriteAllText($tmp, $json, (New-Object Text.UTF8Encoding $false))

$dir = '/opt/redline/deploy/downloads/android'
ssh home "mkdir -p $dir"
scp $apk "home:$dir/$file"
if ($LASTEXITCODE -ne 0) { throw 'scp APK не удался' }
# сначала APK, потом latest.json — приложение не увидит версию, которой ещё нет
scp $tmp "home:$dir/latest.json.new"
ssh home "mv $dir/latest.json.new $dir/latest.json && sha256sum $dir/$file"
if ($Download) { ssh home "cp $dir/$file /opt/redline/deploy/downloads/redline.apk" }
"Выложено: $name ($code), sha256 $sha"
