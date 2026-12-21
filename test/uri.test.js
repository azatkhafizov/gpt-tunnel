'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseProfileSecret, ProfileParseError } = require('../src/main/proxy/uri');

const UUID = '11111111-1111-4111-8111-111111111111';

function base64Url(value) {
  return Buffer.from(value, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

test('VLESS WebSocket + TLS: параметры, имя и сводка', () => {
  const link = `vless://${UUID}@example.com:443?type=ws&security=tls&sni=cdn.example.com&host=cdn.example.com&path=%2Fws%3Fed%3D2048&fp=chrome&alpn=h2%2Chttp%2F1.1#%D0%9C%D0%BE%D0%B9%20VLESS`;
  const parsed = parseProfileSecret(link);

  assert.equal(parsed.type, 'vless');
  assert.equal(parsed.canonical, link);
  assert.equal(parsed.suggestedName, 'Мой VLESS');
  assert.equal(parsed.config.uuid, UUID);
  assert.equal(parsed.config.server, 'example.com');
  assert.equal(parsed.config.port, 443);
  assert.equal(parsed.config.network, 'ws');
  assert.equal(parsed.config.security, 'tls');
  assert.equal(parsed.config.sni, 'cdn.example.com');
  assert.equal(parsed.config.host, 'cdn.example.com');
  assert.equal(parsed.config.path, '/ws?ed=2048');
  assert.deepEqual(parsed.config.alpn, ['h2', 'http/1.1']);
  assert.equal(parsed.config.fingerprint, 'chrome');
  assert.equal(parsed.config.encryption, 'none');
  assert.match(parsed.summary, /example\.com:443/);
  assert.match(parsed.summary, /TLS/);
  assert.match(parsed.summary, /WebSocket/);
  assert.deepEqual(parsed.meta, {
    kind: 'vless',
    server: 'example.com',
    port: 443,
    network: 'ws',
    security: 'tls'
  });
});

test('VLESS Reality: flow, pbk, sid, spx и fingerprint по умолчанию', () => {
  const link = `vless://${UUID}@203.0.113.10:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.example.com&pbk=abcdef123456&sid=ab12&spx=%2Ftest&pqv=ml-dsa-65-verify-value&type=tcp#Reality`;
  const parsed = parseProfileSecret(link);

  assert.equal(parsed.config.security, 'reality');
  assert.equal(parsed.config.flow, 'xtls-rprx-vision');
  assert.equal(parsed.config.publicKey, 'abcdef123456');
  assert.equal(parsed.config.shortId, 'ab12');
  assert.equal(parsed.config.spiderX, '/test');
  assert.equal(parsed.config.mldsa65Verify, 'ml-dsa-65-verify-value');
  assert.equal(parsed.config.fingerprint, 'chrome');
  assert.equal(parsed.config.network, 'tcp');
  assert.equal(parsed.suggestedName, 'Reality');
  assert.match(parsed.summary, /Reality/);
});

test('VLESS Reality без pbk отклоняется', () => {
  const link = `vless://${UUID}@example.com:443?security=reality&sni=example.com&type=tcp#Bad`;
  assert.throws(() => parseProfileSecret(link), (error) => {
    assert.ok(error instanceof ProfileParseError);
    assert.match(error.message, /pbk/i);
    return true;
  });
});

test('VLESS с некорректным UUID отклоняется', () => {
  assert.throws(() => parseProfileSecret('vless://not-a-uuid@example.com:443?type=tcp#Bad'), /UUID/);
});

test('VLESS с IPv6-адресом', () => {
  const parsed = parseProfileSecret(`vless://${UUID}@[2001:db8::1]:8443?type=grpc&security=tls&serviceName=svc&mode=multi#IPv6`);
  assert.equal(parsed.config.server, '2001:db8::1');
  assert.equal(parsed.config.port, 8443);
  assert.equal(parsed.config.network, 'grpc');
  assert.equal(parsed.config.serviceName, 'svc');
  assert.equal(parsed.config.mode, 'multi');
  assert.match(parsed.summary, /\[2001:db8::1\]:8443/);
});

test('VMess: Base64 JSON, WebSocket + TLS', () => {
  const payload = {
    v: '2',
    ps: 'Мой VMess',
    add: 'vmess.example.com',
    port: '8443',
    id: UUID,
    aid: '0',
    scy: 'auto',
    net: 'ws',
    type: 'none',
    host: 'cdn.example.com',
    path: '/vmess',
    tls: 'tls',
    sni: 'cdn.example.com',
    alpn: 'h2,http/1.1',
    fp: 'chrome'
  };
  const link = `vmess://${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}`;
  const parsed = parseProfileSecret(link);

  assert.equal(parsed.type, 'vmess');
  assert.equal(parsed.suggestedName, 'Мой VMess');
  assert.equal(parsed.config.server, 'vmess.example.com');
  assert.equal(parsed.config.port, 8443);
  assert.equal(parsed.config.uuid, UUID);
  assert.equal(parsed.config.alterId, 0);
  assert.equal(parsed.config.cipher, 'auto');
  assert.equal(parsed.config.network, 'ws');
  assert.equal(parsed.config.security, 'tls');
  assert.equal(parsed.config.host, 'cdn.example.com');
  assert.equal(parsed.config.path, '/vmess');
  assert.equal(parsed.config.sni, 'cdn.example.com');
  assert.deepEqual(parsed.config.alpn, ['h2', 'http/1.1']);
  assert.equal(parsed.meta.security, 'tls');
});

test('VMess: TCP HTTP-заголовок и gRPC', () => {
  const tcpPayload = {
    v: '2', ps: 'TCP-HTTP', add: 'a.example.com', port: 80, id: UUID, aid: 0, net: 'tcp', type: 'http', host: 'h.example.com', path: '/p', tls: ''
  };
  const tcp = parseProfileSecret(`vmess://${Buffer.from(JSON.stringify(tcpPayload)).toString('base64')}`);
  assert.equal(tcp.config.network, 'tcp');
  assert.equal(tcp.config.security, 'none');
  assert.equal(tcp.config.headerType, 'http');
  assert.equal(tcp.config.host, 'h.example.com');
  assert.equal(tcp.config.path, '/p');

  const grpcPayload = {
    v: '2', ps: 'gRPC', add: 'b.example.com', port: 443, id: UUID, aid: 0, net: 'grpc', type: 'multi', path: 'my-service', tls: 'tls', sni: 'b.example.com'
  };
  const grpc = parseProfileSecret(`vmess://${Buffer.from(JSON.stringify(grpcPayload)).toString('base64')}`);
  assert.equal(grpc.config.network, 'grpc');
  assert.equal(grpc.config.serviceName, 'my-service');
  assert.equal(grpc.config.mode, 'multi');
});

test('VMess с битым Base64/JSON отклоняется', () => {
  assert.throws(() => parseProfileSecret('vmess://%%%'), /Base64|JSON/i);
  assert.throws(() => parseProfileSecret(`vmess://${Buffer.from('not json').toString('base64')}`), /JSON/);
});

test('Trojan: пароль, TLS по умолчанию, gRPC', () => {
  const link = 'trojan://p%40ss%3Aword@example.com:443?type=grpc&serviceName=grpc-svc&mode=multi&sni=example.com#Troj';
  const parsed = parseProfileSecret(link);

  assert.equal(parsed.type, 'trojan');
  assert.equal(parsed.config.password, 'p@ss:word');
  assert.equal(parsed.config.server, 'example.com');
  assert.equal(parsed.config.port, 443);
  assert.equal(parsed.config.security, 'tls');
  assert.equal(parsed.config.network, 'grpc');
  assert.equal(parsed.config.serviceName, 'grpc-svc');
  assert.equal(parsed.config.mode, 'multi');
  assert.equal(parsed.suggestedName, 'Troj');
  assert.match(parsed.summary, /gRPC/);
});

test('Trojan: явный security=none и отсутствие пароля', () => {
  const parsed = parseProfileSecret('trojan://secret@example.com:8080?security=none&type=ws&path=%2Fws#Plain');
  assert.equal(parsed.config.security, 'none');
  assert.equal(parsed.config.network, 'ws');
  assert.throws(() => parseProfileSecret('trojan://example.com:443?security=tls'), /пароль/i);
});

test('Shadowsocks SIP002: base64url(method:password)', () => {
  const link = `ss://${base64Url('chacha20-ietf-poly1305:p:a:s:s')}@example.com:8388#SS%20node`;
  const parsed = parseProfileSecret(link);

  assert.equal(parsed.type, 'shadowsocks');
  assert.equal(parsed.config.method, 'chacha20-ietf-poly1305');
  assert.equal(parsed.config.password, 'p:a:s:s');
  assert.equal(parsed.config.server, 'example.com');
  assert.equal(parsed.config.port, 8388);
  assert.equal(parsed.suggestedName, 'SS node');
  assert.match(parsed.summary, /chacha20-ietf-poly1305/);
});

test('Shadowsocks SIP002: открытый method:password и legacy Base64', () => {
  const plain = parseProfileSecret('ss://aes-128-gcm:pass@example.com:8388');
  assert.equal(plain.config.method, 'aes-128-gcm');
  assert.equal(plain.config.password, 'pass');

  const legacyLink = `ss://${Buffer.from('aes-256-gcm:legacy-pass@example.com:8388').toString('base64')}#Legacy`;
  const legacy = parseProfileSecret(legacyLink);
  assert.equal(legacy.config.method, 'aes-256-gcm');
  assert.equal(legacy.config.password, 'legacy-pass');
  assert.equal(legacy.config.server, 'example.com');
  assert.equal(legacy.config.port, 8388);
  assert.equal(legacy.suggestedName, 'Legacy');
});

test('Shadowsocks с plugin отклоняется с понятным кодом', () => {
  const link = `ss://${base64Url('aes-256-gcm:pass')}@example.com:8388?plugin=v2ray-plugin#Plugin`;
  assert.throws(() => parseProfileSecret(link), (error) => {
    assert.equal(error.code, 'UNSUPPORTED_PLUGIN');
    return true;
  });
});

test('HTTP/SOCKS прокси: авторизация, схема, IPv6, имя', () => {
  const parsed = parseProfileSecret('http://user:p%40ss@proxy.example.com:8080/#Home');
  assert.equal(parsed.type, 'proxy');
  assert.equal(parsed.config.scheme, 'http');
  assert.equal(parsed.config.server, 'proxy.example.com');
  assert.equal(parsed.config.port, 8080);
  assert.equal(parsed.config.username, 'user');
  assert.equal(parsed.config.password, 'p@ss');
  assert.equal(parsed.canonical, 'http://user:p%40ss@proxy.example.com:8080');
  assert.equal(parsed.suggestedName, 'Home');
  assert.equal(parsed.summary, 'HTTP · proxy.example.com:8080 · с авторизацией');
  assert.ok(!parsed.summary.includes('p@ss'));

  const socks = parseProfileSecret('socks5h://[2001:db8::1]:1080');
  assert.equal(socks.config.scheme, 'socks5');
  assert.equal(socks.config.server, '2001:db8::1');
  assert.equal(socks.canonical, 'socks5://[2001:db8::1]:1080');

  const bare = parseProfileSecret('proxy.local:3128');
  assert.equal(bare.type, 'proxy');
  assert.equal(bare.config.scheme, 'http');
  assert.equal(bare.canonical, 'http://proxy.local:3128');

  const https = parseProfileSecret('https://proxy.example.com:443');
  assert.equal(https.config.scheme, 'https');
  assert.equal(https.config.port, 443);
});

test('Прокси без порта, с путём или неизвестной схемой отклоняется', () => {
  assert.throws(() => parseProfileSecret('http://proxy.example.com'), /порт/i);
  assert.throws(() => parseProfileSecret('http://proxy.example.com:8080/path'), /путь/i);
  assert.throws(() => parseProfileSecret('ftp://proxy.example.com:21'), /не поддерживается/i);
});

test('Xray JSON: метаданные и валидация', () => {
  const config = {
    outbounds: [
      {
        tag: 'my-proxy',
        protocol: 'vless',
        settings: { vnext: [{ address: 'vless.example.com', port: 443, users: [{ id: UUID, encryption: 'none' }] }] }
      }
    ]
  };
  const parsed = parseProfileSecret(JSON.stringify(config));
  assert.equal(parsed.type, 'xray-json');
  assert.equal(parsed.suggestedName, 'my-proxy');
  assert.equal(parsed.summary, 'Xray JSON · vless · vless.example.com:443');
  assert.equal(parsed.meta.protocol, 'vless');
  assert.equal(parsed.meta.server, 'vless.example.com');
  assert.equal(parsed.meta.port, 443);
  assert.ok(Array.isArray(parsed.config.outbounds));

  assert.throws(() => parseProfileSecret('{invalid'), /JSON/);
  assert.throws(() => parseProfileSecret('{"outbounds":[]}'), /outbounds/);
  assert.throws(() => parseProfileSecret('{"outbounds":[{"settings":{}}]}'), /protocol/);
});

test('Пустой ввод и неизвестный протокол отклоняются', () => {
  assert.throws(() => parseProfileSecret('   '), /Вставьте/);
  assert.throws(() => parseProfileSecret('wireguard://key@host:51820'), (error) => {
    assert.equal(error.code, 'UNSUPPORTED_PROTOCOL');
    return true;
  });
});

test('Устаревшие транспорты h2/http/quic отклоняются с подсказкой про XHTTP', () => {
  for (const type of ['h2', 'http', 'quic']) {
    const link = `vless://${UUID}@example.com:443?type=${type}&security=tls#Legacy`;
    assert.throws(() => parseProfileSecret(link), (error) => {
      assert.equal(error.code, 'UNSUPPORTED_NETWORK');
      assert.match(error.message, /XHTTP/);
      return true;
    });
  }
});
