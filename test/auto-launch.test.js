'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  AUTOSTART_ARG,
  quoteDesktopArg,
  getLinuxAutostartPath,
  buildLinuxAutoStartEntry,
  applyAutoLaunch
} = require('../src/main/auto-launch');

test('quoteDesktopArg и Linux .desktop: кавычки, проценты и аргумент --autostart', () => {
  assert.equal(quoteDesktopArg('/opt/GPT Tunnel/gpt-tunnel'), '"/opt/GPT Tunnel/gpt-tunnel"');
  assert.equal(quoteDesktopArg('/opt/$HOME/a`b"c\\d'), '"/opt/\\$HOME/a\\`b\\"c\\\\d"');
  assert.equal(quoteDesktopArg('/opt/100%/gpt-tunnel'), '"/opt/100%%/gpt-tunnel"');

  const entry = buildLinuxAutoStartEntry({ app: { isPackaged: true, getAppPath: () => '/unused' } });
  assert.match(entry, /^\[Desktop Entry\]/);
  assert.match(entry, /Name=GPT Tunnel/);
  assert.ok(entry.includes(quoteDesktopArg(process.execPath)));
  assert.ok(entry.includes(AUTOSTART_ARG));
  assert.match(entry, /X-GNOME-Autostart-enabled=true/);

  const devEntry = buildLinuxAutoStartEntry({ app: { isPackaged: false, getAppPath: () => '/home/user/project with space' } });
  assert.ok(devEntry.includes('"/home/user/project with space"'));
});

test('applyAutoLaunch на Linux создаёт и удаляет XDG autostart файл', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-tunnel-autostart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: path.join(dir, 'config') };
  const app = { isPackaged: true, getAppPath: () => '/app', setLoginItemSettings() { throw new Error('не должен вызываться на Linux'); } };

  const expectedPath = path.join(dir, 'config', 'autostart', 'gpt-tunnel.desktop');
  assert.equal(getLinuxAutostartPath({ env, home: dir }), expectedPath);

  const enabled = await applyAutoLaunch(true, { app, platform: 'linux', env, home: dir });
  assert.deepEqual(enabled, { enabled: true, filePath: expectedPath });
  assert.ok(fs.existsSync(expectedPath));
  assert.match(fs.readFileSync(expectedPath, 'utf8'), /Exec=.*--autostart/);

  const disabled = await applyAutoLaunch(false, { app, platform: 'linux', env, home: dir });
  assert.equal(disabled.enabled, false);
  assert.ok(!fs.existsSync(expectedPath));

  // Повторное выключение не падает.
  assert.equal((await applyAutoLaunch(false, { app, platform: 'linux', env, home: dir })).enabled, false);
});

test('applyAutoLaunch на Windows передаёт путь, аргументы и openAtLogin', async () => {
  const calls = [];
  const app = {
    isPackaged: false,
    getAppPath: () => '/repo/gpt-tunnel',
    setLoginItemSettings(options) { calls.push(options); }
  };

  await applyAutoLaunch(true, { app, platform: 'win32' });
  assert.deepEqual(calls.at(-1), {
    openAtLogin: true,
    path: process.execPath,
    args: ['/repo/gpt-tunnel', AUTOSTART_ARG]
  });

  app.isPackaged = true;
  await applyAutoLaunch(false, { app, platform: 'win32' });
  assert.deepEqual(calls.at(-1), {
    openAtLogin: false,
    path: process.execPath,
    args: [AUTOSTART_ARG]
  });
});

test('applyAutoLaunch на macOS использует openAsHidden', async () => {
  const calls = [];
  const app = {
    isPackaged: true,
    getAppPath: () => '/Applications/GPT Tunnel.app',
    setLoginItemSettings(options) { calls.push(options); }
  };
  await applyAutoLaunch(true, { app, platform: 'darwin' });
  assert.deepEqual(calls.at(-1), { openAtLogin: true, openAsHidden: true });
  await applyAutoLaunch(false, { app, platform: 'darwin' });
  assert.deepEqual(calls.at(-1), { openAtLogin: false, openAsHidden: false });
});

test('applyAutoLaunch на неподдерживаемой платформе выбрасывает AUTOLAUNCH_UNSUPPORTED', async () => {
  await assert.rejects(applyAutoLaunch(true, { app: {}, platform: 'freebsd' }), (error) => {
    assert.equal(error.code, 'AUTOLAUNCH_UNSUPPORTED');
    return true;
  });
});
