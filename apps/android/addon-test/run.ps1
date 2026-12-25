# Компиляция и запуск тестов AddonVerifier на обычном JDK
$ErrorActionPreference = 'Stop'
$jdk = "$env:LOCALAPPDATA\Programs\jdk-17.0.21.1+2\bin"
$out = "$env:TEMP\addon-test-classes"
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
New-Item -ItemType Directory -Force $out | Out-Null
& "$jdk\javac.exe" -encoding UTF-8 -d $out "$PSScriptRoot\..\app\src\main\java\surf\redline\chat\addons\AddonVerifier.java" "$PSScriptRoot\AddonVerifierTest.java"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& "$jdk\java.exe" -cp $out AddonVerifierTest @args
exit $LASTEXITCODE
