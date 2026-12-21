'use strict';

const { EventEmitter } = require('node:events');
const path = require('node:path');
const { ACTIVE_DIRECT, ACTIVE_SYSTEM } = require('../../shared/constants');
const { parseProfileSecret } = require('./uri');
const { buildXrayConfig } = require('./xray-config');
const { getFreePort, XrayManager } = require('./xray-manager');

const FAIL_CLOSED_RULES = 'socks5://127.0.0.1:9';

function proxyError(message, code = 'PROXY_ERROR', cause) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function normalizeError(error, fallbackCode = 'PROXY_ERROR') {
  if (error instanceof Error) {
    if (!error.code) error.code = fallbackCode;
    return error;
  }
  return proxyError(String(error || 'Неизвестная ошибка'), fallbackCode);
}

function formatLogLine(message) {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} [gpt-tunnel] ${message}`;
}

/**
 * Управляет сетевым режимом окна ChatGPT.
 *
 * Для обычных прокси используется встроенный прокси Chromium (session.setProxy).
 * Для VLESS/VMess/Trojan/Shadowsocks/Xray JSON запускается локальный Xray-core
 * с SOCKS5-входом только на 127.0.0.1, а сессия ChatGPT направляется на него.
 *
 * При ошибке приложение не откатывается молча в прямой интернет: сессия
 * переводится на заведомо недоступный локальный порт (fail-closed).
 */
class ProxyController extends EventEmitter {
  constructor({
    store,
    session,
    resolveBinary = () => null,
    userDataPath = '',
    xrayManagerFactory = null,
    allocatePort = getFreePort,
    buildConfig = buildXrayConfig,
    logLimit = 200
  }) {
    super();
    if (!store) throw new Error('ProxyController: не передан store.');
    if (!session) throw new Error('ProxyController: не передана session.');

    this.store = store;
    this.session = session;
    this.resolveBinary = resolveBinary;
    this.userDataPath = userDataPath;
    this.xrayManagerFactory = xrayManagerFactory || ((binaryPath) => new XrayManager({
      binaryPath,
      workDir: path.join(this.userDataPath, 'xray')
    }));
    this.allocatePort = allocatePort;
    this.buildConfig = buildConfig;
    this.logLimit = logLimit;

    this.logs = [];
    this.proxyAuth = null;
    this.proxyRules = null;
    this.xrayManager = null;
    this.lastError = null;
    this._queue = Promise.resolve();
    this._initPromise = null;
    this._shuttingDown = false;
    this._shutdownPromise = null;
    this._generation = 0;
    this._initialized = false;

    this.status = {
      phase: 'idle',
      activeId: store.getActiveId(),
      activeName: '',
      engine: null,
      localPort: null,
      error: null,
      since: Date.now()
    };
    this.status.activeName = this._label(this.status.activeId);
  }

  _label(id) {
    if (id === ACTIVE_DIRECT) return 'Без прокси';
    if (id === ACTIVE_SYSTEM) return 'Системный прокси';
    const profile = this.store.getProfiles().find((item) => item.id === id);
    return profile ? profile.name : 'Подключение';
  }

  _addLog(formattedLine) {
    this.logs.push(formattedLine);
    if (this.logs.length > this.logLimit) this.logs.splice(0, this.logs.length - this.logLimit);
    this.emit('log', formattedLine);
  }

  _logMessage(message) {
    this._addLog(formatLogLine(message));
  }

  getLogs() {
    return [...this.logs];
  }

  getProxyAuth() {
    return this.proxyAuth ? { ...this.proxyAuth } : null;
  }

  /** Правила прокси для внешнего браузера авторизации (Chromium --proxy-server). */
  getExternalBrowserProxyRules() {
    return this.status.phase === 'connected' && this.proxyRules ? this.proxyRules : '';
  }

  getStatus() {
    return {
      ...this.status,
      error: this.status.error ? { ...this.status.error } : null,
      lastError: this.lastError ? { ...this.lastError } : null,
      initialized: this._initialized
    };
  }

  _updateStatus(patch) {
    const activeId = patch.activeId !== undefined ? patch.activeId : this.status.activeId;
    this.status = {
      ...this.status,
      ...patch,
      activeId,
      activeName: this._label(activeId),
      error: patch.error === undefined ? this.status.error : patch.error,
      since: Date.now()
    };
    this.emit('change', this.getStatus());
  }

  dismissLastError() {
    if (!this.lastError) return;
    this.lastError = null;
    this.emit('change', this.getStatus());
  }

  _enqueue(task) {
    if (this._shuttingDown) {
      return Promise.reject(proxyError('Приложение завершает работу.', 'SHUTTING_DOWN'));
    }
    const run = this._queue.then(task, task);
    this._queue = run.then(() => undefined, () => undefined);
    return run;
  }

  _assertKnownActive(id) {
    if (id === ACTIVE_DIRECT || id === ACTIVE_SYSTEM) return;
    if (typeof id !== 'string' || !this.store.getProfiles().some((profile) => profile.id === id)) {
      throw proxyError('Выбранное подключение не найдено.', 'PROFILE_NOT_FOUND');
    }
  }

  _resolveBinaryPath() {
    let resolved;
    try {
      resolved = this.resolveBinary();
    } catch (error) {
      this._logMessage(`Не удалось определить путь к Xray-core: ${error.message}`);
      return null;
    }
    if (typeof resolved === 'string') return resolved;
    if (resolved && typeof resolved.path === 'string') return resolved.path;
    return null;
  }

  _bindManager(manager) {
    manager.on('log', (line) => this._addLog(line));
    manager.on('crash', (info) => this._handleManagerCrash(manager, info));
  }

  _handleManagerCrash(manager, info = {}) {
    if (this.xrayManager !== manager) return;
    this.xrayManager = null;
    const failedGeneration = this._generation;
    const failedActiveId = this.status.activeId;
    const code = info.code ?? info.signal ?? 'неизвестно';

    // Ставим обработку в общую очередь, чтобы она не пересеклась с переключением профиля.
    this._enqueue(async () => {
      if (this._generation !== failedGeneration) return;
      if (this.store.getActiveId() !== failedActiveId) return;

      const message = `Xray-core неожиданно завершился (код ${code}). Соединение остановлено, доступ ChatGPT к сети заблокирован до переподключения.`;
      this._logMessage(message);
      await this._applyFailClosed();
      this._updateStatus({
        phase: 'error',
        activeId: failedActiveId,
        engine: null,
        localPort: null,
        error: { code: 'XRAY_CRASHED', message }
      });
      this.lastError = null;
      this.emit('change', this.getStatus());
    }).catch(() => {});
  }

  async _stopEngine() {
    const manager = this.xrayManager;
    this.xrayManager = null;
    if (!manager) return;
    try {
      await manager.stop();
    } catch (error) {
      this._logMessage(`Ошибка остановки Xray-core: ${error.message}`);
    } finally {
      manager.removeAllListeners();
    }
  }

  async _closeConnections() {
    if (this.session && typeof this.session.closeAllConnections === 'function') {
      await this.session.closeAllConnections();
    }
  }

  async _applyFailClosed() {
    this.proxyAuth = null;
    this.proxyRules = null;
    try {
      await this.session.setProxy({ proxyRules: FAIL_CLOSED_RULES, proxyBypassRules: '' });
      await this._closeConnections();
    } catch (error) {
      this._logMessage(`Не удалось включить аварийную блокировку сети: ${error.message}`);
    }
  }

  _setConnected(id, engine, localPort) {
    this._updateStatus({
      phase: 'connected',
      activeId: id,
      engine,
      localPort,
      error: null
    });
    this.emit('applied', { activeId: id, engine, port: localPort });
  }

  async _connect(id) {
    const generation = ++this._generation;

    await this._stopEngine();
    this.proxyAuth = null;
    this.proxyRules = null;
    this._updateStatus({
      phase: 'connecting',
      activeId: id,
      engine: null,
      localPort: null,
      error: null
    });

    if (id === ACTIVE_DIRECT) {
      await this.session.setProxy({ mode: 'direct' });
      await this._closeConnections();
      if (generation !== this._generation) return;
      this._setConnected(id, 'direct', null);
      return;
    }

    if (id === ACTIVE_SYSTEM) {
      await this.session.setProxy({ mode: 'system' });
      await this._closeConnections();
      if (generation !== this._generation) return;
      this._setConnected(id, 'system', null);
      return;
    }

    const profile = this.store.getProfileWithSecret(id);
    let parsed;
    try {
      parsed = parseProfileSecret(profile.config);
    } catch (error) {
      throw proxyError(error.message, error.code || 'INVALID_PROFILE', error);
    }

    // HTTP/HTTPS/SOCKS-прокси обслуживает сам Chromium — Xray не нужен.
    if (parsed.type === 'proxy') {
      const proxy = parsed.config;
      if (proxy.username || proxy.password) {
        this.proxyAuth = { username: proxy.username || '', password: proxy.password || '' };
      }
      const host = proxy.server.includes(':') ? `[${proxy.server}]` : proxy.server;
      const proxyRules = `${proxy.scheme}://${host}:${proxy.port}`;
      await this.session.setProxy({ proxyRules, proxyBypassRules: '' });
      await this._closeConnections();
      if (generation !== this._generation) return;
      this.proxyRules = proxyRules;
      this._setConnected(id, 'chromium', null);
      return;
    }

    // VLESS, VMess, Trojan, Shadowsocks, Xray JSON — через локальный Xray-core.
    const binaryPath = this._resolveBinaryPath();
    if (!binaryPath) {
      throw proxyError(
        'Xray-core не найден. Установите его в приложении (кнопка «Установить Xray-core») или укажите путь к бинарнику Xray.',
        'XRAY_NOT_FOUND'
      );
    }

    const port = await this.allocatePort();
    if (generation !== this._generation) return;

    let config;
    try {
      const configInput = parsed.type === 'xray-json'
        ? { type: 'xray-json', config: parsed.config }
        : parsed.config;
      config = this.buildConfig(configInput, { port });
    } catch (error) {
      throw proxyError(error.message, error.code || 'INVALID_XRAY_CONFIG', error);
    }

    const manager = this.xrayManagerFactory(binaryPath);
    this.xrayManager = manager;
    this._bindManager(manager);

    try {
      await manager.start({ config, port });
    } catch (error) {
      if (this.xrayManager === manager) this.xrayManager = null;
      manager.removeAllListeners();
      throw normalizeError(error, 'XRAY_START_FAILED');
    }

    if (this.xrayManager !== manager || typeof manager.isRunning !== 'function' || !manager.isRunning()) {
      if (this.xrayManager === manager) this.xrayManager = null;
      manager.removeAllListeners();
      await manager.stop().catch(() => {});
      throw proxyError('Xray-core завершился сразу после запуска. Проверьте настройки подключения.', 'XRAY_CRASHED');
    }

    const socksRules = `socks5://127.0.0.1:${port}`;
    await this.session.setProxy({ proxyRules: socksRules, proxyBypassRules: '' });
    await this._closeConnections();

    if (generation !== this._generation || this.xrayManager !== manager) {
      if (this.xrayManager === manager) this.xrayManager = null;
      manager.removeAllListeners();
      await manager.stop().catch(() => {});
      return;
    }

    this.proxyRules = socksRules;
    this._logMessage(`Xray-core запущен: SOCKS5 127.0.0.1:${port}, профиль «${profile.name}».`);
    this._setConnected(id, 'xray', port);
  }

  async _runConnect(id) {
    try {
      await this._connect(id);
    } catch (error) {
      const normalized = normalizeError(error);
      await this._stopEngine();
      this.proxyAuth = null;
      await this._applyFailClosed();
      this._updateStatus({
        phase: 'error',
        activeId: id,
        engine: null,
        localPort: null,
        error: { code: normalized.code || 'PROXY_ERROR', message: normalized.message }
      });
      throw normalized;
    }
  }

  initialize() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._enqueue(async () => {
      const target = this.store.getActiveId();
      this.lastError = null;
      try {
        await this._runConnect(target);
      } catch {
        // Статус ошибки и fail-closed уже выставлены; приложение продолжает работу,
        // чтобы пользователь мог открыть настройки и исправить подключение.
      }
      this._initialized = true;
      this.emit('change', this.getStatus());
      return this.getStatus();
    });
    return this._initPromise;
  }

  activate(targetId) {
    return this._enqueue(async () => {
      this._assertKnownActive(targetId);
      const previousId = this.store.getActiveId();
      this.lastError = null;

      if (targetId === previousId) {
        // Повторный выбор уже активного профиля = переподключение.
        await this._runConnect(targetId);
        this._emitAfterSuccess();
        return this.getStatus();
      }

      try {
        await this._runConnect(targetId);
        await this.store.setActiveId(targetId);
        this.lastError = null;
        this._emitAfterSuccess();
        return this.getStatus();
      } catch (error) {
        const reason = normalizeError(error);
        let rollbackSucceeded = false;
        let rollbackError = null;
        try {
          await this._runConnect(previousId);
          rollbackSucceeded = true;
        } catch (rollbackFailure) {
          rollbackError = normalizeError(rollbackFailure);
        }

        const failedName = this._label(targetId);
        const previousName = this._label(previousId);
        let message = `Не удалось подключиться к «${failedName}»: ${reason.message}`;
        if (rollbackSucceeded) {
          message += ` Соединение возвращено к «${previousName}».`;
        } else {
          message += ` Не удалось восстановить «${previousName}»: ${rollbackError?.message || 'неизвестная ошибка'}. Сеть ChatGPT заблокирована.`;
        }

        this.lastError = {
          code: reason.code || 'ACTIVATION_FAILED',
          message,
          failedProfileId: targetId,
          failedProfileName: failedName,
          rolledBackTo: rollbackSucceeded ? previousId : null,
          at: Date.now()
        };
        this._logMessage(message);
        this.emit('change', this.getStatus());
        throw proxyError(message, reason.code || 'ACTIVATION_FAILED', reason);
      }
    });
  }

  _emitAfterSuccess() {
    this.emit('change', this.getStatus());
  }

  reconnect() {
    return this._enqueue(async () => {
      const targetId = this.store.getActiveId();
      this.lastError = null;
      this.emit('change', this.getStatus());
      try {
        await this._runConnect(targetId);
        this._emitAfterSuccess();
        return this.getStatus();
      } catch (error) {
        throw normalizeError(error);
      }
    });
  }

  async shutdown() {
    if (this._shutdownPromise) return this._shutdownPromise;
    this._shuttingDown = true;
    this._shutdownPromise = (async () => {
      await this._queue.catch(() => {});
      await this._stopEngine();
    })();
    return this._shutdownPromise;
  }

  /** Аварийная синхронная остановка дочернего процесса (вызывается при выходе). */
  killNow() {
    if (this.xrayManager) this.xrayManager.killNow();
  }
}

module.exports = {
  ProxyController,
  FAIL_CLOSED_RULES,
  proxyError
};
