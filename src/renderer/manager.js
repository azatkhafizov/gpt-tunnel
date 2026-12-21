'use strict';

(() => {
  const TYPE_LABELS = {
    vless: 'VLESS',
    vmess: 'VMess',
    trojan: 'Trojan',
    shadowsocks: 'Shadowsocks',
    proxy: 'Прокси',
    'xray-json': 'Xray JSON',
    unknown: 'Профиль'
  };

  const TYPE_MARKS = {
    vless: 'VL',
    vmess: 'VM',
    trojan: 'TR',
    shadowsocks: 'SS',
    proxy: 'PX',
    'xray-json': 'XR',
    unknown: '??'
  };

  const PHASE_LABELS = {
    connected: 'Подключено',
    connecting: 'Подключение…',
    error: 'Ошибка',
    idle: 'Ожидание'
  };

  const ICON_EDIT = '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m4 16 .8-3.2L13.6 4a1.7 1.7 0 0 1 2.4 2.4l-8.8 8.8L4 16Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="m12 5.6 2.4 2.4" stroke="currentColor" stroke-width="1.6"/></svg>';
  const ICON_TRASH = '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4.5 6h11M8 6V4.5h4V6m-6 0 .6 9.2a1.2 1.2 0 0 0 1.2 1.1h2.4a1.2 1.2 0 0 0 1.2-1.1L13 6M8.5 9v4.2M11.5 9v4.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_CHECK = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3.5 8.2 3 3 6-6.4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  const $ = (id) => document.getElementById(id);

  let state = null;
  let installing = false;
  let installProgress = null;
  let actionBusy = false;
  let localBanner = null;
  let highlightXray = false;

  const modal = {
    open: false,
    editingId: null,
    editingProfile: null,
    tab: 'link',
    saving: false,
    previewSeq: 0,
    previewTimer: null
  };

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (character) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[character]));
  }

  function decodeSafe(value) {
    try {
      return decodeURIComponent(String(value || ''));
    } catch {
      return String(value || '');
    }
  }

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} Б`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} КБ`;
    return `${(value / (1024 * 1024)).toFixed(1)} МБ`;
  }

  async function apiCall(method, ...args) {
    const bridge = window.gptTunnel;
    if (!bridge || typeof bridge[method] !== 'function') {
      const error = new Error('Интерфейс доступен только внутри приложения GPT Tunnel.');
      error.code = 'NO_BRIDGE';
      throw error;
    }
    const response = await bridge[method](...args);
    if (!response || response.ok !== true) {
      const error = new Error(response?.error?.message || 'Неизвестная ошибка');
      error.code = response?.error?.code || 'ERROR';
      throw error;
    }
    return response.data;
  }

  function toast(message, kind = 'success') {
    const stack = $('toast-stack');
    while (stack.children.length >= 2) stack.firstElementChild.remove();
    const element = document.createElement('div');
    element.className = `toast${kind === 'error' ? ' error' : ''}`;
    element.textContent = message;
    stack.appendChild(element);
    setTimeout(() => {
      element.classList.add('toast-out');
      setTimeout(() => element.remove(), 230);
    }, 2800);
  }

  function applyState(payload, fromPush = false) {
    if (!payload || !payload.store || !payload.status) return;
    state = payload;
    if (fromPush) {
      const status = payload.status;
      if (status.phase === 'connected' && !status.lastError && localBanner?.kind === 'connection') {
        localBanner = null;
      }
      if (payload.xray?.available) highlightXray = false;
    }
    render();
  }

  async function refreshState() {
    try {
      const payload = await apiCall('getState');
      applyState(payload, false);
    } catch (error) {
      console.error('[ui] Не удалось получить состояние:', error);
    }
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  function render() {
    if (!state) return;
    if (state.xray?.available) highlightXray = false;
    renderHeaderPill();
    renderStatus();
    renderQuickModes();
    renderProfiles();
    renderSettings();
    renderXray();
    renderLogs();
    renderBanner();
    renderFooter();
  }

  function renderHeaderPill() {
    const status = state.status;
    const pill = $('head-pill');
    pill.dataset.phase = status.phase || 'idle';
    let text = PHASE_LABELS[status.phase] || 'Ожидание';
    if (status.phase === 'connected') {
      text = state.store.activeId === 'direct' ? 'Без прокси' : 'Подключено';
    }
    $('head-pill-text').textContent = text;
  }

  function renderStatus() {
    const status = state.status;
    const phase = status.phase || 'idle';
    const card = $('status-card');
    card.dataset.phase = phase;

    $('status-eyebrow-text').textContent = phase === 'connected'
      ? 'ПОДКЛЮЧЕНО'
      : phase === 'connecting'
        ? 'ПОДКЛЮЧЕНИЕ'
        : phase === 'error'
          ? 'ОШИБКА'
          : 'СОСТОЯНИЕ';

    let title = 'Ожидание';
    let subtitle = 'Инициализация подключения…';
    let meta = '';

    if (phase === 'connected') {
      if (status.activeId === 'direct') {
        title = 'Без прокси';
        subtitle = 'ChatGPT подключается напрямую, без туннеля.';
        meta = 'Chromium · direct';
      } else if (status.activeId === 'system') {
        title = 'Системный прокси';
        subtitle = 'Используются настройки прокси операционной системы.';
        meta = 'Chromium · system';
      } else {
        title = 'Подключено';
        subtitle = `Активный профиль: «${status.activeName || 'Подключение'}»`;
        if (status.engine === 'xray') {
          meta = `Xray-core · SOCKS5 127.0.0.1:${status.localPort}`;
        } else {
          meta = `Chromium · ${status.activeName || 'прокси-сервер'}`;
        }
      }
    } else if (phase === 'connecting') {
      title = 'Подключаемся…';
      subtitle = status.activeName ? `Применяем профиль «${status.activeName}»` : 'Применяем настройки сети';
    } else if (phase === 'error') {
      title = 'Нет подключения';
      subtitle = status.error?.message || 'Не удалось применить настройки сети.';
      meta = 'Сеть ChatGPT заблокирована';
    }

    $('status-title').textContent = title;
    $('status-subtitle').textContent = subtitle;
    const metaElement = $('status-meta');
    if (meta) {
      metaElement.hidden = false;
      metaElement.textContent = meta;
      metaElement.title = meta;
    } else {
      metaElement.hidden = true;
      metaElement.textContent = '';
    }

    const activeId = state.store.activeId;
    const canReconnect = activeId !== 'direct' && activeId !== 'system';
    const reconnectButton = $('reconnect-btn');
    reconnectButton.hidden = !canReconnect;
    reconnectButton.disabled = actionBusy || phase === 'connecting';
    $('reconnect-label').textContent = phase === 'error' ? 'Подключиться' : 'Переподключить';
  }

  function renderQuickModes() {
    const activeId = state.store.activeId;
    for (const mode of ['direct', 'system']) {
      const element = $(mode === 'direct' ? 'mode-direct' : 'mode-system');
      const active = activeId === mode;
      element.classList.toggle('active', active);
      element.setAttribute('aria-pressed', String(active));
      element.disabled = actionBusy;
    }
  }

  function profileMark(profile) {
    if (profile.type === 'proxy') {
      const scheme = String(profile.meta?.scheme || 'http').toLowerCase();
      return { http: 'H', https: 'HS', socks5: 'S5', socks4: 'S4' }[scheme] || 'PX';
    }
    return TYPE_MARKS[profile.type] || '??';
  }

  function profileBadges(profile) {
    const badges = [];
    const meta = profile.meta || {};
    const type = profile.type;

    if (profile.secretError) badges.push({ text: 'Ошибка данных', className: 'badge-danger' });

    if (type === 'proxy') {
      badges.push({ text: String(meta.scheme || 'proxy').toUpperCase(), className: 'badge-accent' });
    } else if (type === 'xray-json') {
      badges.push({ text: 'Xray JSON', className: 'badge-accent' });
      if (meta.protocol) badges.push({ text: String(meta.protocol), className: '' });
    } else {
      badges.push({ text: TYPE_LABELS[type] || type || 'Профиль', className: 'badge-accent' });
      if (meta.security && meta.security !== 'none') {
        badges.push({ text: meta.security === 'reality' ? 'Reality' : 'TLS', className: '' });
      }
      if (meta.network && meta.network !== 'tcp') {
        badges.push({ text: String(meta.network).toUpperCase(), className: '' });
      }
      if (type === 'shadowsocks' && meta.method) {
        badges.push({ text: String(meta.method), className: '' });
      }
    }

    return badges.map((badge) => `<span class="badge ${badge.className}">${escapeHtml(badge.text)}</span>`).join('');
  }

  function renderProfiles() {
    const profiles = state.store.profiles;
    const status = state.status;
    const activeId = state.store.activeId;

    $('profile-count').textContent = String(profiles.length);
    $('empty-state').hidden = profiles.length > 0;
    $('profile-list').hidden = profiles.length === 0;

    if (profiles.length === 0) {
      $('profile-list').innerHTML = '';
      return;
    }

    $('profile-list').innerHTML = profiles.map((profile) => {
      const isActive = activeId === profile.id;
      const isConnecting = status.activeId === profile.id && status.phase === 'connecting';
      const isFailed = status.activeId === profile.id && status.phase === 'error';
      const classes = ['profile-card'];
      if (isActive) classes.push('active');
      if (isConnecting) classes.push('connecting');
      if (isFailed) classes.push('failed');
      if (profile.secretError) classes.push('broken');

      const summary = profile.secretError
        ? 'Данные профиля не расшифрованы. Удалите его и добавьте заново.'
        : (profile.summary || 'Параметры подключения');

      let stateHtml = '';
      if (isConnecting) {
        stateHtml = '<span class="profile-state connecting"><span class="spinner"></span>Подключение</span>';
      } else if (isFailed) {
        stateHtml = '<span class="profile-state error">Ошибка</span>';
      } else if (isActive) {
        stateHtml = `<span class="profile-state active">${ICON_CHECK}<span class="profile-state-label">Активно</span></span>`;
      }

      const safeId = escapeHtml(profile.id);
      const safeName = escapeHtml(profile.name);
      const mark = profileMark(profile);
      const scheme = escapeHtml(profile.meta?.scheme || '');

      return `
        <div class="${classes.join(' ')}" role="radio" aria-checked="${isActive}" aria-label="${safeName}" tabindex="0" data-id="${safeId}" data-action="activate">
          <div class="profile-icon" data-type="${escapeHtml(profile.type)}" data-scheme="${scheme}" aria-hidden="true"><span>${escapeHtml(mark)}</span></div>
          <div class="profile-body">
            <div class="profile-top">
              <span class="profile-name">${safeName}</span>
              ${profileBadges(profile)}
            </div>
            <div class="profile-summary" title="${escapeHtml(summary)}">${escapeHtml(summary)}</div>
          </div>
          ${stateHtml}
          <div class="profile-actions">
            <button class="icon-btn" type="button" data-action="edit" data-id="${safeId}" title="Изменить подключение" aria-label="Изменить подключение «${safeName}»"${actionBusy || profile.secretError ? ' disabled' : ''}>${ICON_EDIT}</button>
            <button class="icon-btn danger" type="button" data-action="delete" data-id="${safeId}" title="Удалить подключение" aria-label="Удалить подключение «${safeName}»"${actionBusy ? ' disabled' : ''}>${ICON_TRASH}</button>
          </div>
        </div>`;
    }).join('');
  }

  function renderSettings() {
    const toggle = $('autostart-toggle');
    toggle.checked = Boolean(state.store.settings.launchAtLogin);
    toggle.disabled = actionBusy;
  }

  function renderXray() {
    const info = state.xray || {};
    if (info.available) highlightXray = false;

    const card = $('xray-card');
    const cardState = installing ? 'installing' : info.available ? 'ok' : 'bad';
    card.dataset.state = cardState;
    card.classList.toggle('attention', highlightXray && !info.available);
    card.title = info.error || '';

    const stateElement = $('xray-state');
    if (installing) {
      stateElement.textContent = 'Установка…';
    } else if (info.available) {
      stateElement.textContent = `v${info.version} · готов к работе`;
    } else if (info.path) {
      stateElement.textContent = 'Файл не подходит';
    } else {
      stateElement.textContent = 'Не установлен';
    }

    const pathElement = $('xray-path');
    if (info.path) {
      pathElement.hidden = false;
      pathElement.textContent = info.path;
      pathElement.title = info.error || info.path;
    } else {
      pathElement.hidden = true;
      pathElement.textContent = '';
      pathElement.removeAttribute('title');
    }

    const installButton = $('install-xray-btn');
    installButton.disabled = installing || actionBusy;
    installButton.textContent = installing ? 'Установка…' : info.available ? 'Переустановить' : 'Установить';

    const chooseButton = $('choose-xray-btn');
    chooseButton.disabled = installing || actionBusy;
    chooseButton.textContent = info.source === 'custom' ? 'Выбрать другой' : 'Выбрать файл';

    const resetButton = $('reset-xray-btn');
    resetButton.hidden = !state.store.settings.xrayPath;
    resetButton.disabled = installing || actionBusy;

    const progressWrap = $('install-progress');
    if (installing) {
      progressWrap.hidden = false;
      const bar = $('progress-bar');
      const text = $('progress-text');
      const progress = installProgress || {};
      let label = 'Подготовка…';

      if (progress.phase === 'download') {
        if (progress.percent === null || progress.percent === undefined) {
          bar.removeAttribute('value');
          label = progress.received ? `Скачивание… ${formatBytes(progress.received)}` : 'Скачивание…';
        } else {
          bar.value = Math.max(0, Math.min(100, progress.percent));
          label = `Скачивание… ${Math.round(progress.percent)}%`;
        }
      } else if (progress.phase === 'extract') {
        bar.removeAttribute('value');
        label = 'Распаковка архива…';
      } else if (progress.phase === 'done') {
        bar.value = 100;
        label = 'Готово';
      } else {
        bar.removeAttribute('value');
      }
      text.textContent = label;
    } else {
      progressWrap.hidden = true;
    }
  }

  function renderLogs() {
    const logs = state.logs || [];
    $('logs-count').textContent = String(logs.length);
    const output = $('logs-output');
    output.textContent = logs.length ? logs.join('\n') : 'Событий пока нет.';
    if ($('logs-details').open) output.scrollTop = output.scrollHeight;
  }

  function renderBanner() {
    const element = $('banner');
    let banner = null;

    if (localBanner) {
      banner = localBanner;
    } else if (state.status.lastError) {
      banner = {
        kind: 'error',
        title: 'Не удалось переключить подключение',
        message: state.status.lastError.message
      };
    } else if (state.status.phase === 'error') {
      banner = {
        kind: 'error',
        title: 'Подключение не установлено',
        message: state.status.error?.message || 'Не удалось применить настройки сети.'
      };
    }

    if (!banner) {
      element.hidden = true;
      return;
    }

    element.hidden = false;
    element.dataset.kind = banner.kind || 'error';
    $('banner-title').textContent = banner.title || 'Ошибка';
    $('banner-message').textContent = banner.message || '';
  }

  function renderFooter() {
    $('app-version').textContent = `${state.app?.name || 'GPT Tunnel'} ${state.app?.version ? `v${state.app.version}` : ''}`.trim();
  }

  // ---------------------------------------------------------------------------
  // Действия
  // ---------------------------------------------------------------------------

  function connectionErrorBanner(error, fallbackTitle) {
    return {
      kind: 'connection',
      title: error.code === 'XRAY_NOT_FOUND' ? 'Для этого профиля нужен Xray-core' : fallbackTitle,
      message: error.message,
      code: error.code
    };
  }

  async function activateById(id) {
    if (!state || actionBusy || !id) return;
    if (state.store.activeId === id && state.status.phase === 'connected' && !state.status.error) return;

    localBanner = null;
    actionBusy = true;
    render();

    try {
      await apiCall('activate', id);
    } catch (error) {
      localBanner = connectionErrorBanner(error, 'Не удалось подключиться');
      if (error.code === 'XRAY_NOT_FOUND') highlightXray = true;
    } finally {
      actionBusy = false;
      await refreshState();
    }
  }

  async function reconnectActive() {
    if (!state || actionBusy) return;
    localBanner = null;
    actionBusy = true;
    render();

    try {
      await apiCall('reconnect');
    } catch (error) {
      localBanner = connectionErrorBanner(error, 'Не удалось переподключиться');
      if (error.code === 'XRAY_NOT_FOUND') highlightXray = true;
    } finally {
      actionBusy = false;
      await refreshState();
    }
  }

  async function deleteProfile(id) {
    if (!state || actionBusy) return;
    const profile = state.store.profiles.find((item) => item.id === id);
    if (!profile) return;
    if (!window.confirm(`Удалить подключение «${profile.name}»?`)) return;

    localBanner = null;
    actionBusy = true;
    render();

    try {
      await apiCall('deleteProfile', id);
      toast('Подключение удалено');
    } catch (error) {
      localBanner = { kind: 'other', title: 'Не удалось удалить подключение', message: error.message };
    } finally {
      actionBusy = false;
      await refreshState();
    }
  }

  async function onToggleAutoLaunch(event) {
    const wanted = Boolean(event.target.checked);
    if (actionBusy) {
      renderSettings();
      return;
    }

    actionBusy = true;
    renderSettings();

    try {
      const data = await apiCall('setLaunchAtLogin', wanted);
      toast(wanted ? 'Автозапуск включён' : 'Автозапуск выключен');
      if (data) applyState(data, false);
    } catch (error) {
      localBanner = { kind: 'other', title: 'Не удалось изменить автозапуск', message: error.message };
    } finally {
      actionBusy = false;
      await refreshState();
    }
  }

  async function installXrayCore() {
    if (installing || actionBusy) return;
    installing = true;
    installProgress = { phase: 'download', received: 0, total: 0, percent: 0 };
    highlightXray = false;
    if (localBanner?.code === 'XRAY_NOT_FOUND') localBanner = null;
    render();

    try {
      const data = await apiCall('installXray');
      if (data?.state) applyState(data.state, false);
      toast('Xray-core установлен');
      if (data?.state?.status?.phase === 'connected' && localBanner?.kind === 'connection') {
        localBanner = null;
      }
    } catch (error) {
      localBanner = { kind: 'other', title: 'Не удалось установить Xray-core', message: error.message };
    } finally {
      installing = false;
      installProgress = null;
      await refreshState();
    }
  }

  async function chooseXrayCore() {
    if (installing || actionBusy) return;
    actionBusy = true;
    render();

    try {
      const data = await apiCall('chooseXray');
      if (data) {
        highlightXray = false;
        if (localBanner?.code === 'XRAY_NOT_FOUND') localBanner = null;
        if (data.state) applyState(data.state, false);
        toast('Xray-core выбран');
      }
    } catch (error) {
      localBanner = { kind: 'other', title: 'Не удалось использовать выбранный файл', message: error.message };
    } finally {
      actionBusy = false;
      await refreshState();
    }
  }

  async function resetXrayPath() {
    if (installing || actionBusy) return;
    actionBusy = true;
    render();

    try {
      const data = await apiCall('resetXrayPath');
      if (data?.state) applyState(data.state, false);
      toast('Выбранный путь к Xray-core сброшен');
    } catch (error) {
      localBanner = { kind: 'other', title: 'Не удалось сбросить путь', message: error.message };
    } finally {
      actionBusy = false;
      await refreshState();
    }
  }

  async function dismissBanner() {
    localBanner = null;
    highlightXray = false;
    try {
      const data = await apiCall('dismissError');
      if (data) applyState(data, false);
    } catch {
      // Игнорируем: баннер уже скрыт локально.
    }
    render();
  }

  async function openChat() {
    try {
      await apiCall('openChat');
    } catch (error) {
      localBanner = { kind: 'other', title: 'Не удалось открыть ChatGPT', message: error.message };
      renderBanner();
    }
  }

  // ---------------------------------------------------------------------------
  // Модальное окно профиля
  // ---------------------------------------------------------------------------

  function hideModalError() {
    const errorBox = $('modal-error');
    errorBox.hidden = true;
    errorBox.textContent = '';
  }

  function showModalError(message) {
    const errorBox = $('modal-error');
    errorBox.hidden = false;
    errorBox.textContent = message;
  }

  function hidePreview() {
    const preview = $('link-preview');
    preview.hidden = true;
    preview.removeAttribute('data-state');
    preview.innerHTML = '';
  }

  function setPreviewLoading() {
    const preview = $('link-preview');
    preview.hidden = false;
    preview.dataset.state = 'loading';
    preview.innerHTML = '<span>Распознаём формат…</span>';
  }

  function setPreviewResult(result) {
    const preview = $('link-preview');
    preview.hidden = false;
    if (result.ok) {
      preview.dataset.state = 'ok';
      preview.innerHTML = `<span class="preview-badge">${escapeHtml(TYPE_LABELS[result.data.type] || result.data.type)}</span><span class="preview-summary">${escapeHtml(result.data.summary)}</span>`;
    } else {
      preview.dataset.state = 'error';
      preview.innerHTML = `<span>${escapeHtml(result.message)}</span>`;
    }
  }

  function schedulePreview() {
    if (modal.tab !== 'link') return;
    clearTimeout(modal.previewTimer);
    const input = $('profile-input').value;
    const sequence = ++modal.previewSeq;

    if (!input.trim()) {
      hidePreview();
      return;
    }

    setPreviewLoading();
    modal.previewTimer = setTimeout(async () => {
      if (sequence !== modal.previewSeq || !modal.open) return;
      try {
        const result = await apiCall('previewProfile', input);
        if (sequence !== modal.previewSeq || !modal.open || modal.tab !== 'link') return;
        setPreviewResult({ ok: true, data: result });
      } catch (error) {
        if (sequence !== modal.previewSeq || !modal.open || modal.tab !== 'link') return;
        setPreviewResult({ ok: false, message: error.message });
      }
    }, 260);
  }

  function setModalTab(tab) {
    modal.tab = tab === 'proxy' ? 'proxy' : 'link';
    const isLink = modal.tab === 'link';

    $('tab-link').classList.toggle('active', isLink);
    $('tab-proxy').classList.toggle('active', !isLink);
    $('tab-link').setAttribute('aria-selected', String(isLink));
    $('tab-proxy').setAttribute('aria-selected', String(!isLink));
    $('panel-link').hidden = !isLink;
    $('panel-proxy').hidden = isLink;

    hideModalError();
    clearTimeout(modal.previewTimer);
    modal.previewSeq += 1;

    if (isLink) {
      schedulePreview();
    } else {
      hidePreview();
    }
  }

  function resetModalForm() {
    clearTimeout(modal.previewTimer);
    modal.previewTimer = null;
    modal.previewSeq += 1;
    modal.saving = false;
    modal.editingId = null;
    modal.editingProfile = null;
    modal.tab = 'link';

    $('profile-form').reset();
    $('profile-name').value = '';
    $('profile-input').value = '';
    $('proxy-host').value = '';
    $('proxy-port').value = '';
    $('proxy-user').value = '';
    $('proxy-pass').value = '';
    $('proxy-scheme').value = 'http';

    hidePreview();
    hideModalError();
    setModalTabClassesOnly('link');

    const saveButton = $('save-profile-btn');
    saveButton.disabled = false;
    delete saveButton.dataset.prevLabel;
    $('save-btn-label').textContent = 'Сохранить и подключить';
  }

  function setModalTabClassesOnly(tab) {
    const isLink = tab === 'link';
    $('tab-link').classList.toggle('active', isLink);
    $('tab-proxy').classList.toggle('active', !isLink);
    $('tab-link').setAttribute('aria-selected', String(isLink));
    $('tab-proxy').setAttribute('aria-selected', String(!isLink));
    $('panel-link').hidden = !isLink;
    $('panel-proxy').hidden = isLink;
  }

  function setSaving(saving) {
    modal.saving = saving;
    const button = $('save-profile-btn');
    const label = $('save-btn-label');
    button.disabled = saving;
    if (saving) {
      button.dataset.prevLabel = label.textContent;
      label.textContent = 'Сохранение…';
    } else if (button.dataset.prevLabel) {
      label.textContent = button.dataset.prevLabel;
      delete button.dataset.prevLabel;
    }
  }

  function openModalCreate() {
    if (actionBusy) return;
    resetModalForm();
    modal.open = true;
    $('modal-eyebrow').textContent = 'НОВОЕ ПОДКЛЮЧЕНИЕ';
    $('modal-title').textContent = 'Добавить подключение';
    $('save-btn-label').textContent = 'Сохранить и подключить';
    $('profile-modal').hidden = false;
    setTimeout(() => {
      if (modal.open) $('profile-input').focus();
    }, 40);
  }

  function fillProxyForm(input) {
    const match = String(input || '').match(/^([a-z][a-z0-9+.-]*):\/\/(?:([^@/?#]*)@)?(\[[^\]]+\]|[^:/?#]+):(\d+)\/?$/i);
    if (!match) return false;
    const scheme = match[1].toLowerCase();
    if (!['http', 'https', 'socks5', 'socks4'].includes(scheme)) return false;

    const userInfo = match[2] || '';
    const colon = userInfo.indexOf(':');
    const rawUser = colon >= 0 ? userInfo.slice(0, colon) : userInfo;
    const rawPass = colon >= 0 ? userInfo.slice(colon + 1) : '';

    $('proxy-scheme').value = scheme;
    $('proxy-host').value = match[3].replace(/^\[|\]$/g, '');
    $('proxy-port').value = match[4];
    $('proxy-user').value = decodeSafe(rawUser);
    $('proxy-pass').value = decodeSafe(rawPass);
    return true;
  }

  async function openModalEdit(id) {
    if (!state || actionBusy || !id) return;
    let data;
    try {
      data = await apiCall('getProfile', id);
    } catch (error) {
      localBanner = { kind: 'other', title: 'Не удалось открыть подключение', message: error.message };
      renderBanner();
      return;
    }

    resetModalForm();
    modal.open = true;
    modal.editingId = data.id;
    modal.editingProfile = data;
    $('modal-eyebrow').textContent = 'РЕДАКТИРОВАНИЕ';
    $('modal-title').textContent = 'Редактировать подключение';
    $('profile-name').value = data.name || '';

    const isActive = state.store.activeId === data.id;
    $('save-btn-label').textContent = isActive ? 'Сохранить и переподключить' : 'Сохранить';

    let initialTab = 'link';
    if (data.type === 'proxy' && fillProxyForm(data.input)) {
      initialTab = 'proxy';
    } else {
      let input = data.input;
      if (data.type === 'xray-json') {
        try {
          input = JSON.stringify(JSON.parse(input), null, 2);
        } catch {
          // Оставляем исходный текст, ошибку покажет предпросмотр.
        }
      }
      $('profile-input').value = input;
    }

    hideModalError();
    modal.tab = initialTab;
    setModalTabClassesOnly(initialTab);
    modal.previewSeq += 1;
    if (initialTab === 'link') schedulePreview();
    else hidePreview();

    $('profile-modal').hidden = false;
    setTimeout(() => {
      if (!modal.open) return;
      if (initialTab === 'proxy') $('proxy-host').focus();
      else $('profile-input').focus();
    }, 40);
  }

  function closeModal() {
    if (modal.saving) return;
    modal.open = false;
    $('profile-modal').hidden = true;
    resetModalForm();
  }

  function buildProxyInputFromForm() {
    const scheme = $('proxy-scheme').value;
    let host = $('proxy-host').value.trim();
    const portRaw = $('proxy-port').value.trim();
    const username = $('proxy-user').value;
    const password = $('proxy-pass').value;

    if (!host || !portRaw) return '';
    const port = Number(portRaw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      showModalError('Порт должен быть числом от 1 до 65535.');
      return '';
    }
    if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
    if (/[\s/@?#]/.test(host)) {
      showModalError('Адрес прокси содержит недопустимые символы.');
      return '';
    }

    let auth = '';
    if (username || password) {
      auth = `${encodeURIComponent(username)}${password ? `:${encodeURIComponent(password)}` : ''}@`;
    }
    return `${scheme}://${auth}${host}:${port}`;
  }

  async function handleSave(event) {
    event.preventDefault();
    if (modal.saving) return;
    hideModalError();

    const name = $('profile-name').value.trim();
    let input = '';

    if (modal.tab === 'proxy') {
      input = buildProxyInputFromForm();
      if (!input) {
        if ($('modal-error').hidden) showModalError('Укажите хост и порт прокси-сервера.');
        return;
      }
    } else {
      input = $('profile-input').value.trim();
      if (!input) {
        showModalError('Вставьте ссылку или Xray JSON.');
        return;
      }
    }

    const editingId = modal.editingId;
    const wasActive = Boolean(editingId && state?.store?.activeId === editingId);

    setSaving(true);
    let saved;
    try {
      saved = await apiCall('saveProfile', { id: editingId || undefined, name, input });
    } catch (error) {
      setSaving(false);
      showModalError(error.message);
      return;
    }

    modal.saving = false;
    closeModal();
    toast(editingId ? 'Подключение сохранено' : 'Подключение добавлено');

    if (editingId && !wasActive) {
      await refreshState();
      return;
    }

    localBanner = null;
    actionBusy = true;
    render();

    try {
      if (editingId) {
        await apiCall('reconnect');
      } else {
        await apiCall('activate', saved.id);
      }
    } catch (error) {
      localBanner = connectionErrorBanner(error, 'Не удалось подключиться');
      if (error.code === 'XRAY_NOT_FOUND') highlightXray = true;
    } finally {
      actionBusy = false;
      await refreshState();
    }
  }

  // ---------------------------------------------------------------------------
  // События
  // ---------------------------------------------------------------------------

  function onProfileListClick(event) {
    const editButton = event.target.closest('button[data-action="edit"]');
    if (editButton) {
      if (!editButton.disabled) openModalEdit(editButton.dataset.id);
      return;
    }
    const deleteButton = event.target.closest('button[data-action="delete"]');
    if (deleteButton) {
      if (!deleteButton.disabled) deleteProfile(deleteButton.dataset.id);
      return;
    }
    const card = event.target.closest('.profile-card');
    if (card) activateById(card.dataset.id);
  }

  function onProfileListKeydown(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (event.target.closest('button')) return;
    const card = event.target.closest('.profile-card');
    if (!card) return;
    event.preventDefault();
    activateById(card.dataset.id);
  }

  function bindEvents() {
    $('open-chat-btn').addEventListener('click', openChat);
    $('reconnect-btn').addEventListener('click', reconnectActive);

    $('mode-direct').addEventListener('click', () => activateById('direct'));
    $('mode-system').addEventListener('click', () => activateById('system'));

    $('add-profile-btn').addEventListener('click', openModalCreate);
    $('empty-add-btn').addEventListener('click', openModalCreate);

    $('profile-list').addEventListener('click', onProfileListClick);
    $('profile-list').addEventListener('keydown', onProfileListKeydown);

    $('autostart-toggle').addEventListener('change', onToggleAutoLaunch);
    $('install-xray-btn').addEventListener('click', installXrayCore);
    $('choose-xray-btn').addEventListener('click', chooseXrayCore);
    $('reset-xray-btn').addEventListener('click', resetXrayPath);
    $('banner-close-btn').addEventListener('click', dismissBanner);

    $('logs-details').addEventListener('toggle', () => {
      if ($('logs-details').open) {
        const output = $('logs-output');
        output.scrollTop = output.scrollHeight;
      }
    });

    $('modal-close-btn').addEventListener('click', closeModal);
    $('modal-cancel-btn').addEventListener('click', closeModal);
    $('profile-modal').addEventListener('mousedown', (event) => {
      if (event.target === $('profile-modal')) closeModal();
    });
    $('tab-link').addEventListener('click', () => {
      if (modal.tab !== 'link') setModalTab('link');
    });
    $('tab-proxy').addEventListener('click', () => {
      if (modal.tab !== 'proxy') setModalTab('proxy');
    });
    $('profile-input').addEventListener('input', schedulePreview);
    $('profile-form').addEventListener('submit', handleSave);

    document.addEventListener('keydown', (event) => {
      if (!modal.open) return;
      if (event.key === 'Escape') {
        if (!modal.saving) {
          event.preventDefault();
          closeModal();
        }
      } else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        if (!modal.saving) $('profile-form').requestSubmit();
      }
    });
  }

  async function init() {
    bindEvents();

    if (!window.gptTunnel) {
      const banner = $('banner');
      banner.hidden = false;
      banner.dataset.kind = 'error';
      $('banner-title').textContent = 'Интерфейс запущен вне Electron';
      $('banner-message').textContent = 'Запустите приложение командой npm start, чтобы управлять прокси.';
      return;
    }

    window.gptTunnel.onState((payload) => applyState(payload, true));
    window.gptTunnel.onInstallProgress((progress) => {
      installProgress = progress;
      if (installing) renderXray();
    });

    await refreshState();
  }

  init().catch((error) => {
    console.error('[ui] Ошибка инициализации:', error);
  });
})();
