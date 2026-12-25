/**
 * WebSub Content Script
 * Detects active <video> elements (including SPAs & iframes), renders SRT/VTT/ASS/SSA
 * subtitles inside an isolated Shadow DOM overlay, follows playback/rate/seek/fullscreen,
 * supports dragging, bilingual filtering, in-page mini-bar, drag-and-drop, and hotkeys.
 */
(function () {
  'use strict';

  if (window.__WEBSUB_CONTENT_LOADED__) return;
  window.__WEBSUB_CONTENT_LOADED__ = true;

  const Parser = window.WebSubParser;
  if (!Parser) return;

  const SETTINGS_KEY = 'websub_settings_v1';
  const OFFSETS_KEY = 'websub_offsets_v1';

  const DEFAULT_SETTINGS = {
    visible: true,
    fontSize: 28,
    fontFamily: '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", system-ui, sans-serif',
    textColor: '#ffffff',
    secondaryColor: '#e2e8f0',
    secondaryScale: 0.82,
    bgColor: '#000000',
    bgOpacity: 0.58,
    strokeWidth: 2,
    lineHeight: 1.38,
    maxWidthPercent: 94,
    posX: 50,
    posY: 91,
    bilingualMode: 'bilingual', // 'bilingual' | 'zh' | 'foreign'
    useAssNativeStyle: true,
    dragLocked: false,
    shortcutsEnabled: true,
    showMiniBar: false,
    offsetStep: 0.5
  };

  const state = {
    settings: { ...DEFAULT_SETTINGS },
    subtitle: null, // { filename, format, scriptInfo, styles, cues, hasBilingual }
    offsetSeconds: 0,
    videos: [],
    activeVideo: null,
    activeVideoIndex: 0,
    lastRenderSignature: '',
    rafId: null,
    toastTimer: null,
    dragState: null,
    isFileDragOver: false
  };

  // Shadow DOM references
  let hostEl = null;
  let shadowRoot = null;
  let stageEl = null;
  let standardLayerEl = null;
  let standardBoxEl = null;
  let assLayerEl = null;
  let toastEl = null;
  let miniBarEl = null;
  let dropMaskEl = null;
  let fileInputEl = null;

  function getUrlOffsetKey() {
    try {
      return `${location.origin}${location.pathname}${location.search}`.slice(0, 300);
    } catch (_) {
      return 'default';
    }
  }

  function hexToRgb(hex) {
    const clean = String(hex || '#000000').replace('#', '').trim();
    const full =
      clean.length === 3
        ? clean
            .split('')
            .map((c) => c + c)
            .join('')
        : clean.padEnd(6, '0').slice(0, 6);
    const r = parseInt(full.slice(0, 2), 16) || 0;
    const g = parseInt(full.slice(2, 4), 16) || 0;
    const b = parseInt(full.slice(4, 6), 16) || 0;
    return { r, g, b };
  }

  function buildTextOutlineShadow(px, color = 'rgba(0,0,0,0.92)') {
    const w = Math.max(0, Number(px) || 0);
    if (w <= 0) return '0 1px 3px rgba(0,0,0,0.55)';
    const shadows = [];
    const steps = 8;
    for (let i = 0; i < steps; i++) {
      const angle = (Math.PI * 2 * i) / steps;
      const x = +(Math.cos(angle) * w).toFixed(2);
      const y = +(Math.sin(angle) * w).toFixed(2);
      shadows.push(`${x}px ${y}px 0 ${color}`);
    }
    shadows.push(`0 ${+(w + 1).toFixed(1)}px ${+(w * 2.2).toFixed(1)}px rgba(0,0,0,0.65)`);
    return shadows.join(', ');
  }

  function formatOffset(sec) {
    const rounded = Math.round((sec || 0) * 100) / 100;
    if (Math.abs(rounded) < 0.001) return '0.0s';
    const sign = rounded > 0 ? '+' : '';
    return `${sign}${rounded.toFixed(1)}s`;
  }

  function bilingualLabel(mode) {
    if (mode === 'zh') return '仅中文';
    if (mode === 'foreign') return '仅外语';
    return '双语';
  }

  // -------------------- Storage --------------------

  async function loadStoredSettings() {
    try {
      const data = await chrome.storage.local.get([SETTINGS_KEY, OFFSETS_KEY]);
      if (data && data[SETTINGS_KEY]) {
        state.settings = { ...DEFAULT_SETTINGS, ...data[SETTINGS_KEY] };
      }
      const offsets = (data && data[OFFSETS_KEY]) || {};
      const key = getUrlOffsetKey();
      if (typeof offsets[key] === 'number' && !Number.isNaN(offsets[key])) {
        state.offsetSeconds = offsets[key];
      }
    } catch (_) {
      // Extension context may be invalidated during reload
    }
  }

  function saveSettings(partial) {
    state.settings = { ...state.settings, ...partial };
    try {
      chrome.storage.local.set({ [SETTINGS_KEY]: state.settings }).catch(() => {});
    } catch (_) {}
    applyMiniBarState();
    forceRender();
    reportFrameState();
  }

  let offsetSaveTimer = null;
  function saveOffsetDebounced() {
    clearTimeout(offsetSaveTimer);
    offsetSaveTimer = setTimeout(async () => {
      try {
        const data = await chrome.storage.local.get([OFFSETS_KEY]);
        const map = (data && data[OFFSETS_KEY]) || {};
        const key = getUrlOffsetKey();
        if (Math.abs(state.offsetSeconds) < 0.001) {
          delete map[key];
        } else {
          map[key] = Math.round(state.offsetSeconds * 100) / 100;
        }
        // Keep last 80 URLs to avoid unbounded growth
        const keys = Object.keys(map);
        if (keys.length > 80) {
          for (const k of keys.slice(0, keys.length - 80)) {
            delete map[k];
          }
        }
        await chrome.storage.local.set({ [OFFSETS_KEY]: map });
      } catch (_) {}
    }, 300);
  }

  // Listen to storage changes from popup or other tabs
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[SETTINGS_KEY] && changes[SETTINGS_KEY].newValue) {
        state.settings = { ...DEFAULT_SETTINGS, ...changes[SETTINGS_KEY].newValue };
        applyMiniBarState();
        forceRender();
      }
    });
  } catch (_) {}

  // -------------------- Video Detection --------------------

  function collectAllVideos() {
    const found = new Set();
    const walk = (root) => {
      if (!root) return;
      try {
        const vids = root.querySelectorAll('video');
        for (const v of vids) found.add(v);
        const all = root.querySelectorAll('*');
        for (const el of all) {
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      } catch (_) {}
    };
    walk(document);
    return Array.from(found);
  }

  function scoreVideo(v) {
    if (!v || !v.isConnected) return -1;
    const rect = v.getBoundingClientRect();
    const area = rect.width * rect.height;
    let score = 0;
    if (rect.width >= 100 && rect.height >= 60) {
      score += 1000 + Math.min(5000, area / 200);
    } else if (area > 0) {
      score += 100;
    }
    if (!v.paused && !v.ended && v.readyState >= 2) score += 20000;
    if (v.readyState >= 1) score += 500;
    if (v.currentSrc || v.src) score += 300;
    if (v.duration && Number.isFinite(v.duration) && v.duration > 5) score += 400;
    return score;
  }

  function bindVideoListeners(video) {
    if (!video || video.__websubBound) return;
    video.__websubBound = true;

    const onSyncEvent = () => {
      if (video !== state.activeVideo && !video.paused && scoreVideo(video) > scoreVideo(state.activeVideo)) {
        setActiveVideo(video);
      }
      updateStagePosition();
      forceRender();
      if (!video.paused && state.subtitle) {
        startRafLoop();
      }
    };

    video.addEventListener('play', onSyncEvent);
    video.addEventListener('pause', () => {
      forceRender();
      reportFrameState();
    });
    video.addEventListener('seeked', onSyncEvent);
    video.addEventListener('seeking', onSyncEvent);
    video.addEventListener('ratechange', onSyncEvent);
    video.addEventListener('loadedmetadata', () => {
      updateStagePosition();
      forceRender();
      reportFrameState();
    });
    video.addEventListener('timeupdate', () => {
      if (video === state.activeVideo && state.subtitle) {
        renderCurrentFrame();
      }
    });
  }

  let videoResizeObserver = null;

  function setActiveVideo(video) {
    if (videoResizeObserver) {
      videoResizeObserver.disconnect();
      videoResizeObserver = null;
    }
    state.activeVideo = video;
    const idx = state.videos.indexOf(video);
    state.activeVideoIndex = idx >= 0 ? idx : 0;
    if (video) {
      ensureOverlay();
      if (typeof ResizeObserver !== 'undefined') {
        videoResizeObserver = new ResizeObserver(() => {
          updateStagePosition();
          if (state.subtitle) forceRender();
        });
        videoResizeObserver.observe(video);
      }
      updateStagePosition();
      forceRender();
      if (!video.paused && state.subtitle) startRafLoop();
    }
    reportFrameState();
  }

  function scanVideos(forceSwitchBest = false) {
    const videos = collectAllVideos();
    state.videos = videos;
    videos.forEach(bindVideoListeners);

    if (videos.length === 0) {
      state.activeVideo = null;
      if (stageEl) stageEl.style.display = 'none';
      reportFrameState();
      return;
    }

    const currentValid = state.activeVideo && state.activeVideo.isConnected && videos.includes(state.activeVideo);
    if (!currentValid || forceSwitchBest) {
      const sorted = [...videos].sort((a, b) => scoreVideo(b) - scoreVideo(a));
      setActiveVideo(sorted[0]);
    } else {
      updateStagePosition();
      reportFrameState();
    }
  }

  function switchNextVideo() {
    scanVideos(false);
    if (state.videos.length <= 1) {
      showToast('当前画面只有 1 个视频源');
      return;
    }
    state.activeVideoIndex = (state.activeVideoIndex + 1) % state.videos.length;
    setActiveVideo(state.videos[state.activeVideoIndex]);
    showToast(`已切换视频源 (${state.activeVideoIndex + 1}/${state.videos.length})`);
  }

  // -------------------- Overlay Shadow DOM --------------------

  function ensureOverlay() {
    if (hostEl && shadowRoot) {
      mountOverlayHost();
      return;
    }

    hostEl = document.createElement('div');
    hostEl.id = 'websub-shadow-host';
    hostEl.style.cssText =
      'position:fixed;inset:0;width:0;height:0;overflow:visible;z-index:2147483645;pointer-events:none;';
    shadowRoot = hostEl.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
        font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
      }
      * {
        box-sizing: border-box;
      }
      .ws-stage {
        position: fixed;
        pointer-events: none;
        overflow: hidden;
        z-index: 2147483645;
        user-select: none;
        -webkit-user-select: none;
      }
      .ws-standard-layer {
        position: absolute;
        inset: 0;
        pointer-events: none;
      }
      .ws-sub-box {
        position: absolute;
        width: max-content;
        transform: translate(-50%, -100%);
        text-align: center;
        padding: 0.24em 0.58em;
        border-radius: 8px;
        white-space: pre-wrap;
        overflow-wrap: break-word;
        word-break: normal;
        transition: outline-color 0.15s ease;
        outline: 1px solid transparent;
      }
      .ws-sub-box.ws-draggable {
        pointer-events: auto;
        cursor: grab;
      }
      .ws-sub-box.ws-draggable:hover {
        outline: 1px dashed rgba(255, 255, 255, 0.45);
      }
      .ws-sub-box.ws-dragging {
        cursor: grabbing;
        outline: 1px solid rgba(99, 179, 237, 0.9);
      }
      .ws-sub-line {
        display: block;
      }
      .ws-sub-line + .ws-sub-line {
        margin-top: 0.16em;
      }
      .ws-ass-layer {
        position: absolute;
        pointer-events: none;
        overflow: hidden;
      }
      .ws-ass-zone {
        position: absolute;
        display: flex;
        flex-direction: column;
        gap: 2px;
        pointer-events: none;
      }
      .ws-ass-cue {
        max-width: 100%;
        white-space: pre-wrap;
        overflow-wrap: break-word;
        word-break: normal;
        line-height: 1.24;
      }
      .ws-ass-pos-cue {
        position: absolute;
        width: max-content;
        max-width: 96%;
        white-space: pre-wrap;
        overflow-wrap: break-word;
        line-height: 1.24;
        pointer-events: none;
      }
      .ws-toast {
        position: absolute;
        top: 16px;
        left: 50%;
        transform: translateX(-50%) translateY(-6px);
        background: rgba(15, 23, 42, 0.88);
        color: #f8fafc;
        border: 1px solid rgba(255, 255, 255, 0.16);
        backdrop-filter: blur(8px);
        padding: 7px 14px;
        border-radius: 999px;
        font-size: 13px;
        font-weight: 500;
        letter-spacing: 0.2px;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.18s ease, transform 0.18s ease;
        z-index: 40;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
        white-space: nowrap;
      }
      .ws-toast.ws-show {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }
      .ws-minibar {
        position: absolute;
        top: 12px;
        right: 12px;
        display: none;
        align-items: center;
        gap: 4px;
        padding: 5px 8px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.82);
        border: 1px solid rgba(255, 255, 255, 0.16);
        backdrop-filter: blur(10px);
        color: #f1f5f9;
        font-size: 12px;
        pointer-events: auto;
        z-index: 50;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
      }
      .ws-minibar.ws-open {
        display: flex;
      }
      .ws-mini-btn {
        appearance: none;
        border: none;
        background: rgba(255, 255, 255, 0.1);
        color: #f8fafc;
        border-radius: 6px;
        padding: 4px 7px;
        font-size: 12px;
        line-height: 1;
        cursor: pointer;
        transition: background 0.15s ease;
        font-family: inherit;
      }
      .ws-mini-btn:hover {
        background: rgba(255, 255, 255, 0.22);
      }
      .ws-mini-btn.ws-active {
        background: rgba(59, 130, 246, 0.72);
      }
      .ws-mini-offset {
        min-width: 44px;
        text-align: center;
        font-variant-numeric: tabular-nums;
        color: #93c5fd;
        cursor: pointer;
        padding: 3px 4px;
        border-radius: 5px;
      }
      .ws-mini-offset:hover {
        background: rgba(255, 255, 255, 0.12);
      }
      .ws-mini-sep {
        width: 1px;
        height: 14px;
        background: rgba(255, 255, 255, 0.16);
        margin: 0 2px;
      }
      .ws-dropmask {
        position: absolute;
        inset: 8px;
        border: 2px dashed rgba(96, 165, 250, 0.95);
        border-radius: 12px;
        background: rgba(15, 23, 42, 0.68);
        color: #eff6ff;
        display: none;
        align-items: center;
        justify-content: center;
        font-size: 18px;
        font-weight: 600;
        pointer-events: none;
        z-index: 60;
      }
      .ws-dropmask.ws-show {
        display: flex;
      }
    `;

    stageEl = document.createElement('div');
    stageEl.className = 'ws-stage';

    standardLayerEl = document.createElement('div');
    standardLayerEl.className = 'ws-standard-layer';

    standardBoxEl = document.createElement('div');
    standardBoxEl.className = 'ws-sub-box';
    standardBoxEl.style.display = 'none';
    standardLayerEl.appendChild(standardBoxEl);

    assLayerEl = document.createElement('div');
    assLayerEl.className = 'ws-ass-layer';

    toastEl = document.createElement('div');
    toastEl.className = 'ws-toast';

    dropMaskEl = document.createElement('div');
    dropMaskEl.className = 'ws-dropmask';
    dropMaskEl.textContent = '松开鼠标以加载本地字幕 (.srt / .vtt / .ass / .ssa)';

    miniBarEl = buildMiniBar();

    fileInputEl = document.createElement('input');
    fileInputEl.type = 'file';
    fileInputEl.accept = '.srt,.vtt,.ass,.ssa,text/plain';
    fileInputEl.style.display = 'none';
    fileInputEl.addEventListener('change', async () => {
      const file = fileInputEl.files && fileInputEl.files[0];
      fileInputEl.value = '';
      if (!file) return;
      await loadSubtitleFileObject(file);
    });

    stageEl.appendChild(assLayerEl);
    stageEl.appendChild(standardLayerEl);
    stageEl.appendChild(toastEl);
    stageEl.appendChild(miniBarEl);
    stageEl.appendChild(dropMaskEl);
    stageEl.appendChild(fileInputEl);

    shadowRoot.appendChild(style);
    shadowRoot.appendChild(stageEl);

    setupSubtitleDragging();
    mountOverlayHost();
    applyMiniBarState();
  }

  function buildMiniBar() {
    const bar = document.createElement('div');
    bar.className = 'ws-minibar';

    const btnLoad = document.createElement('button');
    btnLoad.className = 'ws-mini-btn';
    btnLoad.textContent = '📂 字幕';
    btnLoad.title = '选择本地字幕文件';
    btnLoad.addEventListener('click', (e) => {
      e.stopPropagation();
      fileInputEl.click();
    });

    const sep1 = document.createElement('div');
    sep1.className = 'ws-mini-sep';

    const btnMinus = document.createElement('button');
    btnMinus.className = 'ws-mini-btn';
    btnMinus.textContent = '-0.5s';
    btnMinus.title = '字幕提前 0.5s (Alt+,)';
    btnMinus.addEventListener('click', (e) => {
      e.stopPropagation();
      adjustOffset(-state.settings.offsetStep);
    });

    const offsetSpan = document.createElement('span');
    offsetSpan.className = 'ws-mini-offset';
    offsetSpan.dataset.role = 'offset';
    offsetSpan.title = '点击重置时间偏移为 0.0s (Alt+0)';
    offsetSpan.textContent = '0.0s';
    offsetSpan.addEventListener('click', (e) => {
      e.stopPropagation();
      setOffset(0);
    });

    const btnPlus = document.createElement('button');
    btnPlus.className = 'ws-mini-btn';
    btnPlus.textContent = '+0.5s';
    btnPlus.title = '字幕延后 0.5s (Alt+.)';
    btnPlus.addEventListener('click', (e) => {
      e.stopPropagation();
      adjustOffset(state.settings.offsetStep);
    });

    const sep2 = document.createElement('div');
    sep2.className = 'ws-mini-sep';

    const btnBi = document.createElement('button');
    btnBi.className = 'ws-mini-btn';
    btnBi.dataset.role = 'bilingual';
    btnBi.textContent = '双语';
    btnBi.title = '切换双语 / 仅中文 / 仅外语 (Alt+B)';
    btnBi.addEventListener('click', (e) => {
      e.stopPropagation();
      cycleBilingualMode();
    });

    const btnLock = document.createElement('button');
    btnLock.className = 'ws-mini-btn';
    btnLock.dataset.role = 'lock';
    btnLock.textContent = '🔓';
    btnLock.title = '锁定/解锁字幕拖拽 (Alt+L)';
    btnLock.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleDragLock();
    });

    const btnVis = document.createElement('button');
    btnVis.className = 'ws-mini-btn';
    btnVis.dataset.role = 'visible';
    btnVis.textContent = '👁';
    btnVis.title = '显示/隐藏字幕 (Alt+H)';
    btnVis.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleVisibility();
    });

    const btnClose = document.createElement('button');
    btnClose.className = 'ws-mini-btn';
    btnClose.textContent = '×';
    btnClose.title = '收起悬浮控制条 (Alt+M 重新打开)';
    btnClose.addEventListener('click', (e) => {
      e.stopPropagation();
      saveSettings({ showMiniBar: false });
      showToast('已收起悬浮条 (按 Alt+M 恢复)');
    });

    bar.append(btnLoad, sep1, btnMinus, offsetSpan, btnPlus, sep2, btnBi, btnLock, btnVis, btnClose);
    // Stop clicks on the bar from toggling play/pause on the underlying player
    bar.addEventListener('mousedown', (e) => e.stopPropagation());
    bar.addEventListener('click', (e) => e.stopPropagation());
    return bar;
  }

  function applyMiniBarState() {
    if (!miniBarEl) return;
    miniBarEl.classList.toggle('ws-open', Boolean(state.settings.showMiniBar));
    const offsetEl = miniBarEl.querySelector('[data-role="offset"]');
    if (offsetEl) offsetEl.textContent = formatOffset(state.offsetSeconds);

    const biEl = miniBarEl.querySelector('[data-role="bilingual"]');
    if (biEl) biEl.textContent = bilingualLabel(state.settings.bilingualMode);

    const lockEl = miniBarEl.querySelector('[data-role="lock"]');
    if (lockEl) {
      lockEl.textContent = state.settings.dragLocked ? '🔒' : '🔓';
      lockEl.classList.toggle('ws-active', state.settings.dragLocked);
    }

    const visEl = miniBarEl.querySelector('[data-role="visible"]');
    if (visEl) {
      visEl.classList.toggle('ws-active', !state.settings.visible);
    }
  }

  function getFullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function mountOverlayHost() {
    if (!hostEl) return;
    const fsEl = getFullscreenElement();
    let targetParent = document.body || document.documentElement;
    if (fsEl && fsEl.tagName !== 'VIDEO') {
      targetParent = fsEl;
    }
    if (targetParent && hostEl.parentNode !== targetParent) {
      targetParent.appendChild(hostEl);
    }
  }

  function showToast(message) {
    ensureOverlay();
    updateStagePosition();
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.add('ws-show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      if (toastEl) toastEl.classList.remove('ws-show');
    }, 1800);
  }

  // -------------------- Subtitle Dragging --------------------

  function setupSubtitleDragging() {
    standardBoxEl.addEventListener('pointerdown', (e) => {
      if (state.settings.dragLocked || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const stageRect = stageEl.getBoundingClientRect();
      if (stageRect.width <= 0 || stageRect.height <= 0) return;

      standardBoxEl.setPointerCapture(e.pointerId);
      standardBoxEl.classList.add('ws-dragging');
      state.dragState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        initPosX: state.settings.posX,
        initPosY: state.settings.posY,
        stageWidth: stageRect.width,
        stageHeight: stageRect.height
      };
    });

    standardBoxEl.addEventListener('pointermove', (e) => {
      if (!state.dragState || e.pointerId !== state.dragState.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      const dxPct = ((e.clientX - state.dragState.startX) / state.dragState.stageWidth) * 100;
      const dyPct = ((e.clientY - state.dragState.startY) / state.dragState.stageHeight) * 100;
      const nextX = Math.max(8, Math.min(92, state.dragState.initPosX + dxPct));
      const nextY = Math.max(10, Math.min(98, state.dragState.initPosY + dyPct));
      state.settings.posX = +nextX.toFixed(1);
      state.settings.posY = +nextY.toFixed(1);
      standardBoxEl.style.left = `${state.settings.posX}%`;
      standardBoxEl.style.top = `${state.settings.posY}%`;
    });

    const endDrag = (e) => {
      if (!state.dragState || e.pointerId !== state.dragState.pointerId) return;
      e.stopPropagation();
      standardBoxEl.classList.remove('ws-dragging');
      try {
        standardBoxEl.releasePointerCapture(e.pointerId);
      } catch (_) {}
      state.dragState = null;
      saveSettings({ posX: state.settings.posX, posY: state.settings.posY });
    };

    standardBoxEl.addEventListener('pointerup', endDrag);
    standardBoxEl.addEventListener('pointercancel', endDrag);
    standardBoxEl.addEventListener('click', (e) => {
      if (!state.settings.dragLocked) e.stopPropagation();
    });
  }

  // -------------------- Geometry & Video Content Box --------------------

  function computeVideoContentBox(video, stageRect) {
    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;
    if (!vw || !vh || !stageRect.width || !stageRect.height) {
      return { left: 0, top: 0, width: stageRect.width, height: stageRect.height };
    }
    const videoAspect = vw / vh;
    const boxAspect = stageRect.width / stageRect.height;
    let width = stageRect.width;
    let height = stageRect.height;
    let left = 0;
    let top = 0;

    if (boxAspect > videoAspect) {
      // Pillarbox (left/right black bars)
      width = stageRect.height * videoAspect;
      left = (stageRect.width - width) / 2;
    } else if (boxAspect < videoAspect) {
      // Letterbox (top/bottom black bars)
      height = stageRect.width / videoAspect;
      top = (stageRect.height - height) / 2;
    }
    return { left, top, width, height };
  }

  function updateStagePosition() {
    if (!stageEl || !state.activeVideo) return;
    mountOverlayHost();

    const rect = state.activeVideo.getBoundingClientRect();
    const visibleInViewport =
      rect.width >= 60 &&
      rect.height >= 40 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight &&
      rect.left < window.innerWidth;

    if (!visibleInViewport) {
      stageEl.style.display = 'none';
      return;
    }

    stageEl.style.display = 'block';
    stageEl.style.left = `${rect.left}px`;
    stageEl.style.top = `${rect.top}px`;
    stageEl.style.width = `${rect.width}px`;
    stageEl.style.height = `${rect.height}px`;

    const contentBox = computeVideoContentBox(state.activeVideo, rect);
    assLayerEl.style.left = `${contentBox.left}px`;
    assLayerEl.style.top = `${contentBox.top}px`;
    assLayerEl.style.width = `${contentBox.width}px`;
    assLayerEl.style.height = `${contentBox.height}px`;
  }

  // -------------------- Subtitle Rendering --------------------

  function computeFadeOpacity(cue, effectiveTime) {
    if (!cue.fade) return 1;
    const elapsedMs = (effectiveTime - cue.start) * 1000;
    const remainMs = (cue.end - effectiveTime) * 1000;
    let alpha = 1;
    if (cue.fade.inMs > 0 && elapsedMs < cue.fade.inMs) {
      alpha = Math.min(alpha, Math.max(0, elapsedMs / cue.fade.inMs));
    }
    if (cue.fade.outMs > 0 && remainMs < cue.fade.outMs) {
      alpha = Math.min(alpha, Math.max(0, remainMs / cue.fade.outMs));
    }
    return +alpha.toFixed(3);
  }

  function renderStandardCues(activeCues) {
    assLayerEl.style.display = 'none';
    standardLayerEl.style.display = 'block';

    const s = state.settings;
    const filteredEntries = [];
    for (const cue of activeCues) {
      const lines = Parser.filterCueLines(cue, s.bilingualMode);
      if (lines.length > 0) {
        filteredEntries.push({ cue, lines });
      }
    }

    if (filteredEntries.length === 0) {
      standardBoxEl.style.display = 'none';
      standardBoxEl.textContent = '';
      return;
    }

    const stageRect = stageEl.getBoundingClientRect();
    const scaleFactor = Math.max(0.68, Math.min(2.1, (stageRect.width || 960) / 960));
    const computedFontSize = +(s.fontSize * scaleFactor).toFixed(1);
    const bgRgb = hexToRgb(s.bgColor);

    standardBoxEl.style.display = 'block';
    standardBoxEl.style.left = `${s.posX}%`;
    standardBoxEl.style.top = `${s.posY}%`;
    standardBoxEl.style.maxWidth = `${s.maxWidthPercent}%`;
    standardBoxEl.style.fontFamily = s.fontFamily;
    standardBoxEl.style.fontSize = `${computedFontSize}px`;
    standardBoxEl.style.lineHeight = String(s.lineHeight);
    standardBoxEl.style.color = s.textColor;
    standardBoxEl.style.background =
      s.bgOpacity > 0.01 ? `rgba(${bgRgb.r}, ${bgRgb.g}, ${bgRgb.b}, ${s.bgOpacity})` : 'transparent';
    standardBoxEl.style.textShadow = buildTextOutlineShadow(s.strokeWidth);
    standardBoxEl.classList.toggle('ws-draggable', !s.dragLocked);

    const frag = document.createDocumentFragment();
    const isBilingualDisplay = s.bilingualMode === 'bilingual';

    for (const entry of filteredEntries) {
      const cueHasBoth =
        isBilingualDisplay &&
        entry.lines.some((l) => l.lang === 'zh') &&
        entry.lines.some((l) => l.lang === 'foreign');

      for (const line of entry.lines) {
        const lineDiv = document.createElement('div');
        lineDiv.className = 'ws-sub-line';
        if (cueHasBoth && line.lang === 'foreign') {
          lineDiv.style.fontSize = `${Math.round(s.secondaryScale * 100)}%`;
          lineDiv.style.color = s.secondaryColor;
          lineDiv.style.opacity = '0.94';
        }

        for (const seg of line.segments) {
          const span = document.createElement('span');
          span.textContent = seg.text;
          if (seg.bold) span.style.fontWeight = '700';
          if (seg.italic) span.style.fontStyle = 'italic';
          if (seg.underline && seg.strikeout) {
            span.style.textDecoration = 'underline line-through';
          } else if (seg.underline) {
            span.style.textDecoration = 'underline';
          } else if (seg.strikeout) {
            span.style.textDecoration = 'line-through';
          }
          if (seg.color && !state.subtitle.format.startsWith('ass')) {
            span.style.color = seg.color;
          }
          lineDiv.appendChild(span);
        }

        frag.appendChild(lineDiv);
      }
    }

    standardBoxEl.textContent = '';
    standardBoxEl.appendChild(frag);
  }

  function getAssAnchorTransform(alignment) {
    // Numpad 1-9
    const col = (alignment - 1) % 3; // 0=left, 1=center, 2=right
    const row = Math.floor((alignment - 1) / 3); // 0=bottom, 1=middle, 2=top
    const tx = col === 0 ? '0%' : col === 1 ? '-50%' : '-100%';
    const ty = row === 2 ? '0%' : row === 1 ? '-50%' : '-100%';
    const textAlign = col === 0 ? 'left' : col === 1 ? 'center' : 'right';
    return { transform: `translate(${tx}, ${ty})`, textAlign };
  }

  function getAssZoneStyle(alignment, marginL, marginR, marginV) {
    const col = (alignment - 1) % 3;
    const row = Math.floor((alignment - 1) / 3);
    const styles = {
      left: `${marginL}px`,
      right: `${marginR}px`,
      textAlign: col === 0 ? 'left' : col === 1 ? 'center' : 'right',
      alignItems: col === 0 ? 'flex-start' : col === 1 ? 'center' : 'flex-end'
    };

    if (row === 0) {
      styles.bottom = `${marginV}px`;
    } else if (row === 1) {
      styles.top = '50%';
      styles.transform = 'translateY(-50%)';
    } else {
      styles.top = `${marginV}px`;
    }

    return styles;
  }

  function renderAssNativeCues(activeCues, effectiveTime) {
    standardLayerEl.style.display = 'none';
    assLayerEl.style.display = 'block';

    const s = state.settings;
    const sub = state.subtitle;
    const playResX = (sub.scriptInfo && sub.scriptInfo.playResX) || 1920;
    const playResY = (sub.scriptInfo && sub.scriptInfo.playResY) || 1080;

    const boxWidth = assLayerEl.clientWidth || stageEl.clientWidth || 960;
    const boxHeight = assLayerEl.clientHeight || stageEl.clientHeight || 540;
    const scaleX = boxWidth / playResX;
    const scaleY = boxHeight / playResY;
    const userFontScale = s.fontSize / DEFAULT_SETTINGS.fontSize;

    const frag = document.createDocumentFragment();
    const zones = new Map();

    for (const cue of activeCues) {
      const lines = Parser.filterCueLines(cue, s.bilingualMode);
      if (lines.length === 0) continue;

      const baseStyle = cue.style || {};
      const baseFontSize = (baseStyle.fontSize || 48) * scaleY * userFontScale;
      const outlinePx = Math.max(0.8, (baseStyle.outline ?? 2) * scaleY);
      const outlineColor = baseStyle.outlineColor || 'rgba(0,0,0,0.92)';
      const alpha = computeFadeOpacity(cue, effectiveTime);

      const cueEl = document.createElement('div');
      cueEl.className = cue.pos ? 'ws-ass-pos-cue' : 'ws-ass-cue';
      cueEl.style.fontFamily = baseStyle.fontName
        ? `"${baseStyle.fontName}", ${s.fontFamily}`
        : s.fontFamily;
      cueEl.style.fontSize = `${Math.max(11, baseFontSize).toFixed(1)}px`;
      cueEl.style.color = baseStyle.primaryColor || '#ffffff';
      cueEl.style.textShadow = buildTextOutlineShadow(outlinePx, outlineColor);
      cueEl.style.opacity = String(alpha);
      if (baseStyle.borderStyle === 3) {
        cueEl.style.background = baseStyle.backColor || 'rgba(0,0,0,0.6)';
        cueEl.style.padding = '0.18em 0.45em';
        cueEl.style.borderRadius = '6px';
      }

      for (const line of lines) {
        const lineDiv = document.createElement('div');
        for (const seg of line.segments) {
          const span = document.createElement('span');
          span.textContent = seg.text;
          if (seg.color) span.style.color = seg.color;
          if (seg.fontSize) {
            span.style.fontSize = `${Math.max(11, seg.fontSize * scaleY * userFontScale).toFixed(1)}px`;
          }
          if (seg.fontName) span.style.fontFamily = `"${seg.fontName}", ${s.fontFamily}`;
          if (seg.bold) span.style.fontWeight = '700';
          if (seg.italic) span.style.fontStyle = 'italic';
          if (seg.underline && seg.strikeout) {
            span.style.textDecoration = 'underline line-through';
          } else if (seg.underline) {
            span.style.textDecoration = 'underline';
          } else if (seg.strikeout) {
            span.style.textDecoration = 'line-through';
          }
          if (seg.outlineColor) {
            span.style.textShadow = buildTextOutlineShadow(outlinePx, seg.outlineColor);
          }
          lineDiv.appendChild(span);
        }
        cueEl.appendChild(lineDiv);
      }

      if (cue.pos) {
        const anchor = getAssAnchorTransform(cue.alignment || 2);
        cueEl.style.left = `${(cue.pos.x * scaleX).toFixed(1)}px`;
        cueEl.style.top = `${(cue.pos.y * scaleY).toFixed(1)}px`;
        cueEl.style.transform = anchor.transform;
        cueEl.style.textAlign = anchor.textAlign;
        cueEl.style.zIndex = String(10 + (cue.layer || 0));
        frag.appendChild(cueEl);
      } else {
        const align = cue.alignment || 2;
        if (!zones.has(align)) {
          const zoneEl = document.createElement('div');
          zoneEl.className = 'ws-ass-zone';
          const zStyles = getAssZoneStyle(
            align,
            Math.round((cue.marginL || 24) * scaleX),
            Math.round((cue.marginR || 24) * scaleX),
            Math.round((cue.marginV || 28) * scaleY)
          );
          Object.assign(zoneEl.style, zStyles);
          zoneEl.style.zIndex = String(10 + (cue.layer || 0));
          zones.set(align, zoneEl);
          frag.appendChild(zoneEl);
        }
        zones.get(align).appendChild(cueEl);
      }
    }

    assLayerEl.textContent = '';
    assLayerEl.appendChild(frag);
  }

  function renderCurrentFrame(force = false) {
    if (!state.activeVideo || !state.subtitle || !stageEl) {
      if (standardBoxEl) standardBoxEl.style.display = 'none';
      if (assLayerEl) assLayerEl.textContent = '';
      return;
    }

    if (!state.settings.visible) {
      if (state.lastRenderSignature !== 'HIDDEN' || force) {
        state.lastRenderSignature = 'HIDDEN';
        standardBoxEl.style.display = 'none';
        assLayerEl.textContent = '';
      }
      return;
    }

    const effectiveTime = (state.activeVideo.currentTime || 0) + state.offsetSeconds;
    const activeCues = Parser.getActiveCues(state.subtitle.cues, effectiveTime);
    const useAss = state.subtitle.format === 'ass' && state.settings.useAssNativeStyle;
    const hasFade = useAss && activeCues.some((c) => c.fade);

    const sig = hasFade
      ? `FADE:${Math.round(effectiveTime * 30)}:${activeCues.map((c) => c.id).join(',')}`
      : `${useAss ? 'A' : 'S'}:${state.settings.bilingualMode}:${activeCues.map((c) => c.id).join(',')}`;

    if (!force && sig === state.lastRenderSignature) return;
    state.lastRenderSignature = sig;

    if (useAss) {
      renderAssNativeCues(activeCues, effectiveTime);
    } else {
      renderStandardCues(activeCues);
    }
  }

  function forceRender() {
    state.lastRenderSignature = '';
    renderCurrentFrame(true);
  }

  function startRafLoop() {
    if (state.rafId != null) return;
    const tick = () => {
      if (!state.activeVideo || !state.subtitle) {
        state.rafId = null;
        return;
      }
      updateStagePosition();
      renderCurrentFrame(false);
      if (!state.activeVideo.paused && !state.activeVideo.ended) {
        state.rafId = requestAnimationFrame(tick);
      } else {
        state.rafId = null;
      }
    };
    state.rafId = requestAnimationFrame(tick);
  }

  // -------------------- Actions --------------------

  function loadParsedSubtitleText(text, filename) {
    const parsed = Parser.parseSubtitle(text, filename);
    if (!parsed || !parsed.cues || parsed.cues.length === 0) {
      showToast('未识别到有效字幕条目，请检查文件格式');
      return { ok: false, error: 'EMPTY_SUBTITLE' };
    }

    state.subtitle = {
      ...parsed,
      filename: filename || '未命名字幕'
    };

    if (!state.activeVideo) {
      scanVideos(true);
    }
    ensureOverlay();
    updateStagePosition();
    forceRender();
    if (state.activeVideo && !state.activeVideo.paused) {
      startRafLoop();
    }

    showToast(`已加载: ${state.subtitle.filename} (${parsed.cues.length} 条)`);
    reportFrameState();
    return {
      ok: true,
      filename: state.subtitle.filename,
      format: parsed.format,
      cueCount: parsed.cues.length,
      hasBilingual: parsed.hasBilingual
    };
  }

  async function loadSubtitleFileObject(file) {
    try {
      const buffer = await file.arrayBuffer();
      const text = Parser.decodeSubtitleBuffer(buffer);
      return loadParsedSubtitleText(text, file.name);
    } catch (err) {
      showToast('读取字幕文件失败');
      return { ok: false, error: String(err) };
    }
  }

  function clearSubtitle() {
    state.subtitle = null;
    state.lastRenderSignature = '';
    if (standardBoxEl) {
      standardBoxEl.style.display = 'none';
      standardBoxEl.textContent = '';
    }
    if (assLayerEl) assLayerEl.textContent = '';
    showToast('已清除当前字幕');
    reportFrameState();
  }

  function setOffset(seconds) {
    state.offsetSeconds = Math.round(seconds * 100) / 100;
    saveOffsetDebounced();
    applyMiniBarState();
    forceRender();
    showToast(`时间偏移: ${formatOffset(state.offsetSeconds)}`);
    reportFrameState();
  }

  function adjustOffset(delta) {
    setOffset(state.offsetSeconds + delta);
  }

  function toggleVisibility() {
    const next = !state.settings.visible;
    saveSettings({ visible: next });
    showToast(next ? '字幕已显示' : '字幕已隐藏');
  }

  function cycleBilingualMode() {
    const order = ['bilingual', 'zh', 'foreign'];
    const idx = order.indexOf(state.settings.bilingualMode);
    const next = order[(idx + 1) % order.length];
    saveSettings({ bilingualMode: next });
    showToast(`双语模式: ${bilingualLabel(next)}`);
  }

  function toggleDragLock() {
    const next = !state.settings.dragLocked;
    saveSettings({ dragLocked: next });
    showToast(next ? '已锁定字幕位置 (鼠标穿透)' : '已解锁字幕拖拽');
  }

  function toggleMiniBar() {
    const next = !state.settings.showMiniBar;
    ensureOverlay();
    updateStagePosition();
    saveSettings({ showMiniBar: next });
    showToast(next ? '已开启网页悬浮控制条' : '已收起网页悬浮控制条');
  }

  // -------------------- Drag-and-Drop Subtitle onto Page --------------------

  function hasSubtitleFileDrag(e) {
    if (!e.dataTransfer || !e.dataTransfer.types) return false;
    return Array.from(e.dataTransfer.types).includes('Files');
  }

  let dragEnterDepth = 0;

  window.addEventListener(
    'dragenter',
    (e) => {
      if (!state.activeVideo || !hasSubtitleFileDrag(e)) return;
      dragEnterDepth++;
      ensureOverlay();
      updateStagePosition();
      if (dropMaskEl) dropMaskEl.classList.add('ws-show');
    },
    true
  );

  window.addEventListener(
    'dragover',
    (e) => {
      if (!state.activeVideo || !hasSubtitleFileDrag(e)) return;
      const rect = state.activeVideo.getBoundingClientRect();
      const insideVideo =
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      if (insideVideo) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    },
    true
  );

  window.addEventListener(
    'dragleave',
    (e) => {
      if (!hasSubtitleFileDrag(e)) return;
      dragEnterDepth = Math.max(0, dragEnterDepth - 1);
      if (dragEnterDepth === 0 && dropMaskEl) {
        dropMaskEl.classList.remove('ws-show');
      }
    },
    true
  );

  window.addEventListener(
    'drop',
    async (e) => {
      dragEnterDepth = 0;
      if (dropMaskEl) dropMaskEl.classList.remove('ws-show');
      if (!state.activeVideo || !e.dataTransfer || !e.dataTransfer.files || e.dataTransfer.files.length === 0) {
        return;
      }
      const file = Array.from(e.dataTransfer.files).find((f) =>
        /\.(srt|vtt|ass|ssa)$/i.test(f.name)
      );
      if (!file) return;
      e.preventDefault();
      e.stopPropagation();
      await loadSubtitleFileObject(file);
    },
    true
  );

  // -------------------- Keyboard Shortcuts --------------------

  function isEditableTarget(target) {
    if (!target) return false;
    const tag = (target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    if (target.isContentEditable) return true;
    return false;
  }

  window.addEventListener(
    'keydown',
    (e) => {
      if (!state.settings.shortcutsEnabled) return;
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if (isEditableTarget(e.target)) return;
      if (!state.activeVideo && !state.subtitle) return;

      const code = e.code;
      const key = (e.key || '').toLowerCase();

      if (code === 'KeyH' || key === 'h') {
        e.preventDefault();
        toggleVisibility();
      } else if (code === 'Comma' || code === 'BracketLeft') {
        e.preventDefault();
        const step = e.shiftKey ? 0.1 : state.settings.offsetStep;
        adjustOffset(-step);
      } else if (code === 'Period' || code === 'BracketRight') {
        e.preventDefault();
        const step = e.shiftKey ? 0.1 : state.settings.offsetStep;
        adjustOffset(step);
      } else if (code === 'Digit0' || code === 'Numpad0') {
        e.preventDefault();
        setOffset(0);
      } else if (code === 'KeyB' || key === 'b') {
        e.preventDefault();
        cycleBilingualMode();
      } else if (code === 'KeyM' || key === 'm') {
        e.preventDefault();
        toggleMiniBar();
      } else if (code === 'KeyL' || key === 'l') {
        e.preventDefault();
        toggleDragLock();
      }
    },
    true
  );

  // -------------------- Messaging & Reporting --------------------

  function getFrameStatusPayload() {
    const v = state.activeVideo;
    const rect = v ? v.getBoundingClientRect() : { width: 0, height: 0 };
    return {
      url: location.href,
      title: document.title || location.hostname,
      videoCount: state.videos.length,
      activeVideoIndex: state.activeVideoIndex,
      playing: Boolean(v && !v.paused && !v.ended),
      currentTime: v ? v.currentTime || 0 : 0,
      duration: v && Number.isFinite(v.duration) ? v.duration : 0,
      videoArea: Math.round(rect.width * rect.height),
      hasSubtitle: Boolean(state.subtitle),
      subtitleName: state.subtitle ? state.subtitle.filename : '',
      subtitleFormat: state.subtitle ? state.subtitle.format : '',
      cueCount: state.subtitle ? state.subtitle.cues.length : 0,
      hasBilingual: state.subtitle ? state.subtitle.hasBilingual : false,
      offsetSeconds: state.offsetSeconds,
      settings: state.settings
    };
  }

  function reportFrameState() {
    try {
      chrome.runtime
        .sendMessage({
          type: 'FRAME_REPORT',
          payload: getFrameStatusPayload()
        })
        .catch(() => {});
    } catch (_) {}
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;

    switch (msg.type) {
      case 'REQUEST_FRAME_REPORT':
        scanVideos(false);
        reportFrameState();
        return false;

      case 'GET_STATUS':
        scanVideos(false);
        sendResponse(getFrameStatusPayload());
        return false;

      case 'LOAD_SUBTITLE_TEXT': {
        const res = loadParsedSubtitleText(msg.text, msg.filename);
        sendResponse({ ...res, status: getFrameStatusPayload() });
        return false;
      }

      case 'CLEAR_SUBTITLE':
        clearSubtitle();
        sendResponse({ ok: true, status: getFrameStatusPayload() });
        return false;

      case 'SET_OFFSET':
        setOffset(Number(msg.offsetSeconds) || 0);
        sendResponse({ ok: true, status: getFrameStatusPayload() });
        return false;

      case 'ADJUST_OFFSET':
        adjustOffset(Number(msg.delta) || 0);
        sendResponse({ ok: true, status: getFrameStatusPayload() });
        return false;

      case 'UPDATE_SETTINGS':
        saveSettings(msg.settings || {});
        sendResponse({ ok: true, status: getFrameStatusPayload() });
        return false;

      case 'RESET_POSITION':
        saveSettings({ posX: DEFAULT_SETTINGS.posX, posY: DEFAULT_SETTINGS.posY });
        showToast('字幕位置已重置');
        sendResponse({ ok: true, status: getFrameStatusPayload() });
        return false;

      case 'RESCAN_VIDEOS':
        scanVideos(true);
        sendResponse({ ok: true, status: getFrameStatusPayload() });
        return false;

      case 'SWITCH_VIDEO':
        switchNextVideo();
        sendResponse({ ok: true, status: getFrameStatusPayload() });
        return false;

      case 'TOGGLE_MINIBAR':
        toggleMiniBar();
        sendResponse({ ok: true, status: getFrameStatusPayload() });
        return false;

      default:
        return false;
    }
  });

  // -------------------- Lifecycle & Observers --------------------

  function onLayoutChange() {
    updateStagePosition();
    if (state.subtitle) {
      forceRender();
    }
  }

  window.addEventListener('resize', onLayoutChange, { passive: true });
  window.addEventListener('scroll', updateStagePosition, { passive: true, capture: true });
  document.addEventListener('fullscreenchange', () => {
    mountOverlayHost();
    setTimeout(onLayoutChange, 60);
    setTimeout(onLayoutChange, 250);
  });
  document.addEventListener('webkitfullscreenchange', () => {
    mountOverlayHost();
    setTimeout(onLayoutChange, 60);
  });

  let mutationTimer = null;
  const observer = new MutationObserver(() => {
    clearTimeout(mutationTimer);
    mutationTimer = setTimeout(() => scanVideos(false), 350);
  });

  async function init() {
    await loadStoredSettings();
    scanVideos(true);
    if (document.documentElement) {
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
  }

  init();
})();
