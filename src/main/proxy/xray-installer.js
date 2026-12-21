'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const AdmZip = require('adm-zip');

const RELEASE_BASE_URL = 'https://github.com/XTLS/Xray-core/releases/latest/download';

function getXrayAssetName(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  const assets = {
    'win32-x64': 'Xray-windows-64.zip',
    'win32-ia32': 'Xray-windows-32.zip',
    'win32-arm64': 'Xray-windows-arm64-v8a.zip',
    'darwin-x64': 'Xray-macos-64.zip',
    'darwin-arm64': 'Xray-macos-arm64-v8a.zip',
    'linux-x64': 'Xray-linux-64.zip',
    'linux-ia32': 'Xray-linux-32.zip',
    'linux-arm': 'Xray-linux-arm32-v7a.zip',
    'linux-arm64': 'Xray-linux-arm64-v8a.zip',
    'linux-ppc64': 'Xray-linux-ppc64.zip',
    'linux-s390x': 'Xray-linux-s390x.zip',
    'linux-riscv64': 'Xray-linux-riscv64.zip',
    'linux-loong64': 'Xray-linux-loong64.zip'
  };
  const asset = assets[key];
  if (!asset) {
    const error = new Error(`Для платформы ${platform}/${arch} нет готового архива Xray-core. Укажите путь к бинарнику Xray вручную.`);
    error.code = 'XRAY_UNSUPPORTED_PLATFORM';
    throw error;
  }
  return asset;
}

function getXrayDownloadUrl(platform = process.platform, arch = process.arch, baseUrl = RELEASE_BASE_URL) {
  return `${String(baseUrl).replace(/\/+$/, '')}/${getXrayAssetName(platform, arch)}`;
}

async function downloadToBuffer(url, { fetchImpl = globalThis.fetch, onProgress, signal } = {}) {
  if (typeof fetchImpl !== 'function') {
    const error = new Error('В этой среде недоступен HTTP-клиент для загрузки Xray-core.');
    error.code = 'XRAY_DOWNLOAD_FAILED';
    throw error;
  }

  const timeoutSignal = AbortSignal.timeout(15 * 60 * 1000);
  const requestSignal = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let currentUrl = url;
  let response = null;

  try {
    for (let redirect = 0; redirect <= 8; redirect += 1) {
      response = await fetchImpl(currentUrl, {
        redirect: 'manual',
        signal: requestSignal,
        headers: { 'User-Agent': 'GPT-Tunnel/1.0 (+https://github.com/XTLS/Xray-core)' }
      });

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) throw new Error('сервер вернул редирект без адреса');
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      break;
    }

    if (!response || !response.ok) {
      const status = response ? response.status : 'нет ответа';
      const error = new Error(`Не удалось скачать Xray-core (HTTP ${status}). Проверьте доступ к GitHub.`);
      error.code = 'XRAY_DOWNLOAD_FAILED';
      throw error;
    }

    const total = Number(response.headers.get('content-length')) || 0;
    const chunks = [];
    let received = 0;

    const report = () => {
      if (typeof onProgress !== 'function') return;
      onProgress({
        phase: 'download',
        received,
        total,
        percent: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null
      });
    };

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        chunks.push(chunk);
        received += chunk.length;
        report();
      }
    } else {
      const chunk = Buffer.from(await response.arrayBuffer());
      chunks.push(chunk);
      received = chunk.length;
      report();
    }

    const buffer = Buffer.concat(chunks);
    if (buffer.length === 0) {
      const error = new Error('Скачанный архив Xray-core пуст.');
      error.code = 'XRAY_DOWNLOAD_FAILED';
      throw error;
    }
    return buffer;
  } catch (cause) {
    if (cause && cause.code === 'XRAY_DOWNLOAD_FAILED') throw cause;
    const error = new Error(`Не удалось скачать Xray-core: ${cause?.message || 'неизвестная ошибка сети'}. Проверьте подключение к интернету и доступ к GitHub.`);
    error.code = 'XRAY_DOWNLOAD_FAILED';
    error.cause = cause;
    throw error;
  }
}

/**
 * Скачивает официальный архив Xray-core и безопасно распаковывает только
 * известные файлы (бинарник, geoip.dat, geosite.dat, LICENSE) в targetDir.
 */
async function installXray(options = {}) {
  const {
    targetDir,
    platform = process.platform,
    arch = process.arch,
    baseUrl = RELEASE_BASE_URL,
    onProgress,
    fetchImpl,
    signal
  } = options;

  if (!targetDir) throw new Error('Не указана папка для установки Xray-core.');
  const binaryName = platform === 'win32' ? 'xray.exe' : 'xray';
  const url = getXrayDownloadUrl(platform, arch, baseUrl);

  if (typeof onProgress === 'function') {
    onProgress({ phase: 'download', received: 0, total: 0, percent: 0 });
  }
  const zipBuffer = await downloadToBuffer(url, { fetchImpl, onProgress, signal });

  if (typeof onProgress === 'function') onProgress({ phase: 'extract', percent: null });

  let zip;
  try {
    zip = new AdmZip(zipBuffer);
  } catch (cause) {
    const error = new Error('Скачанный архив Xray-core повреждён или имеет неожиданный формат.');
    error.code = 'XRAY_DOWNLOAD_FAILED';
    error.cause = cause;
    throw error;
  }

  const wanted = new Map([
    [binaryName, { name: binaryName, mode: platform === 'win32' ? 0o644 : 0o755 }],
    ['geoip.dat', { name: 'geoip.dat', mode: 0o644 }],
    ['geosite.dat', { name: 'geosite.dat', mode: 0o644 }],
    ['license', { name: 'LICENSE', mode: 0o644 }]
  ]);

  const found = new Map();
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    const normalized = entry.entryName.replace(/\\/g, '/');
    const base = path.posix.basename(normalized).toLowerCase();
    if (!wanted.has(base)) continue;
    const target = wanted.get(base);
    const existing = found.get(base);
    // Предпочитаем файлы в корне архива, а не во вложенных каталогах.
    if (!existing || normalized.split('/').length < existing.entry.entryName.split('/').length) {
      found.set(base, { ...target, entry });
    }
  }

  if (!found.has(binaryName.toLowerCase())) {
    const error = new Error(`В архиве Xray-core не найден исполняемый файл ${binaryName}.`);
    error.code = 'XRAY_DOWNLOAD_FAILED';
    throw error;
  }

  await fs.mkdir(targetDir, { recursive: true });
  const files = [];
  const binaryPath = path.join(targetDir, binaryName);

  for (const [key, item] of found) {
    const data = item.entry.getData();
    if (!data || data.length === 0) continue;
    const destination = path.join(targetDir, item.name);

    if (key === binaryName.toLowerCase()) {
      // Атомарная замена: на Linux можно обновить бинарник, даже если он запущен.
      const temporary = path.join(targetDir, `.${binaryName}.${process.pid}.${Date.now()}.tmp`);
      await fs.writeFile(temporary, data, { mode: item.mode });
      if (platform !== 'win32') await fs.chmod(temporary, 0o755);
      await fs.rename(temporary, destination);
    } else {
      await fs.writeFile(destination, data, { mode: item.mode });
    }
    files.push(destination);
  }

  if (platform !== 'win32') {
    try {
      fsSync.chmodSync(binaryPath, 0o755);
    } catch {
      // На некоторых ФС chmod может быть недоступен; ошибка проявится при запуске.
    }
  }

  if (typeof onProgress === 'function') onProgress({ phase: 'done', percent: 100 });

  return { binaryPath, files, url };
}

module.exports = {
  RELEASE_BASE_URL,
  getXrayAssetName,
  getXrayDownloadUrl,
  installXray
};
