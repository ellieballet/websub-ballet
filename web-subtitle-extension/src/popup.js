/**
 * WebSub Popup Controller
 * Local subtitle controls + Online Subtitle Library (search & URL match) + Version Update Checker.
 */
(function () {
  'use strict';

  const SETTINGS_KEY = 'websub_settings_v1';
  const REPO_BASE_KEY = 'websub_repo_base_v1';
  const CATALOG_CACHE_KEY = 'websub_catalog_cache_v1';
  const UPDATE_CACHE_KEY = 'websub_update_cache_v1';
  const DISMISSED_VER_KEY = 'websub_dismissed_version_v1';

  const DEFAULT_REPO_BASE = 'https://ellieballet.github.io/websub-ballet/';
  const DEFAULT_RELEASES_URL = 'https://github.com/ellieballet/websub-ballet/releases/latest';
  const UPDATE_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

  const Parser = window.WebSubParser;
  const LOCAL_VERSION = chrome.runtime.getManifest().version || '1.1.0';

  const ui = {
    versionTag: document.getElementById('versionTag'),
    videoStatus: document.getElementById('videoStatus'),
    btnSwitchVideo: document.getElementById('btnSwitchVideo'),
    btnRescan: document.getElementById('btnRescan'),
    updateBanner: document.getElementById('updateBanner'),
    updateTitle: document.getElementById('updateTitle'),
    updateNotes: document.getElementById('updateNotes'),
    btnUpdateDownload: document.getElementById('btnUpdateDownload'),
    btnDismissUpdate: document.getElementById('btnDismissUpdate'),
    tabButtons: document.querySelectorAll('.main-tab'),
    tabControl: document.getElementById('tabControl'),
    tabLibrary: document.getElementById('tabLibrary'),
    libMatchDot: document.getElementById('libMatchDot'),
    frameSelectorRow: document.getElementById('frameSelectorRow'),
    frameSelect: document.getElementById('frameSelect'),
    dropZone: document.getElementById('dropZone'),
    btnPickFile: document.getElementById('btnPickFile'),
    loadedFileBar: document.getElementById('loadedFileBar'),
    loadedName: document.getElementById('loadedName'),
    loadedMeta: document.getElementById('loadedMeta'),
    btnClearSub: document.getElementById('btnClearSub'),
    chkVisible: document.getElementById('chkVisible'),
    chkMiniBar: document.getElementById('chkMiniBar'),
    chkDragLock: document.getElementById('chkDragLock'),
    btnOffsetReset: document.getElementById('btnOffsetReset'),
    offsetInput: document.getElementById('offsetInput'),
    bilingualBadge: document.getElementById('bilingualBadge'),
    bilingualGroup: document.getElementById('bilingualGroup'),
    rngSecondaryScale: document.getElementById('rngSecondaryScale'),
    valSecondaryScale: document.getElementById('valSecondaryScale'),
    btnResetPos: document.getElementById('btnResetPos'),
    chkAssNative: document.getElementById('chkAssNative'),
    rngFontSize: document.getElementById('rngFontSize'),
    valFontSize: document.getElementById('valFontSize'),
    rngMaxWidth: document.getElementById('rngMaxWidth'),
    valMaxWidth: document.getElementById('valMaxWidth'),
    rngStroke: document.getElementById('rngStroke'),
    valStroke: document.getElementById('valStroke'),
    rngBgOpacity: document.getElementById('rngBgOpacity'),
    valBgOpacity: document.getElementById('valBgOpacity'),
    clrText: document.getElementById('clrText'),
    clrSecondary: document.getElementById('clrSecondary'),
    clrBg: document.getElementById('clrBg'),
    selFontFamily: document.getElementById('selFontFamily'),
    valPosX: document.getElementById('valPosX'),
    valPosY: document.getElementById('valPosY'),
    chkShortcuts: document.getElementById('chkShortcuts'),
    libSearch: document.getElementById('libSearch'),
    btnLibRefresh: document.getElementById('btnLibRefresh'),
    libCategoryBar: document.getElementById('libCategoryBar'),
    libStatus: document.getElementById('libStatus'),
    libList: document.getElementById('libList'),
    linkOnlineSite: document.getElementById('linkOnlineSite'),
    linkReleases: document.getElementById('linkReleases'),
    inputRepoBase: document.getElementById('inputRepoBase'),
    btnSaveRepoBase: document.getElementById('btnSaveRepoBase'),
    footerNotice: document.getElementById('footerNotice')
  };

  let activeTabId = null;
  let activeTabUrl = '';
  let activeTabTitle = '';
  let selectedFrameId = 0;
  let currentFrames = [];
  let repoBaseUrl = DEFAULT_REPO_BASE;
  let catalogItems = [];
  let selectedCategory = 'ALL';
  let latestRemoteVersion = null;

  ui.versionTag.textContent = `v${LOCAL_VERSION}`;

  function normalizeBaseUrl(url) {
    const trimmed = String(url || '').trim();
    if (!trimmed) return DEFAULT_REPO_BASE;
    return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
  }

  function compareVersions(a, b) {
    const pa = String(a || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
    const pb = String(b || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const va = pa[i] || 0;
      const vb = pb[i] || 0;
      if (va > vb) return 1;
      if (va < vb) return -1;
    }
    return 0;
  }

  function showNotice(text) {
    if (!text) {
      ui.footerNotice.hidden = true;
      ui.footerNotice.textContent = '';
      return;
    }
    ui.footerNotice.hidden = false;
    ui.footerNotice.textContent = text;
  }

  function switchTab(tabName) {
    ui.tabButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    ui.tabControl.hidden = tabName !== 'control';
    ui.tabLibrary.hidden = tabName !== 'library';
  }

  async function forwardToFrame(payload, options = {}) {
    if (activeTabId == null) return { ok: false, error: 'NO_TAB' };
    return chrome.runtime.sendMessage({
      type: 'FORWARD_TO_FRAME',
      tabId: activeTabId,
      frameId: selectedFrameId,
      broadcastAllFrames: Boolean(options.broadcastAllFrames),
      payload
    });
  }

  function applySettingsToControls(settings) {
    if (!settings) return;
    ui.chkVisible.checked = Boolean(settings.visible);
    ui.chkMiniBar.checked = Boolean(settings.showMiniBar);
    ui.chkDragLock.checked = Boolean(settings.dragLocked);
    ui.chkAssNative.checked = Boolean(settings.useAssNativeStyle);
    ui.chkShortcuts.checked = Boolean(settings.shortcutsEnabled);

    ui.rngFontSize.value = String(settings.fontSize ?? 28);
    ui.valFontSize.textContent = `${settings.fontSize ?? 28}px`;

    ui.rngMaxWidth.value = String(settings.maxWidthPercent ?? 94);
    ui.valMaxWidth.textContent = `${settings.maxWidthPercent ?? 94}%`;

    ui.rngStroke.value = String(settings.strokeWidth ?? 2);
    ui.valStroke.textContent = `${settings.strokeWidth ?? 2}px`;

    const bgPct = Math.round((settings.bgOpacity ?? 0.58) * 100);
    ui.rngBgOpacity.value = String(bgPct);
    ui.valBgOpacity.textContent = `${bgPct}%`;

    const secPct = Math.round((settings.secondaryScale ?? 0.82) * 100);
    ui.rngSecondaryScale.value = String(secPct);
    ui.valSecondaryScale.textContent = `${secPct}%`;

    ui.clrText.value = settings.textColor || '#ffffff';
    ui.clrSecondary.value = settings.secondaryColor || '#e2e8f0';
    ui.clrBg.value = settings.bgColor || '#000000';

    if (settings.fontFamily) {
      const hasOption = Array.from(ui.selFontFamily.options).some((o) => o.value === settings.fontFamily);
      if (hasOption) ui.selFontFamily.value = settings.fontFamily;
    }

    ui.valPosX.textContent = String(Math.round(settings.posX ?? 50));
    ui.valPosY.textContent = String(Math.round(settings.posY ?? 91));

    const mode = settings.bilingualMode || 'bilingual';
    ui.bilingualGroup.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === mode);
    });
  }

  function applyStatusToUI(status) {
    if (!status) {
      ui.videoStatus.textContent = '当前页面不支持扩展注入（或尚未刷新）';
      ui.videoStatus.className = 'status-line warn';
      ui.btnSwitchVideo.hidden = true;
      ui.loadedFileBar.hidden = true;
      return;
    }

    if (status.videoCount > 0) {
      const playText = status.playing ? '播放中' : '已就绪';
      ui.videoStatus.textContent = `已连接视频 (${playText}${status.videoCount > 1 ? ` · 共 ${status.videoCount} 个` : ''})`;
      ui.videoStatus.className = 'status-line ok';
      ui.btnSwitchVideo.hidden = status.videoCount <= 1;
    } else {
      ui.videoStatus.textContent = '未检测到视频，请先点击播放或点击右侧刷新';
      ui.videoStatus.className = 'status-line warn';
      ui.btnSwitchVideo.hidden = true;
    }

    if (status.hasSubtitle) {
      ui.loadedFileBar.hidden = false;
      ui.loadedName.textContent = status.subtitleName || '已加载字幕';
      const fmt = (status.subtitleFormat || '').toUpperCase();
      ui.loadedMeta.textContent = `${fmt} · ${status.cueCount} 条字幕${status.hasBilingual ? ' · 含双语' : ''}`;
      ui.bilingualBadge.hidden = !status.hasBilingual;
    } else {
      ui.loadedFileBar.hidden = true;
      ui.bilingualBadge.hidden = true;
    }

    const offsetVal = Number(status.offsetSeconds || 0);
    ui.offsetInput.value = offsetVal.toFixed(1);

    if (status.settings) {
      applySettingsToControls(status.settings);
    }
  }

  function renderFrameSelector(frames) {
    const videoFrames = frames.filter((f) => f.videoCount > 0 || f.hasSubtitle);
    if (videoFrames.length <= 1) {
      ui.frameSelectorRow.hidden = true;
      return;
    }
    ui.frameSelectorRow.hidden = false;
    ui.frameSelect.textContent = '';
    for (const f of videoFrames) {
      const opt = document.createElement('option');
      opt.value = String(f.frameId);
      let host = '';
      try {
        host = new URL(f.url).hostname;
      } catch (_) {
        host = f.frameId === 0 ? '主页面' : `内嵌框架 #${f.frameId}`;
      }
      opt.textContent = `${f.frameId === 0 ? '主页面' : 'iframe'} (${host}) · ${f.videoCount} 视频${f.playing ? ' ▶' : ''}`;
      if (f.frameId === selectedFrameId) opt.selected = true;
      ui.frameSelect.appendChild(opt);
    }
  }

  // -------------------- Version Update Checker --------------------

  function renderUpdateBanner(remoteInfo, dismissedVersion) {
    if (!remoteInfo || !remoteInfo.version) {
      ui.updateBanner.hidden = true;
      return;
    }
    latestRemoteVersion = remoteInfo.version;
    const isNewer = compareVersions(remoteInfo.version, LOCAL_VERSION) > 0;
    if (!isNewer || dismissedVersion === remoteInfo.version) {
      ui.updateBanner.hidden = true;
      return;
    }
    ui.updateBanner.hidden = false;
    ui.updateTitle.textContent = `发现新版本 v${remoteInfo.version}（当前 v${LOCAL_VERSION}）`;
    ui.updateNotes.textContent = remoteInfo.notes || '点击前往下载最新插件压缩包';
    ui.btnUpdateDownload.href = remoteInfo.downloadUrl || DEFAULT_RELEASES_URL;
  }

  async function checkForUpdates(force = false) {
    try {
      const stored = await chrome.storage.local.get([UPDATE_CACHE_KEY, DISMISSED_VER_KEY]);
      const dismissed = stored[DISMISSED_VER_KEY] || '';
      const cached = stored[UPDATE_CACHE_KEY];
      if (!force && cached && Date.now() - cached.checkedAt < UPDATE_CACHE_TTL_MS) {
        renderUpdateBanner(cached.data, dismissed);
        return;
      }

      const url = `${repoBaseUrl}version.json?t=${Date.now()}`;
      const resp = await fetch(url, { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      await chrome.storage.local.set({
        [UPDATE_CACHE_KEY]: { checkedAt: Date.now(), data }
      });
      renderUpdateBanner(data, force ? '' : dismissed);
    } catch (_) {
      // Silently ignore offline / uninitialized GitHub Pages
    }
  }

  // -------------------- Online Subtitle Library --------------------

  function normalizeForMatch(url) {
    try {
      const u = new URL(url);
      // Extract common video identifiers (YouTube v=, Bilibili BV..., VK video-...)
      const host = u.hostname.replace(/^www\./, '').toLowerCase();
      if (host === 'youtu.be') return `yt:${u.pathname.slice(1)}`;
      if (host.includes('youtube.com') && u.searchParams.get('v')) {
        return `yt:${u.searchParams.get('v')}`;
      }
      const bv = u.pathname.match(/BV[0-9A-Za-z]+/);
      if (bv) return `bili:${bv[0]}`;
      return `${host}${u.pathname}${u.search}`.toLowerCase().replace(/\/$/, '');
    } catch (_) {
      return String(url || '').trim().toLowerCase();
    }
  }

  const SEARCH_STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'to', 'in', 'on', 'at', 'for', 'and', 'with']);

  function stripSiteTitleSuffix(str) {
    return String(str || '')
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/[_|\-—–\s]*(哔哩哔哩|bilibili|youtube|vk\s*video|rutube)\b.*$/gi, ' ')
      .trim();
  }

  function normalizeSearchText(str) {
    return stripSiteTitleSuffix(str)
      .toLowerCase()
      .replace(/[【】\[\]()（）《》<>「」『』.,，。:：;；!！?？\-_—/|·•~～'"]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function toCompactText(str) {
    return normalizeSearchText(str).replace(/\s+/g, '');
  }

  function isItemMatchedToCurrentTab(item) {
    if (!item) return false;
    if (activeTabUrl && Array.isArray(item.videoUrls) && item.videoUrls.length > 0) {
      const curNorm = normalizeForMatch(activeTabUrl);
      const curRaw = activeTabUrl.toLowerCase();
      const urlMatched = item.videoUrls.some((u) => {
        const target = String(u || '').trim();
        if (!target) return false;
        const norm = normalizeForMatch(target);
        return (norm && curNorm === norm) || curRaw.includes(target.toLowerCase());
      });
      if (urlMatched) return true;
    }

    // Fallback: match by current browser tab title against videoTitles
    if (activeTabTitle && Array.isArray(item.videoTitles) && item.videoTitles.length > 0) {
      const tabCompact = toCompactText(activeTabTitle);
      if (tabCompact.length >= 6) {
        return item.videoTitles.some((vt) => {
          const vtCompact = toCompactText(vt);
          return vtCompact.length >= 6 && (tabCompact.includes(vtCompact) || vtCompact.includes(tabCompact));
        });
      }
    }
    return false;
  }

  function resolveSubtitleUrl(itemPath) {
    if (/^https?:\/\//i.test(itemPath)) return itemPath;
    const encoded = String(itemPath || '')
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `${repoBaseUrl}${encoded}`;
  }

  function renderCategoryPills() {
    const cats = new Set();
    for (const item of catalogItems) {
      if (item.category) cats.add(item.category);
    }
    ui.libCategoryBar.textContent = '';
    if (cats.size === 0) return;

    const allList = ['ALL', ...Array.from(cats)];
    for (const cat of allList) {
      const btn = document.createElement('button');
      btn.className = `cat-pill${selectedCategory === cat ? ' active' : ''}`;
      btn.textContent = cat === 'ALL' ? '全部' : cat;
      btn.addEventListener('click', () => {
        selectedCategory = cat;
        renderCategoryPills();
        renderLibraryList();
      });
      ui.libCategoryBar.appendChild(btn);
    }
  }

  function scoreLibraryQuery(item, rawQuery) {
    const q = String(rawQuery || '').trim();
    if (!q) return 1;

    const urlList = Array.isArray(item.videoUrls) ? item.videoUrls : [];
    const vTitleList = Array.isArray(item.videoTitles) ? item.videoTitles : [];

    // 1. Direct BV / YouTube ID match (works even when pasting full share text)
    const qBv = q.match(/BV[0-9A-Za-z]+/i);
    if (qBv && urlList.some((u) => u.toLowerCase().includes(qBv[0].toLowerCase()))) {
      return 100;
    }
    const qYt = q.match(/(?:v=|youtu\.be\/)([0-9A-Za-z_-]{6,})/i);
    if (qYt && urlList.some((u) => u.includes(qYt[1]))) {
      return 100;
    }

    const rawHaystack = [
      item.title || '',
      ...vTitleList,
      ...urlList,
      item.category || '',
      item.filename || '',
      item.notes || '',
      ...(item.tags || [])
    ]
      .join(' ')
      .toLowerCase();

    if (rawHaystack.includes(q.toLowerCase())) return 90;

    // 2. Normalized & compact (space/punctuation-insensitive) match
    const normQuery = normalizeSearchText(q);
    if (!normQuery) return 0;
    const normHaystack = normalizeSearchText(rawHaystack);
    if (normHaystack.includes(normQuery)) return 85;

    const compactQuery = normQuery.replace(/\s+/g, '');
    const compactHaystack = normHaystack.replace(/\s+/g, '');
    if (compactQuery.length >= 2 && compactHaystack.includes(compactQuery)) return 80;

    // If user pasted a longer tab title that contains one of the saved videoTitles
    if (
      compactQuery.length >= 6 &&
      vTitleList.some((vt) => {
        const vtCompact = toCompactText(vt);
        return vtCompact.length >= 4 && compactQuery.includes(vtCompact);
      })
    ) {
      return 78;
    }

    // 3. Token-based matching (ignoring common English stop words like "the", "to")
    const allTokens = normQuery.split(' ').filter(Boolean);
    const meaningful = allTokens.filter((tk) => !SEARCH_STOP_WORDS.has(tk));
    const tokens = meaningful.length > 0 ? meaningful : allTokens;
    if (tokens.length === 0) return 0;

    let hitCount = 0;
    for (const tk of tokens) {
      if (normHaystack.includes(tk) || compactHaystack.includes(tk)) {
        hitCount++;
      }
    }
    if (hitCount === tokens.length) return 70;
    if (tokens.length >= 3 && hitCount / tokens.length >= 0.75) return 50;
    return 0;
  }

  function renderLibraryList() {
    const keyword = (ui.libSearch.value || '').trim();
    const enriched = catalogItems.map((item) => ({
      item,
      matched: isItemMatchedToCurrentTab(item),
      score: scoreLibraryQuery(item, keyword)
    }));

    const hasAnyMatch = enriched.some((e) => e.matched);
    ui.libMatchDot.hidden = !hasAnyMatch;

    const filtered = enriched.filter(({ item, score }) => {
      // When typing a search query, search across all categories so nothing is hidden
      if (!keyword && selectedCategory !== 'ALL' && item.category !== selectedCategory) return false;
      return score > 0;
    });

    // Sort matched items and higher relevance scores to the top
    filtered.sort((a, b) => Number(b.matched) - Number(a.matched) || b.score - a.score);

    ui.libList.textContent = '';
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'lib-empty';
      empty.textContent =
        catalogItems.length === 0
          ? '在线字幕库目前为空，等待作者上传字幕后点击右上角 ↻ 刷新。'
          : '没有找到匹配的字幕，试试更换关键词。';
      ui.libList.appendChild(empty);
      return;
    }

    for (const { item, matched } of filtered) {
      const card = document.createElement('div');
      card.className = `lib-item${matched ? ' matched' : ''}`;

      const main = document.createElement('div');
      main.className = 'lib-item-main';

      const titleEl = document.createElement('div');
      titleEl.className = 'lib-item-title';
      titleEl.textContent = item.title || item.filename || '未命名字幕';
      main.appendChild(titleEl);

      if (Array.isArray(item.videoTitles) && item.videoTitles.length > 0) {
        const vTitleEl = document.createElement('div');
        vTitleEl.className = 'lib-item-video';
        vTitleEl.textContent = `对应视频：${item.videoTitles.join(' / ')}`;
        main.appendChild(vTitleEl);
      }

      const meta = document.createElement('div');
      meta.className = 'lib-item-meta';

      if (matched) {
        const mTag = document.createElement('span');
        mTag.className = 'tag match';
        mTag.textContent = '匹配当前视频';
        meta.appendChild(mTag);
      }
      if (item.category) {
        const cTag = document.createElement('span');
        cTag.className = 'tag';
        cTag.textContent = item.category;
        meta.appendChild(cTag);
      }
      if (item.format) {
        const fTag = document.createElement('span');
        fTag.className = 'tag fmt';
        fTag.textContent = String(item.format).toUpperCase();
        meta.appendChild(fTag);
      }
      if (item.bilingual) {
        const bTag = document.createElement('span');
        bTag.className = 'tag bi';
        bTag.textContent = '双语';
        meta.appendChild(bTag);
      }

      main.appendChild(meta);

      const loadBtn = document.createElement('button');
      loadBtn.className = 'lib-load-btn';
      loadBtn.textContent = '一键加载';
      loadBtn.addEventListener('click', () => loadOnlineSubtitleItem(item, loadBtn));

      card.append(main, loadBtn);
      ui.libList.appendChild(card);
    }
  }

  async function loadOnlineSubtitleItem(item, buttonEl) {
    if (!item || !item.path) return;
    const origText = buttonEl.textContent;
    buttonEl.disabled = true;
    buttonEl.textContent = '加载中...';
    showNotice('');

    try {
      const url = resolveSubtitleUrl(item.path);
      const resp = await fetch(`${url}?t=${Date.now()}`, { cache: 'no-store' });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const buffer = await resp.arrayBuffer();
      const text = Parser.decodeSubtitleBuffer(buffer);
      const filename = item.filename || item.path.split('/').pop() || `${item.title}.srt`;

      const res = await forwardToFrame({
        type: 'LOAD_SUBTITLE_TEXT',
        filename,
        text
      });

      if (res && res.ok && res.response && res.response.ok) {
        applyStatusToUI(res.response.status);
        buttonEl.textContent = '已加载 ✓';
        setTimeout(() => {
          buttonEl.disabled = false;
          buttonEl.textContent = origText;
        }, 1200);
      } else {
        throw new Error('当前页面未检测到视频或尚未刷新');
      }
    } catch (err) {
      buttonEl.disabled = false;
      buttonEl.textContent = origText;
      showNotice(`在线字幕加载失败：${err && err.message ? err.message : err}`);
    }
  }

  async function fetchOnlineCatalog() {
    ui.libStatus.textContent = '正在同步在线字幕库...';
    try {
      // Always bypass stale HTTP cache so newly added subtitles/videoTitles appear immediately
      const url = `${repoBaseUrl}index.json?t=${Date.now()}`;
      const resp = await fetch(url, { cache: 'no-store' });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = await resp.json();
      catalogItems = Array.isArray(data.items) ? data.items : [];
      await chrome.storage.local.set({ [CATALOG_CACHE_KEY]: data }).catch(() => {});
      const updated = data.updatedAt ? ` · 更新于 ${data.updatedAt}` : '';
      ui.libStatus.textContent = `共 ${catalogItems.length} 份在线字幕${updated}`;
      renderCategoryPills();
      renderLibraryList();
    } catch (_) {
      // Fallback to last cached catalog if offline
      const cached = await chrome.storage.local
        .get([CATALOG_CACHE_KEY])
        .then((s) => s && s[CATALOG_CACHE_KEY])
        .catch(() => null);
      if (cached && Array.isArray(cached.items) && cached.items.length > 0) {
        catalogItems = cached.items;
        ui.libStatus.textContent = `离线缓存 · 共 ${catalogItems.length} 份字幕（点击 ↻ 重新同步）`;
        renderCategoryPills();
        renderLibraryList();
        return;
      }

      catalogItems = [];
      ui.libCategoryBar.textContent = '';
      ui.libList.textContent = '';
      ui.libStatus.textContent = '暂未连接到在线字幕库（请确认已开启 GitHub Pages 或检查网络）';
      const empty = document.createElement('div');
      empty.className = 'lib-empty';
      empty.textContent = `无法读取 ${repoBaseUrl}index.json，稍后点击右上角 ↻ 重试。`;
      ui.libList.appendChild(empty);
    }
  }

  // -------------------- Tab & Settings Sync --------------------

  async function refreshState() {
    showNotice('');
    try {
      const stored = await chrome.storage.local.get([SETTINGS_KEY, REPO_BASE_KEY]).catch(() => ({}));
      if (stored && stored[SETTINGS_KEY]) {
        applySettingsToControls(stored[SETTINGS_KEY]);
      }
      repoBaseUrl = normalizeBaseUrl(stored[REPO_BASE_KEY] || DEFAULT_REPO_BASE);
      ui.inputRepoBase.value = repoBaseUrl;
      ui.linkOnlineSite.href = repoBaseUrl;
      ui.linkReleases.href = DEFAULT_RELEASES_URL;

      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || tab.id == null) {
        applyStatusToUI(null);
      } else {
        activeTabId = tab.id;
        activeTabUrl = tab.url || '';
        activeTabTitle = tab.title || '';

        if (/^(chrome|edge|about|chrome-extension):/i.test(activeTabUrl)) {
          applyStatusToUI(null);
          showNotice('浏览器内置页面无法加载外挂字幕，请切换到视频网站标签页后使用。');
        } else {
          const res = await chrome.runtime.sendMessage({
            type: 'QUERY_TAB_STATE',
            tabId: activeTabId
          });

          if (!res || !res.ok || !res.frames || res.frames.length === 0) {
            applyStatusToUI(null);
            showNotice('未连接到网页脚本：如果你刚刚安装或更新扩展，请先刷新一次视频页面。');
          } else {
            currentFrames = res.frames;
            selectedFrameId = res.selectedFrameId ?? currentFrames[0].frameId ?? 0;
            renderFrameSelector(currentFrames);
            const selectedReport =
              currentFrames.find((f) => f.frameId === selectedFrameId) || currentFrames[0];
            applyStatusToUI(selectedReport);
          }
        }
      }

      // Load online catalog & check version updates in background
      fetchOnlineCatalog(false);
      checkForUpdates(false);
    } catch (_) {
      applyStatusToUI(null);
      showNotice('无法连接当前页面，请刷新视频页面后重试。');
    }
  }

  async function updateSettings(partial) {
    try {
      const stored = await chrome.storage.local.get([SETTINGS_KEY]);
      const merged = { ...(stored[SETTINGS_KEY] || {}), ...partial };
      await chrome.storage.local.set({ [SETTINGS_KEY]: merged });
    } catch (_) {}

    const res = await forwardToFrame({
      type: 'UPDATE_SETTINGS',
      settings: partial
    });
    if (res && res.ok && res.response && res.response.status) {
      applyStatusToUI(res.response.status);
    }
  }

  async function loadFileFromDrop(file) {
    if (!file) return;
    if (!/\.(srt|vtt|ass|ssa)$/i.test(file.name)) {
      showNotice('请拖入 .srt / .vtt / .ass / .ssa 格式的字幕文件。');
      return;
    }
    try {
      const buffer = await file.arrayBuffer();
      const text = Parser.decodeSubtitleBuffer(buffer);
      const res = await forwardToFrame({
        type: 'LOAD_SUBTITLE_TEXT',
        filename: file.name,
        text
      });
      if (res && res.ok && res.response && res.response.ok) {
        showNotice('');
        applyStatusToUI(res.response.status);
      } else {
        showNotice('字幕解析失败或页面未就绪，请先刷新视频页面后重试。');
      }
    } catch (err) {
      showNotice(`读取字幕失败: ${err.message || err}`);
    }
  }

  // -------------------- Event Bindings --------------------

  ui.tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  ui.btnDismissUpdate.addEventListener('click', async () => {
    ui.updateBanner.hidden = true;
    if (latestRemoteVersion) {
      await chrome.storage.local.set({ [DISMISSED_VER_KEY]: latestRemoteVersion }).catch(() => {});
    }
  });

  ui.btnPickFile.addEventListener('click', async () => {
    if (activeTabId == null) {
      showNotice('请先打开一个视频网站标签页。');
      return;
    }
    await chrome.runtime.sendMessage({
      type: 'OPEN_LOADER_WINDOW',
      tabId: activeTabId,
      frameId: selectedFrameId
    });
    window.close();
  });

  ui.dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    ui.dropZone.classList.add('drag-over');
  });
  ui.dropZone.addEventListener('dragleave', () => {
    ui.dropZone.classList.remove('drag-over');
  });
  ui.dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    ui.dropZone.classList.remove('drag-over');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) await loadFileFromDrop(file);
  });

  ui.btnClearSub.addEventListener('click', async () => {
    const res = await forwardToFrame({ type: 'CLEAR_SUBTITLE' });
    if (res && res.ok && res.response && res.response.status) {
      applyStatusToUI(res.response.status);
    }
  });

  ui.btnRescan.addEventListener('click', async () => {
    await forwardToFrame({ type: 'RESCAN_VIDEOS' }, { broadcastAllFrames: true });
    await refreshState();
  });

  ui.btnSwitchVideo.addEventListener('click', async () => {
    const res = await forwardToFrame({ type: 'SWITCH_VIDEO' });
    if (res && res.ok && res.response && res.response.status) {
      applyStatusToUI(res.response.status);
    }
  });

  ui.frameSelect.addEventListener('change', async () => {
    selectedFrameId = parseInt(ui.frameSelect.value, 10) || 0;
    const res = await forwardToFrame({ type: 'GET_STATUS' });
    if (res && res.ok && res.response) {
      applyStatusToUI(res.response);
    }
  });

  // Quick toggles
  ui.chkVisible.addEventListener('change', () => updateSettings({ visible: ui.chkVisible.checked }));
  ui.chkMiniBar.addEventListener('change', () => updateSettings({ showMiniBar: ui.chkMiniBar.checked }));
  ui.chkDragLock.addEventListener('change', () => updateSettings({ dragLocked: ui.chkDragLock.checked }));
  ui.chkAssNative.addEventListener('change', () =>
    updateSettings({ useAssNativeStyle: ui.chkAssNative.checked })
  );
  ui.chkShortcuts.addEventListener('change', () =>
    updateSettings({ shortcutsEnabled: ui.chkShortcuts.checked })
  );

  // Time offset controls
  document.querySelectorAll('.step-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const delta = parseFloat(btn.dataset.delta);
      const res = await forwardToFrame({ type: 'ADJUST_OFFSET', delta });
      if (res && res.ok && res.response && res.response.status) {
        applyStatusToUI(res.response.status);
      }
    });
  });

  ui.btnOffsetReset.addEventListener('click', async () => {
    const res = await forwardToFrame({ type: 'SET_OFFSET', offsetSeconds: 0 });
    if (res && res.ok && res.response && res.response.status) {
      applyStatusToUI(res.response.status);
    }
  });

  ui.offsetInput.addEventListener('change', async () => {
    const val = parseFloat(ui.offsetInput.value);
    if (Number.isNaN(val)) return;
    const res = await forwardToFrame({ type: 'SET_OFFSET', offsetSeconds: val });
    if (res && res.ok && res.response && res.response.status) {
      applyStatusToUI(res.response.status);
    }
  });

  // Bilingual segmented buttons
  ui.bilingualGroup.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode;
      ui.bilingualGroup.querySelectorAll('.seg-btn').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      updateSettings({ bilingualMode: mode });
    });
  });

  // Sliders & Pickers
  ui.rngFontSize.addEventListener('input', () => {
    const val = parseInt(ui.rngFontSize.value, 10);
    ui.valFontSize.textContent = `${val}px`;
    updateSettings({ fontSize: val });
  });

  ui.rngMaxWidth.addEventListener('input', () => {
    const val = parseInt(ui.rngMaxWidth.value, 10);
    ui.valMaxWidth.textContent = `${val}%`;
    updateSettings({ maxWidthPercent: val });
  });

  ui.rngStroke.addEventListener('input', () => {
    const val = parseFloat(ui.rngStroke.value);
    ui.valStroke.textContent = `${val}px`;
    updateSettings({ strokeWidth: val });
  });

  ui.rngBgOpacity.addEventListener('input', () => {
    const pct = parseInt(ui.rngBgOpacity.value, 10);
    ui.valBgOpacity.textContent = `${pct}%`;
    updateSettings({ bgOpacity: +(pct / 100).toFixed(2) });
  });

  ui.rngSecondaryScale.addEventListener('input', () => {
    const pct = parseInt(ui.rngSecondaryScale.value, 10);
    ui.valSecondaryScale.textContent = `${pct}%`;
    updateSettings({ secondaryScale: +(pct / 100).toFixed(2) });
  });

  ui.clrText.addEventListener('input', () => updateSettings({ textColor: ui.clrText.value }));
  ui.clrSecondary.addEventListener('input', () => updateSettings({ secondaryColor: ui.clrSecondary.value }));
  ui.clrBg.addEventListener('input', () => updateSettings({ bgColor: ui.clrBg.value }));
  ui.selFontFamily.addEventListener('change', () => updateSettings({ fontFamily: ui.selFontFamily.value }));

  ui.btnResetPos.addEventListener('click', async () => {
    const res = await forwardToFrame({ type: 'RESET_POSITION' });
    if (res && res.ok && res.response && res.response.status) {
      applyStatusToUI(res.response.status);
    }
  });

  // Online library events
  ui.libSearch.addEventListener('input', renderLibraryList);
  ui.btnLibRefresh.addEventListener('click', async () => {
    await Promise.all([fetchOnlineCatalog(true), checkForUpdates(true)]);
  });

  ui.btnSaveRepoBase.addEventListener('click', async () => {
    const next = normalizeBaseUrl(ui.inputRepoBase.value || DEFAULT_REPO_BASE);
    repoBaseUrl = next;
    ui.inputRepoBase.value = next;
    ui.linkOnlineSite.href = next;
    await chrome.storage.local.set({ [REPO_BASE_KEY]: next }).catch(() => {});
    selectedCategory = 'ALL';
    await Promise.all([fetchOnlineCatalog(true), checkForUpdates(true)]);
  });

  refreshState();
})();
