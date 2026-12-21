'use strict';

const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  ipcMain,
  dialog,
  shell,
  session,
  Notification,
  safeStorage
} = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  APP_NAME,
  CHATGPT_URL,
  CHATGPT_PARTITION,
  MANAGER_PARTITION,
  TYPE_LABELS,
  ACTIVE_DIRECT,
  ACTIVE_SYSTEM
} = require('../shared/constants');
const { ProfileStore } = require('./proxy/profile-store');
const { parseProfileSecret } = require('./proxy/uri');
const { resolveXrayBinary, probeXrayBinary } = require('./proxy/xray-binary');
const { installXray } = require('./proxy/xray-installer');
const { ProxyController } = require('./proxy/proxy-controller');
const { applyAutoLaunch } = require('./auto-launch');
const { findAuthBrowser, runExternalAuth, replaceSessionCookies } = require('./external-auth');

app.setName(APP_NAME);

const MANAGER_HTML = path.resolve(__dirname, '../renderer/manager.html');
const MANAGER_URL = pathToFileURL(MANAGER_HTML).toString();
const AUTH_WAITING_HTML = path.resolve(__dirname, '../renderer/auth-wait.html');

const IN_APP_HOSTS = ['chatgpt.com', 'openai.com'];
const POPUP_ALLOWED_SUFFIXES = [
  'chatgpt.com',
  'openai.com',
  'google.com',
  'gstatic.com',
  'googleusercontent.com',
  'appleid.apple.com',
  'apple.com',
  'icloud.com',
  'microsoftonline.com',
  'microsoft.com',
  'live.com',
  'outlook.com',
  'auth0.com',
  'okta.com',
  'facebook.com',
  'github.com',
  'cloudflare.com',
  'challenges.cloudflare.com',
  'stripe.com',
  'paypal.com',
  'arkoselabs.com',
  'hcaptcha.com',
  'recaptcha.net',
  'funcaptcha.com'
];
const ALLOWED_PERMISSIONS = new Set([
  'notifications',
  'media',
  'clipboard-sanitized-write',
  'fullscreen',
  'pointerLock',
  'speaker-selection'
]);

let store = null;
let controller = null;
let chatWindow = null;
let managerWindow = null;
let tray = null;
let xrayInfo = { available: false, version: null, path: null, source: null, managed: false };
let isQuitting = false;
let quitPhase = 'idle';
let startHidden = false;
let proxyReady = null;
let startupDone = false;
let chatRequested = false;
let hiddenNotificationShown = false;
let statePushTimer = null;
let installInProgress = false;
let externalAuthInProgress = false;
let externalAuthAbortController = null;

function hostMatches(hostname, suffix) {
  const host = String(hostname || '').toLowerCase();
  const base = String(suffix || '').toLowerCase();
  return host === base || host.endsWith(`.${base}`);
}

function isOpenAiHost(hostname) {
  return IN_APP_HOSTS.some((suffix) => hostMatches(hostname, suffix));
}

function isInAppNavigation(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:' && isOpenAiHost(url.hostname);
  } catch {
    return false;
  }
}

function isAllowedPopupUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:' && POPUP_ALLOWED_SUFFIXES.some((suffix) => hostMatches(url.hostname, suffix));
  } catch {
    return false;
  }
}

function isGoogleAuthUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:' && url.hostname === 'accounts.google.com';
  } catch {
    return false;
  }
}

function showAppNotification(title, body, { silent = false } = {}) {
  if (!Notification.isSupported()) return;
  try {
    new Notification({
      title,
      body: String(body || '').slice(0, 400),
      icon: getAppIconImage() || undefined,
      silent
    }).show();
  } catch {
    // Уведомления могут быть недоступны в некоторых окружениях.
  }
}

function openExternalSafe(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (['https:', 'http:', 'mailto:'].includes(url.protocol)) {
      shell.openExternal(url.toString()).catch(() => {});
    }
  } catch {
    // Некорректная или потенциально опасная ссылка — игнорируем.
  }
}

function getAppIconImage() {
  const iconPath = path.join(app.getAppPath(), 'assets', 'icon.png');
  const image = nativeImage.createFromPath(iconPath);
  return image.isEmpty() ? null : image;
}

function getTrayImage() {
  const isMac = process.platform === 'darwin';
  const iconPath = path.join(app.getAppPath(), 'assets', isMac ? 'trayTemplate.png' : 'tray.png');
  let image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) {
    const fallback = getAppIconImage();
    image = fallback ? fallback.resize({ width: 16, height: 16 }) : nativeImage.createEmpty();
  }
  if (isMac && !image.isEmpty()) image.setTemplateImage(true);
  return image;
}

function buildUserAgent() {
  const chromeVersion = process.versions.chrome || '130.0.0.0';
  const platformToken = process.platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : process.platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
}

function xrayBinaryOptions() {
  return {
    settingsPath: store ? store.state.settings.xrayPath : '',
    resourcesPath: app.isPackaged ? process.resourcesPath : '',
    projectRoot: app.isPackaged ? '' : app.getAppPath(),
    userDataPath: app.getPath('userData')
  };
}

function resolveBinaryForController() {
  return resolveXrayBinary(xrayBinaryOptions());
}

async function refreshXrayInfo() {
  const resolved = resolveXrayBinary(xrayBinaryOptions());
  if (!resolved) {
    xrayInfo = { available: false, version: null, path: null, source: null, managed: false };
    return xrayInfo;
  }
  try {
    const probed = await probeXrayBinary(resolved.path);
    xrayInfo = {
      available: true,
      version: probed.version,
      path: resolved.path,
      source: resolved.source,
      managed: resolved.managed
    };
  } catch (error) {
    xrayInfo = {
      available: false,
      version: null,
      path: resolved.path,
      source: resolved.source,
      managed: resolved.managed,
      error: error.message
    };
  }
  return xrayInfo;
}

function profileNeedsXray(type) {
  return ['vless', 'vmess', 'trojan', 'shadowsocks', 'xray-json'].includes(type);
}

function configureChatSession(chatSession) {
  chatSession.setUserAgent(buildUserAgent());
  const trustedOrigin = (rawUrl) => {
    try {
      const url = new URL(rawUrl);
      return url.protocol === 'https:' && isOpenAiHost(url.hostname);
    } catch {
      return false;
    }
  };

  chatSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const origin = details?.requestingUrl || (webContents && !webContents.isDestroyed() ? webContents.getURL() : '');
    callback(trustedOrigin(origin) && ALLOWED_PERMISSIONS.has(permission));
  });
  chatSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    return trustedOrigin(requestingOrigin) && ALLOWED_PERMISSIONS.has(permission);
  });
}

function createWindowOpenHandler(ownerWindow) {
  return ({ url }) => {
    if (isGoogleAuthUrl(url)) {
      startExternalGoogleAuth(url).catch(() => {});
      return { action: 'deny' };
    }
    if (isAllowedPopupUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 540,
          height: 720,
          minWidth: 380,
          minHeight: 520,
          show: true,
          autoHideMenuBar: true,
          backgroundColor: '#ffffff',
          parent: ownerWindow && !ownerWindow.isDestroyed() ? ownerWindow : undefined,
          webPreferences: {
            partition: CHATGPT_PARTITION,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: true
          }
        }
      };
    }
    openExternalSafe(url);
    return { action: 'deny' };
  };
}

function attachPopupPolicy(contents, ownerWindow) {
  contents.setWindowOpenHandler(createWindowOpenHandler(ownerWindow));
  contents.on('will-navigate', (details, legacyUrl) => {
    const url = details?.url || legacyUrl;
    if (isGoogleAuthUrl(url)) {
      details.preventDefault();
      startExternalGoogleAuth(url).catch(() => {});
      return;
    }
    if (!isAllowedPopupUrl(url)) {
      details.preventDefault();
      openExternalSafe(url);
    }
  });
  contents.on('will-redirect', (details, legacyUrl, _isInPlace, legacyIsMainFrame) => {
    const url = details?.url || legacyUrl;
    const isMainFrame = typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : legacyIsMainFrame !== false;
    if (isMainFrame && isGoogleAuthUrl(url)) {
      details.preventDefault();
      startExternalGoogleAuth(url).catch(() => {});
    }
  });
  contents.on('did-navigate', (_event, url) => {
    if (isGoogleAuthUrl(url)) startExternalGoogleAuth(url).catch(() => {});
  });
}

function createChatWindow() {
  chatWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 920,
    minHeight: 620,
    title: 'ChatGPT',
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#212121',
    icon: getAppIconImage() || undefined,
    webPreferences: {
      partition: CHATGPT_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true
    }
  });

  const win = chatWindow;
  win.setMenuBarVisibility(false);

  win.webContents.setWindowOpenHandler(createWindowOpenHandler(win));
  win.webContents.on('will-navigate', (details, legacyUrl, _isInPlace, legacyIsMainFrame) => {
    const url = details?.url || legacyUrl;
    const isMainFrame = typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : legacyIsMainFrame !== false;
    if (!isMainFrame) return;
    if (isGoogleAuthUrl(url)) {
      details.preventDefault();
      startExternalGoogleAuth(url).catch(() => {});
      return;
    }
    if (!isInAppNavigation(url)) {
      details.preventDefault();
      openExternalSafe(url);
    }
  });
  win.webContents.on('will-redirect', (details, legacyUrl, _isInPlace, legacyIsMainFrame) => {
    const url = details?.url || legacyUrl;
    const isMainFrame = typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : legacyIsMainFrame !== false;
    if (isMainFrame && isGoogleAuthUrl(url)) {
      details.preventDefault();
      startExternalGoogleAuth(url).catch(() => {});
    }
  });
  win.webContents.on('did-navigate', (_event, url) => {
    if (isGoogleAuthUrl(url)) startExternalGoogleAuth(url).catch(() => {});
  });
  win.webContents.on('did-create-window', (childWindow) => {
    if (!childWindow || childWindow.isDestroyed()) return;
    childWindow.setMenuBarVisibility(false);
    attachPopupPolicy(childWindow.webContents, childWindow);
  });
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) {
      console.warn(`[chat] Не удалось загрузить ${validatedURL || CHATGPT_URL}: ${errorDescription} (${errorCode})`);
    }
  });

  win.on('close', (event) => {
    if (!isQuitting && tray && !tray.isDestroyed()) {
      event.preventDefault();
      win.hide();
      notifyMinimizedToTray();
    }
  });
  win.on('closed', () => {
    if (chatWindow === win) {
      chatWindow = null;
      chatRequested = false;
    }
  });

  return win;
}

function notifyMinimizedToTray() {
  if (hiddenNotificationShown || startHidden || isQuitting) return;
  hiddenNotificationShown = true;
  if (!Notification.isSupported()) return;
  try {
    new Notification({
      title: APP_NAME,
      body: 'Приложение свёрнуто в трей и продолжает работать. Открыть его можно через значок в трее.',
      icon: getAppIconImage() || undefined,
      silent: true
    }).show();
  } catch {
    // Уведомления могут быть недоступны в некоторых окружениях.
  }
}

async function showChatWindow() {
  if (isQuitting) return;
  if (proxyReady) {
    try {
      await proxyReady;
    } catch {
      // Ошибки уже отражены в статусе; окно всё равно можно открыть.
    }
  }
  if (isQuitting) return;
  if (!chatWindow || chatWindow.isDestroyed()) createChatWindow();
  const win = chatWindow;
  if (!win) return;

  if (!chatRequested) {
    chatRequested = true;
    win.loadURL(CHATGPT_URL).catch((error) => {
      if (error && error.code !== 'ERR_ABORTED') console.warn('[chat] loadURL:', error.message);
    });
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function reloadChatIfLoaded() {
  if (!chatWindow || chatWindow.isDestroyed() || !chatRequested) return;
  try {
    const contents = chatWindow.webContents;
    if (contents.isLoading()) contents.stop();
    contents.reload();
  } catch {
    // Окно могло закрыться в момент переключения.
  }
}

async function startExternalGoogleAuth(authUrl) {
  if (externalAuthInProgress || isQuitting) return;
  if (!isGoogleAuthUrl(authUrl)) return;

  externalAuthInProgress = true;
  const abortController = new AbortController();
  externalAuthAbortController = abortController;
  const browser = findAuthBrowser();

  // Этот код вызывается из обработчиков will-navigate/will-redirect.
  // Даём событию завершиться, прежде чем запускать навигацию на страницу ожидания.
  await new Promise((resolve) => setImmediate(resolve));

  try {
    if (chatWindow && !chatWindow.isDestroyed()) {
      chatWindow.loadFile(AUTH_WAITING_HTML).catch((error) => {
        console.warn('[auth] Не удалось показать страницу ожидания входа:', error.message);
      });
      if (chatWindow.isMinimized()) chatWindow.restore();
      chatWindow.show();
      chatWindow.focus();
    }

    showAppNotification(
      'Вход через Google',
      'Продолжите вход в открывшемся окне браузера. После входа ChatGPT откроется в приложении автоматически.'
    );

    const proxyRules = controller ? controller.getExternalBrowserProxyRules() : '';
    const chatSession = session.fromPartition(CHATGPT_PARTITION);
    let seedCookies = [];
    try {
      // Сессия OAuth (state/client_id) создаётся в Electron при редиректе
      // auth.openai.com/oauth/authorize. Переносим её cookies в браузер,
      // иначе callback OpenAI ответит client_id_not_found_in_session.
      seedCookies = await chatSession.cookies.get({});
    } catch (error) {
      console.warn('[auth] Не удалось прочитать cookies текущей сессии:', error.message);
    }

    const result = await runExternalAuth({
      authUrl,
      browser,
      profileDir: path.join(app.getPath('userData'), 'auth-browser-profile'),
      proxyRules,
      signal: abortController.signal,
      seedCookies
    });

    const sync = await replaceSessionCookies(chatSession, result.cookies);
    if (!sync.imported) {
      const error = new Error('Браузер завершил вход, но не удалось перенести cookies ChatGPT. Попробуйте повторить вход или использовать вход по паролю.');
      error.code = 'AUTH_COOKIES_EMPTY';
      throw error;
    }

    console.log(`[auth] Вход через Google завершён (${result.browserName}), cookies перенесено: ${sync.imported}${sync.errors.length ? `, предупреждений: ${sync.errors.length}` : ''}.`);

    if (chatWindow && !chatWindow.isDestroyed()) {
      chatRequested = true;
      if (chatWindow.isMinimized()) chatWindow.restore();
      chatWindow.show();
      chatWindow.focus();
      chatWindow.loadURL(CHATGPT_URL).catch((error) => {
        if (error && error.code !== 'ERR_ABORTED') console.warn('[auth] Не удалось открыть ChatGPT после входа:', error.message);
      });
    }

    showAppNotification('Вход выполнен', 'Google-аккаунт подключён. ChatGPT открыт в приложении.');
  } catch (error) {
    const cancelled = error?.code === 'AUTH_CANCELLED' || abortController.signal.aborted;
    if (cancelled) console.log('[auth] Вход через Google отменён.');
    else console.warn('[auth] Не удалось войти через Google:', error?.message || error);

    if (!isQuitting && chatWindow && !chatWindow.isDestroyed()) {
      try {
        await chatWindow.loadURL(CHATGPT_URL);
        chatWindow.show();
      } catch {
        // Окно могло закрыться во время выхода.
      }
    }
    if (!cancelled && !isQuitting) {
      showAppNotification('Не удалось войти через Google', String(error?.message || 'Попробуйте ещё раз.').slice(0, 300));
    }
  } finally {
    if (externalAuthAbortController === abortController) externalAuthAbortController = null;
    externalAuthInProgress = false;
  }
}

function createManagerWindow() {
  managerWindow = new BrowserWindow({
    width: 1140,
    height: 820,
    minWidth: 900,
    minHeight: 640,
    title: `${APP_NAME} — управление прокси`,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#070b17',
    icon: getAppIconImage() || undefined,
    webPreferences: {
      partition: MANAGER_PARTITION,
      preload: path.join(__dirname, '../preload/manager-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  const win = managerWindow;
  win.setMenuBarVisibility(false);
  win.loadFile(MANAGER_HTML).catch((error) => console.error('[manager] loadFile:', error.message));

  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url.split('#')[0] !== MANAGER_URL) {
      event.preventDefault();
      openExternalSafe(url);
    }
  });
  win.webContents.on('did-finish-load', () => {
    pushStateNow();
  });

  win.on('close', (event) => {
    if (!isQuitting && tray && !tray.isDestroyed()) {
      event.preventDefault();
      win.hide();
      notifyMinimizedToTray();
    }
  });
  win.on('closed', () => {
    if (managerWindow === win) managerWindow = null;
  });

  return win;
}

function showManagerWindow() {
  if (isQuitting) return;
  if (!managerWindow || managerWindow.isDestroyed()) createManagerWindow();
  if (!managerWindow) return;
  if (managerWindow.isMinimized()) managerWindow.restore();
  managerWindow.show();
  managerWindow.focus();
  scheduleStatePush(30);
}

function buildStatePayload() {
  return {
    store: store ? store.getPublicState() : null,
    status: controller ? controller.getStatus() : null,
    xray: { ...xrayInfo },
    logs: controller ? controller.getLogs() : [],
    app: {
      name: APP_NAME,
      version: app.getVersion(),
      platform: process.platform,
      isPackaged: app.isPackaged
    }
  };
}

function pushStateNow() {
  if (!managerWindow || managerWindow.isDestroyed()) return;
  try {
    managerWindow.webContents.send('state', buildStatePayload());
  } catch {
    // Окно могло быть закрыто во время отправки.
  }
}

function scheduleStatePush(delay = 0) {
  if (delay <= 0) {
    pushStateNow();
    return;
  }
  if (statePushTimer) clearTimeout(statePushTimer);
  statePushTimer = setTimeout(() => {
    statePushTimer = null;
    pushStateNow();
  }, delay);
}

function phaseLabel(status) {
  if (!status) return 'Ожидание';
  if (status.phase === 'connected') return 'Подключено';
  if (status.phase === 'connecting') return 'Подключение…';
  if (status.phase === 'error') return 'Ошибка подключения';
  return 'Ожидание';
}

function connectionSummary(status) {
  if (!status) return 'Инициализация…';
  if (status.phase === 'connected') {
    if (status.activeId === ACTIVE_DIRECT) return 'Без прокси — напрямую';
    if (status.activeId === ACTIVE_SYSTEM) return 'Системный прокси';
    const endpoint = status.engine === 'xray' && status.localPort ? ` · локальный SOCKS5 :${status.localPort}` : '';
    return `${status.activeName}${endpoint}`;
  }
  if (status.phase === 'connecting') return `${status.activeName}…`;
  if (status.phase === 'error') return `${status.activeName}: ${status.error?.message || 'ошибка'}`;
  return 'Ожидание';
}

function buildTrayMenu() {
  const storeState = store.getPublicState();
  const status = controller.getStatus();
  const activeId = storeState.activeId;

  const connectionItems = [
    {
      label: 'Без прокси',
      type: 'radio',
      checked: activeId === ACTIVE_DIRECT,
      click: () => activateFromTray(ACTIVE_DIRECT)
    },
    {
      label: 'Системный прокси',
      type: 'radio',
      checked: activeId === ACTIVE_SYSTEM,
      click: () => activateFromTray(ACTIVE_SYSTEM)
    }
  ];

  if (storeState.profiles.length > 0) connectionItems.push({ type: 'separator' });
  for (const profile of storeState.profiles) {
    const typeLabel = TYPE_LABELS[profile.type] || profile.type;
    connectionItems.push({
      label: `${profile.name} (${typeLabel})${profile.secretError ? ' — ошибка данных' : ''}`,
      type: 'radio',
      checked: activeId === profile.id,
      click: () => activateFromTray(profile.id)
    });
  }

  const template = [
    { label: `${APP_NAME} — ${phaseLabel(status)}`, enabled: false },
    { label: truncateMenuLabel(connectionSummary(status), 90), enabled: false },
    { type: 'separator' },
    { label: 'Открыть ChatGPT', click: () => { showChatWindow().catch(() => {}); } },
    { label: 'Настройки прокси…', click: () => showManagerWindow() },
    { label: 'Подключение', submenu: connectionItems },
    {
      label: 'Переподключить',
      enabled: Boolean(activeId !== ACTIVE_DIRECT && activeId !== ACTIVE_SYSTEM && status.phase !== 'connecting'),
      click: () => reconnectFromTray()
    },
    { type: 'separator' },
    {
      label: 'Запускать при входе в систему',
      type: 'checkbox',
      checked: Boolean(storeState.settings.launchAtLogin),
      click: (item) => {
        updateAutoLaunch(item.checked).catch((error) => notifyTrayError(error));
      }
    },
    { type: 'separator' },
    { label: 'Выход', click: () => app.quit() }
  ];

  return Menu.buildFromTemplate(template);
}

function truncateMenuLabel(text, maxLength) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  try {
    tray.setContextMenu(buildTrayMenu());
    tray.setToolTip(`${APP_NAME} — ${connectionSummary(controller.getStatus())}`.slice(0, 120));
  } catch (error) {
    console.warn('[tray] Не удалось обновить меню:', error.message);
  }
}

function notifyTrayError(error) {
  showAppNotification(APP_NAME, String(error?.message || 'Произошла ошибка').slice(0, 240));
}

function activateFromTray(id) {
  controller.activate(id).catch((error) => {
    notifyTrayError(error);
    refreshTrayMenu();
  });
}

function reconnectFromTray() {
  controller.reconnect().catch((error) => {
    notifyTrayError(error);
    refreshTrayMenu();
  });
}

function createTray() {
  try {
    tray = new Tray(getTrayImage());
    tray.setToolTip(`${APP_NAME} — ChatGPT через прокси`);
    tray.setContextMenu(buildTrayMenu());

    tray.on('click', () => {
      if (process.platform === 'win32') showChatWindow().catch(() => {});
    });
    tray.on('double-click', () => {
      showChatWindow().catch(() => {});
    });
  } catch (error) {
    tray = null;
    console.warn('[tray] Не удалось создать значок в трее. Приложение будет закрываться обычным образом:', error.message);
  }
}

function buildAppMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [{
          label: APP_NAME,
          submenu: [
            { role: 'about', label: `О программе ${APP_NAME}` },
            { type: 'separator' },
            { role: 'hide', label: 'Скрыть' },
            { role: 'hideOthers', label: 'Скрыть остальные' },
            { role: 'unhide', label: 'Показать все' },
            { type: 'separator' },
            { label: 'Выход', click: () => app.quit() }
          ]
        }]
      : []),
    {
      label: 'Приложение',
      submenu: [
        { label: 'Открыть ChatGPT', accelerator: 'CmdOrCtrl+O', click: () => { showChatWindow().catch(() => {}); } },
        { label: 'Настройки прокси…', accelerator: 'CmdOrCtrl+Shift+P', click: () => showManagerWindow() },
        { type: 'separator' },
        ...(isMac ? [] : [{ label: 'Выход', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() }])
      ]
    },
    {
      label: 'Правка',
      submenu: [
        { role: 'undo', label: 'Отменить' },
        { role: 'redo', label: 'Повторить' },
        { type: 'separator' },
        { role: 'cut', label: 'Вырезать' },
        { role: 'copy', label: 'Копировать' },
        { role: 'paste', label: 'Вставить' },
        { role: 'selectAll', label: 'Выделить всё' }
      ]
    },
    {
      label: 'Вид',
      submenu: [
        { role: 'reload', label: 'Перезагрузить' },
        { role: 'forceReload', label: 'Перезагрузить без кеша' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Полноэкранный режим' }
      ]
    },
    {
      label: 'Окно',
      submenu: [
        { role: 'minimize', label: 'Свернуть' },
        { role: 'close', label: 'Закрыть' }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function wireController() {
  controller.on('change', () => {
    scheduleStatePush();
    refreshTrayMenu();
  });
  controller.on('log', () => {
    scheduleStatePush(120);
  });
  controller.on('applied', () => {
    reloadChatIfLoaded();
  });
}

function registerProxyAuth() {
  app.on('login', (event, _webContents, _details, authInfo, callback) => {
    if (!authInfo || !authInfo.isProxy) return;
    const auth = controller ? controller.getProxyAuth() : null;
    if (!auth) return;
    event.preventDefault();
    callback(auth.username || '', auth.password || '');
  });
}

function serializeError(error) {
  return {
    code: typeof error?.code === 'string' ? error.code : 'ERROR',
    message: String(error?.message || 'Неизвестная ошибка')
  };
}

async function updateAutoLaunch(enabled) {
  const on = Boolean(enabled);
  await applyAutoLaunch(on, { app });
  try {
    await store.updateSettings({ launchAtLogin: on });
  } catch (error) {
    await applyAutoLaunch(!on, { app }).catch(() => {});
    throw error;
  }
  pushStateNow();
  refreshTrayMenu();
  return buildStatePayload();
}

function reconnectActiveIfNeeded(forceForXrayProfile = false) {
  const activeId = store.getActiveId();
  const profile = store.getProfiles().find((item) => item.id === activeId);
  if (!profile) return Promise.resolve();
  if (forceForXrayProfile ? profileNeedsXray(profile.type) : profileNeedsXray(profile.type) && controller.getStatus().phase === 'error') {
    return controller.reconnect().catch(() => undefined);
  }
  return Promise.resolve();
}

function registerIpc() {
  const isTrustedSender = (event) => {
    if (!managerWindow || managerWindow.isDestroyed()) return false;
    if (!event || event.sender !== managerWindow.webContents) return false;
    const frameUrl = event.senderFrame?.url || '';
    return frameUrl.split('#')[0] === MANAGER_URL;
  };

  const handle = (channel, handler) => {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!isTrustedSender(event)) {
        return { ok: false, error: { code: 'ACCESS_DENIED', message: 'Доступ запрещён.' } };
      }
      try {
        const data = await handler(event, ...args);
        return { ok: true, data };
      } catch (error) {
        return { ok: false, error: serializeError(error) };
      }
    });
  };

  handle('app:get-state', async () => buildStatePayload());

  handle('profiles:preview', async (_event, input) => {
    const parsed = parseProfileSecret(input);
    return {
      type: parsed.type,
      summary: parsed.summary,
      suggestedName: parsed.suggestedName,
      meta: parsed.meta
    };
  });

  handle('profiles:get', async (_event, id) => {
    if (typeof id !== 'string') throw Object.assign(new Error('Некорректный идентификатор подключения.'), { code: 'BAD_REQUEST' });
    return store.getEditableProfile(id);
  });

  handle('profiles:save', async (_event, payload) => {
    if (!payload || typeof payload !== 'object') {
      throw Object.assign(new Error('Некорректные данные подключения.'), { code: 'BAD_REQUEST' });
    }
    const name = typeof payload.name === 'string' ? payload.name : '';
    const input = typeof payload.input === 'string' ? payload.input : '';
    if (!input.trim()) {
      throw Object.assign(new Error('Вставьте ссылку или JSON-конфигурацию подключения.'), { code: 'INVALID_PROFILE' });
    }
    let profile;
    if (typeof payload.id === 'string' && payload.id) {
      profile = await store.updateProfile(payload.id, { name, input });
    } else {
      profile = await store.addProfile({ name, input });
    }
    scheduleStatePush();
    refreshTrayMenu();
    return profile;
  });

  handle('profiles:delete', async (_event, id) => {
    if (typeof id !== 'string') throw Object.assign(new Error('Некорректный идентификатор подключения.'), { code: 'BAD_REQUEST' });
    const result = await store.deleteProfile(id);
    if (result.wasActive) {
      try {
        await controller.activate(ACTIVE_DIRECT);
      } catch {
        // Статус ошибки уже отправлен в интерфейс.
      }
    }
    scheduleStatePush();
    refreshTrayMenu();
    return { deletedId: id, wasActive: result.wasActive };
  });

  handle('profiles:activate', async (_event, id) => {
    if (typeof id !== 'string') throw Object.assign(new Error('Некорректный идентификатор подключения.'), { code: 'BAD_REQUEST' });
    const status = await controller.activate(id);
    scheduleStatePush();
    refreshTrayMenu();
    return status;
  });

  handle('proxy:reconnect', async () => {
    const status = await controller.reconnect();
    scheduleStatePush();
    refreshTrayMenu();
    return status;
  });

  handle('proxy:dismiss-error', async () => {
    controller.dismissLastError();
    return buildStatePayload();
  });

  handle('xray:install', async () => {
    if (installInProgress) {
      throw Object.assign(new Error('Установка Xray-core уже выполняется. Дождитесь завершения.'), { code: 'XRAY_INSTALL_IN_PROGRESS' });
    }
    installInProgress = true;
    const sendProgress = (progress) => {
      if (managerWindow && !managerWindow.isDestroyed()) {
        try {
          managerWindow.webContents.send('xray-install-progress', progress);
        } catch {
          // Игнорируем.
        }
      }
    };
    try {
      const targetDir = path.join(app.getPath('userData'), 'bin');
      await installXray({ targetDir, onProgress: sendProgress });
      await refreshXrayInfo();
      scheduleStatePush();
      refreshTrayMenu();
      await reconnectActiveIfNeeded(false);
      return { xray: { ...xrayInfo }, state: buildStatePayload() };
    } finally {
      installInProgress = false;
      sendProgress({ phase: 'idle', percent: null });
    }
  });

  handle('xray:choose', async () => {
    if (!managerWindow || managerWindow.isDestroyed()) return null;
    const result = await dialog.showOpenDialog(managerWindow, {
      title: 'Выберите исполняемый файл Xray-core',
      buttonLabel: 'Выбрать',
      properties: ['openFile'],
      filters: process.platform === 'win32'
        ? [{ name: 'Исполняемые файлы', extensions: ['exe'] }, { name: 'Все файлы', extensions: ['*'] }]
        : []
    });
    if (result.canceled || !result.filePaths || !result.filePaths[0]) return null;
    const filePath = result.filePaths[0];
    await probeXrayBinary(filePath);
    await store.updateSettings({ xrayPath: filePath });
    await refreshXrayInfo();
    scheduleStatePush();
    refreshTrayMenu();
    await reconnectActiveIfNeeded(true);
    return { xray: { ...xrayInfo }, state: buildStatePayload() };
  });

  handle('xray:reset-path', async () => {
    await store.updateSettings({ xrayPath: '' });
    await refreshXrayInfo();
    scheduleStatePush();
    refreshTrayMenu();
    await reconnectActiveIfNeeded(true);
    return { xray: { ...xrayInfo }, state: buildStatePayload() };
  });

  handle('settings:set', async (_event, payload) => {
    if (!payload || typeof payload !== 'object') {
      throw Object.assign(new Error('Некорректные настройки.'), { code: 'BAD_REQUEST' });
    }
    if (payload.key === 'launchAtLogin') {
      return updateAutoLaunch(Boolean(payload.value));
    }
    throw Object.assign(new Error('Неизвестная настройка.'), { code: 'BAD_REQUEST' });
  });

  handle('app:open-chat', async () => {
    await store.updateSettings({ onboardingComplete: true });
    scheduleStatePush();
    if (managerWindow && !managerWindow.isDestroyed() && managerWindow.isVisible()) managerWindow.hide();
    await showChatWindow();
    return true;
  });

  handle('app:open-manager', async () => {
    showManagerWindow();
    return true;
  });

  handle('app:quit', async () => {
    setTimeout(() => app.quit(), 30);
    return true;
  });
}

function needsOnboarding() {
  const state = store.getPublicState();
  return state.profiles.length === 0 && !state.settings.onboardingComplete;
}

function setupApplicationMenu() {
  buildAppMenu();
}

function registerAppEvents() {
  app.on('second-instance', () => {
    if (!app.isReady()) return;
    if (needsOnboarding() && !chatRequested) {
      showManagerWindow();
      return;
    }
    showChatWindow().catch(() => {});
  });

  app.on('activate', () => {
    if (!startupDone) return;
    if (needsOnboarding() && !chatRequested) showManagerWindow();
    else showChatWindow().catch(() => {});
  });

  app.on('window-all-closed', () => {
    // Если трей доступен, приложение продолжает работать в фоне.
    // Если создать трей не удалось, закрытие последнего окна завершает работу.
    if (!tray || tray.isDestroyed()) app.quit();
  });

  app.on('before-quit', (event) => {
    if (quitPhase === 'ready') return;
    event.preventDefault();
    if (quitPhase === 'stopping') return;
    quitPhase = 'stopping';
    isQuitting = true;
    try {
      if (externalAuthAbortController) externalAuthAbortController.abort();
    } catch {
      // Игнорируем ошибки отмены внешнего входа.
    }

    const finish = () => {
      quitPhase = 'ready';
      app.quit();
    };
    Promise.resolve(controller ? controller.shutdown() : null)
      .catch(() => {})
      .finally(finish);
  });

  process.on('exit', () => {
    try {
      if (controller) controller.killNow();
    } catch {
      // Игнорируем ошибки при аварийном выходе.
    }
  });
}

async function onReady() {
  startHidden = process.argv.includes('--autostart')
    || (process.platform === 'darwin' && Boolean(app.getLoginItemSettings().wasOpenedAtLogin));

  const userDataPath = app.getPath('userData');
  store = await ProfileStore.create({
    filePath: path.join(userDataPath, 'settings.json'),
    safeStorage
  });

  const chatSession = session.fromPartition(CHATGPT_PARTITION);
  configureChatSession(chatSession);

  try {
    const uiSession = session.fromPartition(MANAGER_PARTITION);
    await uiSession.setProxy({ mode: 'direct' });
  } catch {
    // Локальный интерфейс не должен зависеть от прокси.
  }

  await refreshXrayInfo();

  controller = new ProxyController({
    store,
    session: chatSession,
    resolveBinary: resolveBinaryForController,
    userDataPath
  });
  wireController();
  registerProxyAuth();
  registerIpc();
  setupApplicationMenu();
  createTray();

  proxyReady = controller.initialize();

  startupDone = true;
  if (!startHidden) {
    if (needsOnboarding()) showManagerWindow();
    else showChatWindow().catch(() => {});
  }
}

function bootstrap() {
  registerAppEvents();
  app.whenReady()
    .then(onReady)
    .catch((error) => {
      console.error('[main] Критическая ошибка запуска:', error);
      try {
        dialog.showErrorBox(`${APP_NAME}: ошибка запуска`, String(error?.stack || error));
      } catch {
        // Игнорируем.
      }
      app.quit();
    });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  bootstrap();
}
