'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  xrayBinaryName,
  isExecutableFile,
  findOnPath,
  resolveXrayBinary,
  probeXrayBinary
} = require('../src/main/proxy/xray-binary');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-tunnel-xraybin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutable(filePath, content = '#!/bin/sh\nexit 0\n') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

test('xrayBinaryName зависит от платформы', () => {
  assert.equal(xrayBinaryName('linux'), 'xray');
  assert.equal(xrayBinaryName('darwin'), 'xray');
  assert.equal(xrayBinaryName('win32'), 'xray.exe');
});

test('resolveXrayBinary: приоритет пользовательского пути, env, bundled, vendor, managed, PATH', (t) => {
  const dir = makeTempDir(t);
  const exe = process.platform === 'win32' ? 'xray.exe' : 'xray';

  const settingsPath = writeExecutable(path.join(dir, 'custom', 'my-xray'));
  const envPath = writeExecutable(path.join(dir, 'env', exe));
  const resourcesPath = path.join(dir, 'resources');
  const bundledPath = writeExecutable(path.join(resourcesPath, 'bin', exe));
  const projectRoot = path.join(dir, 'project');
  const vendorPath = writeExecutable(path.join(projectRoot, 'vendor', 'xray', exe));
  const userDataPath = path.join(dir, 'userdata');
  const managedPath = writeExecutable(path.join(userDataPath, 'bin', exe));
  const pathDir = path.join(dir, 'pathbin');
  const onPath = writeExecutable(path.join(pathDir, exe));

  const base = {
    resourcesPath,
    projectRoot,
    userDataPath,
    env: { PATH: pathDir },
    platform: process.platform
  };

  assert.deepEqual(resolveXrayBinary({ ...base, settingsPath, env: { ...base.env, GPT_TUNNEL_XRAY_PATH: envPath } }), {
    path: settingsPath, source: 'custom', managed: false
  });
  assert.deepEqual(resolveXrayBinary({ ...base, env: { ...base.env, GPT_TUNNEL_XRAY_PATH: envPath } }), {
    path: envPath, source: 'env', managed: false
  });
  assert.deepEqual(resolveXrayBinary({ ...base, env: { ...base.env, XRAY_BINARY: envPath } }), {
    path: envPath, source: 'env', managed: false
  });
  assert.deepEqual(resolveXrayBinary(base), { path: bundledPath, source: 'bundled', managed: false });

  fs.rmSync(path.dirname(bundledPath), { recursive: true, force: true });
  assert.deepEqual(resolveXrayBinary(base), { path: vendorPath, source: 'vendor', managed: false });

  fs.rmSync(path.dirname(vendorPath), { recursive: true, force: true });
  assert.deepEqual(resolveXrayBinary(base), { path: managedPath, source: 'managed', managed: true });

  fs.rmSync(path.dirname(managedPath), { recursive: true, force: true });
  assert.deepEqual(resolveXrayBinary(base), { path: onPath, source: 'path', managed: false });

  fs.rmSync(path.dirname(onPath), { recursive: true, force: true });
  assert.equal(resolveXrayBinary(base), null);

  // Несуществующий пользовательский путь игнорируется, поиск продолжается.
  assert.equal(resolveXrayBinary({ ...base, settingsPath: path.join(dir, 'missing-xray') }), null);
});

test('resolveXrayBinary не считает неисполняемый файл на Linux/macOS бинарником Xray', { skip: process.platform === 'win32' }, (t) => {
  const dir = makeTempDir(t);
  const notExecutable = path.join(dir, 'xray');
  fs.writeFileSync(notExecutable, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
  fs.chmodSync(notExecutable, 0o644);
  assert.equal(isExecutableFile(notExecutable, 'linux'), false);
  assert.equal(resolveXrayBinary({ settingsPath: notExecutable, resourcesPath: '', projectRoot: '', userDataPath: '', env: { PATH: '' }, platform: 'linux' }), null);
});

test('findOnPath ищет исполняемый файл по каталогам PATH', (t) => {
  const dir = makeTempDir(t);
  const binDir = path.join(dir, 'bin');
  const target = writeExecutable(path.join(binDir, xrayBinaryName(process.platform)));
  const found = findOnPath([xrayBinaryName(process.platform)], { PATH: `${path.join(dir, 'empty')}${path.delimiter}${binDir}` }, process.platform);
  assert.equal(found, target);
});

test('probeXrayBinary разбирает версию и отклоняет неподходящие файлы', { skip: process.platform === 'win32' }, async (t) => {
  const dir = makeTempDir(t);
  const good = writeExecutable(path.join(dir, 'xray-good'), '#!/bin/sh\necho "Xray 26.11.9 (Xray, Penetrates Everything.) test"\n');
  const probed = await probeXrayBinary(good);
  assert.equal(probed.version, '26.11.9');
  assert.match(probed.output, /Penetrates/);

  const wrongOutput = writeExecutable(path.join(dir, 'xray-wrong'), '#!/bin/sh\necho "not xray"\n');
  await assert.rejects(probeXrayBinary(wrongOutput), (error) => {
    assert.equal(error.code, 'XRAY_INVALID');
    return true;
  });

  const failing = writeExecutable(path.join(dir, 'xray-failing'), '#!/bin/sh\nexit 1\n');
  await assert.rejects(probeXrayBinary(failing), (error) => {
    assert.equal(error.code, 'XRAY_INVALID');
    return true;
  });

  await assert.rejects(probeXrayBinary(path.join(dir, 'missing')), (error) => {
    assert.equal(error.code, 'XRAY_INVALID');
    return true;
  });
});
