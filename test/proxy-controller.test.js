'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProfileStore } = require('../src/main/proxy/profile-store');
const { ProxyController, FAIL_CLOSED_RULES } = require('../src/main/proxy/proxy-controller');

const UUID = '11111111-1111-4111-8111-111111111111';
const VLESS_LINK = `vless://${UUID}@example.com:443?type=ws&security=tls&sni=example.com&path=%2Fws#VLESS`;
const PROXY_LINK = 'http://user:pass@proxy.example.com:8080#Прокси';
const XRAY_JSON = JSON.stringify({
  outbounds: [{ tag: 'direct', protocol: 'freedom' }],
  routing: { domainStrategy: 'AsIs', rules: [] }
});

class FakeSafeStorage {
  async isAsyncEncryptionAvailable() { return true; }
  async encryptStringAsync(text) { return Buffer.from(`enc:${Buffer.from(String(text)).toString('base64')}`); }
  async decryptStringAsync(buffer) {
    return { result: Buffer.from(buffer.toString().slice(4), 'base64').toString('utf8'), shouldReEncrypt: false };
  }
}

class FakeSession {
  constructor() {
    this.proxy = null;
    this.setProxyCalls = [];
    this.closeCalls = 0;
  }

  async setProxy(config) {
    this.proxy = config;
    this.setProxyCalls.push(config);
  }

  async closeAllConnections() {
    this.closeCalls += 1;
  }
}

class FakeManager extends EventEmitter {
  constructor({ binaryPath, getStartError }) {
    super();
    this.binaryPath = binaryPath;
    this.getStartError = getStartError;
    this.started = false;
    this.stopped = 0;
    this.killed = false;
    this.config = null;
    this.port = null;
  }

  async start({ config, port }) {
    const error = this.getStartError();
    if (error) throw error;
    this.config = config;
    this.port = port;
    this.started = true;
    this.emit('log', '00:00:00 Xray test log');
  }

  isRunning() {
    return this.started;
  }

  async stop() {
    this.stopped += 1;
    this.started = false;
  }

  killNow() {
    this.killed = true;
    this.started = false;
  }
}

async function waitFor(predicate, { timeout = 1500, interval = 10 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error('waitFor: условие не выполнилось вовремя');
}

async function createEnv(t, { resolveBinary = () => '/fake/xray' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-tunnel-controller-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await ProfileStore.create({
    filePath: path.join(dir, 'settings.json'),
    safeStorage: new FakeSafeStorage(),
    logger: { warn() {} }
  });
  const session = new FakeSession();
  const managers = [];
  const env = { store, session, managers, nextStartError: null };
  env.controller = new ProxyController({
    store,
    session,
    resolveBinary,
    userDataPath: dir,
    xrayManagerFactory: (binaryPath) => {
      const manager = new FakeManager({
        binaryPath,
        getStartError: () => {
          const error = env.nextStartError;
          env.nextStartError = null;
          return error;
        }
      });
      managers.push(manager);
      return manager;
    }
  });
  t.after(() => env.controller.killNow());
  return env;
}

test('initialize: прямой режим применяется к сессии сразу', async (t) => {
  const env = await createEnv(t);
  const status = await env.controller.initialize();

  assert.equal(status.phase, 'connected');
  assert.equal(status.activeId, 'direct');
  assert.equal(status.engine, 'direct');
  assert.deepEqual(env.session.proxy, { mode: 'direct' });
  assert.equal(env.session.closeCalls, 1);
  assert.equal(env.controller.getProxyAuth(), null);
});

test('переключение direct → Xray JSON → HTTP-прокси → direct', async (t) => {
  const env = await createEnv(t);
  await env.controller.initialize();
  const xrayProfile = await env.store.addProfile({ name: 'Мой Xray', input: XRAY_JSON });
  const proxyProfile = await env.store.addProfile({ name: 'Офис', input: PROXY_LINK });
  const applied = [];
  env.controller.on('applied', (info) => applied.push(info));

  const statusXray = await env.controller.activate(xrayProfile.id);
  assert.equal(statusXray.phase, 'connected');
  assert.equal(statusXray.engine, 'xray');
  assert.equal(env.store.getActiveId(), xrayProfile.id);
  assert.equal(env.managers.length, 1);
  const manager = env.managers[0];
  assert.equal(manager.binaryPath, '/fake/xray');
  assert.equal(manager.started, true);
  assert.equal(manager.config.inbounds[0].port, statusXray.localPort);
  assert.deepEqual(manager.config.outbounds[0].protocol, 'freedom');
  assert.equal(env.session.proxy.proxyRules, `socks5://127.0.0.1:${statusXray.localPort}`);
  assert.equal(env.session.proxy.proxyBypassRules, '');
  assert.equal(env.controller.getProxyAuth(), null);
  assert.equal(applied.at(-1).engine, 'xray');

  const statusProxy = await env.controller.activate(proxyProfile.id);
  assert.equal(statusProxy.phase, 'connected');
  assert.equal(statusProxy.engine, 'chromium');
  assert.equal(manager.stopped, 1);
  assert.equal(env.store.getActiveId(), proxyProfile.id);
  assert.deepEqual(env.session.proxy, { proxyRules: 'http://proxy.example.com:8080', proxyBypassRules: '' });
  assert.deepEqual(env.controller.getProxyAuth(), { username: 'user', password: 'pass' });
  assert.equal(applied.at(-1).engine, 'chromium');

  const statusDirect = await env.controller.activate('direct');
  assert.equal(statusDirect.engine, 'direct');
  assert.deepEqual(env.session.proxy, { mode: 'direct' });
  assert.equal(env.controller.getProxyAuth(), null);
  assert.equal(env.store.getActiveId(), 'direct');
  assert.equal(env.session.closeCalls, 4);
});

test('ошибка запуска нового профиля: откат к предыдущему и понятная ошибка', async (t) => {
  const env = await createEnv(t);
  await env.controller.initialize();
  const proxyProfile = await env.store.addProfile({ name: 'Офис', input: PROXY_LINK });
  const vlessProfile = await env.store.addProfile({ name: 'Домашний VLESS', input: VLESS_LINK });
  await env.controller.activate(proxyProfile.id);

  env.nextStartError = Object.assign(new Error('Xray-core завершился: test failure'), { code: 'XRAY_START_FAILED' });
  let thrown = null;
  try {
    await env.controller.activate(vlessProfile.id);
  } catch (error) {
    thrown = error;
  }

  assert.ok(thrown);
  assert.equal(thrown.code, 'XRAY_START_FAILED');
  assert.match(thrown.message, /Домашний VLESS/);
  assert.match(thrown.message, /возвращено к «Офис»/);

  const status = env.controller.getStatus();
  assert.equal(status.phase, 'connected');
  assert.equal(status.activeId, proxyProfile.id);
  assert.equal(status.engine, 'chromium');
  assert.equal(env.store.getActiveId(), proxyProfile.id);
  assert.deepEqual(env.session.proxy, { proxyRules: 'http://proxy.example.com:8080', proxyBypassRules: '' });
  assert.equal(status.lastError.failedProfileId, vlessProfile.id);
  assert.equal(status.lastError.rolledBackTo, proxyProfile.id);
  assert.equal(env.managers[0].started, false);

  env.controller.dismissLastError();
  assert.equal(env.controller.getStatus().lastError, null);
});

test('без Xray-core: ошибка XRAY_NOT_FOUND и откат к direct', async (t) => {
  const env = await createEnv(t, { resolveBinary: () => null });
  await env.controller.initialize();
  const vlessProfile = await env.store.addProfile({ name: 'VLESS', input: VLESS_LINK });

  await assert.rejects(env.controller.activate(vlessProfile.id), (error) => {
    assert.equal(error.code, 'XRAY_NOT_FOUND');
    assert.match(error.message, /Xray-core не найден/);
    return true;
  });

  const status = env.controller.getStatus();
  assert.equal(status.phase, 'connected');
  assert.equal(status.activeId, 'direct');
  assert.equal(env.store.getActiveId(), 'direct');
  assert.deepEqual(env.session.proxy, { mode: 'direct' });
  assert.equal(status.lastError.code, 'XRAY_NOT_FOUND');
  assert.equal(env.managers.length, 0);
});

test('reconnect при ошибке: fail-closed, активный профиль сохраняется', async (t) => {
  const env = await createEnv(t);
  await env.controller.initialize();
  const vlessProfile = await env.store.addProfile({ name: 'VLESS', input: VLESS_LINK });
  await env.controller.activate(vlessProfile.id);
  assert.equal(env.session.proxy.proxyRules.startsWith('socks5://127.0.0.1:'), true);

  env.nextStartError = Object.assign(new Error('boom'), { code: 'XRAY_START_FAILED' });
  await assert.rejects(env.controller.reconnect(), /boom/);

  const status = env.controller.getStatus();
  assert.equal(status.phase, 'error');
  assert.equal(status.activeId, vlessProfile.id);
  assert.equal(status.engine, null);
  assert.equal(status.error.code, 'XRAY_START_FAILED');
  assert.equal(env.store.getActiveId(), vlessProfile.id);
  assert.deepEqual(env.session.proxy, { proxyRules: FAIL_CLOSED_RULES, proxyBypassRules: '' });
  assert.equal(env.managers[0].started, false);

  // Заблокированный профиль остаётся выбранным: повторный activate переподключает его.
  const recovered = await env.controller.activate(vlessProfile.id);
  assert.equal(recovered.phase, 'connected');
  assert.equal(recovered.engine, 'xray');
  assert.equal(env.store.getActiveId(), vlessProfile.id);
  assert.equal(recovered.lastError, null);
  assert.equal(env.session.proxy.proxyRules, `socks5://127.0.0.1:${recovered.localPort}`);
});

test('падение Xray-core: сеть блокируется, статус становится error, затем переподключение работает', async (t) => {
  const env = await createEnv(t);
  await env.controller.initialize();
  const vlessProfile = await env.store.addProfile({ name: 'VLESS', input: VLESS_LINK });
  await env.controller.activate(vlessProfile.id);
  const firstManager = env.managers[0];

  firstManager.emit('crash', { code: 137, signal: null });
  await waitFor(() => env.controller.getStatus().phase === 'error');

  const failed = env.controller.getStatus();
  assert.equal(failed.error.code, 'XRAY_CRASHED');
  assert.match(failed.error.message, /137/);
  assert.equal(failed.activeId, vlessProfile.id);
  assert.equal(env.store.getActiveId(), vlessProfile.id);
  assert.deepEqual(env.session.proxy, { proxyRules: FAIL_CLOSED_RULES, proxyBypassRules: '' });

  const recovered = await env.controller.activate(vlessProfile.id);
  assert.equal(recovered.phase, 'connected');
  assert.equal(recovered.engine, 'xray');
  assert.equal(env.managers.length, 2);
  assert.equal(env.managers[1].started, true);
  assert.equal(env.session.proxy.proxyRules, `socks5://127.0.0.1:${recovered.localPort}`);
});

test('initialize с сохранённым, но недоступным Xray-профилем: fail-closed без отката в direct', async (t) => {
  const env = await createEnv(t, { resolveBinary: () => null });
  const vlessProfile = await env.store.addProfile({ name: 'VLESS', input: VLESS_LINK });
  await env.store.setActiveId(vlessProfile.id);

  const status = await env.controller.initialize();
  assert.equal(status.phase, 'error');
  assert.equal(status.activeId, vlessProfile.id);
  assert.equal(status.error.code, 'XRAY_NOT_FOUND');
  assert.equal(env.store.getActiveId(), vlessProfile.id);
  assert.deepEqual(env.session.proxy, { proxyRules: FAIL_CLOSED_RULES, proxyBypassRules: '' });
});

test('журнал и shutdown: процесс Xray останавливается, новые переключения отклоняются', async (t) => {
  const env = await createEnv(t);
  await env.controller.initialize();
  const vlessProfile = await env.store.addProfile({ name: 'VLESS', input: VLESS_LINK });
  await env.controller.activate(vlessProfile.id);
  const manager = env.managers[0];
  manager.emit('log', '00:00:01 test log line');

  const logs = env.controller.getLogs();
  assert.ok(logs.some((line) => line.includes('Xray-core запущен')));
  assert.ok(logs.some((line) => line.includes('test log line')));

  await env.controller.shutdown();
  assert.equal(manager.started, false);
  assert.ok(manager.stopped >= 1);
  await assert.rejects(env.controller.activate('direct'), (error) => {
    assert.equal(error.code, 'SHUTTING_DOWN');
    return true;
  });
});

test('неизвестный профиль отклоняется до изменения сети', async (t) => {
  const env = await createEnv(t);
  await env.controller.initialize();
  const callsBefore = env.session.setProxyCalls.length;
  await assert.rejects(env.controller.activate('missing-id'), (error) => {
    assert.equal(error.code, 'PROFILE_NOT_FOUND');
    return true;
  });
  assert.equal(env.session.setProxyCalls.length, callsBefore);
  assert.equal(env.controller.getStatus().phase, 'connected');
});

test('режим системного прокси', async (t) => {
  const env = await createEnv(t);
  await env.controller.initialize();
  const status = await env.controller.activate('system');
  assert.equal(status.engine, 'system');
  assert.equal(env.store.getActiveId(), 'system');
  assert.deepEqual(env.session.proxy, { mode: 'system' });
});
