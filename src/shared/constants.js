'use strict';

const APP_NAME = 'GPT Tunnel';
const CHATGPT_URL = 'https://chatgpt.com/';
const CHATGPT_PARTITION = 'persist:chatgpt';
const MANAGER_PARTITION = 'persist:gpt-tunnel-ui';

const TYPE_LABELS = Object.freeze({
  vless: 'VLESS',
  vmess: 'VMess',
  trojan: 'Trojan',
  shadowsocks: 'Shadowsocks',
  proxy: 'Прокси',
  'xray-json': 'Xray JSON'
});

const ACTIVE_DIRECT = 'direct';
const ACTIVE_SYSTEM = 'system';

module.exports = {
  APP_NAME,
  CHATGPT_URL,
  CHATGPT_PARTITION,
  MANAGER_PARTITION,
  TYPE_LABELS,
  ACTIVE_DIRECT,
  ACTIVE_SYSTEM
};
