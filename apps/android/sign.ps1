# Сборка и подпись release APK ключом redline-chat.jks (тем же, что у прежнего TWA —
# поэтому новое приложение ставится поверх старого). Пароль ключа спросит apksigner.
$ErrorActionPreference = 'Stop'
$env:JAVA_HOME = Join-Path $env:LOCALAPPDATA 'Programs\jdk-17.0.21.1+2'
# SDK ставился из приложения Claude, поэтому Windows держит его в папке пакета Claude, а не в обычном LocalAppData
$env:ANDROID_HOME = @(
    (Join-Path $env:LOCALAPPDATA 'Android\Sdk'),
    'C:\Users\Hunter\AppData\Local\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Local\Android\Sdk'
) | Where-Object { Test-Path (Join-Path $_ 'build-tools\35.0.0') } | Select-Object -First 1
if (-not $env:ANDROID_HOME) { throw 'Не найден Android SDK (build-tools 35.0.0)' }
# прокси Happ для загрузки зависимостей; через GRADLE_OPTS, т.к. PowerShell 5.1 ломает аргументы -Dx.y=z
$env:GRADLE_OPTS = '-Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=10809 -Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=10809'
$java = Join-Path $env:JAVA_HOME 'bin\java.exe'
$tools = Join-Path $env:ANDROID_HOME 'build-tools\35.0.0'
$signer = Join-Path $PSScriptRoot 'tools\apksigner.jar'
$ks = Join-Path $env:USERPROFILE 'keys\redline-chat.jks'

Push-Location $PSScriptRoot
try {
    & .\gradlew.bat --no-daemon assembleRelease
    if ($LASTEXITCODE -ne 0) { throw 'Сборка не удалась' }
} finally { Pop-Location }

$unsigned = Join-Path $PSScriptRoot 'app\build\outputs\apk\release\app-release-unsigned.apk'
$aligned = Join-Path $PSScriptRoot 'app-release-aligned.apk'
$out = Join-Path $PSScriptRoot 'Redline.apk'
foreach ($f in $java, $signer, $ks, $unsigned) { '{0}  {1}' -f (Test-Path -LiteralPath $f), $f }
& (Join-Path $tools 'zipalign.exe') -f -p 4 $unsigned $aligned
if ($LASTEXITCODE -ne 0) { throw 'zipalign не удался' }
# пароль ключа из ~\keys\redline-chat.pass (вне git), если файла нет — apksigner спросит сам
$pass = Join-Path $env:USERPROFILE 'keys\redline-chat.pass'
$passArgs = if (Test-Path -LiteralPath $pass) { @('--ks-pass', "file:$pass", '--key-pass', "file:$pass") } else { @() }
& $java -jar $signer sign --ks $ks --ks-key-alias redline @passArgs --out $out $aligned
if ($LASTEXITCODE -ne 0) { throw 'Подпись не удалась' }
& $java -jar $signer verify --print-certs $out | Select-String 'SHA-256'
"Готово: $out"