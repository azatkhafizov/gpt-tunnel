# Xray-core

В этой папке может лежать бинарник Xray-core для вашей платформы. Он не хранится в репозитории.

Скачать официальный архив Xray-core:

```bash
npm run download-xray
```

Скрипт положит сюда `xray` (или `xray.exe`), `geoip.dat`, `geosite.dat` и `LICENSE`.
В режиме разработки приложение берёт бинарник отсюда, а `npm run pack` / `npm run dist`
копирует его в `resources/bin` готового приложения.

Если файла здесь нет, приложение предложит скачать Xray-core при первом подключении
VLESS / VMess / Trojan / Shadowsocks / Xray JSON или позволит выбрать свой бинарник.
