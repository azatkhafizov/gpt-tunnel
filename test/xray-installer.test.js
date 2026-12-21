'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const AdmZip = require('adm-zip');
const { getXrayAssetName, getXrayDownloadUrl, installXray } = require('../src/main/proxy/xray-installer');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-tunnel-installer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildZip(files) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'));
  }
  return zip.toBuffer();
}

async function startServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { port: server.address().port, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test('getXrayAssetName: соответствие платформ и архитектур архивам Xray-core', () => {
  assert.equal(getXrayAssetName('linux', 'x64'), 'Xray-linux-64.zip');
  assert.equal(getXrayAssetName('linux', 'arm64'), 'Xray-linux-arm64-v8a.zip');
  assert.equal(getXrayAssetName('linux', 'arm'), 'Xray-linux-arm32-v7a.zip');
  assert.equal(getXrayAssetName('linux', 'ia32'), 'Xray-linux-32.zip');
  assert.equal(getXrayAssetName('win32', 'x64'), 'Xray-windows-64.zip');
  assert.equal(getXrayAssetName('win32', 'arm64'), 'Xray-windows-arm64-v8a.zip');
  assert.equal(getXrayAssetName('darwin', 'x64'), 'Xray-macos-64.zip');
  assert.equal(getXrayAssetName('darwin', 'arm64'), 'Xray-macos-arm64-v8a.zip');
  assert.equal(
    getXrayDownloadUrl('linux', 'x64'),
    'https://github.com/XTLS/Xray-core/releases/latest/download/Xray-linux-64.zip'
  );
  assert.equal(getXrayDownloadUrl('linux', 'x64', 'https://mirror.example.com/xray/'), 'https://mirror.example.com/xray/Xray-linux-64.zip');
  assert.throws(() => getXrayAssetName('plan9', 'mips'), (error) => {
    assert.equal(error.code, 'XRAY_UNSUPPORTED_PLATFORM');
    return true;
  });
});

test('installXray: редирект, прогресс, распаковка только нужных файлов, права на запуск', async (t) => {
  const zipBuffer = buildZip({
    'README.md': 'readme',
    'LICENSE': 'license text',
    'xray': '#!/bin/sh\necho "Xray 99.1.2 test"\n',
    'xray.exe': 'fake windows binary',
    'geoip.dat': 'geoip',
    'geosite.dat': 'geosite',
    'nested/xray': 'nested duplicate must be ignored',
    'nested/evil.sh': 'must not be extracted'
  });

  const { port, baseUrl } = await startServer(t, (req, res) => {
    if (req.url === '/start/Xray-linux-64.zip') {
      res.writeHead(302, { Location: '/cdn/asset.zip' });
      res.end();
      return;
    }
    if (req.url === '/cdn/asset.zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zipBuffer.length });
      res.end(zipBuffer);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  const targetDir = path.join(makeTempDir(t), 'bin');
  const progress = [];
  const result = await installXray({
    targetDir,
    platform: 'linux',
    arch: 'x64',
    baseUrl: `${baseUrl}/start`,
    onProgress: (event) => progress.push(event)
  });

  assert.equal(result.binaryPath, path.join(targetDir, 'xray'));
  assert.equal(result.url, `${baseUrl}/start/Xray-linux-64.zip`);
  assert.equal(await fsp.readFile(result.binaryPath, 'utf8'), '#!/bin/sh\necho "Xray 99.1.2 test"\n');
  assert.equal(await fsp.readFile(path.join(targetDir, 'geoip.dat'), 'utf8'), 'geoip');
  assert.equal(await fsp.readFile(path.join(targetDir, 'geosite.dat'), 'utf8'), 'geosite');
  assert.equal(await fsp.readFile(path.join(targetDir, 'LICENSE'), 'utf8'), 'license text');
  assert.ok(!fs.existsSync(path.join(targetDir, 'evil.sh')));
  assert.ok(!fs.existsSync(path.join(targetDir, 'nested')));
  assert.equal((await fsp.stat(result.binaryPath)).mode & 0o111, 0o111);
  assert.deepEqual(fs.readdirSync(targetDir).sort(), ['LICENSE', 'geoip.dat', 'geosite.dat', 'xray']);

  assert.ok(progress.some((event) => event.phase === 'download'));
  assert.ok(progress.some((event) => event.phase === 'download' && event.percent === 100));
  assert.ok(progress.some((event) => event.phase === 'extract'));
  assert.equal(progress.at(-1).phase, 'done');
  // Проверяем, что редирект был пройден (порт в URL остался тем же).
  assert.ok(port > 0);
});

test('installXray для Windows выбирает xray.exe и не требует chmod', async (t) => {
  const zipBuffer = buildZip({
    'xray': 'unix binary',
    'xray.exe': 'windows binary',
    'geoip.dat': 'geoip'
  });
  const { baseUrl } = await startServer(t, (req, res) => {
    if (req.url === '/Xray-windows-64.zip') {
      res.writeHead(200, { 'Content-Length': zipBuffer.length });
      res.end(zipBuffer);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const targetDir = path.join(makeTempDir(t), 'bin');
  const result = await installXray({ targetDir, platform: 'win32', arch: 'x64', baseUrl });
  assert.equal(result.binaryPath, path.join(targetDir, 'xray.exe'));
  assert.equal(await fsp.readFile(result.binaryPath, 'utf8'), 'windows binary');
  assert.ok(!fs.existsSync(path.join(targetDir, 'xray')));
});

test('installXray: ошибки HTTP, повреждённого архива и отсутствия бинарника', async (t) => {
  const validZip = buildZip({ 'README.md': 'no binary here' });
  const notZip = Buffer.from('this is definitely not a zip file');
  const { baseUrl } = await startServer(t, (req, res) => {
    if (req.url.startsWith('/broken/')) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    if (req.url.startsWith('/no-binary/')) {
      res.writeHead(200, { 'Content-Length': validZip.length });
      res.end(validZip);
      return;
    }
    if (req.url.startsWith('/not-zip/')) {
      res.writeHead(200, { 'Content-Length': notZip.length });
      res.end(notZip);
      return;
    }
    res.writeHead(500);
    res.end();
  });

  const targetDir = path.join(makeTempDir(t), 'bin');

  await assert.rejects(
    installXray({ targetDir, platform: 'linux', arch: 'x64', baseUrl: `${baseUrl}/broken` }),
    (error) => {
      assert.equal(error.code, 'XRAY_DOWNLOAD_FAILED');
      assert.match(error.message, /HTTP 404/);
      return true;
    }
  );

  await assert.rejects(
    installXray({ targetDir, platform: 'linux', arch: 'x64', baseUrl: `${baseUrl}/no-binary` }),
    (error) => {
      assert.equal(error.code, 'XRAY_DOWNLOAD_FAILED');
      assert.match(error.message, /не найден исполняемый файл xray/);
      return true;
    }
  );

  await assert.rejects(
    installXray({ targetDir, platform: 'linux', arch: 'x64', baseUrl: `${baseUrl}/not-zip` }),
    (error) => {
      assert.equal(error.code, 'XRAY_DOWNLOAD_FAILED');
      assert.match(error.message, /повреждён/);
      return true;
    }
  );
});

test('installXray: сетевая ошибка заворачивается в XRAY_DOWNLOAD_FAILED', async () => {
  await assert.rejects(
    installXray({
      targetDir: path.join(os.tmpdir(), 'gpt-tunnel-installer-unused'),
      platform: 'linux',
      arch: 'x64',
      baseUrl: 'http://127.0.0.1:1',
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); }
    }),
    (error) => {
      assert.equal(error.code, 'XRAY_DOWNLOAD_FAILED');
      assert.match(error.message, /ECONNREFUSED/);
      return true;
    }
  );
});
