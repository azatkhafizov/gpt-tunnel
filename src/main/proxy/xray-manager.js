'use strict';

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fsp = require('node:fs/promises');
const path = require('node:path');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : null;
      server.close((error) => {
        if (error) reject(error);
        else if (!port) reject(new Error('Не удалось выделить локальный порт для Xray.'));
        else resolve(port);
      });
    });
  });
}

function canConnect(port, timeout = 300) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function formatClock(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

async function terminateChild(child, graceMs = 1500) {
  if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    child.kill('SIGTERM');
  } catch {
    // Процесс уже завершился.
  }
  const forceTimer = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Процесс уже завершился.
    }
  }, graceMs);
  await Promise.race([exited, delay(graceMs + 1500)]);
  clearTimeout(forceTimer);
}

class XrayManager extends EventEmitter {
  constructor({ binaryPath, workDir, logLimit = 200 }) {
    super();
    this.binaryPath = binaryPath;
    this.workDir = workDir;
    this.logLimit = logLimit;
    this.logs = [];
    this.child = null;
    this.port = null;
    this._intentional = new WeakSet();
    this._partial = new Map();
  }

  isRunning() {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null);
  }

  getLogs() {
    return [...this.logs];
  }

  getRecentErrors(limit = 3) {
    const lines = this.logs
      .map((line) => line.replace(/^\d{2}:\d{2}:\d{2}\s+(?:!\s+)?/, '').trim())
      .filter((line) => line && !/^Xray\s+\d/i.test(line));
    const errors = lines.filter((line) => /failed|error|invalid|unknown|refused|panic|fatal|cannot|unsupported/i.test(line));
    const selected = (errors.length ? errors : lines).slice(-limit);
    return selected.join(' | ').slice(0, 500);
  }

  _pushLog(streamName, rawLine) {
    const line = String(rawLine || '').replace(/\s+$/, '').slice(0, 2000);
    if (!line.trim()) return;
    const formatted = `${formatClock()} ${streamName === 'stderr' ? '! ' : ''}${line}`;
    this.logs.push(formatted);
    if (this.logs.length > this.logLimit) this.logs.splice(0, this.logs.length - this.logLimit);
    this.emit('log', formatted);
  }

  _attachOutput(child) {
    const attach = (stream, streamName) => {
      if (!stream) return;
      this._partial.set(stream, '');
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        const combined = (this._partial.get(stream) || '') + chunk;
        const lines = combined.split(/\r?\n/);
        this._partial.set(stream, lines.pop() || '');
        for (const line of lines) this._pushLog(streamName, line);
      });
      stream.on('end', () => {
        const rest = this._partial.get(stream) || '';
        if (rest) this._pushLog(streamName, rest);
        this._partial.delete(stream);
      });
    };
    attach(child.stdout, 'stdout');
    attach(child.stderr, 'stderr');
  }

  _failedToStart(message, cause) {
    const error = new Error(message);
    error.code = 'XRAY_START_FAILED';
    if (cause) error.cause = cause;
    return error;
  }

  async start({ config, port, timeoutMs = 10000 }) {
    if (!this.binaryPath) {
      const error = new Error('Не указан путь к Xray-core.');
      error.code = 'XRAY_NOT_FOUND';
      throw error;
    }
    if (!config || typeof config !== 'object') throw new Error('Не передана конфигурация Xray.');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Некорректный локальный порт Xray.');

    if (this.isRunning()) await this.stop();

    await fsp.mkdir(this.workDir, { recursive: true, mode: 0o700 });
    const configPath = path.join(this.workDir, 'runtime-config.json');
    await fsp.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    try {
      await fsp.chmod(configPath, 0o600);
    } catch {
      // chmod не поддерживается на некоторых файловых системах (например, Windows).
    }

    this.logs = [];
    this._partial.clear();

    let child;
    try {
      child = spawn(this.binaryPath, ['run', '-c', configPath], {
        cwd: path.dirname(this.binaryPath),
        env: { ...process.env, XRAY_LOCATION_ASSET: path.dirname(this.binaryPath) },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (cause) {
      throw this._failedToStart(`Не удалось запустить Xray-core: ${cause.message}`, cause);
    }

    let spawnError = null;
    let ready = false;
    child.once('error', (error) => {
      spawnError = error;
    });

    this._attachOutput(child);
    this.child = child;
    this.port = port;

    child.once('exit', (code, signal) => {
      const isCurrent = this.child === child;
      if (isCurrent) {
        this.child = null;
        this.port = null;
      }
      if (isCurrent && ready && !this._intentional.has(child)) {
        this.emit('crash', { code, signal, logs: this.getLogs() });
      }
      this.emit('exit', { code, signal, intentional: this._intentional.has(child) });
    });

    const deadline = Date.now() + timeoutMs;
    let connected = false;
    try {
      while (Date.now() < deadline) {
        if (spawnError) {
          throw this._failedToStart(`Не удалось запустить Xray-core: ${spawnError.message}`, spawnError);
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          const details = this.getRecentErrors();
          throw this._failedToStart(
            `Xray-core завершился сразу после запуска (код ${child.exitCode ?? child.signalCode})${details ? `: ${details}` : '. Проверьте параметры подключения.'}`
          );
        }
        if (await canConnect(port)) {
          connected = true;
          break;
        }
        await delay(80);
      }

      if (!connected) {
        const details = this.getRecentErrors();
        throw this._failedToStart(
          `Xray-core не начал слушать локальный порт ${port} за ${Math.round(timeoutMs / 1000)} с.${details ? ` ${details}` : ''}`
        );
      }

      // Даём процессу шанс упасть сразу после открытия порта (например, из-за ошибки конфигурации).
      await delay(80);
      if (spawnError) {
        throw this._failedToStart(`Не удалось запустить Xray-core: ${spawnError.message}`, spawnError);
      }
      if (this.child !== child || child.exitCode !== null || child.signalCode !== null) {
        const details = this.getRecentErrors();
        throw this._failedToStart(
          `Xray-core завершился сразу после запуска (код ${child.exitCode ?? child.signalCode})${details ? `: ${details}` : '.'}`
        );
      }

      ready = true;
      return { port, pid: child.pid };
    } catch (error) {
      this._intentional.add(child);
      if (this.child === child) {
        this.child = null;
        this.port = null;
      }
      await terminateChild(child);
      throw error;
    }
  }

  async stop() {
    const child = this.child;
    this.child = null;
    this.port = null;
    if (!child) return;
    this._intentional.add(child);
    await terminateChild(child);
  }

  /** Синхронная аварийная остановка — вызывается только при выходе процесса приложения. */
  killNow() {
    const child = this.child;
    this.child = null;
    this.port = null;
    if (!child) return;
    this._intentional.add(child);
    try {
      child.kill('SIGKILL');
    } catch {
      // Процесс уже завершился.
    }
  }
}

module.exports = {
  XrayManager,
  getFreePort,
  terminateChild
};
