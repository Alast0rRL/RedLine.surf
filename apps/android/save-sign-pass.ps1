# Один раз сохранить пароль ключа подписи в ~\keys\redline-chat.pass — дальше sign.ps1 подписывает без вопросов.
$p = Read-Host 'Пароль ключа redline-chat.jks' -AsSecureString
$plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($p))
$file = Join-Path $env:USERPROFILE 'keys\redline-chat.pass'
[IO.File]::WriteAllText($file, $plain, (New-Object Text.UTF8Encoding $false))
# доступ только текущему пользователю
icacls $file /inheritance:r /grant:r "${env:USERNAME}:F" | Out-Null
"Сохранено: $file"
