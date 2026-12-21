#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { installXray, getXrayAssetName } = require('../src/main/proxy/xray-installer.js');
const { probeXrayBinary } = require('../src/main/proxy/xray-binary.js');

const __filename = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(__filename), '..');
const targetDir = path.join(projectRoot, 'vendor', 'xray');

let platform = process.platform;
let arch = process.arch;
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--platform=')) platform = arg.split('=')[1];
  if (arg.startsWith('--arch=')) arch = arg.split('=')[1];
}

let lastPercent = -1;
let lastPhase = '';
function onProgress(progress) {
  if (progress.phase === 'download') {
    const percent = progress.percent ?? -1;
    if (percent !== lastPercent && (percent === -1 || percent === 100 || Math.floor(percent / 5) !== Math.floor(lastPercent / 5))) {
      lastPercent = percent;
      if (percent >= 0) process.stdout.write(`\rСкачивание Xray-core: ${percent}%   `);
      else process.stdout.write(`\rСкачивание Xray-core: ${(progress.received / 1024 / 1024).toFixed(1)} МБ   `);
    }
  } else if (progress.phase !== lastPhase) {
    lastPhase = progress.phase;
    if (progress.phase === 'extract') process.stdout.write('\rРаспаковка архива…                 \n');
  }
}

try {
  const asset = getXrayAssetName(platform, arch);
  console.log(`Платформа: ${platform}/${arch} (${asset})`);
  const result = await installXray({ targetDir, platform, arch, onProgress });
  process.stdout.write('\n');
  console.log(`Xray-core установлен: ${result.binaryPath}`);
  if (platform === process.platform && arch === process.arch) {
    const probed = await probeXrayBinary(result.binaryPath);
    console.log(`Версия: ${probed.version}`);
  }
  console.log('Теперь можно запускать приложение: npm start');
} catch (error) {
  process.stdout.write('\n');
  console.error(`Ошибка: ${error.message}`);
  process.exitCode = 1;
}
