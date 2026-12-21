'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const AUTOSTART_ARG = '--autostart';

function quoteDesktopArg(value) {
  const escaped = String(value)
    .replace(/%/g, '%%')
    .replace(/(["`$\\])/g, '\\$1');
  return `"${escaped}"`;
}

function getLinuxAutostartPath({ env = process.env, home = os.homedir() } = {}) {
  const configHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(configHome, 'autostart', 'gpt-tunnel.desktop');
}

function buildLinuxAutoStartEntry({ app }) {
  const args = app.isPackaged
    ? [process.execPath, AUTOSTART_ARG]
    : [process.execPath, app.getAppPath(), AUTOSTART_ARG];
  const execLine = args.map(quoteDesktopArg).join(' ');

  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=GPT Tunnel',
    'Comment=ChatGPT через прокси',
    `Exec=${execLine}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    ''
  ].join('\n');
}

/**
 * Включает или выключает автозапуск при входе в систему.
 * На Linux создаётся/удаляется XDG autostart .desktop файл,
 * на Windows/macOS используются штатные Login Items Electron.
 */
async function applyAutoLaunch(enabled, { app, platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const on = Boolean(enabled);

  if (platform === 'linux') {
    const filePath = getLinuxAutostartPath({ env, home });
    if (!on) {
      await fs.rm(filePath, { force: true });
      return { enabled: false, filePath: null };
    }
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, buildLinuxAutoStartEntry({ app }), { mode: 0o644 });
    return { enabled: true, filePath };
  }

  if (platform === 'win32') {
    const args = app.isPackaged ? [AUTOSTART_ARG] : [app.getAppPath(), AUTOSTART_ARG];
    app.setLoginItemSettings({
      openAtLogin: on,
      path: process.execPath,
      args
    });
    return { enabled: on, filePath: null };
  }

  if (platform === 'darwin') {
    app.setLoginItemSettings({
      openAtLogin: on,
      openAsHidden: on
    });
    return { enabled: on, filePath: null };
  }

  const error = new Error(`Автозапуск не поддерживается на платформе ${platform}.`);
  error.code = 'AUTOLAUNCH_UNSUPPORTED';
  throw error;
}

module.exports = {
  AUTOSTART_ARG,
  quoteDesktopArg,
  getLinuxAutostartPath,
  buildLinuxAutoStartEntry,
  applyAutoLaunch
};
