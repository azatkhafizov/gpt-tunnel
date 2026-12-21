# GPT Tunnel

Десктопное приложение для ChatGPT на Electron: открывает `https://chatgpt.com/` в отдельном окне и умеет направлять его трафик через HTTP/HTTPS/SOCKS-прокси, VLESS, VMess, Trojan, Shadowsocks или готовый JSON-конфиг Xray. При закрытии окна приложение сворачивается в системный трей и продолжает работать.

![Интерфейс GPT Tunnel](docs/screenshot.png)

> Проект не связан с OpenAI или XTLS. ChatGPT — товарный знак OpenAI; Xray-core распространяется под собственной лицензией (MPL-2.0).

## Возможности

- **Окно ChatGPT** с собственной сессией `persist:chatgpt`: cookies и вход сохраняются между запусками.
- **Трей**: закрытие окна ChatGPT или окна настроек скрывает его; приложение остаётся в трее. Выход — через меню трея, `Приложение → Выход` или `Ctrl+Q`.
- **Профили подключений**:
  - HTTP / HTTPS-прокси;
  - SOCKS5 / SOCKS4-прокси (включая авторизацию по логину и паролю);
  - VLESS (TLS, Reality, постквантовая проверка Reality `pqv` → `mldsa65Verify`, `flow=xtls-rprx-vision`, VLESS Encryption, транспорты `tcp`, `ws`, `grpc`, `httpupgrade`, `xhttp`, `kcp`);
  - VMess (`vmess://` Base64 JSON; `tcp`, `ws`, `grpc`, `httpupgrade`, `xhttp`, `kcp`, TLS);
  - Trojan (TLS по умолчанию, те же транспорты);
  - Shadowsocks (SIP002 и старый формат Base64, без плагинов);
  - произвольный **Xray JSON**.
- **Быстрое переключение** между «Без прокси», «Системный прокси» и любым профилем — из окна настроек или из меню трея.
- **Xray-core**: встроенный бинарник (если он есть в `vendor/xray` или `resources/bin`), автоматическая загрузка официального релиза с GitHub по кнопке или выбор собственного файла.
- **Автозапуск при входе в систему** (в трей): XDG autostart на Linux, Login Items на Windows/macOS.
- **Безопасные отказы**: при ошибке запуска Xray или его падении трафик ChatGPT не уходит молча напрямую — сессия переводится на заведомо недоступный локальный порт до переподключения.
- **Изоляция**: прокси применяется только к сессии окна ChatGPT. Окно настроек, другие приложения и системный прокси не затрагиваются.
- **Безопасность**: `contextIsolation`, `sandbox`, `nodeIntegration: false` для ChatGPT и окна настроек, строгий CSP у локального интерфейса, проверка отправителя IPC, белый список OAuth-попапов, внешние ссылки открываются в браузере.

## Готовые сборки

Готовые файлы публикуются в [GitHub Releases](https://github.com/azatkhafizov/gpt-tunnel/releases/latest):

- **Linux x64**: `gpt-tunnel-1.0.0-x86_64.AppImage` и `gpt-tunnel-1.0.0-amd64.deb`;
- **Windows x64**: `gpt-tunnel-setup-1.0.0-x64.exe` (NSIS-установщик, без подписи кода).

Установка `.deb`:

```bash
sudo apt install ./gpt-tunnel-1.0.0-amd64.deb
```

## Быстрый старт

Требования: Node.js 22.5+ (проверено на Node 22.23), npm. Для Linux нужен обычный графический сеанс X11/Wayland. Для входа через Google также нужен установленный Chrome, Microsoft Edge, Brave или Chromium (обычная установка, не Flatpak).

```bash
npm install

# Необязательно: положить Xray-core в vendor/xray (потом он попадёт в сборку).
# Без этого шага приложение сможет скачать Xray-core из интерфейса.
npm run download-xray

npm start
```

При первом запуске открывается окно управления прокси. Нажмите **«Добавить подключение»**, вставьте ссылку или заполните поля HTTP/SOCKS-прокси, сохраните — профиль сразу подключится. Кнопка **«Открыть ChatGPT»** скрывает менеджер и открывает окно ChatGPT.

Если в вашем окружении Electron не стартует из-за sandbox (например, запуск в контейнере или от root):

```bash
npm run start:no-sandbox
```

## Поддерживаемые форматы

Вкладка **«Ссылка / JSON»** принимает строку, формат определяется автоматически; под полем сразу показывается распознанный тип и сводка.

| Тип | Пример входа | Примечания |
| --- | --- | --- |
| VLESS | `vless://<uuid>@server:443?type=ws&security=tls&sni=example.com&path=%2Fws#Имя` | Reality: `security=reality&pbk=...&sid=...&fp=chrome&spx=%2F`; постквантовая проверка Reality: `pqv=...`; XHTTP: `type=xhttp&mode=auto&extra=...` |
| VMess | `vmess://<base64(JSON)>` | Стандартный формат v2rayN: `add`, `port`, `id`, `aid`, `scy`, `net`, `type`, `host`, `path`, `tls`, `sni`, `alpn`, `fp`, `ps` |
| Trojan | `trojan://password@server:443?security=tls&sni=example.com&type=grpc&serviceName=svc#Имя` | Если `security` не указан, используется TLS |
| Shadowsocks | `ss://<base64(method:password)>@server:8388#Имя` | Также понимает `ss://method:password@server:port` и старый `ss://<base64(method:password@server:port)>` |
| HTTP/HTTPS | `http://user:pass@proxy.example.com:8080` | `https://` означает HTTPS-прокси (TLS до прокси), а не сайт |
| SOCKS5/SOCKS4 | `socks5://user:pass@proxy.example.com:1080` | `socks://` и `socks5h://` приводятся к `socks5://`; `host:port` без схемы считается HTTP-прокси |
| Xray JSON | `{"outbounds":[{...}], ...}` | Inbounds заменяются на локальный SOCKS5, остальные секции сохраняются |

Вкладка **«HTTP / SOCKS прокси»** — форма для обычного прокси: протокол, хост, порт, необязательные логин и пароль. Из неё собирается та же ссылка.

### Особенности работы с Xray 26

Приложение проверено с **Xray-core 26.11.9**. В этой версии Xray:

- **удалил транспорты `h2` (HTTP/2) и `quic`** — старые ссылки с `type=h2`, `type=http` или `type=quic` отклоняются с подсказкой использовать XHTTP (`type=xhttp`, например `mode=stream-one` для H2);
- **запрещает VLESS без TLS/Reality/VLESS Encryption для публичных адресов** — такие ссылки для `example.com` не запустятся (для `localhost` и приватных сетей 10.x/127.x/172.16–31.x/192.168.x они разрешены). Сообщение об этом показывается до запуска Xray;
- для сгенерированных конфигов приложение блокирует `UDP/443`, чтобы Chromium не зависал на HTTP/3 через SOCKS, а сразу использовал TCP.

### Xray JSON

Поддерживается обычный клиентский конфиг Xray. Приложение:

1. сохраняет ваши `outbounds`, `routing`, `dns`, `log`, `observatory` и другие секции;
2. заменяет `inbounds` на один локальный SOCKS5-вход `127.0.0.1:<свободный порт>` (с sniffing в режиме `routeOnly`);
3. направляет сессию ChatGPT на этот SOCKS5.

Первый элемент `outbounds` становится выходом по умолчанию. Правила маршрутизации, привязанные к тегам старых `inbounds`, после замены inbounds могут не срабатывать; правила по домену/IP/порту продолжают работать.

## Как это устроено

```
┌──────────────────────────────┐        ┌────────────────────────────────────┐
│ Окно ChatGPT                 │        │ Окно настроек (локальный file://)  │
│ persist:chatgpt              │        │ persist:gpt-tunnel-ui, proxy=direct│
└──────────────┬───────────────┘        └───────────────┬────────────────────┘
               │ session.setProxy                       │ IPC (preload)
               ▼                                        ▼
┌──────────────────────────────┐        ┌────────────────────────────────────┐
│ ProxyController              │◄───────│ ProfileStore + IPC + трей          │
│  • HTTP/SOCKS → Chromium     │        │ settings.json (safeStorage)        │
│  • VLESS/... → XrayManager   │        └────────────────────────────────────┘
└──────────────┬───────────────┘
               │ spawn `xray run -c runtime-config.json`
               ▼
┌──────────────────────────────┐
│ Xray-core 26.x               │
│ SOCKS5 127.0.0.1:<port>      │──► VLESS / VMess / Trojan / SS / Xray JSON
└──────────────────────────────┘
```

- Для HTTP/HTTPS/SOCKS-прокси Xray не нужен: Chromium сам подключается к прокси. Логин и пароль передаются через обработчик `app.on('login')` для `isProxy`.
- Для VLESS/VMess/Trojan/Shadowsocks/Xray JSON запускается локальный Xray-core, слушающий только `127.0.0.1` на случайном свободном порту. Порт выбирается заново при каждом подключении.
- После смены прокси все соединения сессии ChatGPT закрываются, а загруженное окно ChatGPT перезагружается.
- **Откат при переключении**: если новый профиль не запустился, приложение возвращает предыдущий активный профиль и показывает ошибку. Если не удалось восстановить и предыдущий (или ошибка возникла при старте/переподключении/падении Xray), сессия переводится на `socks5://127.0.0.1:9` (fail-closed).
- **Падение Xray**: менеджер ловит событие `crash`, переводит ChatGPT в fail-closed и показывает статус «Ошибка». Кнопка «Подключиться» перезапускает Xray.
- **OAuth-попапы**: окна `window.open` для известных доменов авторизации (OpenAI, Apple, Microsoft, Auth0 и др.) открываются в отдельном окне с той же сессией и тем же прокси. Ссылки на `accounts.google.com` обрабатываются отдельным сценарием (см. ниже). Остальные ссылки уходят в системный браузер.

## Вход через Google

Google блокирует вход из встроенных браузеров (Electron/CEF) ошибкой «Возможно, этот браузер или приложение небезопасны» и не показывает поле пароля. Поэтому GPT Tunnel выполняет вход через Google в обычном установленном браузере:

1. Вы нажимаете «Войти» → «Продолжить с Google». Приложение перехватывает редирект на `accounts.google.com` и показывает в окне ChatGPT страницу ожидания `auth-wait.html`.
2. Запускается обычный Chrome / Microsoft Edge / Brave / Chromium **без флагов автоматизации и без отладочного порта** — Google видит его как обычный браузер. Браузер открывается с тем же прокси, что и ChatGPT: для VLESS/VMess/Trojan/Shadowsocks/Xray JSON — через локальный SOCKS5 Xray, для direct/system — напрямую/по системным настройкам.
3. Перед входом в временный профиль браузера переносятся cookies текущей OAuth-сессии ChatGPT/OpenAI из Electron (иначе callback OpenAI отвечает `client_id_not_found_in_session`). Логин и пароль Google вы вводите только в самом браузере; приложение их не видит.
4. После возврата браузера на `chatgpt.com` приложение определяет завершение входа по истории временного профиля, закрывает окно браузера и читает cookies ChatGPT/OpenAI вторым коротким headless-запуском того же браузера с CDP (Google в этот момент уже не участвует). Cookies переносятся в сессию Electron, временный профиль и его cookies удаляются, ChatGPT открывается уже авторизованным.

Если Chrome/Edge/Brave/Chromium не найдены, укажите путь к браузеру в переменной `GPT_TUNNEL_AUTH_BROWSER` (например, `/usr/bin/google-chrome`) или войдите по email и паролю. Brave/Chromium из Flatpak автоматически не определяются.

> Проверено вручную и сквозным тестом: вход в Google-аккаунт из внешнего Chromium через VLESS Reality XHTTP, перенос 36 cookies ChatGPT/OpenAI в Electron, появление авторизованного ChatGPT и сохранение входа после перезапуска приложения.

## Xray-core

Приложение ищет бинарник в таком порядке:

1. путь, выбранный кнопкой **«Выбрать файл»** (настройка `xrayPath`);
2. переменные окружения `GPT_TUNNEL_XRAY_PATH` или `XRAY_BINARY`;
3. `resources/bin/xray` (`xray.exe`) упакованного приложения;
4. `vendor/xray/xray` в режиме разработки;
5. `<userData>/bin/xray` — сюда его скачивает кнопка **«Установить»**;
6. `xray` в `PATH`.

Кнопка **«Установить»** скачивает официальный архив `Xray-<platform>.zip` из [XTLS/Xray-core releases](https://github.com/XTLS/Xray-core/releases/latest), проверяет, что это zip, и распаковывает только `xray(.exe)`, `geoip.dat`, `geosite.dat` и `LICENSE` в `<userData>/bin`. Архив не распаковывается целиком, произвольные пути из него игнорируются.

Для сборки с уже встроенным Xray выполните `npm run download-xray` до `npm run pack` / `npm run dist`: `vendor/xray` копируется в `resources/bin`, а хук `scripts/after-pack.cjs` возвращает бинарнику право на запуск (electron-builder сам его не сохраняет).

## Где хранятся данные

`<userData>` — это:

- Linux: `~/.config/GPT Tunnel/`
- Windows: `%APPDATA%\GPT Tunnel\`
- macOS: `~/Library/Application Support/GPT Tunnel/`

Внутри:

| Путь | Что там |
| --- | --- |
| `settings.json` | профили, активный режим, настройки. Секреты профилей шифруются через Electron `safeStorage` (асинхронный API). Если шифрование ОС недоступно, сохраняются открытым текстом с предупреждением в лог. |
| `xray/runtime-config.json` | сгенерированный конфиг Xray на время работы (права `0600` на POSIX), содержит UUID/пароли. |
| `bin/xray` | Xray-core, скачанный из приложения. |
| `Partitions/chatgpt/` | cookies и кэш окна ChatGPT. |

На Linux без keyring (или в окружении без Secret Service) `safeStorage` может использовать backend `basic_text` — это обфускация, а не стойкое шифрование. Для реальной защиты секретов нужен работающий keyring (GNOME Keyring / KWallet), либо не сохраняйте чувствительные профили на такой машине.

## Трей, окно и горячие клавиши

- Закрытие окна ChatGPT или менеджера скрывает его; приложение остаётся в трее. При первом сворачивании показывается уведомление.
- Клик по значку в трее на Windows открывает ChatGPT; на macOS открывается меню трея; двойной клик открывает ChatGPT.
- Меню трея: статус, «Открыть ChatGPT», «Настройки прокси…», подменю «Подключение» (радио-кнопки для direct/system/профилей), «Переподключить», автозапуск, «Выход».
- Горячие клавиши (когда окно приложения в фокусе): `Ctrl+Shift+P` — настройки прокси, `Ctrl+O` — открыть ChatGPT, `Ctrl+Q` — выход (кроме macOS, там выход в меню приложения).
- Если создать трей в системе не удалось, приложение не зависает невидимым: закрытие последнего окна завершает работу.
- На Linux для отображения значка трея может потребоваться поддержка StatusNotifier/AppIndicator в окружении рабочего стола.

## Тесты

```bash
npm test          # 72 модульных теста (Node test runner), Xray-core не требуется
npm run test:xray # интеграция с настоящим vendor/xray/xray (нужен npm run download-xray)
```

`npm test` покрывает:

- разбор всех форматов ссылок, включая ошибки, IPv6, Base64, Reality, Xray JSON;
- генерацию Xray-конфигов для всех транспортов;
- хранилище профилей: шифрование, перезагрузку, отказы расшифровки, повреждённый файл, откат при ошибках записи;
- `ProxyController`: переключения, откат, fail-closed, падение Xray, `shutdown`;
- внешнюю авторизацию Google: поиск браузера, аргументы запуска без CDP на этапе входа, чтение истории Chromium, преобразование cookies Electron ↔ CDP, импорт cookies;
- поиск и проверку бинарника Xray, загрузку/распаковку архива, автозапуск.

`npm run test:xray` (проверено на Xray-core 26.11.9) прогоняет 17 конфигураций через `xray run -test`, затем реально поднимает Xray со свободным outbound и проверяет HTTP-запрос через локальный SOCKS5, остановку процесса и обработку заведомо некорректного конфига.

Дополнительно вручную проверено на реальных серверах: VLESS Reality TCP, VLESS Reality XHTTP с параметром `pqv` (ML-DSA-65) и VMess XHTTP без TLS. Все три профиля подключаются, HTTPS-трафик через локальный SOCKS5 выходит с IP прокси-сервера, а ChatGPT загружается в окне приложения через VLESS Reality XHTTP.

## Сборка

```bash
npm run pack        # распакованная сборка в dist/ (linux-unpacked / win-unpacked / mac)
npm run dist:linux  # AppImage + deb (x64)
npm run dist:deb    # только .deb
npm run dist:win    # NSIS-установщик (удобнее собирать на Windows)
npm run dist:mac    # DMG (собирать на macOS)
```

Готовые артефакты для Linux:

- `dist/gpt-tunnel-1.0.0-x86_64.AppImage` — переносимый AppImage;
- `dist/gpt-tunnel-1.0.0-amd64.deb` — пакет Debian/Ubuntu/Mint. Установка: `sudo apt install ./dist/gpt-tunnel-1.0.0-amd64.deb` (или `sudo dpkg -i ...`).

В `.deb` уже входят Electron, `resources/bin/xray` (Xray-core 26.11.9), новая иконка, `.desktop`-файл и автозапуск из меню. Репозиторий проекта: [github.com/azatkhafizov/gpt-tunnel](https://github.com/azatkhafizov/gpt-tunnel).

Перед сборкой желательно выполнить `npm run download-xray` для целевой платформы (скрипт понимает `--platform=win32 --arch=x64` и т.п.; но скачанный бинарник попадёт в `vendor/xray` и будет встроен в сборку). Кросс-компиляция Xray под другую ОС не проверялась; для Windows/macOS надёжнее собирать на соответствующей ОС. Для сборки подписанных пакетов добавьте параметры подписи electron-builder.

## Структура проекта

```
src/
  main/
    main.js                    # Electron main: окна, трей, IPC, меню, жизненный цикл
    auto-launch.js             # автозапуск (XDG .desktop / Login Items)
    external-auth.js           # вход через Google в обычном браузере + перенос cookies
    proxy/
      uri.js                   # разбор vless://, vmess://, trojan://, ss://, proxy URL, Xray JSON
      xray-config.js           # генерация Xray JSON: inbound SOCKS + outbound/streamSettings
      xray-binary.js           # поиск и проверка Xray-core
      xray-installer.js        # загрузка и безопасная распаковка официального архива
      xray-manager.js          # запуск/остановка Xray, порт, логи, crash
      profile-store.js         # settings.json, safeStorage, активный профиль
      proxy-controller.js      # применение прокси к сессии, очередь, откат, fail-closed
  preload/
    manager-preload.js         # contextBridge API для локального UI
  renderer/
    manager.html / manager.css / manager.js  # окно управления прокси (без фреймворков)
    auth-wait.html / auth-wait.css           # страница ожидания входа через Google
  shared/constants.js
scripts/
  download-xray.mjs            # скачать Xray-core в vendor/xray
  test-xray-configs.mjs        # интеграционные проверки с реальным Xray
  after-pack.cjs               # chmod +x для встроенного Xray
assets/, build/                # иконки окна, трея и установщика
test/                          # node:test
vendor/xray/                   # сюда скачивается Xray (бинарники в .gitignore)
```

## Ограничения и заметки

- Приложение **не обходит ограничения ChatGPT**: если IP прокси не нравится Cloudflare/OpenAI, страница покажет «Unable to load site» или капчу. Это вопрос качества/региона прокси, а не транспорта.
- Старые транспорты `h2`, `http`, `quic` не поддерживаются, потому что удалены в Xray 26; используйте `xhttp`/`ws`/`grpc`.
- Shadowsocks-плагины (`plugin=v2ray-plugin` и т.п.) не поддерживаются.
- Вход через Google работает через внешний Chromium-браузер (см. раздел выше). Другие OAuth-провайдеры (Apple, Microsoft и т.п.) по-прежнему открываются во встроенном окне и могут блокироваться провайдером — для них используйте вход по email/телефону.
- Для чтения истории Chromium используется встроенный модуль Node.js `node:sqlite` (входит в Electron 45 / Node 22.5+); отдельные пакеты SQLite не требуются.
- TLS-сертификаты не игнорируются глобально; опция `allowInsecure=1` из ссылки передаётся в Xray только для TLS-профилей и отключает проверку сертификата для выбранного сервера.
- Логи Xray (последние 200 строк) доступны в разделе «Журнал Xray»; в них могут быть адреса серверов и домены, но не пароли.

## Лицензия

MIT (см. `LICENSE`). Xray-core не входит в репозиторий и распространяется по лицензии MPL-2.0.
