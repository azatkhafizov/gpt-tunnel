'use strict';

const net = require('node:net');
const { ProfileParseError } = require('./uri');

function compact(object) {
  for (const key of Object.keys(object)) {
    if (object[key] === undefined) delete object[key];
  }
  return object;
}

/**
 * Xray 26 запрещает VLESS без TLS/Reality/ VLESS Encryption для публичных адресов,
 * но разрешает такие конфигурации для localhost и приватных сетей.
 */
function isLocalOrPrivateHost(host) {
  const value = String(host || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!value) return false;
  if (value === 'localhost' || value.endsWith('.localhost')) return true;

  if (net.isIPv4(value)) {
    const [a, b] = value.split('.').map(Number);
    return a === 10
      || a === 127
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 169 && b === 254)
      || (a === 100 && b >= 64 && b <= 127);
  }

  if (net.isIPv6(value)) {
    return value === '::1'
      || value.startsWith('fc')
      || value.startsWith('fd')
      || /^fe[89ab]/.test(value);
  }

  return false;
}

function parseExtra(extra) {
  if (!extra) return undefined;
  if (typeof extra === 'object' && !Array.isArray(extra)) return extra;
  try {
    const parsed = JSON.parse(String(extra));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('extra должен быть JSON-объектом');
    }
    return parsed;
  } catch (error) {
    throw new ProfileParseError(`Xray: некорректный параметр extra (${error.message}).`, 'INVALID_XRAY_CONFIG');
  }
}

function buildStreamSettings(config) {
  const network = config.network || 'tcp';
  const security = config.security || 'none';
  const stream = { network, security };

  switch (network) {
    case 'tcp': {
      if (config.headerType === 'http') {
        stream.tcpSettings = {
          header: {
            type: 'http',
            request: {
              path: [config.path || '/'],
              headers: config.host ? { Host: [config.host] } : {}
            }
          }
        };
      }
      break;
    }
    case 'ws': {
      stream.wsSettings = compact({
        path: config.path || '/',
        headers: config.host ? { Host: config.host } : undefined
      });
      break;
    }
    case 'grpc': {
      stream.grpcSettings = compact({
        serviceName: config.serviceName || config.path || '',
        authority: config.authority || config.host || undefined,
        multiMode: config.mode === 'multi' ? true : undefined
      });
      break;
    }
    case 'httpupgrade': {
      stream.httpupgradeSettings = compact({
        path: config.path || '/',
        host: config.host || undefined
      });
      break;
    }
    case 'xhttp': {
      stream.xhttpSettings = compact({
        path: config.path || '/',
        host: config.host || undefined,
        mode: config.mode || 'auto',
        extra: parseExtra(config.extra)
      });
      break;
    }
    case 'kcp': {
      const headerType = config.headerType || 'none';
      stream.kcpSettings = compact({
        header: { type: headerType },
        seed: headerType === 'none' ? config.seed || config.path || undefined : undefined
      });
      break;
    }
    default:
      throw new ProfileParseError(`Транспорт «${network}» не поддерживается Xray в этом приложении.`, 'UNSUPPORTED_NETWORK');
  }

  if (security === 'tls') {
    stream.tlsSettings = compact({
      serverName: config.sni || config.host || config.server,
      allowInsecure: config.allowInsecure ? true : undefined,
      alpn: Array.isArray(config.alpn) && config.alpn.length ? [...config.alpn] : undefined,
      fingerprint: config.fingerprint || undefined
    });
  } else if (security === 'reality') {
    if (!config.publicKey) {
      throw new ProfileParseError('Reality: не указан публичный ключ (pbk).', 'INVALID_REALITY');
    }
    stream.realitySettings = compact({
      serverName: config.sni || config.host || config.server,
      fingerprint: config.fingerprint || 'chrome',
      publicKey: config.publicKey,
      shortId: config.shortId || '',
      spiderX: config.spiderX || '/',
      mldsa65Verify: config.mldsa65Verify || undefined
    });
  } else if (security !== 'none') {
    throw new ProfileParseError(`Тип шифрования «${security}» не поддерживается.`, 'UNSUPPORTED_SECURITY');
  }

  return stream;
}

function buildOutbound(config) {
  if (!config || typeof config !== 'object') {
    throw new ProfileParseError('Некорректная конфигурация подключения.');
  }

  switch (config.type) {
    case 'vless': {
      const encryption = config.encryption || 'none';
      const security = config.security || 'none';
      if (security === 'none' && encryption === 'none' && !isLocalOrPrivateHost(config.server)) {
        throw new ProfileParseError(
          'VLESS без TLS/Reality не поддерживается Xray 26 для публичных серверов. Используйте ссылку с security=tls, security=reality или VLESS Encryption (параметр encryption).',
          'VLESS_REQUIRES_ENCRYPTION'
        );
      }
      const user = { id: config.uuid, encryption };
      if (config.flow) user.flow = config.flow;
      return {
        tag: 'proxy',
        protocol: 'vless',
        settings: {
          vnext: [
            {
              address: config.server,
              port: config.port,
              users: [user]
            }
          ]
        },
        streamSettings: buildStreamSettings(config)
      };
    }
    case 'vmess': {
      return {
        tag: 'proxy',
        protocol: 'vmess',
        settings: {
          vnext: [
            {
              address: config.server,
              port: config.port,
              users: [
                {
                  id: config.uuid,
                  alterId: Number(config.alterId) || 0,
                  security: config.cipher || 'auto'
                }
              ]
            }
          ]
        },
        streamSettings: buildStreamSettings(config)
      };
    }
    case 'trojan': {
      return {
        tag: 'proxy',
        protocol: 'trojan',
        settings: {
          servers: [
            {
              address: config.server,
              port: config.port,
              password: config.password
            }
          ]
        },
        streamSettings: buildStreamSettings(config)
      };
    }
    case 'shadowsocks': {
      return {
        tag: 'proxy',
        protocol: 'shadowsocks',
        settings: {
          servers: [
            {
              address: config.server,
              port: config.port,
              method: config.method,
              password: config.password
            }
          ]
        }
      };
    }
    default:
      throw new ProfileParseError(`Протокол «${config.type}» не поддерживается Xray в этом приложении.`, 'UNSUPPORTED_PROTOCOL');
  }
}

function buildSocksInbound(port) {
  return {
    tag: 'gpt-tunnel-socks',
    listen: '127.0.0.1',
    port,
    protocol: 'socks',
    settings: {
      auth: 'noauth',
      udp: true,
      userLevel: 0
    },
    sniffing: {
      enabled: true,
      destOverride: ['http', 'tls', 'quic'],
      routeOnly: true
    }
  };
}

function assertPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ProfileParseError('Внутренний порт Xray должен быть числом от 1 до 65535.', 'INVALID_PORT');
  }
}

/**
 * Для пользовательского Xray JSON мы сохраняем outbounds, routing, dns и остальные
 * секции, но заменяем inbounds на один локальный SOCKS5-вход, чтобы Electron знал,
 * куда направлять трафик. Первый outbound остаётся выходом по умолчанию.
 */
function normalizeXrayJsonConfig(sourceConfig, { port, logLevel = 'warning' }) {
  assertPort(port);
  if (!sourceConfig || typeof sourceConfig !== 'object' || Array.isArray(sourceConfig)) {
    throw new ProfileParseError('Xray JSON должен быть объектом.', 'INVALID_XRAY_CONFIG');
  }
  if (!Array.isArray(sourceConfig.outbounds) || sourceConfig.outbounds.length === 0) {
    throw new ProfileParseError('Xray JSON: нужен непустой массив "outbounds".', 'INVALID_XRAY_CONFIG');
  }

  const config = JSON.parse(JSON.stringify(sourceConfig));
  config.log = { ...(config.log && typeof config.log === 'object' ? config.log : {}), loglevel: config.log?.loglevel || logLevel };
  config.inbounds = [buildSocksInbound(port)];
  return config;
}

function buildXrayConfig(profileConfig, { port, logLevel = 'warning' } = {}) {
  assertPort(port);
  if (!profileConfig || typeof profileConfig !== 'object') {
    throw new ProfileParseError('Некорректная конфигурация подключения.');
  }

  if (profileConfig.type === 'xray-json') {
    return normalizeXrayJsonConfig(profileConfig.config, { port, logLevel });
  }

  const outbound = buildOutbound(profileConfig);

  return {
    log: { loglevel: logLevel },
    inbounds: [buildSocksInbound(port)],
    outbounds: [outbound, { tag: 'block', protocol: 'blackhole' }],
    routing: {
      domainStrategy: 'AsIs',
      // QUIC/HTTP3 через SOCKS и UDP часто не работает у провайдеров VLESS.
      // Блокируем UDP/443, чтобы Chromium сразу перешёл на TCP.
      rules: [{ type: 'field', network: 'udp', port: '443', outboundTag: 'block' }]
    }
  };
}

module.exports = {
  buildXrayConfig,
  buildOutbound,
  buildStreamSettings,
  buildSocksInbound,
  normalizeXrayJsonConfig
};
