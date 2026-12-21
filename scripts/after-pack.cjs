'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * electron-builder копирует extraResources (vendor/xray/xray) без прав на запуск.
 * Возвращаем исполняемый бит встроенному Xray-core для Linux и macOS.
 */
module.exports = async function afterPack(context) {
  const platform = context.electronPlatformName;
  if (platform === 'win32') return;

  const productFilename = context.packager?.appInfo?.productFilename || 'GPT Tunnel';
  const resourcesDir = platform === 'darwin'
    ? path.join(context.appOutDir, `${productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');
  const binaryPath = path.join(resourcesDir, 'bin', 'xray');

  if (fs.existsSync(binaryPath)) {
    fs.chmodSync(binaryPath, 0o755);
    console.log(`  • [after-pack] chmod 755 ${binaryPath}`);
  }
};
