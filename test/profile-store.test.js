'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProfileStore, StoreError } = require('../src/main/proxy/profile-store');

const UUID = '11111111-1111-4111-8111-111111111111';
const VLESS_LINK = `vless://${UUID}@example.com:443?type=ws&security=tls&sni=example.com&path=%2Fws#%D0%94%D0%BE%D0%BC%D0%B0%D1%88%D0%BD%D0%B8%D0%B9`;
const emptyLogger = { warn() {} };

// Повторяет асинхронный API Electron 45+ safeStorage.
class FakeSafeStorage {
  constructor(available = true) {
    this.available = available;
  }

  async isAsyncEncryptionAvailable() {
    return this.available;
  }

  async encryptStringAsync(text) {
    return Buffer.from(`enc:${Buffer.from(String(text), 'utf8').toString('base64')}`);
  }

  async decryptStringAsync(buffer) {
    const raw = Buffer.from(buffer).toString('utf8');
    if (!raw.startsWith('enc:')) throw new Error('повреждённый шифротекст');
    return { result: Buffer.from(raw.slice(4), 'base64').toString('utf8'), shouldReEncrypt: false };
  }
}

class BrokenSafeStorage extends FakeSafeStorage {
  async decryptStringAsync() {
    throw new Error('ключ шифрования недоступен');
  }
}

function tempStoreFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-tunnel-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'settings.json');
}

async function createStore(filePath, safeStorage, logger = emptyLogger) {
  return ProfileStore.create({ filePath, safeStorage, logger });
}

test('добавление профиля: автоимя, шифрование на диске, сокрытие секрета в публичном состоянии', async (t) => {
  const filePath = tempStoreFile(t);
  const store = await createStore(filePath, new FakeSafeStorage());

  const added = await store.addProfile({ name: '', input: VLESS_LINK });
  assert.equal(added.name, 'Домашний');
  assert.equal(added.type, 'vless');
  assert.equal(added.secretError, false);
  assert.equal(added.config, undefined);
  assert.match(added.summary, /TLS/);

  const fileText = fs.readFileSync(filePath, 'utf8');
  assert.ok(!fileText.includes('vless://'));
  assert.ok(!fileText.includes(UUID));
  assert.ok(!fileText.includes('/ws'));
  const onDisk = JSON.parse(fileText);
  assert.equal(onDisk.profiles[0].secret.enc, true);
  assert.ok(onDisk.profiles[0].secret.data.length > 20);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  }

  const publicState = JSON.stringify(store.getPublicState());
  assert.ok(!publicState.includes(UUID));
  assert.ok(!publicState.includes('vless://'));

  const withSecret = store.getProfileWithSecret(added.id);
  assert.equal(withSecret.config, VLESS_LINK);
  assert.equal(store.getEditableProfile(added.id).input, VLESS_LINK);
});

test('сохранение и загрузка: профили, активный режим и настройки переживают перезапуск', async (t) => {
  const filePath = tempStoreFile(t);
  const first = await createStore(filePath, new FakeSafeStorage());

  const vless = await first.addProfile({ name: 'Мой VLESS', input: VLESS_LINK });
  const proxy = await first.addProfile({ name: '', input: 'socks5://user:secret@proxy.example.com:1080#Офис' });
  assert.equal(proxy.name, 'Офис');
  assert.equal(proxy.type, 'proxy');
  await first.setActiveId(vless.id);
  await first.updateSettings({ launchAtLogin: true, xrayPath: '  /opt/xray/xray  ', onboardingComplete: true, unknownKey: 'ignored' });

  const second = await createStore(filePath, new FakeSafeStorage());
  assert.equal(second.getActiveId(), vless.id);
  assert.deepEqual(second.getProfiles().map((profile) => profile.name), ['Мой VLESS', 'Офис']);
  assert.equal(second.getProfileWithSecret(vless.id).config, VLESS_LINK);
  assert.equal(second.getProfileWithSecret(proxy.id).config, 'socks5://user:secret@proxy.example.com:1080');
  assert.equal(second.state.settings.launchAtLogin, true);
  assert.equal(second.state.settings.xrayPath, '/opt/xray/xray');
  assert.equal(second.state.settings.onboardingComplete, true);
  assert.equal(second.state.settings.unknownKey, undefined);

  const publicJson = JSON.stringify(second.getPublicState());
  assert.ok(!publicJson.includes('user:secret'));
  assert.ok(!publicJson.includes('socks5://'));
  assert.ok(!publicJson.includes('"config"'));
  assert.ok(!publicJson.includes(UUID));
});

test('редактирование и удаление профиля', async (t) => {
  const filePath = tempStoreFile(t);
  const store = await createStore(filePath, new FakeSafeStorage());
  const added = await store.addProfile({ name: 'Старое имя', input: VLESS_LINK });

  const defaultName = await store.updateProfile(added.id, { name: '', input: VLESS_LINK });
  assert.equal(defaultName.name, 'Домашний');

  const updated = await store.updateProfile(added.id, { name: '  Новое   имя  ', input: 'http://user:pass@proxy.example.com:8080' });
  assert.equal(updated.name, 'Новое имя');
  assert.equal(updated.type, 'proxy');
  assert.equal(updated.summary, 'HTTP · proxy.example.com:8080 · с авторизацией');
  assert.equal(updated.meta.auth, true);
  assert.equal(store.getProfileWithSecret(added.id).config, 'http://user:pass@proxy.example.com:8080');

  await assert.rejects(store.updateProfile('missing', { name: 'x', input: VLESS_LINK }), (error) => {
    assert.ok(error instanceof StoreError);
    assert.equal(error.code, 'PROFILE_NOT_FOUND');
    return true;
  });
  await assert.rejects(store.updateProfile(added.id, { name: 'x', input: 'not-a-link' }), /Неизвестный формат/);
  assert.equal(store.getProfileWithSecret(added.id).config, 'http://user:pass@proxy.example.com:8080');

  await store.setActiveId(added.id);
  const deleted = await store.deleteProfile(added.id);
  assert.equal(deleted.wasActive, true);
  assert.equal(store.getActiveId(), 'direct');
  assert.equal(store.getProfiles().length, 0);
  await assert.rejects(store.deleteProfile(added.id), /не найдено/i);
});

test('setActiveId проверяет идентификатор и поддерживает system/direct', async (t) => {
  const store = await createStore(tempStoreFile(t), new FakeSafeStorage());
  await store.setActiveId('system');
  assert.equal(store.getActiveId(), 'system');
  await store.setActiveId('direct');
  assert.equal(store.getActiveId(), 'direct');
  await assert.rejects(store.setActiveId('no-such-id'), (error) => {
    assert.equal(error.code, 'PROFILE_NOT_FOUND');
    return true;
  });
});

test('без safeStorage секреты сохраняются в открытом виде и шифруются при следующем сохранении', async (t) => {
  const filePath = tempStoreFile(t);
  const plainStore = await createStore(filePath, new FakeSafeStorage(false));
  const added = await plainStore.addProfile({ name: 'Plain', input: VLESS_LINK });
  let onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(onDisk.profiles[0].secret.enc, false);
  assert.equal(onDisk.profiles[0].secret.data, VLESS_LINK);

  const encryptedStore = await createStore(filePath, new FakeSafeStorage(true));
  assert.equal(encryptedStore.getProfileWithSecret(added.id).config, VLESS_LINK);
  await encryptedStore.setActiveId(added.id);
  onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(onDisk.profiles[0].secret.enc, true);
  assert.ok(!fs.readFileSync(filePath, 'utf8').includes('vless://'));
});

test('поддерживается синхронный safeStorage как запасной вариант', async (t) => {
  const filePath = tempStoreFile(t);
  const legacySafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(`sync:${Buffer.from(text).toString('base64')}`),
    decryptString: (buffer) => Buffer.from(buffer.toString().slice(5), 'base64').toString('utf8')
  };
  const store = await createStore(filePath, legacySafeStorage);
  const added = await store.addProfile({ name: 'Legacy', input: VLESS_LINK });
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).profiles[0].secret.enc, true);
  const reloaded = await createStore(filePath, legacySafeStorage);
  assert.equal(reloaded.getProfileWithSecret(added.id).config, VLESS_LINK);
});

test('ошибка расшифровки не роняет приложение и не даёт использовать профиль', async (t) => {
  const filePath = tempStoreFile(t);
  const good = await createStore(filePath, new FakeSafeStorage());
  const broken = await good.addProfile({ name: 'Сломанный', input: VLESS_LINK });
  await good.setActiveId(broken.id);

  const warnings = [];
  const store = await createStore(filePath, new BrokenSafeStorage(true), { warn: (...args) => warnings.push(args.join(' ')) });
  const profile = store.getProfiles()[0];
  assert.equal(profile.secretError, true);
  assert.equal(store.getActiveId(), broken.id);
  assert.ok(warnings.length >= 1);
  assert.throws(() => store.getProfileWithSecret(broken.id), (error) => {
    assert.equal(error.code, 'PROFILE_SECRET_ERROR');
    return true;
  });
  await assert.rejects(store.updateProfile(broken.id, { name: 'x', input: VLESS_LINK }), /расшифровать/i);

  // Добавление нового профиля не должно затирать зашифрованные данные сломанного.
  const rawBefore = JSON.parse(fs.readFileSync(filePath, 'utf8')).profiles.find((item) => item.id === broken.id).secret;
  const healthy = await store.addProfile({ name: 'Рабочий', input: 'http://proxy.example.com:8080' });
  assert.equal(store.getProfiles().length, 2);
  const rawAfter = JSON.parse(fs.readFileSync(filePath, 'utf8')).profiles.find((item) => item.id === broken.id).secret;
  assert.deepEqual(rawAfter, rawBefore);

  // Когда ключ снова доступен, исходный профиль расшифровывается.
  const reloaded = await createStore(filePath, new FakeSafeStorage());
  assert.equal(reloaded.getProfileWithSecret(healthy.id).config, 'http://proxy.example.com:8080');
  assert.equal(reloaded.getProfileWithSecret(broken.id).config, VLESS_LINK);
  assert.equal(reloaded.getProfiles().find((item) => item.id === broken.id).secretError, false);

  // Удаление активного нерасшифровываемого профиля переводит режим на direct.
  await store.deleteProfile(broken.id);
  assert.equal(store.getActiveId(), 'direct');
  assert.equal(store.getProfiles().length, 1);
});

test('ошибка записи на диск откатывает изменение состояния в памяти', async (t) => {
  const filePath = tempStoreFile(t);
  const store = await createStore(filePath, new FakeSafeStorage());
  const first = await store.addProfile({ name: 'Первый', input: VLESS_LINK });
  const second = await store.addProfile({ name: 'Второй', input: 'http://proxy.example.com:8080' });
  await store.setActiveId(first.id);

  // Делаем путь к файлу непечатаемым: на его месте появляется непустой каталог.
  fs.rmSync(filePath);
  fs.mkdirSync(filePath);
  fs.writeFileSync(path.join(filePath, 'blocker'), 'x');

  await assert.rejects(store.setActiveId(second.id));
  assert.equal(store.getActiveId(), first.id);

  await assert.rejects(store.updateProfile(first.id, { name: 'Изменённый', input: 'socks5://proxy.example.com:1080' }));
  const firstAfter = store.getProfiles().find((profile) => profile.id === first.id);
  assert.equal(firstAfter.name, 'Первый');
  assert.equal(firstAfter.type, 'vless');
  assert.equal(store.getProfileWithSecret(first.id).config, VLESS_LINK);

  await assert.rejects(store.deleteProfile(first.id));
  assert.equal(store.getProfiles().length, 2);
  assert.equal(store.getActiveId(), first.id);

  await assert.rejects(store.updateSettings({ launchAtLogin: true }));
  assert.equal(store.state.settings.launchAtLogin, false);

  await assert.rejects(store.addProfile({ name: 'Третий', input: 'http://proxy3.example.com:3128' }));
  assert.deepEqual(store.getProfiles().map((profile) => profile.name), ['Первый', 'Второй']);

  // Временные файлы не остаются рядом с местом отказа.
  const leftovers = fs.readdirSync(path.dirname(filePath)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('повреждённый JSON сохраняется в резервную копию, хранилище стартует с чистого состояния', async (t) => {
  const filePath = tempStoreFile(t);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '{not valid json');
  const warnings = [];
  const store = await createStore(filePath, new FakeSafeStorage(), { warn: (...args) => warnings.push(args.join(' ')) });
  assert.equal(store.getActiveId(), 'direct');
  assert.equal(store.getProfiles().length, 0);
  const files = fs.readdirSync(path.dirname(filePath));
  assert.ok(files.some((name) => name.startsWith('settings.json.corrupt-')));
  assert.ok(warnings.some((line) => line.includes('повреждён')));
});
