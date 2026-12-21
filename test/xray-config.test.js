'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseProfileSecret, ProfileParseError } = require('../src/main/proxy/uri');
const { buildXrayConfig, normalizeXrayJsonConfig } = require('../src/main/proxy/xray-config');

const UUID = '11111111-1111-4111-8111-111111111111';
const PORT = 20808;

function configFrom(link) {
  return parseProfileSecret(link).config;
}

function parseJson(link) {
  const parsed = parseProfileSecret(link);
  return buildXrayConfig(parsed.config, { port: PORT });
}

test('VLESS Reality + Vision: полный outbound и защита от QUIC', () => {
  const config = parseJson(`vless://${UUID}@203.0.113.10:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.example.com&fp=chrome&pbk=pubkey123&sid=ab12&spx=%2F&pqv=verify-key&type=tcp#R`);
  assert.equal(config.log.loglevel, 'warning');
  assert.equal(config.inbounds.length, 1);
  assert.equal(config.inbounds[0].protocol, 'socks');
  assert.equal(config.inbounds[0].listen, '127.0.0.1');
  assert.equal(config.inbounds[0].port, PORT);
  assert.equal(config.inbounds[0].settings.auth, 'noauth');

  assert.equal(config.outbounds.length, 2);
  const outbound = config.outbounds[0];
  assert.equal(outbound.tag, 'proxy');
  assert.equal(outbound.protocol, 'vless');
  assert.deepEqual(outbound.settings.vnext, [{ address: '203.0.113.10', port: 443, users: [{ id: UUID, encryption: 'none', flow: 'xtls-rprx-vision' }] }]);
  assert.equal(outbound.streamSettings.network, 'tcp');
  assert.equal(outbound.streamSettings.security, 'reality');
  assert.equal(outbound.streamSettings.tcpSettings, undefined);
  assert.deepEqual(outbound.streamSettings.realitySettings, {
    serverName: 'www.example.com',
    fingerprint: 'chrome',
    publicKey: 'pubkey123',
    shortId: 'ab12',
    spiderX: '/',
    mldsa65Verify: 'verify-key'
  });
  assert.equal(config.outbounds[1].protocol, 'blackhole');
  assert.deepEqual(config.routing.rules, [{ type: 'field', network: 'udp', port: '443', outboundTag: 'block' }]);
});

test('VLESS WebSocket + TLS: wsSettings и tlsSettings', () => {
  const config = parseJson(`vless://${UUID}@example.com:443?type=ws&security=tls&sni=cdn.example.com&host=cdn.example.com&path=%2Fws%3Fed%3D2048&fp=chrome&alpn=h2%2Chttp%2F1.1&allowInsecure=1#WS`);
  const outbound = config.outbounds[0];

  assert.deepEqual(outbound.streamSettings.wsSettings, {
    path: '/ws?ed=2048',
    headers: { Host: 'cdn.example.com' }
  });
  assert.deepEqual(outbound.streamSettings.tlsSettings, {
    serverName: 'cdn.example.com',
    allowInsecure: true,
    alpn: ['h2', 'http/1.1'],
    fingerprint: 'chrome'
  });
  assert.equal(outbound.settings.vnext[0].users[0].flow, undefined);
});

test('VLESS XHTTP: extra JSON и ошибка при некорректном extra', () => {
  const good = parseJson(`vless://${UUID}@example.com:443?type=xhttp&security=tls&mode=packet-up&path=%2Fx&host=example.com&extra=%7B%22xpad%22%3Atrue%7D#XHTTP`);
  const xhttp = good.outbounds[0].streamSettings.xhttpSettings;
  assert.equal(xhttp.mode, 'packet-up');
  assert.equal(xhttp.path, '/x');
  assert.equal(xhttp.host, 'example.com');
  assert.deepEqual(xhttp.extra, { xpad: true });

  const badConfig = configFrom(`vless://${UUID}@example.com:443?type=xhttp&security=tls&extra=not-json#Bad`);
  assert.throws(() => buildXrayConfig(badConfig, { port: PORT }), (error) => {
    assert.ok(error instanceof ProfileParseError);
    assert.equal(error.code, 'INVALID_XRAY_CONFIG');
    return true;
  });
});

test('VLESS TCP HTTP-заголовок и mKCP (локальный адрес без TLS)', () => {
  const tcpHttp = parseJson(`vless://${UUID}@127.0.0.1:80?type=tcp&security=none&headerType=http&host=h.example.com&path=%2Fp#TCP`);
  assert.deepEqual(tcpHttp.outbounds[0].streamSettings.tcpSettings, {
    header: {
      type: 'http',
      request: {
        path: ['/p'],
        headers: { Host: ['h.example.com'] }
      }
    }
  });
  assert.equal(tcpHttp.outbounds[0].streamSettings.security, 'none');
  assert.equal(tcpHttp.outbounds[0].streamSettings.tlsSettings, undefined);

  const kcp = parseJson(`vless://${UUID}@localhost:443?type=kcp&security=none&headerType=wechat-video&seed=abc#KCP`);
  assert.deepEqual(kcp.outbounds[0].streamSettings.kcpSettings, { header: { type: 'wechat-video' } });
});

test('VLESS без TLS: публичный сервер отклоняется, приватный и VLESS Encryption разрешены', () => {
  const publicConfig = configFrom(`vless://${UUID}@example.com:80?type=tcp&security=none#Public`);
  assert.throws(() => buildXrayConfig(publicConfig, { port: PORT }), (error) => {
    assert.ok(error instanceof ProfileParseError);
    assert.equal(error.code, 'VLESS_REQUIRES_ENCRYPTION');
    return true;
  });

  const privateConfig = configFrom(`vless://${UUID}@192.168.1.10:80?type=tcp&security=none#Private`);
  assert.equal(buildXrayConfig(privateConfig, { port: PORT }).outbounds[0].protocol, 'vless');

  const encryptedConfig = configFrom(`vless://${UUID}@example.com:443?type=tcp&security=none&encryption=mlkem768x25519plus.native.0rtt.test#Enc`);
  const built = buildXrayConfig(encryptedConfig, { port: PORT });
  assert.equal(built.outbounds[0].settings.vnext[0].users[0].encryption, 'mlkem768x25519plus.native.0rtt.test');
});

test('VMess: конфигурация outbound', () => {
  const payload = {
    v: '2', ps: 'VM', add: 'vmess.example.com', port: 8443, id: UUID, aid: 0, scy: 'aes-128-gcm', net: 'ws', type: 'none',
    host: 'cdn.example.com', path: '/vm', tls: 'tls', sni: 'cdn.example.com'
  };
  const config = parseJson(`vmess://${Buffer.from(JSON.stringify(payload)).toString('base64')}`);
  const outbound = config.outbounds[0];
  assert.equal(outbound.protocol, 'vmess');
  assert.deepEqual(outbound.settings.vnext[0], {
    address: 'vmess.example.com',
    port: 8443,
    users: [{ id: UUID, alterId: 0, security: 'aes-128-gcm' }]
  });
  assert.equal(outbound.streamSettings.network, 'ws');
  assert.equal(outbound.streamSettings.wsSettings.path, '/vm');
  assert.equal(outbound.streamSettings.tlsSettings.serverName, 'cdn.example.com');
});

test('Trojan gRPC + TLS', () => {
  const config = parseJson('trojan://secret@example.com:443?type=grpc&serviceName=grpc-svc&mode=multi&sni=example.com#T');
  const outbound = config.outbounds[0];
  assert.equal(outbound.protocol, 'trojan');
  assert.deepEqual(outbound.settings.servers, [{ address: 'example.com', port: 443, password: 'secret' }]);
  assert.deepEqual(outbound.streamSettings.grpcSettings, { serviceName: 'grpc-svc', multiMode: true });
  assert.equal(outbound.streamSettings.tlsSettings.serverName, 'example.com');
});

test('Shadowsocks: outbound без streamSettings', () => {
  const link = `ss://${Buffer.from('aes-256-gcm:password').toString('base64')}@example.com:8388#SS`;
  const config = parseJson(link);
  const outbound = config.outbounds[0];
  assert.equal(outbound.protocol, 'shadowsocks');
  assert.deepEqual(outbound.settings.servers, [{ address: 'example.com', port: 8388, method: 'aes-256-gcm', password: 'password' }]);
  assert.equal(outbound.streamSettings, undefined);
});

test('Xray JSON: inbounds заменяются, остальные секции сохраняются, исходник не мутирует', () => {
  const source = {
    log: { loglevel: 'debug', access: 'none' },
    inbounds: [{ tag: 'old-socks', listen: '0.0.0.0', port: 10808, protocol: 'socks', settings: {} }],
    outbounds: [
      { tag: 'my-vless', protocol: 'vless', settings: { vnext: [{ address: 'example.com', port: 443, users: [{ id: UUID, encryption: 'none' }] }] } },
      { tag: 'direct', protocol: 'freedom' }
    ],
    dns: { servers: ['1.1.1.1', 'localhost'] },
    routing: { domainStrategy: 'IPIfNonMatch', rules: [{ type: 'field', domain: ['domain:example.com'], outboundTag: 'my-vless' }] }
  };
  const snapshot = JSON.parse(JSON.stringify(source));
  const parsed = parseProfileSecret(JSON.stringify(source));
  const config = buildXrayConfig({ type: 'xray-json', config: parsed.config }, { port: PORT });

  assert.equal(config.log.loglevel, 'debug');
  assert.equal(config.log.access, 'none');
  assert.equal(config.inbounds.length, 1);
  assert.equal(config.inbounds[0].port, PORT);
  assert.equal(config.inbounds[0].settings.auth, 'noauth');
  assert.deepEqual(config.outbounds, source.outbounds);
  assert.deepEqual(config.dns, source.dns);
  assert.deepEqual(config.routing, source.routing);
  assert.deepEqual(source, snapshot);
});

test('Xray JSON: loglevel по умолчанию и валидация', () => {
  const normalized = normalizeXrayJsonConfig({ outbounds: [{ protocol: 'freedom' }] }, { port: 12345 });
  assert.equal(normalized.log.loglevel, 'warning');
  assert.equal(normalized.inbounds[0].port, 12345);

  assert.throws(() => buildXrayConfig({ type: 'xray-json', config: { outbounds: [] } }, { port: PORT }), /outbounds/);
  assert.throws(() => buildXrayConfig({ type: 'vless', network: 'tcp' }, { port: 0 }), /порт/i);
  assert.throws(() => buildXrayConfig({ type: 'vless', network: 'tcp' }, { port: 70000 }), /порт/i);
});
