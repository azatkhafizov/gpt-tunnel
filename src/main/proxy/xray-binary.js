'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

function xrayBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'xray.exe' : 'xray';
}

function isExecutableFile(filePath, platform = process.platform) {
  if (!filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(names, env = process.env, platform = process.platform) {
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

/**
 * Ищет Xray-core в порядке приоритета:
 * 1) путь, выбранный пользователем в настройках;
 * 2) переменные окружения GPT_TUNNEL_XRAY_PATH / XRAY_BINARY;
 * 3) встроенный бинарник упакованного приложения (resources/bin);
 * 4) vendor/xray в режиме разработки;
 * 5) автоматически скачанный бинарник в userData/bin;
 * 6) PATH системы.
 */
function resolveXrayBinary(options = {}) {
  const {
    settingsPath = '',
    env = process.env,
    resourcesPath = '',
    projectRoot = '',
    userDataPath = '',
    platform = process.platform
  } = options;
  const exe = xrayBinaryName(platform);
  const candidates = [];

  if (settingsPath) candidates.push({ path: settingsPath, source: 'custom' });
  if (env.GPT_TUNNEL_XRAY_PATH) candidates.push({ path: env.GPT_TUNNEL_XRAY_PATH, source: 'env' });
  if (env.XRAY_BINARY) candidates.push({ path: env.XRAY_BINARY, source: 'env' });

  if (resourcesPath) candidates.push({ path: path.join(resourcesPath, 'bin', exe), source: 'bundled' });
  if (projectRoot) candidates.push({ path: path.join(projectRoot, 'vendor', 'xray', exe), source: 'vendor' });
  if (userDataPath) candidates.push({ path: path.join(userDataPath, 'bin', exe), source: 'managed' });

  for (const candidate of candidates) {
    if (isExecutableFile(candidate.path, platform)) {
      return { path: candidate.path, source: candidate.source, managed: candidate.source === 'managed' };
    }
  }

  const onPath = findOnPath([exe, 'xray'], env, platform);
  if (onPath) return { path: onPath, source: 'path', managed: false };

  return null;
}

async function probeXrayBinary(binaryPath, { timeout = 5000 } = {}) {
  if (!isExecutableFile(binaryPath)) {
    const error = new Error('Файл Xray-core не найден или не является исполняемым.');
    error.code = 'XRAY_INVALID';
    throw error;
  }

  let stdout = '';
  let stderr = '';
  try {
    const result = await execFileAsync(binaryPath, ['version'], {
      timeout,
      windowsHide: true,
      maxBuffer: 1024 * 1024
    });
    stdout = result.stdout || '';
    stderr = result.stderr || '';
  } catch (cause) {
    const error = new Error('Не удалось запустить Xray-core. Проверьте, что это официальный исполняемый файл Xray для вашей ОС и архитектуры.');
    error.code = 'XRAY_INVALID';
    error.cause = cause;
    throw error;
  }

  const output = `${stdout}\n${stderr}`;
  const match = output.match(/Xray\s+([0-9][^\s,)]*)/i);
  if (!match) {
    const error = new Error('Файл не похож на Xray-core: команда «version» не вернула версию Xray.');
    error.code = 'XRAY_INVALID';
    throw error;
  }

  return { version: match[1], output: output.trim() };
}

module.exports = {
  xrayBinaryName,
  isExecutableFile,
  findOnPath,
  resolveXrayBinary,
  probeXrayBinary
};
