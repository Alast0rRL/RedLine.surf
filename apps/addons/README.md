# Дополнения приложения Redline (с 2.0.16)

Один APK для всех. Раздел «Настройки → Дополнения» виден владельцу; список и пакеты отдаёт **только сервер**
и **только владельцу**: `https://home.redline.surf/addons/` стоит за Redline ID (`forward_auth`) и проверкой
`Remote-User admin` в Caddy. Без входа — 302 на страницу входа, не владельцу — 403. Скрытая кнопка в клиенте
защитой не считается.

## Как устроено
- `home/` — исходник дополнения «Redline Home»: `addon.txt` (описание без строк `file=`) и `icon.svg`.
- Пакет — zip: `manifest.txt` (format, id, version, name, description, start, host, media, file=путь sha256),
  `manifest.sig` (ECDSA P-256 / SHA-256 поверх байтов manifest.txt, base64), файлы.
- **Скачанный код не выполняется.** Home грузится живой страницей с `start` (она и так за Redline ID);
  пакет задаёт только адрес, разрешённые хосты (`host`) и где можно камеру/микрофон (`media`).
- Проверка — нативно (`apps/android/.../addons/AddonVerifier.java`): подпись, хеши всех файлов, лишние файлы,
  символические ссылки, выход путей из папки при распаковке, лимиты размера; известные id — только `home`;
  версия не ниже уже стоявшей (откат запрещён). Проверка при установке и перед каждым открытием окна.
- Окно дополнения — `AddonActivity`: своя WebView **без** `RedlineNative`, навигация только по хостам из
  манифеста (остальное — во внешнем браузере), своя задача в «Недавних» (чтобы переключиться в чат и
  подтвердить вход числом).
- Публичный ключ зашит в `Addons.kt`. Приватный — только на ПК владельца:
  `C:\Users\Hunter\keys\redline-addons-p256.pem` (не в git, на сервер не копируется).

## Собрать и выложить пакет
```powershell
node scripts/addons/build-addon.mjs apps/addons/home ..\addons-out\home-<версия>.zip --key $env:USERPROFILE\keys\redline-addons-p256.pem
```
Поднять `version=` в `home/addon.txt` для каждой новой версии. На сервер в `/opt/redline-addons/public/`:
пакет, `index.json` (`{"addons":[{"id","name","description","version","package","sha256"}]}`, sha256 — zip),
`done.html` и `index.html` из `store/`. Раздаёт `redline-addons.service` (127.0.0.1:8797), маршрут Caddy —
`deploy/Caddyfile.addons.snippet` (вставить в блок `home.redline.surf` перед последним `handle`).

## Проверки
`apps/android/addon-test/run.ps1 [zip spki id]` — тесты проверяльщика на JDK без Android: верный пакет,
изменённый файл, лишний файл, изменённый манифест, чужой ключ, неизвестный id, чужой хост, zip-slip.
