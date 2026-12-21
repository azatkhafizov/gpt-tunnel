'use strict';

const { TYPE_LABELS } = require('../../shared/constants');

class ProfileParseError extends Error {
  constructor(message, code = 'INVALID_PROFILE') {
    super(message);
    this.name = 'ProfileParseError';
    this.code = code;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VMESS_CIPHERS = new Set(['auto', 'aes-128-gcm', 'chacha20-poly1305', 'none', 'zero']);

function fail(message, code = 'INVALID_PROFILE') {
  throw new ProfileParseError(message, code);
}

function cleanText(value, maxLength = 2048) {
  if (value === undefined || value === null) return '';
  const text = String(value).trim();
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

function cleanRemark(value) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function safeDecode(value) {
  try {
    return decodeURIComponent(String(value || ''));
  } catch {
    return String(value || '');
  }
}

function stripBrackets(host) {
  const value = cleanText(host);
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

function validateHost(host, context) {
  const value = stripBrackets(host);
  if (!value) fail(`${context}: не указан адрес сервера.`);
  if (/\s/.test(value)) fail(`${context}: адрес сервера содержит пробелы.`);
  return value;
}

function parsePort(value, context) {
  const raw = cleanText(value);
  if (!/^\d{1,5}$/.test(raw)) fail(`${context}: не указан или некорректен порт.`);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`${context}: порт должен быть числом от 1 до 65535.`);
  }
  return port;
}

function validateUuid(value, context) {
  const uuid = cleanText(value);
  if (!UUID_RE.test(uuid)) {
    fail(`${context}: некорректный UUID. Ожидается формат xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.`);
  }
  return uuid;
}

function formatHostPort(host, port) {
  return `${String(host).includes(':') ? `[${host}]` : host}:${port}`;
}

function isTruthy(value) {
  if (value === true || value === 1) return true;
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

function parseUrl(link, context) {
  try {
    return new URL(link);
  } catch {
    fail(`${context}: не удалось разобрать ссылку. Проверьте её формат.`);
  }
}

function decodeBase64(value) {
  const normalized = String(value || '').trim().replace(/-/g, '+').replace(/_/g, '/');
  if (!normalized || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    fail('Некорректные данные Base64.');
  }
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  return Buffer.from(padded, 'base64').toString('utf8');
}

function tryDecodeBase64(value) {
  try {
    return decodeBase64(value);
  } catch {
    return null;
  }
}

function normalizeNetwork(raw, context) {
  const value = cleanText(raw || 'tcp').toLowerCase();
  const aliases = {
    tcp: 'tcp',
    raw: 'tcp',
    ws: 'ws',
    websocket: 'ws',
    grpc: 'grpc',
    gun: 'grpc',
    httpupgrade: 'httpupgrade',
    xhttp: 'xhttp',
    splithttp: 'xhttp',
    kcp: 'kcp',
    mkcp: 'kcp'
  };
  if (value === 'h2' || value === 'http' || value === 'quic') {
    fail(`${context}: устаревший транспорт «${raw}» удалён из Xray 26. Используйте XHTTP (type=xhttp) или другой современный транспорт.`, 'UNSUPPORTED_NETWORK');
  }
  if (!Object.prototype.hasOwnProperty.call(aliases, value)) {
    fail(`${context}: транспорт «${raw}» не поддерживается. Доступны tcp, ws, grpc, httpupgrade, xhttp и kcp.`, 'UNSUPPORTED_NETWORK');
  }
  return aliases[value];
}

function normalizeSecurity(raw, context, fallback = 'none') {
  const value = cleanText(raw || fallback).toLowerCase();
  if (!['none', 'tls', 'reality'].includes(value)) {
    fail(`${context}: тип шифрования «${raw}» не поддерживается. Доступны none, tls и reality.`, 'UNSUPPORTED_SECURITY');
  }
  return value;
}

function networkLabel(network) {
  return {
    tcp: 'TCP',
    ws: 'WebSocket',
    grpc: 'gRPC',
    httpupgrade: 'HTTPUpgrade',
    xhttp: 'XHTTP',
    kcp: 'mKCP'
  }[network] || network;
}

function securityLabel(security) {
  return { none: 'без TLS', tls: 'TLS', reality: 'Reality' }[security] || security;
}

function readLinkName(url, fallback) {
  const rawHash = url.hash ? url.hash.slice(1) : '';
  return cleanRemark(safeDecode(rawHash)) || fallback;
}

function buildStreamFromQuery(params, context, server, options = {}) {
  const network = normalizeNetwork(params.get('type') || params.get('net') || 'tcp', context);
  const security = normalizeSecurity(params.get('security'), context, options.defaultSecurity || 'none');
  const stream = {
    network,
    security,
    sni: cleanText(params.get('sni') || params.get('peer')),
    host: cleanText(params.get('host')),
    path: cleanText(params.get('path')),
    serviceName: cleanText(params.get('serviceName') || params.get('service_name')),
    mode: cleanText(params.get('mode')),
    authority: cleanText(params.get('authority')),
    headerType: cleanText(params.get('headerType')),
    seed: cleanText(params.get('seed')),
    quicSecurity: cleanText(params.get('quicSecurity')),
    key: cleanText(params.get('key')),
    extra: cleanText(params.get('extra'), 8192),
    alpn: cleanText(params.get('alpn'))
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
    fingerprint: cleanText(params.get('fp') || params.get('fingerprint')),
    allowInsecure: isTruthy(params.get('allowInsecure') ?? params.get('insecure') ?? params.get('allowinsecure')),
    publicKey: cleanText(params.get('pbk') || params.get('publicKey')),
    shortId: cleanText(params.get('sid') || params.get('shortId')),
    spiderX: cleanText(params.get('spx') || params.get('spiderX')),
    // Xray 26+: постквантовая проверка Reality (ML-DSA-65), в share-ссылках — параметр pqv.
    mldsa65Verify: cleanText(params.get('pqv') || params.get('mldsa65Verify'), 4096)
  };

  if (security === 'reality') {
    if (!stream.publicKey) {
      fail(`${context}: для Reality не указан публичный ключ (pbk).`);
    }
    if (!stream.fingerprint) stream.fingerprint = 'chrome';
    if (!stream.shortId) stream.shortId = '';
    if (!stream.spiderX) stream.spiderX = '/';
    if (!stream.sni) stream.sni = stream.host || server;
  }

  return stream;
}

function parseVless(link) {
  const context = 'VLESS';
  const url = parseUrl(link, context);
  if (url.protocol.toLowerCase() !== 'vless:') fail(`${context}: неверная схема ссылки.`);

  const server = validateHost(url.hostname, context);
  const port = parsePort(url.port, context);
  const uuid = validateUuid(safeDecode(url.username), context);
  const params = url.searchParams;
  const stream = buildStreamFromQuery(params, context, server);

  const config = {
    type: 'vless',
    server,
    port,
    uuid,
    encryption: cleanText(params.get('encryption')) || 'none',
    flow: cleanText(params.get('flow')),
    ...stream
  };

  const address = formatHostPort(server, port);
  const suggestedName = readLinkName(url, `VLESS ${address}`);
  const summaryParts = [address, securityLabel(config.security)];
  if (config.network !== 'tcp') summaryParts.push(networkLabel(config.network));
  if (config.flow) summaryParts.push(config.flow);

  return {
    type: 'vless',
    config,
    canonical: link.trim(),
    suggestedName,
    summary: summaryParts.join(' · '),
    meta: {
      kind: 'vless',
      server,
      port,
      network: config.network,
      security: config.security
    }
  };
}

function parseTrojan(link) {
  const context = 'Trojan';
  const url = parseUrl(link, context);
  if (url.protocol.toLowerCase() !== 'trojan:') fail(`${context}: неверная схема ссылки.`);

  const server = validateHost(url.hostname, context);
  const port = parsePort(url.port, context);
  const password = `${safeDecode(url.username)}${url.password ? `:${safeDecode(url.password)}` : ''}`;
  if (!password) fail(`${context}: не указан пароль.`);

  const stream = buildStreamFromQuery(url.searchParams, context, server, { defaultSecurity: 'tls' });
  const config = { type: 'trojan', server, port, password, ...stream };

  const address = formatHostPort(server, port);
  const suggestedName = readLinkName(url, `Trojan ${address}`);
  const summaryParts = [address, securityLabel(config.security)];
  if (config.network !== 'tcp') summaryParts.push(networkLabel(config.network));

  return {
    type: 'trojan',
    config,
    canonical: link.trim(),
    suggestedName,
    summary: summaryParts.join(' · '),
    meta: {
      kind: 'trojan',
      server,
      port,
      network: config.network,
      security: config.security
    }
  };
}

function parseVmess(link) {
  const context = 'VMess';
  const payload = link.trim().slice('vmess://'.length);
  const hashless = payload.split('#')[0].trim();
  let rawJson;
  try {
    rawJson = decodeBase64(safeDecode(hashless));
  } catch {
    fail(`${context}: ссылка должна содержать Base64-строку с JSON-описанием сервера.`);
  }

  let obj;
  try {
    obj = JSON.parse(rawJson);
  } catch {
    fail(`${context}: не удалось прочитать JSON внутри vmess:// ссылки.`);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    fail(`${context}: некорректное содержимое vmess:// ссылки.`);
  }

  const server = validateHost(obj.add ?? obj.address, context);
  const port = parsePort(obj.port, context);
  const uuid = validateUuid(obj.id, context);
  const alterId = Number(obj.aid ?? obj.alterId ?? 0);
  if (!Number.isInteger(alterId) || alterId < 0 || alterId > 65535) {
    fail(`${context}: некорректный параметр aid.`);
  }

  const cipher = cleanText(obj.scy || obj.security || 'auto').toLowerCase() || 'auto';
  if (!VMESS_CIPHERS.has(cipher)) {
    fail(`${context}: шифрование «${cipher}» не поддерживается.`);
  }

  const network = normalizeNetwork(obj.net || 'tcp', context);
  const tlsRaw = cleanText(obj.tls).toLowerCase();
  let security = 'none';
  if (tlsRaw === 'tls' || tlsRaw === 'true' || tlsRaw === '1') security = 'tls';
  else if (tlsRaw === 'reality') security = 'reality';
  else if (tlsRaw && tlsRaw !== 'none' && tlsRaw !== 'false' && tlsRaw !== '0') {
    fail(`${context}: тип шифрования «${obj.tls}» не поддерживается.`);
  }

  let host = cleanText(obj.host);
  let path = cleanText(obj.path);
  const typeRaw = cleanText(obj.type).toLowerCase();
  let headerType = '';
  let serviceName = '';
  let mode = '';
  let seed = '';
  let sni = cleanText(obj.sni || obj.peer);
  const publicKey = cleanText(obj.pbk || obj.publicKey);
  const shortId = cleanText(obj.sid || obj.shortId);
  const spiderX = cleanText(obj.spx || obj.spiderX);
  const mldsa65Verify = cleanText(obj.pqv || obj.mldsa65Verify, 4096);
  let fingerprint = cleanText(obj.fp || obj.fingerprint);
  let alpn = Array.isArray(obj.alpn)
    ? obj.alpn.map((item) => cleanText(item)).filter(Boolean)
    : cleanText(obj.alpn).split(',').map((item) => item.trim()).filter(Boolean);

  if (network === 'tcp') {
    if (typeRaw === 'http') headerType = 'http';
  } else if (network === 'grpc') {
    serviceName = path;
    if (typeRaw === 'multi') mode = 'multi';
    else if (typeRaw === 'gun') mode = 'gun';
  } else if (network === 'xhttp') {
    if (typeRaw && typeRaw !== 'none') mode = typeRaw;
  } else if (network === 'kcp') {
    if (typeRaw && typeRaw !== 'none') headerType = typeRaw;
    seed = path;
  }

  if (security === 'reality') {
    if (!publicKey) fail(`${context}: для Reality не указан публичный ключ (pbk).`);
    if (!fingerprint) fingerprint = 'chrome';
    if (!sni) sni = host || server;
  } else if (security === 'tls' && !sni) {
    sni = host || server;
  }

  const config = {
    type: 'vmess',
    server,
    port,
    uuid,
    alterId,
    cipher,
    network,
    security,
    sni,
    host,
    path,
    serviceName,
    mode,
    authority: '',
    headerType,
    seed,
    extra: '',
    alpn,
    fingerprint,
    allowInsecure: isTruthy(obj.allowInsecure ?? obj['skip-cert-verify'] ?? obj.insecure),
    publicKey,
    shortId,
    spiderX,
    mldsa65Verify
  };

  const address = formatHostPort(server, port);
  const suggestedName = cleanRemark(obj.ps) || `VMess ${address}`;
  const summaryParts = [address];
  if (security !== 'none') summaryParts.push(securityLabel(security));
  if (network !== 'tcp') summaryParts.push(networkLabel(network));

  return {
    type: 'vmess',
    config,
    canonical: link.trim(),
    suggestedName,
    summary: summaryParts.join(' · '),
    meta: {
      kind: 'vmess',
      server,
      port,
      network,
      security
    }
  };
}

function splitMethodPassword(credentials) {
  const text = String(credentials || '');
  const index = text.indexOf(':');
  if (index <= 0) fail('Shadowsocks: не удалось выделить метод шифрования и пароль.');
  const method = text.slice(0, index).trim().toLowerCase();
  const password = text.slice(index + 1);
  if (!method || !password) fail('Shadowsocks: не указан метод шифрования или пароль.');
  if (!/^[a-z0-9-]+$/i.test(method)) fail('Shadowsocks: некорректный метод шифрования.');
  return { method, password };
}

function parseShadowsocksHostPort(value) {
  let hostPort = String(value || '').trim().replace(/\/+$/, '');
  if (!hostPort) fail('Shadowsocks: не указан адрес сервера.');
  if (hostPort.includes('?')) hostPort = hostPort.slice(0, hostPort.indexOf('?'));

  if (hostPort.startsWith('[')) {
    const closing = hostPort.indexOf(']');
    if (closing < 0 || hostPort[closing + 1] !== ':') {
      fail('Shadowsocks: некорректный адрес сервера или порт.');
    }
    return {
      server: validateHost(hostPort.slice(1, closing), 'Shadowsocks'),
      port: parsePort(hostPort.slice(closing + 2), 'Shadowsocks')
    };
  }

  const colon = hostPort.lastIndexOf(':');
  if (colon <= 0) fail('Shadowsocks: не указан порт сервера.');
  return {
    server: validateHost(hostPort.slice(0, colon), 'Shadowsocks'),
    port: parsePort(hostPort.slice(colon + 1), 'Shadowsocks')
  };
}

function parseShadowsocks(link) {
  const context = 'Shadowsocks';
  let body = link.trim().slice('ss://'.length);
  let remark = '';

  const hashIndex = body.indexOf('#');
  if (hashIndex >= 0) {
    remark = cleanRemark(safeDecode(body.slice(hashIndex + 1)));
    body = body.slice(0, hashIndex);
  }

  let query = '';
  const queryIndex = body.indexOf('?');
  if (queryIndex >= 0) {
    query = body.slice(queryIndex + 1);
    body = body.slice(0, queryIndex);
  }
  if (query) {
    const params = new URLSearchParams(query);
    if (cleanText(params.get('plugin'))) {
      fail('Shadowsocks с плагином (plugin=...) не поддерживается: Xray-core не поддерживает SIP003-плагины.', 'UNSUPPORTED_PLUGIN');
    }
  }

  body = body.trim();
  if (!body) fail(`${context}: пустая ссылка.`);

  let method;
  let password;
  let server;
  let port;

  const atIndex = body.lastIndexOf('@');
  if (atIndex > 0) {
    // SIP002: ss://BASE64(method:password)@host:port или ss://method:password@host:port
    const rawUserInfo = safeDecode(body.slice(0, atIndex).trim());
    const hostPort = parseShadowsocksHostPort(body.slice(atIndex + 1));

    let credentials = null;
    const decoded = tryDecodeBase64(rawUserInfo);
    if (decoded && decoded.includes(':') && !/[\u0000-\u0008\u000e-\u001f]/.test(decoded)) {
      credentials = splitMethodPassword(decoded);
    } else {
      const plain = rawUserInfo.includes(':') ? rawUserInfo : safeDecode(rawUserInfo);
      if (!plain.includes(':')) fail(`${context}: не удалось декодировать логин и пароль.`);
      credentials = splitMethodPassword(plain);
    }

    ({ method, password } = credentials);
    ({ server, port } = hostPort);
  } else {
    // Устаревший формат: ss://BASE64(method:password@host:port)
    const decoded = tryDecodeBase64(safeDecode(body));
    if (!decoded) fail(`${context}: не удалось декодировать Base64-содержимое ссылки.`);
    const legacyAt = decoded.lastIndexOf('@');
    if (legacyAt <= 0) fail(`${context}: в ссылке не найден адрес сервера.`);
    ({ method, password } = splitMethodPassword(decoded.slice(0, legacyAt)));
    ({ server, port } = parseShadowsocksHostPort(decoded.slice(legacyAt + 1)));
  }

  const config = { type: 'shadowsocks', server, port, method, password };
  const address = formatHostPort(server, port);

  return {
    type: 'shadowsocks',
    config,
    canonical: link.trim(),
    suggestedName: remark || `Shadowsocks ${address}`,
    summary: `${address} · ${method}`,
    meta: {
      kind: 'shadowsocks',
      server,
      port,
      method
    }
  };
}

function explicitPortFromLink(link) {
  const schemeEnd = link.indexOf('://');
  if (schemeEnd < 0) return '';
  const afterScheme = link.slice(schemeEnd + 3);
  const authority = afterScheme.split(/[/?#]/, 1)[0];
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);

  if (hostPort.startsWith('[')) {
    const closing = hostPort.indexOf(']');
    return closing >= 0 && hostPort[closing + 1] === ':' ? hostPort.slice(closing + 2) : '';
  }
  const colon = hostPort.lastIndexOf(':');
  return colon >= 0 ? hostPort.slice(colon + 1) : '';
}

function parseProxyUrl(input) {
  const context = 'Прокси';
  let link = input.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(link)) {
    if (/^(?:\[[^\]]+\]|[^\s/:?#]+):\d+\/?$/.test(link)) {
      link = `http://${link.replace(/\/$/, '')}`;
    } else {
      fail(`${context}: укажите ссылку вида http://host:port или socks5://host:port.`);
    }
  }

  const url = parseUrl(link, context);
  const rawScheme = url.protocol.slice(0, -1).toLowerCase();
  const schemeAliases = { socks: 'socks5', socks5h: 'socks5', socks5: 'socks5', socks4: 'socks4', http: 'http', https: 'https' };
  const scheme = schemeAliases[rawScheme];
  if (!scheme) {
    fail(`${context}: протокол «${rawScheme}://» не поддерживается среди прокси. Доступны HTTP, HTTPS, SOCKS5 и SOCKS4.`);
  }

  const explicitPort = explicitPortFromLink(link);
  if (!explicitPort) fail(`${context}: укажите порт прокси-сервера (например, host:8080).`);
  const port = parsePort(explicitPort, context);
  const server = validateHost(url.hostname, context);

  if (url.search) fail(`${context}: ссылка прокси не должна содержать query-параметры.`);
  if (url.pathname && url.pathname !== '/') {
    fail(`${context}: ссылка прокси не должна содержать путь. Укажите только схему, адрес и порт.`);
  }

  const username = safeDecode(url.username);
  const password = safeDecode(url.password);
  if (password && !username) {
    // Пароль без логина допустим в URL, но большинству прокси нужен и логин.
  }

  const hostOut = server.includes(':') ? `[${server}]` : server;
  let auth = '';
  if (username || password) {
    auth = `${encodeURIComponent(username)}${password ? `:${encodeURIComponent(password)}` : ''}@`;
  }
  const canonical = `${scheme}://${auth}${hostOut}:${port}`;
  const defaultName = `${scheme === 'http' ? 'HTTP' : scheme === 'https' ? 'HTTPS' : scheme === 'socks4' ? 'SOCKS4' : 'SOCKS5'} ${hostOut}:${port}`;
  const suggestedName = cleanRemark(safeDecode(url.hash.slice(1))) || defaultName;
  const schemeLabel = scheme.toUpperCase();

  return {
    type: 'proxy',
    config: { type: 'proxy', scheme, server, port, username, password },
    canonical,
    suggestedName,
    summary: `${schemeLabel} · ${hostOut}:${port}${username || password ? ' · с авторизацией' : ''}`,
    meta: {
      kind: 'proxy',
      scheme,
      server,
      port,
      auth: Boolean(username || password)
    }
  };
}

function parseXrayJson(text) {
  let config;
  try {
    config = JSON.parse(text);
  } catch (error) {
    fail(`Xray JSON: некорректный JSON (${error.message}).`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    fail('Xray JSON: корневой элемент должен быть объектом.');
  }
  if (!Array.isArray(config.outbounds) || config.outbounds.length === 0) {
    fail('Xray JSON: нужен непустой массив "outbounds".');
  }
  config.outbounds.forEach((outbound, index) => {
    if (!outbound || typeof outbound !== 'object' || Array.isArray(outbound) || typeof outbound.protocol !== 'string' || !outbound.protocol.trim()) {
      fail(`Xray JSON: outbound №${index + 1} должен быть объектом с полем "protocol".`);
    }
  });

  const first = config.outbounds[0];
  const settings = first.settings && typeof first.settings === 'object' ? first.settings : {};
  const target = (Array.isArray(settings.vnext) && settings.vnext[0]) || (Array.isArray(settings.servers) && settings.servers[0]) || null;
  const server = target && typeof target.address === 'string' ? stripBrackets(target.address) : '';
  const portNumber = target && target.port !== undefined ? Number(target.port) : null;
  const port = Number.isInteger(portNumber) && portNumber > 0 && portNumber <= 65535 ? portNumber : null;
  const tag = cleanRemark(first.tag);
  const protocol = first.protocol.trim();

  return {
    type: 'xray-json',
    config,
    canonical: text.trim(),
    suggestedName: tag || (server ? `${protocol} ${server}` : 'Xray JSON'),
    summary: `Xray JSON · ${protocol}${server ? ` · ${formatHostPort(server, port || '')}`.replace(/:$/, '') : ''}`,
    meta: {
      kind: 'xray-json',
      protocol,
      server,
      port
    }
  };
}

/**
 * Разбирает ссылку VLESS/VMess/Trojan/Shadowsocks, URL прокси или Xray JSON.
 * Не сохраняет и не логирует секреты.
 */
function parseProfileSecret(input) {
  if (typeof input !== 'string') {
    fail('Вставьте ссылку или JSON-конфигурацию.');
  }
  const trimmed = input.trim();
  if (!trimmed) fail('Вставьте ссылку или JSON-конфигурацию.');
  if (trimmed.length > 512 * 1024) fail('Слишком большой объём данных для одного подключения.');

  if (trimmed.startsWith('{')) {
    const parsed = parseXrayJson(trimmed);
    return { ...parsed, input: parsed.canonical };
  }

  const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (!schemeMatch) {
    if (/^(?:\[[^\]]+\]|[^\s/:?#]+):\d+\/?$/.test(trimmed)) {
      const parsed = parseProxyUrl(trimmed);
      return { ...parsed, input: parsed.canonical };
    }
    fail('Неизвестный формат. Ожидается vless://, vmess://, trojan://, ss://, http(s)://, socks5:// или JSON-конфигурация Xray.');
  }

  const scheme = schemeMatch[1].toLowerCase();
  let parsed;
  switch (scheme) {
    case 'vless':
      parsed = parseVless(trimmed);
      break;
    case 'vmess':
      parsed = parseVmess(trimmed);
      break;
    case 'trojan':
      parsed = parseTrojan(trimmed);
      break;
    case 'ss':
      parsed = parseShadowsocks(trimmed);
      break;
    case 'http':
    case 'https':
    case 'socks':
    case 'socks5':
    case 'socks5h':
    case 'socks4':
      parsed = parseProxyUrl(trimmed);
      break;
    default:
      fail(`Протокол «${scheme}://» не поддерживается. Доступны VLESS, VMess, Trojan, Shadowsocks, HTTP/HTTPS/SOCKS-прокси и Xray JSON.`, 'UNSUPPORTED_PROTOCOL');
  }

  return { ...parsed, input: parsed.canonical };
}

function getTypeLabel(type) {
  return TYPE_LABELS[type] || String(type || '').toUpperCase();
}

module.exports = {
  ProfileParseError,
  parseProfileSecret,
  getTypeLabel,
  // Экспортируются для тестов и переиспользования:
  _internal: {
    decodeBase64,
    normalizeNetwork,
    normalizeSecurity,
    formatHostPort
  }
};
