'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parseProfileSecret, getTypeLabel } = require('./uri');
const { ACTIVE_DIRECT, ACTIVE_SYSTEM } = require('../../shared/constants');

const STORE_VERSION = 1;

class StoreError extends Error {
  constructor(message, code = 'STORE_ERROR') {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

function sanitizeName(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function defaultState() {
  return {
    version: STORE_VERSION,
    activeId: ACTIVE_DIRECT,
    profiles: [],
    settings: {
      launchAtLogin: false,
      onboardingComplete: false,
      xrayPath: ''
    }
  };
}

class ProfileStore {
  constructor({ filePath, safeStorage = null, logger = console }) {
    if (!filePath) throw new Error('ProfileStore: не указан путь к файлу.');
    this.filePath = filePath;
    this.safeStorage = safeStorage;
    this.logger = logger;
    this.state = defaultState();
    this._writeQueue = Promise.resolve();
  }

  /**
   * Асинхронно создаёт хранилище и расшифровывает профили.
   * В Electron 45+ safeStorage предоставляет асинхронные методы
   * (isAsyncEncryptionAvailable / encryptStringAsync / decryptStringAsync);
   * синхронные методы оставлены только как запасной вариант для тестов и старых версий.
   */
  static async create(options) {
    const store = new ProfileStore(options);
    await store.load();
    return store;
  }

  _warn(...args) {
    if (this.logger && typeof this.logger.warn === 'function') this.logger.warn(...args);
  }

  async _storageAvailable() {
    if (!this.safeStorage) return false;
    try {
      if (typeof this.safeStorage.isAsyncEncryptionAvailable === 'function') {
        return Boolean(await this.safeStorage.isAsyncEncryptionAvailable());
      }
      if (typeof this.safeStorage.isEncryptionAvailable === 'function') {
        return Boolean(this.safeStorage.isEncryptionAvailable());
      }
    } catch {
      return false;
    }
    return false;
  }

  async _encrypt(config) {
    const text = typeof config === 'string' ? config : '';
    if (!text) return { enc: false, data: text };

    if (this.safeStorage && typeof this.safeStorage.encryptStringAsync === 'function') {
      try {
        if (await this._storageAvailable()) {
          const encrypted = await this.safeStorage.encryptStringAsync(text);
          return { enc: true, data: Buffer.from(encrypted).toString('base64') };
        }
      } catch (error) {
        this._warn('[store] Не удалось зашифровать данные профиля через safeStorage, сохраняю без шифрования:', error.message);
      }
      return { enc: false, data: text };
    }

    if (this.safeStorage && typeof this.safeStorage.encryptString === 'function') {
      try {
        if (await this._storageAvailable()) {
          const encrypted = this.safeStorage.encryptString(text);
          return { enc: true, data: Buffer.from(encrypted).toString('base64') };
        }
      } catch (error) {
        this._warn('[store] Не удалось зашифровать данные профиля через safeStorage, сохраняю без шифрования:', error.message);
      }
    }

    return { enc: false, data: text };
  }

  async _decrypt(secret) {
    if (!secret || typeof secret !== 'object' || typeof secret.data !== 'string') {
      throw new Error('отсутствуют данные профиля');
    }
    if (!secret.enc) return secret.data;
    if (!this.safeStorage) throw new Error('safeStorage недоступен');

    const buffer = Buffer.from(secret.data, 'base64');
    if (typeof this.safeStorage.decryptStringAsync === 'function') {
      const decrypted = await this.safeStorage.decryptStringAsync(buffer);
      if (decrypted && typeof decrypted === 'object' && typeof decrypted.result === 'string') {
        return decrypted.result;
      }
      if (typeof decrypted === 'string') return decrypted;
      throw new Error('safeStorage вернул данные неожиданного формата');
    }
    if (typeof this.safeStorage.decryptString === 'function') {
      return this.safeStorage.decryptString(buffer);
    }
    throw new Error('safeStorage не поддерживает расшифровку');
  }

  async load() {
    const fallback = defaultState();
    let raw;
    try {
      raw = await fsp.readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') this._warn('[store] Не удалось прочитать файл настроек:', error.message);
      this.state = fallback;
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('корневой элемент не объект');
    } catch (error) {
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        await fsp.rename(this.filePath, backup);
        this._warn(`[store] Файл настроек повреждён (${error.message}). Резервная копия: ${backup}`);
      } catch (renameError) {
        this._warn('[store] Файл настроек повреждён, не удалось создать резервную копию:', renameError.message);
      }
      this.state = fallback;
      return;
    }

    const state = defaultState();
    state.settings = { ...state.settings, ...(parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {}) };
    state.settings.launchAtLogin = Boolean(state.settings.launchAtLogin);
    state.settings.onboardingComplete = Boolean(state.settings.onboardingComplete);
    state.settings.xrayPath = typeof state.settings.xrayPath === 'string' ? state.settings.xrayPath : '';

    const seen = new Set();
    for (const stored of Array.isArray(parsed.profiles) ? parsed.profiles : []) {
      if (!stored || typeof stored !== 'object' || typeof stored.id !== 'string' || !stored.id || seen.has(stored.id)) continue;
      seen.add(stored.id);
      const profile = {
        id: stored.id,
        name: sanitizeName(stored.name) || 'Подключение',
        type: typeof stored.type === 'string' ? stored.type : 'unknown',
        summary: typeof stored.summary === 'string' ? stored.summary : '',
        meta: stored.meta && typeof stored.meta === 'object' && !Array.isArray(stored.meta) ? stored.meta : {},
        config: null,
        secretError: false,
        _preservedSecret: null,
        createdAt: stored.createdAt || new Date().toISOString(),
        updatedAt: stored.updatedAt || stored.createdAt || new Date().toISOString()
      };
      try {
        const config = await this._decrypt(stored.secret);
        if (typeof config !== 'string' || !config.trim()) throw new Error('пустые данные профиля');
        profile.config = config;
      } catch (error) {
        profile.secretError = true;
        profile._preservedSecret = stored.secret && typeof stored.secret === 'object' ? stored.secret : null;
        this._warn(`[store] Не удалось расшифровать профиль «${profile.name}»: ${error.message}`);
      }
      state.profiles.push(profile);
    }

    const requestedActive = typeof parsed.activeId === 'string' ? parsed.activeId : ACTIVE_DIRECT;
    if (requestedActive === ACTIVE_DIRECT || requestedActive === ACTIVE_SYSTEM || state.profiles.some((profile) => profile.id === requestedActive)) {
      state.activeId = requestedActive;
    } else {
      state.activeId = ACTIVE_DIRECT;
    }

    this.state = state;
  }

  _persist() {
    // Записи выполняются строго последовательно, чтобы параллельные изменения не перезаписывали друг друга.
    const run = this._writeQueue.then(() => this._writeOnce(), () => this._writeOnce());
    this._writeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async _writeOnce() {
    const profiles = [];
    for (const profile of this.state.profiles) {
      const secret = profile.secretError && profile._preservedSecret
        ? profile._preservedSecret
        : await this._encrypt(profile.config);
      profiles.push({
        id: profile.id,
        name: profile.name,
        type: profile.type,
        summary: profile.summary,
        meta: profile.meta,
        secret,
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt
      });
    }

    const payload = {
      version: STORE_VERSION,
      activeId: this.state.activeId,
      profiles,
      settings: { ...this.state.settings }
    };

    const directory = path.dirname(this.filePath);
    await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    try {
      await fsp.writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      await fsp.rename(temporary, this.filePath);
    } catch (error) {
      await fsp.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
    try {
      await fsp.chmod(this.filePath, 0o600);
    } catch {
      // На Windows и некоторых ФС chmod может быть недоступен.
    }
  }

  _findProfile(id) {
    return this.state.profiles.find((profile) => profile.id === id) || null;
  }

  _requireProfile(id) {
    const profile = this._findProfile(id);
    if (!profile) throw new StoreError('Подключение не найдено. Возможно, оно уже было удалено.', 'PROFILE_NOT_FOUND');
    return profile;
  }

  _toPublicProfile(profile) {
    const { id, name, type, summary, meta, createdAt, updatedAt, secretError } = profile;
    return { id, name, type, summary, meta: { ...meta }, createdAt, updatedAt, secretError };
  }

  getActiveId() {
    return this.state.activeId;
  }

  getProfiles() {
    return this.state.profiles.map((profile) => this._toPublicProfile(profile));
  }

  getPublicProfile(id) {
    return this._toPublicProfile(this._requireProfile(id));
  }

  getProfileWithSecret(id) {
    const profile = this._requireProfile(id);
    if (profile.secretError || typeof profile.config !== 'string') {
      throw new StoreError('Не удалось расшифровать данные этого подключения. Удалите его и добавьте заново.', 'PROFILE_SECRET_ERROR');
    }
    return {
      ...this._toPublicProfile(profile),
      config: profile.config
    };
  }

  getEditableProfile(id) {
    const profile = this._requireProfile(id);
    if (profile.secretError || typeof profile.config !== 'string') {
      throw new StoreError('Не удалось расшифровать данные этого подключения. Удалите его и добавьте заново.', 'PROFILE_SECRET_ERROR');
    }
    return { id: profile.id, name: profile.name, type: profile.type, input: profile.config };
  }

  async addProfile({ name, input }) {
    const parsed = parseProfileSecret(input);
    const now = new Date().toISOString();
    const fallbackName = `${getTypeLabel(parsed.type)} ${parsed.meta?.server || ''}`.trim();
    const profile = {
      id: randomUUID(),
      name: sanitizeName(name) || sanitizeName(parsed.suggestedName) || fallbackName || 'Подключение',
      type: parsed.type,
      summary: parsed.summary,
      meta: parsed.meta,
      config: parsed.canonical,
      secretError: false,
      _preservedSecret: null,
      createdAt: now,
      updatedAt: now
    };
    this.state.profiles.push(profile);
    try {
      await this._persist();
    } catch (error) {
      const index = this.state.profiles.findIndex((item) => item.id === profile.id);
      if (index >= 0) this.state.profiles.splice(index, 1);
      throw error;
    }
    return this._toPublicProfile(profile);
  }

  async updateProfile(id, { name, input }) {
    const profile = this._requireProfile(id);
    if (profile.secretError) {
      throw new StoreError('Не удалось расшифровать данные этого подключения. Удалите его и добавьте заново.', 'PROFILE_SECRET_ERROR');
    }

    const parsed = parseProfileSecret(input);
    const previous = { ...profile, meta: { ...profile.meta } };
    profile.type = parsed.type;
    profile.summary = parsed.summary;
    profile.meta = parsed.meta;
    profile.config = parsed.canonical;
    profile.name = sanitizeName(name) || sanitizeName(parsed.suggestedName) || profile.name || 'Подключение';
    profile.updatedAt = new Date().toISOString();
    try {
      await this._persist();
    } catch (error) {
      Object.assign(profile, previous);
      throw error;
    }
    return this._toPublicProfile(profile);
  }

  async deleteProfile(id) {
    const index = this.state.profiles.findIndex((profile) => profile.id === id);
    if (index < 0) throw new StoreError('Подключение не найдено. Возможно, оно уже было удалено.', 'PROFILE_NOT_FOUND');
    const [removed] = this.state.profiles.splice(index, 1);
    const previousActive = this.state.activeId;
    const wasActive = previousActive === id;
    if (wasActive) this.state.activeId = ACTIVE_DIRECT;
    try {
      await this._persist();
    } catch (error) {
      this.state.profiles.splice(index, 0, removed);
      this.state.activeId = previousActive;
      throw error;
    }
    return { wasActive, profile: this._toPublicProfile(removed) };
  }

  async setActiveId(id) {
    if (id !== ACTIVE_DIRECT && id !== ACTIVE_SYSTEM && !this._findProfile(id)) {
      throw new StoreError('Выбранное подключение не найдено.', 'PROFILE_NOT_FOUND');
    }
    if (this.state.activeId === id) return;
    const previous = this.state.activeId;
    this.state.activeId = id;
    try {
      await this._persist();
    } catch (error) {
      this.state.activeId = previous;
      throw error;
    }
  }

  async updateSettings(patch = {}) {
    const previous = { ...this.state.settings };
    let changed = false;
    if (Object.prototype.hasOwnProperty.call(patch, 'launchAtLogin')) {
      const value = Boolean(patch.launchAtLogin);
      if (this.state.settings.launchAtLogin !== value) {
        this.state.settings.launchAtLogin = value;
        changed = true;
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'onboardingComplete')) {
      const value = Boolean(patch.onboardingComplete);
      if (this.state.settings.onboardingComplete !== value) {
        this.state.settings.onboardingComplete = value;
        changed = true;
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'xrayPath')) {
      const value = typeof patch.xrayPath === 'string' ? patch.xrayPath.trim().slice(0, 4096) : '';
      if (this.state.settings.xrayPath !== value) {
        this.state.settings.xrayPath = value;
        changed = true;
      }
    }
    if (changed) {
      try {
        await this._persist();
      } catch (error) {
        this.state.settings = previous;
        throw error;
      }
    }
    return this.getPublicState();
  }

  getPublicState() {
    return {
      version: STORE_VERSION,
      activeId: this.state.activeId,
      profiles: this.getProfiles(),
      settings: { ...this.state.settings }
    };
  }
}

module.exports = {
  ProfileStore,
  StoreError,
  sanitizeName
};
