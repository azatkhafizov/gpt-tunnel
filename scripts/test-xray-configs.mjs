#!/usr/bin/env node
/**
 * Интеграционная проверка с настоящим Xray-core:
 * 1) все генерируемые конфигурации проходят `xray run -test`;
 * 2) XrayManager запускает Xray, а HTTP-запрос реально проходит через локальный SOCKS5;
 * 3) ошибка конфигурации корректно приводит к XRAY_START_FAILED без зависших процессов.
 *
 * Запуск: npm run test:xray (требуется предварительно `npm run download-xray`).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { parseProfileSecret } = require('../src/main/proxy/uri.js');
const { buildXrayConfig } = require('../src/main/proxy/xray-config.js');
const { XrayManager, getFreePort } = require('../src/main/proxy/xray-manager.js');

const __filename = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(__filename), '..');
const binaryPath = process.env.GPT_TUNNEL_XRAY_PATH
  || path.join(projectRoot, 'vendor', 'xray', process.platform === 'win32' ? 'xray.exe' : 'xray');

if (!fs.existsSync(binaryPath)) {
  console.error(`Xray-core не найден: ${binaryPath}\nСначала выполните: npm run download-xray`);
  process.exit(1);
}

const UUID = '11111111-1111-4111-8111-111111111111';
const { publicKey } = crypto.generateKeyPairSync('x25519');
const realityPublicKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');

const cases = {
  'vless-reality': `vless://${UUID}@203.0.113.10:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.example.com&fp=chrome&pbk=${realityPublicKey}&sid=ab12&spx=%2F&type=tcp#Reality`,
  'vless-ws-tls': `vless://${UUID}@example.com:443?type=ws&security=tls&sni=cdn.example.com&host=cdn.example.com&path=%2Fws%3Fed%3D2048&fp=chrome&alpn=h2%2Chttp%2F1.1#WS`,
  'vless-grpc-tls': `vless://${UUID}@example.com:443?type=grpc&security=tls&serviceName=svc&mode=multi&sni=example.com#gRPC`,
  'vless-xhttp-auto': `vless://${UUID}@example.com:443?type=xhttp&security=tls&mode=auto&path=%2Fx&host=example.com&extra=%7B%22xpad%22%3Atrue%7D#XHTTP`,
  'vless-xhttp-stream-one': `vless://${UUID}@example.com:443?type=xhttp&security=tls&mode=stream-one&path=%2Fx&host=example.com&alpn=h2#XHTTP-H2`,
  'vless-httpupgrade': `vless://${UUID}@example.com:443?type=httpupgrade&security=tls&path=%2Fu&host=example.com&sni=example.com#HU`,
  'vless-tcp-http-tls': `vless://${UUID}@example.com:443?type=tcp&security=tls&headerType=http&host=h.example.com&path=%2Fp&sni=example.com#TCP-HTTP`,
  'vless-kcp-tls': `vless://${UUID}@example.com:443?type=kcp&security=tls&headerType=wechat-video&seed=abc&sni=example.com#KCP`,
  'vless-tcp-private-no-tls': `vless://${UUID}@127.0.0.1:80?type=tcp&security=none&headerType=http&host=h.example.com&path=%2Fp#Private`,
  'vmess-ws-tls': `vmess://${Buffer.from(JSON.stringify({ v: '2', ps: 'VMess', add: 'vmess.example.com', port: 8443, id: UUID, aid: 0, scy: 'auto', net: 'ws', type: 'none', host: 'cdn.example.com', path: '/vm', tls: 'tls', sni: 'cdn.example.com' })).toString('base64')}`,
  'vmess-grpc-tls': `vmess://${Buffer.from(JSON.stringify({ v: '2', ps: 'VMess gRPC', add: 'vmess.example.com', port: 8443, id: UUID, aid: 0, scy: 'auto', net: 'grpc', type: 'multi', path: 'svc', tls: 'tls', sni: 'vmess.example.com' })).toString('base64')}`,
  'vmess-tcp-http': `vmess://${Buffer.from(JSON.stringify({ v: '2', ps: 'VMess TCP', add: 'vmess.example.com', port: 80, id: UUID, aid: 0, scy: 'auto', net: 'tcp', type: 'http', host: 'h.example.com', path: '/p', tls: '' })).toString('base64')}`,
  'vmess-kcp': `vmess://${Buffer.from(JSON.stringify({ v: '2', ps: 'VMess KCP', add: 'vmess.example.com', port: 443, id: UUID, aid: 0, scy: 'auto', net: 'kcp', type: 'wechat-video', path: 'seed', tls: '' })).toString('base64')}`,
  'trojan-grpc-tls': 'trojan://secret@example.com:443?type=grpc&serviceName=grpc-svc&mode=multi&sni=example.com#Trojan',
  'trojan-ws-tls': 'trojan://secret@example.com:443?type=ws&path=%2Fws&host=cdn.example.com&sni=cdn.example.com#Trojan',
  'shadowsocks-aes-256-gcm': `ss://${Buffer.from('aes-256-gcm:password').toString('base64')}@example.com:8388#SS`,
  'xray-json-freedom': JSON.stringify({
    outbounds: [{ tag: 'direct', protocol: 'freedom' }],
    dns: { servers: ['1.1.1.1'] },
    routing: { domainStrategy: 'AsIs', rules: [] }
  })
};

const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gpt-tunnel-xray-test-'));
let failed = 0;
let passed = 0;

try {
  console.log(`Xray-core: ${binaryPath}\n`);
  console.log('Проверка конфигураций через xray run -test:');
  for (const [name, input] of Object.entries(cases)) {
    try {
      const parsed = parseProfileSecret(input);
      const configInput = parsed.type === 'xray-json' ? { type: 'xray-json', config: parsed.config } : parsed.config;
      const config = buildXrayConfig(configInput, { port: 20808, logLevel: 'warning' });
      const file = path.join(workDir, `${name}.json`);
      fs.writeFileSync(file, JSON.stringify(config, null, 2));
      const result = spawnSync(binaryPath, ['run', '-test', '-c', file], { encoding: 'utf8' });
      if (result.status === 0) {
        console.log(`  OK   ${name}`);
        passed += 1;
      } else {
        const details = `${result.stdout || ''}${result.stderr || ''}`.split('\n').filter(Boolean).slice(-2).join(' | ');
        console.log(`  FAIL ${name}: ${details}`);
        failed += 1;
      }
    } catch (error) {
      console.log(`  FAIL ${name}: ${error.message}`);
      failed += 1;
    }
  }

  console.log('\nПроверка реального прохождения трафика через локальный SOCKS5 Xray:');
  const httpServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, via: 'freedom', path: req.url }));
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const httpPort = httpServer.address().port;

  const manager = new XrayManager({ binaryPath, workDir: path.join(workDir, 'runtime') });
  try {
    const socksPort = await getFreePort();
    const runtimeConfig = buildXrayConfig(
      { type: 'xray-json', config: { outbounds: [{ tag: 'direct', protocol: 'freedom' }] } },
      { port: socksPort }
    );
    await manager.start({ config: runtimeConfig, port: socksPort, timeoutMs: 10000 });
    assert.equal(manager.isRunning(), true);

    const response = await httpViaSocks5(socksPort, '127.0.0.1', httpPort, '/check');
    assert.match(response, /^HTTP\/1\.1 200/);
    assert.match(response, /"via":"freedom"/);
    assert.match(response, /"path":"\/check"/);
    console.log(`  OK   HTTP-запрос прошёл через SOCKS5 127.0.0.1:${socksPort}`);
    passed += 1;

    await manager.stop();
    assert.equal(manager.isRunning(), false);
    assert.equal(await canConnect(socksPort), false);
    console.log('  OK   Xray остановлен, порт освобождён');
    passed += 1;
  } finally {
    manager.killNow();
    await new Promise((resolve) => httpServer.close(resolve));
  }

  console.log('\nПроверка обработки ошибки запуска Xray:');
  const badManager = new XrayManager({ binaryPath, workDir: path.join(workDir, 'bad-runtime') });
  try {
    const badPort = await getFreePort();
    const badConfig = {
      log: { loglevel: 'warning' },
      inbounds: [{ listen: '127.0.0.1', port: badPort, protocol: 'socks', settings: { auth: 'noauth', udp: true } }],
      outbounds: [{ protocol: 'this-protocol-does-not-exist' }]
    };
    await assert.rejects(badManager.start({ config: badConfig, port: badPort, timeoutMs: 5000 }), (error) => {
      assert.equal(error.code, 'XRAY_START_FAILED');
      assert.ok(error.message.length > 20);
      return true;
    });
    assert.equal(badManager.isRunning(), false);
    console.log('  OK   некорректный конфиг => XRAY_START_FAILED, процесс не остался висеть');
    passed += 1;
  } finally {
    badManager.killNow();
  }
} finally {
  await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
}

function canConnect(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(400);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

function socks5Handshake(proxyPort, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: proxyPort });
    let stage = 0;
    let buffer = Buffer.alloc(0);
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(error);
    };

    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 0) {
        if (buffer.length < 2) return;
        if (buffer[0] !== 0x05 || buffer[1] !== 0x00) return fail(new Error('SOCKS5: метод аутентификации отклонён'));
        buffer = buffer.subarray(2);
        stage = 1;
        const hostBytes = Buffer.from(targetHost, 'utf8');
        const request = Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length, ...hostBytes, (targetPort >> 8) & 0xff, targetPort & 0xff]);
        socket.write(request);
      }
      if (stage === 1) {
        if (buffer.length < 4) return;
        if (buffer[0] !== 0x05) return fail(new Error('SOCKS5: некорректный ответ'));
        if (buffer[1] !== 0x00) return fail(new Error(`SOCKS5: сервер вернул ошибку ${buffer[1]}`));
        const atyp = buffer[3];
        let length;
        if (atyp === 0x01) length = 4 + 4 + 2;
        else if (atyp === 0x04) length = 4 + 16 + 2;
        else if (atyp === 0x03) {
          if (buffer.length < 5) return;
          length = 4 + 1 + buffer[4] + 2;
        } else return fail(new Error('SOCKS5: неизвестный тип адреса'));
        if (buffer.length < length) return;

        settled = true;
        stage = 2;
        socket.removeListener('data', onData);
        const leftover = buffer.subarray(length);
        socket.pause();
        resolve({ socket, leftover });
      }
    };

    socket.on('connect', () => socket.write(Buffer.from([0x05, 0x01, 0x00])));
    socket.on('data', onData);
    socket.on('error', fail);
    socket.setTimeout(5000, () => fail(new Error('SOCKS5: таймаут рукопожатия')));
  });
}

async function httpViaSocks5(proxyPort, targetHost, targetPort, requestPath) {
  const { socket, leftover } = await socks5Handshake(proxyPort, targetHost, targetPort);
  return new Promise((resolve, reject) => {
    let response = '';
    const timer = setTimeout(() => reject(new Error('HTTP через SOCKS5: таймаут')), 5000);
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(response);
    };
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8');
      if (response.includes('\r\n\r\n') && response.includes('"via":"freedom"')) finish();
    });
    socket.on('end', () => {
      clearTimeout(timer);
      resolve(response);
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.setTimeout(0);
    socket.resume();
    if (leftover.length) socket.unshift(leftover);
    socket.write(`GET ${requestPath} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nConnection: close\r\n\r\n`);
  });
}

console.log(`\nИтого: ${passed} успешно, ${failed} ошибок.`);
if (failed > 0) process.exitCode = 1;
