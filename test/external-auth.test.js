'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  findAuthBrowser,
  buildBrowserLaunchArgs,
  readRecentHistoryUrls,
  detectAuthState,
  isSuccessUrl,
  isGoogleRejectedUrl,
  filterAuthCookies,
  toElectronCookie,
  electronCookieToCdp,
  replaceSessionCookies
} = require('../src/main/external-auth');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-tunnel-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutable(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

test('findAuthBrowser: GPT_TUNNEL_AUTH_BROWSER имеет приоритет', (t) => {
  const dir = makeTempDir(t);
  const explicit = writeExecutable(path.join(dir, 'my-chrome'));
  const fromPath = writeExecutable(path.join(dir, 'bin', 'google-chrome'));

  const found = findAuthBrowser({
    platform: 'linux',
    env: { GPT_TUNNEL_AUTH_BROWSER: explicit, PATH: path.dirname(fromPath) },
    home: dir
  });
  assert.equal(found.command, explicit);
  assert.equal(found.name, 'my-chrome');

  const fallback = findAuthBrowser({
    platform: 'linux',
    env: { GPT_TUNNEL_AUTH_BROWSER: path.join(dir, 'missing-browser'), PATH: path.dirname(fromPath) },
    home: dir
  });
  assert.equal(fallback.command, fromPath);
});

test('findAuthBrowser: Linux ищет Chrome/Brave/Edge/Chromium в PATH', (t) => {
  const dir = makeTempDir(t);
  const bin = path.join(dir, 'bin');
  const chromium = writeExecutable(path.join(bin, 'chromium'));

  const found = findAuthBrowser({ platform: 'linux', env: { PATH: bin }, home: dir });
  assert.equal(found.command, chromium);

  // Chrome имеет приоритет над Chromium.
  const chrome = writeExecutable(path.join(bin, 'google-chrome'));
  const preferred = findAuthBrowser({ platform: 'linux', env: { PATH: bin }, home: dir });
  assert.equal(preferred.command, chrome);

  assert.equal(findAuthBrowser({ platform: 'linux', env: { PATH: path.join(dir, 'empty') }, home: dir }), null);
});

test('findAuthBrowser: Windows и macOS находят браузер по стандартным путям', (t) => {
  const dir = makeTempDir(t);
  const programFiles = path.join(dir, 'Program Files');
  const localAppData = path.join(dir, 'LocalAppData');
  const edge = path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  fs.mkdirSync(path.dirname(edge), { recursive: true });
  fs.writeFileSync(edge, 'fake');

  const winFound = findAuthBrowser({
    platform: 'win32',
    env: { ProgramFiles: programFiles, 'ProgramFiles(x86)': path.join(dir, 'x86'), LOCALAPPDATA: localAppData },
    home: dir
  });
  assert.equal(winFound.command, edge);
  assert.equal(winFound.name, 'Microsoft Edge');

  const chrome = path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe');
  fs.mkdirSync(path.dirname(chrome), { recursive: true });
  fs.writeFileSync(chrome, 'fake');
  const winChrome = findAuthBrowser({
    platform: 'win32',
    env: { ProgramFiles: programFiles, 'ProgramFiles(x86)': path.join(dir, 'x86'), LOCALAPPDATA: localAppData },
    home: dir
  });
  assert.equal(winChrome.command, chrome);

  const fakeHome = path.join(dir, 'mac-home');
  const macChrome = writeExecutable(path.join(fakeHome, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'));
  const macFound = findAuthBrowser({ platform: 'darwin', env: {}, home: fakeHome });
  assert.equal(macFound.command, macChrome);
  assert.equal(macFound.name, 'Google Chrome');
});

test('buildBrowserLaunchArgs: вход в Google идёт без remote debugging, чтение cookies — с ним', () => {
  const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test';
  const loginArgs = buildBrowserLaunchArgs({
    profileDir: '/tmp/profile',
    browser: { command: 'chromium', argsPrefix: ['run', 'com.brave.Browser'] },
    authUrl,
    proxyRules: 'socks5://127.0.0.1:41234',
    platform: 'linux',
    uid: 1000
  });

  assert.deepEqual(loginArgs.slice(0, 2), ['run', 'com.brave.Browser']);
  assert.ok(loginArgs.includes('--user-data-dir=/tmp/profile'));
  assert.ok(loginArgs.includes('--proxy-server=socks5://127.0.0.1:41234'));
  assert.ok(!loginArgs.includes('--no-sandbox'));
  assert.ok(!loginArgs.includes('--headless=new'));
  // Критично: Google отклоняет вход, если у браузера включён отладочный порт.
  assert.ok(!loginArgs.some((arg) => arg.startsWith('--remote-debugging-port')));
  assert.equal(loginArgs.at(-1), authUrl);

  const extractArgs = buildBrowserLaunchArgs({
    profileDir: '/tmp/profile',
    browser: { command: 'chromium' },
    authUrl: 'about:blank',
    proxyRules: '',
    platform: 'linux',
    uid: 1000,
    headless: true,
    remoteDebugging: true
  });
  assert.ok(extractArgs.includes('--headless=new'));
  assert.ok(extractArgs.includes('--remote-debugging-port=0'));
  assert.ok(!extractArgs.some((arg) => arg.startsWith('--proxy-server=')));
  assert.equal(extractArgs.at(-1), 'about:blank');

  const rootArgs = buildBrowserLaunchArgs({
    profileDir: '/tmp/p', browser: { command: 'chromium' }, authUrl, proxyRules: '', platform: 'linux', uid: 0
  });
  assert.ok(rootArgs.includes('--no-sandbox'));
  assert.ok(!rootArgs.some((arg) => arg.startsWith('--proxy-server=')));

  const winArgs = buildBrowserLaunchArgs({
    profileDir: 'C:\\tmp\\p', browser: { command: 'chrome.exe' }, authUrl, proxyRules: 'http://proxy.example.com:8080', platform: 'win32', uid: null
  });
  assert.ok(!winArgs.includes('--no-sandbox'));
  assert.ok(winArgs.includes('--proxy-server=http://proxy.example.com:8080'));
  assert.equal(winArgs.at(-1), authUrl);
});

test('readRecentHistoryUrls читает историю Chromium из временной копии и detectAuthState учитывает порядок', (t) => {
  const dir = makeTempDir(t);
  const profileDir = path.join(dir, 'profile');
  const defaultDir = path.join(profileDir, 'Default');
  fs.mkdirSync(defaultDir, { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(defaultDir, 'History'));
  db.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER)');
  const insert = db.prepare('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)');
  insert.run('https://accounts.google.com/v3/signin/identifier', 'Google', 1, 10);
  insert.run('https://chatgpt.com/auth/login_with?connection=google-oauth2', 'ChatGPT login', 1, 20);
  insert.run('https://chatgpt.com/', 'ChatGPT', 1, 30);
  insert.run('https://chatgpt.com/c/abc', 'Chat', 1, 40);
  db.close();

  const urls = readRecentHistoryUrls(profileDir);
  assert.equal(urls[0], 'https://chatgpt.com/c/abc');
  assert.equal(detectAuthState(urls), 'success');
  assert.equal(detectAuthState(['https://accounts.google.com/v3/signin/rejected']), 'rejected');
  assert.equal(detectAuthState(['https://accounts.google.com/v3/signin/identifier']), 'pending');
  assert.equal(detectAuthState([]), 'pending');

  // Более свежий успешный вход важнее старого отказа (пользователь повторил попытку).
  assert.equal(detectAuthState([
    'https://chatgpt.com/',
    'https://accounts.google.com/v3/signin/rejected',
    'https://accounts.google.com/v3/signin/identifier'
  ]), 'success');

  // Отказ после успешного входа (например, повторный вход в другом окне) — тоже отказ.
  assert.equal(detectAuthState([
    'https://accounts.google.com/v3/signin/rejected',
    'https://chatgpt.com/'
  ]), 'rejected');
});

test('isSuccessUrl и isGoogleRejectedUrl различают удачный вход, страницу логина и отказ Google', () => {
  assert.equal(isSuccessUrl('https://chatgpt.com/'), true);
  assert.equal(isSuccessUrl('https://chatgpt.com/?model=gpt-5'), true);
  assert.equal(isSuccessUrl('https://chatgpt.com/c/abc'), true);
  assert.equal(isSuccessUrl('https://chatgpt.com/auth/login'), false);
  assert.equal(isSuccessUrl('https://chatgpt.com/auth/login_with?connection=google-oauth2'), false);
  assert.equal(isSuccessUrl('https://chatgpt.com/api/auth/callback/google'), false);
  assert.equal(isSuccessUrl('https://accounts.google.com/v3/signin/identifier'), false);
  assert.equal(isSuccessUrl('https://auth.openai.com/api/accounts/callback/google'), false);
  assert.equal(isSuccessUrl('http://chatgpt.com/'), false);
  assert.equal(isSuccessUrl('not a url'), false);

  assert.equal(isGoogleRejectedUrl('https://accounts.google.com/v3/signin/rejected?app_domain=https://auth.openai.com'), true);
  assert.equal(isGoogleRejectedUrl('https://accounts.google.com/signin/oauth/deniedsigninrejected'), true);
  assert.equal(isGoogleRejectedUrl('https://accounts.google.com/v3/signin/identifier'), false);
  assert.equal(isGoogleRejectedUrl('https://chatgpt.com/rejected'), false);
});

test('filterAuthCookies оставляет только cookies ChatGPT/OpenAI', () => {
  const cookies = [
    { name: '__Secure-next-auth.session-token', value: 'a', domain: '.chatgpt.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', expirationDate: 1999999999, session: false },
    { name: 'oai-did', value: 'b', domain: 'chatgpt.com', path: '/', secure: true, httpOnly: false, sameSite: 'Lax', session: true },
    { name: 'session', value: 'c', domain: 'auth.openai.com', path: '/', secure: true, httpOnly: true },
    { name: 'SID', value: 'google', domain: '.google.com', path: '/', secure: true, httpOnly: true },
    { name: 'cf', value: 'cloudflare', domain: '.challenges.cloudflare.com', path: '/' }
  ];
  const filtered = filterAuthCookies(cookies);
  assert.deepEqual(filtered.map((cookie) => cookie.name), ['__Secure-next-auth.session-token', 'oai-did', 'session']);
});

test('toElectronCookie: доменные, host-only, сессионные cookies и SameSite', () => {
  const domainCookie = toElectronCookie({
    name: '__Secure-next-auth.session-token',
    value: 'token',
    domain: '.chatgpt.com',
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'Lax',
    expirationDate: 1999999999,
    session: false
  });
  assert.deepEqual(domainCookie, {
    url: 'https://chatgpt.com/',
    name: '__Secure-next-auth.session-token',
    value: 'token',
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'lax',
    domain: '.chatgpt.com',
    expirationDate: 1999999999
  });

  const hostOnlySession = toElectronCookie({
    name: 'oai-did', value: 'id', domain: 'chatgpt.com', path: '/c/123', secure: true, httpOnly: false, sameSite: 'None', session: true
  });
  assert.equal(hostOnlySession.domain, undefined);
  assert.equal(hostOnlySession.url, 'https://chatgpt.com/c/123');
  assert.equal(hostOnlySession.expirationDate, undefined);
  assert.equal(hostOnlySession.sameSite, 'no_restriction');

  const insecureNone = toElectronCookie({ name: 'x', value: 'y', domain: 'chatgpt.com', path: '/', secure: false, sameSite: 'None' });
  assert.equal(insecureNone.sameSite, 'unspecified');

  const strict = toElectronCookie({ name: 'x', value: 'y', domain: 'chatgpt.com', path: '/', sameSite: 'Strict' });
  assert.equal(strict.sameSite, 'strict');

  assert.equal(toElectronCookie({ name: '', value: 'x', domain: 'chatgpt.com' }), null);
  assert.equal(toElectronCookie({ name: 'x', value: 1, domain: 'chatgpt.com' }), null);
});

test('electronCookieToCdp: переносит cookies сессии Electron в формат CDP', () => {
  const domainCookie = electronCookieToCdp({
    name: 'login_session', value: 'abc', domain: 'auth.openai.com', path: '/', secure: true, httpOnly: true, sameSite: 'lax', session: true
  });
  assert.deepEqual(domainCookie, {
    name: 'login_session', value: 'abc', domain: 'auth.openai.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax'
  });

  const persistent = electronCookieToCdp({
    name: 'oai-did', value: 'id', domain: '.chatgpt.com', path: '/', secure: true, httpOnly: false, sameSite: 'no_restriction', session: false, expirationDate: 1999999999
  });
  assert.equal(persistent.sameSite, 'None');
  assert.equal(persistent.expires, 1999999999);
  assert.equal(persistent.domain, '.chatgpt.com');

  const unspecified = electronCookieToCdp({ name: 'x', value: 'y', domain: 'chatgpt.com', path: '/', secure: false, httpOnly: false, sameSite: 'unspecified', session: true });
  assert.equal(unspecified.sameSite, undefined);
  assert.equal(unspecified.expires, undefined);

  // no_restriction без secure в CDP недопустим — не передаём sameSite.
  const insecureNone = electronCookieToCdp({ name: 'x', value: 'y', domain: 'chatgpt.com', path: '/', secure: false, sameSite: 'no_restriction' });
  assert.equal(insecureNone.sameSite, undefined);

  assert.equal(electronCookieToCdp({ name: '', value: 'x', domain: 'chatgpt.com' }), null);
  assert.equal(electronCookieToCdp({ name: 'x', value: 1, domain: 'chatgpt.com' }), null);
});

test('replaceSessionCookies очищает cookies сессии, импортирует валидные и сообщает об ошибках', async () => {
  const cleared = [];
  const stored = [];
  const fakeSession = {
    clearStorageData: async (options) => { cleared.push(options); },
    cookies: {
      set: async (details) => {
        if (details.name === 'bad') throw new Error('invalid cookie');
        stored.push(details);
      }
    }
  };

  const result = await replaceSessionCookies(fakeSession, [
    { name: 'good', value: '1', domain: '.chatgpt.com', path: '/', secure: true, httpOnly: true, session: true },
    { name: 'bad', value: '2', domain: 'chatgpt.com', path: '/', secure: true },
    { name: 'ignored', value: '3', domain: '.google.com', path: '/' }
  ]);

  assert.deepEqual(cleared, [{ storages: ['cookies'] }]);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].name, 'good');
  assert.equal(result.imported, 1);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /^bad:/);
});
