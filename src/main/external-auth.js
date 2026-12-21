'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

const DEFAULT_COOKIE_DOMAINS = ['chatgpt.com', 'openai.com'];
const HISTORY_POLL_INTERVAL_MS = 700;

let cachedSqlite;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hostMatches(hostname, suffix) {
  const host = String(hostname || '').toLowerCase().replace(/^\./, '');
  const base = String(suffix || '').toLowerCase();
  return host === base || host.endsWith(`.${base}`);
}

function isExecutableFile(filePath, platform = process.platform) {
  if (!filePath) return false;
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(names, env = process.env, platform = process.platform) {
  const rawPath = env.PATH || env.Path || env.path || '';
  const separator = platform === 'win32' ? ';' : path.delimiter;
  for (const dir of rawPath.split(separator)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function envValue(env, key) {
  if (!env) return '';
  if (env[key] !== undefined) return env[key];
  const lower = key.toLowerCase();
  const found = Object.keys(env).find((name) => name.toLowerCase() === lower);
  return found ? env[found] : '';
}

/**
 * Ищет установленный Chromium-браузер (Chrome, Edge, Brave, Chromium, Vivaldi).
 * Google не пускает вход из встроенных движков (Electron/CEF), поэтому для OAuth
 * используется обычный установленный браузер.
 */
function findAuthBrowser({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const explicit = String(env.GPT_TUNNEL_AUTH_BROWSER || '').trim();
  if (explicit && isExecutableFile(explicit, platform)) {
    return { name: path.basename(explicit), command: explicit, argsPrefix: [] };
  }

  const candidates = [];

  if (platform === 'win32') {
    const programFiles = envValue(env, 'ProgramFiles') || 'C:\\Program Files';
    const programFilesX86 = envValue(env, 'ProgramFiles(x86)') || 'C:\\Program Files (x86)';
    const localAppData = envValue(env, 'LOCALAPPDATA') || path.join(home, 'AppData', 'Local');
    candidates.push(
      { name: 'Google Chrome', command: path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') },
      { name: 'Google Chrome', command: path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe') },
      { name: 'Google Chrome', command: path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') },
      { name: 'Microsoft Edge', command: path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
      { name: 'Microsoft Edge', command: path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
      { name: 'Brave', command: path.join(programFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') },
      { name: 'Brave', command: path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') },
      { name: 'Chromium', command: path.join(localAppData, 'Chromium', 'Application', 'chrome.exe') }
    );
  } else if (platform === 'darwin') {
    for (const base of ['/Applications', path.join(home, 'Applications')]) {
      candidates.push(
        { name: 'Google Chrome', command: path.join(base, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome') },
        { name: 'Microsoft Edge', command: path.join(base, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge') },
        { name: 'Brave', command: path.join(base, 'Brave Browser.app', 'Contents', 'MacOS', 'Brave Browser') },
        { name: 'Chromium', command: path.join(base, 'Chromium.app', 'Contents', 'MacOS', 'Chromium') }
      );
    }
  } else {
    const fromPath = findInPath(
      ['google-chrome', 'google-chrome-stable', 'brave-browser', 'microsoft-edge', 'microsoft-edge-stable', 'chromium', 'chromium-browser', 'vivaldi', 'vivaldi-stable'],
      env,
      platform
    );
    if (fromPath) candidates.push({ name: path.basename(fromPath), command: fromPath });
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate.command, platform)) {
      return { name: candidate.name, command: candidate.command, argsPrefix: [] };
    }
  }
  return null;
}

/**
 * Важно: на этапе входа в Google браузер запускается БЕЗ --remote-debugging-port.
 * Google отклоняет вход, если у браузера включён отладочный порт/CDP.
 * Отладочный порт используется только на втором этапе — когда вход уже завершён
 * и нужно забрать cookies из временного профиля.
 */
function buildBrowserLaunchArgs({
  profileDir,
  browser,
  authUrl,
  proxyRules = '',
  platform = process.platform,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  headless = false,
  remoteDebugging = false
}) {
  const args = [
    ...(browser.argsPrefix || []),
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1040,840',
    '--disable-features=Translate,MediaRouter'
  ];
  if (headless) args.push('--headless=new');
  if (remoteDebugging) args.push('--remote-debugging-port=0');
  if (platform === 'linux' && uid === 0) args.push('--no-sandbox');
  if (proxyRules) {
    // Внешний браузер для OAuth идёт через тот же прокси, что и ChatGPT:
    // для Xray это локальный SOCKS5, для обычного прокси — его адрес.
    args.push(`--proxy-server=${proxyRules}`);
  }
  args.push(authUrl);
  return args;
}

function httpJson(url, timeoutMs = 1500) {
  return fetch(url, { signal: AbortSignal.timeout(timeoutMs) }).then((response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  });
}

function getSqlite() {
  if (cachedSqlite !== undefined) return cachedSqlite;
  try {
    cachedSqlite = require('node:sqlite');
  } catch {
    cachedSqlite = null;
  }
  return cachedSqlite;
}

/**
 * Читает SQLite-базу из профиля браузера через временную копию:
 * работающий Chromium держит History на блокировке.
 */
function querySqliteSnapshot(sourceFile, query) {
  const sqlite = getSqlite();
  if (!sqlite || !fs.existsSync(sourceFile)) return [];
  const directory = path.dirname(sourceFile);
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const snapshot = path.join(directory, `.gpt-tunnel-${token}.sqlite`);
  const sidecars = ['-journal', '-wal', '-shm'];
  try {
    fs.copyFileSync(sourceFile, snapshot);
    for (const suffix of sidecars) {
      try {
        if (fs.existsSync(`${sourceFile}${suffix}`)) fs.copyFileSync(`${sourceFile}${suffix}`, `${snapshot}${suffix}`);
      } catch {
        // Побочный файл мог исчезнуть между проверкой и копированием.
      }
    }
    const db = new sqlite.DatabaseSync(snapshot);
    try {
      return db.prepare(query).all();
    } finally {
      db.close();
    }
  } catch {
    return [];
  } finally {
    for (const file of [snapshot, ...sidecars.map((suffix) => `${snapshot}${suffix}`)]) {
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    }
  }
}

function readRecentHistoryUrls(profileDir) {
  // Свежий профиль Chromium всегда создаёт каталог Default.
  const historyFile = path.join(profileDir, 'Default', 'History');
  const rows = querySqliteSnapshot(historyFile, 'SELECT url FROM urls ORDER BY last_visit_time DESC LIMIT 120');
  return rows.map((row) => row && row.url).filter((url) => typeof url === 'string' && url);
}

function isSuccessUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:' || !hostMatches(url.hostname, 'chatgpt.com')) return false;
    if (url.pathname.startsWith('/auth')) return false;
    if (url.pathname.startsWith('/api/auth')) return false;
    return true;
  } catch {
    return false;
  }
}

function isGoogleRejectedUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (!hostMatches(url.hostname, 'accounts.google.com')) return false;
    return /rejected|deniedsignin/i.test(url.pathname);
  } catch {
    return false;
  }
}

/**
 * История браузера упорядочена от новых к старым. Если пользователь сначала получил
 * отказ, а потом успешно вошёл, более свежий chatgpt.com будет раньше rejected-URL.
 */
function detectAuthState(urls) {
  for (const url of urls || []) {
    if (isGoogleRejectedUrl(url)) return 'rejected';
    if (isSuccessUrl(url)) return 'success';
  }
  return 'pending';
}

function filterAuthCookies(cookies, domains = DEFAULT_COOKIE_DOMAINS) {
  return (Array.isArray(cookies) ? cookies : []).filter((cookie) => {
    if (!cookie || !cookie.name || typeof cookie.value !== 'string' || !cookie.domain) return false;
    return domains.some((suffix) => hostMatches(cookie.domain, suffix));
  });
}

async function readDevToolsPort(profileDir, child, timeoutMs) {
  const filePath = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return null;
    try {
      const text = await fsp.readFile(filePath, 'utf8');
      const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const port = Number(lines[0]);
      if (Number.isInteger(port) && port > 0) {
        return { port, browserPath: lines[1] || '' };
      }
    } catch {
      // Файл появится после старта браузера.
    }
    await delay(120);
  }
  return null;
}

class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
  }

  async open(timeoutMs = 5000) {
    if (typeof WebSocket !== 'function') {
      const error = new Error('В этой среде Node.js недоступен WebSocket для чтения cookies браузера.');
      error.code = 'AUTH_BROWSER_UNAVAILABLE';
      throw error;
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error('Таймаут подключения к браузеру авторизации.'));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('Не удалось подключиться к отладочному интерфейсу браузера авторизации.'));
      }, { once: true });
      ws.addEventListener('message', (event) => {
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (message.id && this.pending.has(message.id)) {
          const entry = this.pending.get(message.id);
          this.pending.delete(message.id);
          if (message.error) entry.reject(new Error(message.error.message || 'CDP error'));
          else entry.resolve(message.result);
        }
      });
    });
    return this;
  }

  send(method, params = {}, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) {
        reject(new Error('Соединение с браузером авторизации закрыто.'));
        return;
      }
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Таймаут команды ${method}.`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

async function fetchCookiesFromBrowser(port, browserPath, pageTarget) {
  if (pageTarget?.webSocketDebuggerUrl) {
    const connection = new CdpConnection(pageTarget.webSocketDebuggerUrl);
    try {
      await connection.open(2500);
      const result = await connection.send('Network.getAllCookies', {}, 4000);
      return result.cookies || [];
    } catch {
      // Попробуем через browser-level соединение ниже.
    } finally {
      connection.close();
    }
  }

  if (browserPath) {
    const connection = new CdpConnection(`ws://127.0.0.1:${port}${browserPath}`);
    try {
      await connection.open(2500);
      const result = await connection.send('Storage.getCookies', {}, 4000);
      return result.cookies || [];
    } finally {
      connection.close();
    }
  }

  return [];
}

async function waitForExit(child, timeoutMs) {
  if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

async function stopBrowserProcess(child, graceMs = 2500) {
  if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  if (await waitForExit(child, graceMs)) return;
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
  await waitForExit(child, 1500);
}

async function closeAuthBrowser(child, devtools) {
  if (devtools?.port && devtools.browserPath) {
    const connection = new CdpConnection(`ws://127.0.0.1:${devtools.port}${devtools.browserPath}`);
    try {
      await connection.open(1500);
      await connection.send('Browser.close', {}, 1500);
    } catch {
      // Браузер мог быть уже закрыт.
    } finally {
      connection.close();
    }
  }
  if (await waitForExit(child, 2500)) return;
  await stopBrowserProcess(child, 1500);
}

function authError(message, code, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function spawnBrowser(browser, args) {
  const child = spawn(browser.command, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: false,
    env: { ...process.env }
  });
  child._gptTunnelStderr = '';
  child.stderr?.on('data', (chunk) => {
    child._gptTunnelStderr = `${child._gptTunnelStderr}${chunk.toString()}`.slice(-3000);
  });
  return child;
}

function shortStderr(child) {
  return String(child?._gptTunnelStderr || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/Gtk-Message|xapp-gtk|dbus|DevTools listening/i.test(line))
    .slice(-2)
    .join(' ');
}

function electronCookieToCdp(cookie) {
  if (!cookie || !cookie.name || typeof cookie.value !== 'string' || !cookie.domain) return null;
  const result = {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path && cookie.path.startsWith('/') ? cookie.path : '/',
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly)
  };
  if (!cookie.session && Number.isFinite(cookie.expirationDate)) result.expires = cookie.expirationDate;
  if (cookie.sameSite === 'strict') result.sameSite = 'Strict';
  else if (cookie.sameSite === 'lax') result.sameSite = 'Lax';
  else if (cookie.sameSite === 'no_restriction' && result.secure) result.sameSite = 'None';
  return result;
}

/**
 * Переносит cookies текущей сессии Electron (chatgpt.com/openai.com) во временный
 * профиль браузера ДО входа в Google. Это нужно, чтобы OAuth-callback OpenAI
 * (auth.openai.com/api/accounts/callback/google) нашёл login-сессию, созданную
 * при редиректе auth.openai.com/oauth/authorize → accounts.google.com.
 *
 * Запуск происходит на about:blank, поэтому Google не видит включённый CDP.
 */
async function seedProfileCookies({ browser, profileDir, platform, cookies, domains, setActiveChild }) {
  const list = (Array.isArray(cookies) ? cookies : [])
    .filter((cookie) => cookie && cookie.domain && domains.some((suffix) => hostMatches(cookie.domain, suffix)))
    .map(electronCookieToCdp)
    .filter(Boolean);
  if (list.length === 0) return 0;

  let lastError = null;
  for (const headless of [true, false]) {
    const devtoolsFile = path.join(profileDir, 'DevToolsActivePort');
    await fsp.rm(devtoolsFile, { force: true }).catch(() => {});
    const args = buildBrowserLaunchArgs({
      profileDir,
      browser,
      authUrl: 'about:blank',
      proxyRules: '',
      platform,
      headless,
      remoteDebugging: true
    });
    const child = spawnBrowser(browser, args);
    setActiveChild(child);
    let spawnError = null;
    child.once('error', (error) => { spawnError = error; });
    let devtools = null;
    try {
      devtools = await readDevToolsPort(profileDir, child, 15000);
      if (!devtools) {
        const details = spawnError ? spawnError.message : shortStderr(child);
        lastError = authError(`Браузер не запустился для подготовки входа${details ? `: ${details}` : '.'}`, 'AUTH_BROWSER_FAILED', spawnError);
        continue;
      }
      const targets = await httpJson(`http://127.0.0.1:${devtools.port}/json/list`, 2000);
      const pageTarget = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
      const connection = new CdpConnection(pageTarget?.webSocketDebuggerUrl || `ws://127.0.0.1:${devtools.port}${devtools.browserPath}`);
      try {
        await connection.open(3000);
        await connection.send('Network.setCookies', { cookies: list }, 5000);
      } finally {
        connection.close();
      }
      await delay(500);
      return list.length;
    } catch (error) {
      lastError = error instanceof Error ? error : authError(String(error), 'AUTH_BROWSER_FAILED');
    } finally {
      await closeAuthBrowser(child, devtools);
      setActiveChild(null);
      await fsp.rm(devtoolsFile, { force: true }).catch(() => {});
      await delay(500);
    }
  }
  throw lastError || authError('Не удалось перенести cookies сессии в браузер авторизации.', 'AUTH_BROWSER_FAILED');
}

async function extractCookiesFromProfile({ browser, profileDir, platform, signal, setActiveChild }) {
  let lastError = null;

  // Сначала пробуем headless-режим (без мигания окна), при неудаче — обычный.
  for (const headless of [true, false]) {
    if (signal?.aborted) throw authError('Вход через Google отменён.', 'AUTH_CANCELLED');

    const devtoolsFile = path.join(profileDir, 'DevToolsActivePort');
    await fsp.rm(devtoolsFile, { force: true }).catch(() => {});

    const args = buildBrowserLaunchArgs({
      profileDir,
      browser,
      authUrl: 'about:blank',
      proxyRules: '',
      platform,
      headless,
      remoteDebugging: true
    });
    const child = spawnBrowser(browser, args);
    setActiveChild(child);
    let spawnError = null;
    child.once('error', (error) => { spawnError = error; });
    let devtools = null;

    try {
      devtools = await readDevToolsPort(profileDir, child, 15000);
      if (!devtools) {
        const details = spawnError ? spawnError.message : shortStderr(child);
        lastError = authError(`Браузер не запустился для чтения cookies${details ? `: ${details}` : '.'}`, 'AUTH_BROWSER_FAILED', spawnError);
        continue;
      }

      const deadline = Date.now() + 9000;
      while (Date.now() < deadline) {
        if (signal?.aborted) throw authError('Вход через Google отменён.', 'AUTH_CANCELLED');

        let targets = [];
        try {
          targets = await httpJson(`http://127.0.0.1:${devtools.port}/json/list`, 1500);
        } catch {
          targets = [];
        }
        const pageTarget = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
        const allCookies = await fetchCookiesFromBrowser(devtools.port, devtools.browserPath, pageTarget);
        const authCookies = filterAuthCookies(allCookies);
        if (authCookies.length > 0) return authCookies;

        await delay(350);
      }

      throw authError('Вход завершён, но cookies ChatGPT/OpenAI не найдены во временном профиле браузера. Попробуйте войти ещё раз.', 'AUTH_COOKIES_EMPTY');
    } finally {
      await closeAuthBrowser(child, devtools);
      setActiveChild(null);
    }
  }

  throw lastError || authError('Не удалось запустить браузер для чтения cookies.', 'AUTH_BROWSER_FAILED');
}

/**
 * Двухэтапная авторизация через Google:
 *
 * 1. Обычный Chromium-браузер (Chrome/Edge/Brave/Chromium) запускается БЕЗ
 *    remote debugging и открывает OAuth-ссылку. Google видит обычный браузер и
 *    пускает вход. Завершение определяется по истории браузера (появление
 *    chatgpt.com после OAuth-callback), после чего браузер штатно закрывается.
 * 2. Тот же временный профиль открывается в headless-режиме с отладочным портом,
 *    из него через CDP читаются cookies ChatGPT/OpenAI, браузер закрывается,
 *    временный профиль удаляется.
 */
async function runExternalAuth({
  authUrl,
  browser,
  profileDir,
  proxyRules = '',
  timeoutMs = 5 * 60 * 1000,
  signal = null,
  platform = process.platform,
  cookieDomains = DEFAULT_COOKIE_DOMAINS,
  seedCookies = []
}) {
  if (!browser || !browser.command) {
    throw authError(
      'Не найден Chrome, Edge, Brave или Chromium для входа через Google. Установите браузер или укажите путь к нему в переменной GPT_TUNNEL_AUTH_BROWSER.',
      'AUTH_BROWSER_NOT_FOUND'
    );
  }
  if (!profileDir) throw authError('Не указана папка временного профиля браузера.', 'AUTH_BROWSER_FAILED');

  await fsp.rm(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }).catch(() => {});
  await fsp.mkdir(profileDir, { recursive: true, mode: 0o700 });

  let activeChild = null;
  let loginChild = null;
  const setActiveChild = (child) => { activeChild = child; };
  const onAbort = () => {
    if (activeChild) {
      try { activeChild.kill('SIGTERM'); } catch { /* ignore */ }
    }
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    // ---------- Этап 0: перенос cookies login-сессии Electron в профиль браузера ----------
    await seedProfileCookies({
      browser,
      profileDir,
      platform,
      cookies: seedCookies,
      domains: cookieDomains,
      setActiveChild
    });
    if (signal?.aborted) throw authError('Вход через Google отменён.', 'AUTH_CANCELLED');

    // ---------- Этап 1: обычный вход в браузере без CDP ----------
    const args = buildBrowserLaunchArgs({
      profileDir,
      browser,
      authUrl,
      proxyRules,
      platform,
      headless: false,
      remoteDebugging: false
    });
    loginChild = spawnBrowser(browser, args);
    setActiveChild(loginChild);
    let spawnError = null;
    loginChild.once('error', (error) => { spawnError = error; });

    const deadline = Date.now() + timeoutMs;
    let loginSucceeded = false;

    while (Date.now() < deadline) {
      if (signal?.aborted) throw authError('Вход через Google отменён.', 'AUTH_CANCELLED');

      if (spawnError) {
        throw authError(`Не удалось запустить браузер для входа через Google: ${spawnError.message}`, 'AUTH_BROWSER_FAILED', spawnError);
      }

      const state = detectAuthState(readRecentHistoryUrls(profileDir));
      if (state === 'rejected') {
        throw authError(
          'Google отклонил вход. Это может быть связано с IP-адресом прокси или настройками безопасности аккаунта. Попробуйте другое подключение или войдите по паролю.',
          'AUTH_REJECTED'
        );
      }
      if (state === 'success') {
        loginSucceeded = true;
        break;
      }

      if (loginChild.exitCode !== null || loginChild.signalCode !== null) {
        await delay(500);
        const finalState = detectAuthState(readRecentHistoryUrls(profileDir));
        if (finalState === 'success') {
          loginSucceeded = true;
          break;
        }
        if (finalState === 'rejected') {
          throw authError(
            'Google отклонил вход. Это может быть связано с IP-адресом прокси или настройками безопасности аккаунта. Попробуйте другое подключение или войдите по паролю.',
            'AUTH_REJECTED'
          );
        }
        throw authError('Окно браузера закрыто до завершения входа через Google. Попробуйте ещё раз.', 'AUTH_CANCELLED');
      }

      await delay(HISTORY_POLL_INTERVAL_MS);
    }

    if (!loginSucceeded) {
      throw authError('Время ожидания входа через Google истекло. Попробуйте ещё раз.', 'AUTH_TIMEOUT');
    }

    // Даём Chromium дописать cookies в профиль и штатно закрываем окно входа.
    await delay(1800);
    if (signal?.aborted) throw authError('Вход через Google отменён.', 'AUTH_CANCELLED');
    await stopBrowserProcess(loginChild, 3000);
    setActiveChild(null);
    await delay(700); // освобождение блокировок профиля

    if (!fs.existsSync(path.join(profileDir, 'Default'))) {
      throw authError('Временный профиль браузера не был создан. Проверьте браузер и повторите попытку.', 'AUTH_BROWSER_FAILED');
    }

    // ---------- Этап 2: чтение cookies из того же профиля ----------
    const allCookies = await extractCookiesFromProfile({
      browser,
      profileDir,
      platform,
      signal,
      setActiveChild
    });
    const cookies = filterAuthCookies(allCookies, cookieDomains);
    if (cookies.length === 0) {
      throw authError('Вход завершён, но cookies ChatGPT/OpenAI не найдены. Попробуйте войти ещё раз.', 'AUTH_COOKIES_EMPTY');
    }

    return { cookies, finalUrl: 'https://chatgpt.com/', browserName: browser.name || path.basename(browser.command) };
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (activeChild) {
      await stopBrowserProcess(activeChild, 1500).catch(() => {});
      activeChild = null;
    }
    await fsp.rm(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }).catch(() => {});
  }
}

function mapSameSite(value, secure) {
  switch (String(value || '').toLowerCase()) {
    case 'strict':
      return 'strict';
    case 'lax':
      return 'lax';
    case 'none':
      return secure ? 'no_restriction' : 'unspecified';
    default:
      return 'unspecified';
  }
}

/**
 * Преобразует cookie из CDP в формат Electron session.cookies.set.
 * Доменные cookies (domain начинается с точки) сохраняют domain,
 * host-only cookies задаются без domain.
 */
function toElectronCookie(cookie) {
  if (!cookie || !cookie.name || typeof cookie.value !== 'string' || !cookie.domain) return null;
  const rawDomain = String(cookie.domain);
  const host = rawDomain.replace(/^\./, '');
  if (!host) return null;
  const cookiePath = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/';
  const secure = Boolean(cookie.secure);
  const details = {
    url: `https://${host}${cookiePath}`,
    name: cookie.name,
    value: cookie.value,
    path: cookiePath,
    secure,
    httpOnly: Boolean(cookie.httpOnly),
    sameSite: mapSameSite(cookie.sameSite, secure)
  };
  if (rawDomain.startsWith('.')) details.domain = rawDomain;
  if (!cookie.session && Number.isFinite(cookie.expirationDate)) {
    details.expirationDate = cookie.expirationDate;
  }
  return details;
}

async function replaceSessionCookies(sessionObj, cookies, domains = DEFAULT_COOKIE_DOMAINS) {
  if (!sessionObj || !sessionObj.cookies) throw new Error('Не передана сессия Electron для импорта cookies.');
  await sessionObj.clearStorageData({ storages: ['cookies'] });
  let imported = 0;
  const errors = [];
  for (const cookie of filterAuthCookies(cookies, domains)) {
    const details = toElectronCookie(cookie);
    if (!details) continue;
    try {
      await sessionObj.cookies.set(details);
      imported += 1;
    } catch (error) {
      errors.push(`${cookie.name}: ${error.message}`);
    }
  }
  return { imported, errors };
}

module.exports = {
  DEFAULT_COOKIE_DOMAINS,
  findAuthBrowser,
  buildBrowserLaunchArgs,
  readRecentHistoryUrls,
  isSuccessUrl,
  isGoogleRejectedUrl,
  detectAuthState,
  filterAuthCookies,
  toElectronCookie,
  electronCookieToCdp,
  replaceSessionCookies,
  runExternalAuth
};
