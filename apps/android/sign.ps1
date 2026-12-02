# Сборка и подпись release APK ключом redline-chat.jks (тем же, что у прежнего TWA —
# поэтому новое приложение ставится поверх старого). Пароль ключа спросит apksigner.
$ErrorActionPreference = 'Stop'
$env:JAVA_HOME = Join-Path $env:LOCALAPPDATA 'Programs\jdk-17.0.21.1+2'
$java = Join-Path $env:JAVA_HOME 'bin\java.exe'
$tools = Join-Path $env:LOCALAPPDATA 'Android\Sdk\build-tools\35.0.0'
$signer = Join-Path $PSScriptRoot 'tools\apksigner.jar'
$ks = Join-Path $env:USERPROFILE 'keys\redline-chat.jks'
$proxy = '-Dhttps.proxyHost=127.0.0.1', '-Dhttps.proxyPort=10809', '-Dhttp.proxyHost=127.0.0.1', '-Dhttp.proxyPort=10809'

Push-Location $PSScriptRoot
try {
    & .\gradlew.bat --no-daemon @proxy assembleRelease
    if ($LASTEXITCODE -ne 0) { throw 'Сборка не удалась' }
} finally { Pop-Location }

$unsigned = Join-Path $PSScriptRoot 'app\build\outputs\apk\release\app-release-unsigned.apk'
$aligned = Join-Path $PSScriptRoot 'app-release-aligned.apk'
$out = Join-Path $PSScriptRoot 'Redline.apk'
foreach ($p in $java, $signer, $ks, $unsigned) { '{0}  {1}' -f (Test-Path -LiteralPath $p), $p }
& (Join-Path $tools 'zipalign.exe') -f -p 4 $unsigned $aligned
& $java -jar $signer sign --ks $ks --ks-key-alias redline --out $out $aligned
if ($LASTEXITCODE -eq 0) { & $java -jar $signer verify --print-certs $out | Select-String 'SHA-256' }
