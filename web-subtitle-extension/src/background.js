/**
 * WebSub Background Service Worker (MV3)
 * Tracks video frames across tabs (including nested iframes), routes commands from
 * popup / file-picker window to the exact frame hosting the active <video>.
 */
'use strict';

// Map<tabId, Map<frameId, FrameReport>>
const tabFrames = new Map();

function upsertFrameReport(tabId, frameId, report) {
  if (tabId == null || frameId == null) return;
  if (!tabFrames.has(tabId)) {
    tabFrames.set(tabId, new Map());
  }
  tabFrames.get(tabId).set(frameId, {
    ...report,
    tabId,
    frameId,
    updatedAt: Date.now()
  });
}

function getSortedFrames(tabId) {
  const frameMap = tabFrames.get(tabId);
  if (!frameMap) return [];
  const list = Array.from(frameMap.values());
  list.sort((a, b) => {
    const score = (f) => {
      let s = 0;
      if (f.hasSubtitle) s += 100000;
      if (f.playing) s += 50000;
      if (f.videoCount > 0) s += 10000;
      s += Math.min(5000, Math.floor((f.videoArea || 0) / 200));
      if (f.frameId === 0) s += 50;
      return s;
    };
    return score(b) - score(a);
  });
  return list;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  tabFrames.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    tabFrames.delete(tabId);
  }
});

async function refreshTabFrames(tabId) {
  try {
    // Broadcast to all frames in the tab; each content script replies via FRAME_REPORT
    await chrome.tabs.sendMessage(tabId, { type: 'REQUEST_FRAME_REPORT' }).catch(() => {});
  } catch (_) {
    // Restricted page (chrome://, edge://, etc.)
  }
  await new Promise((resolve) => setTimeout(resolve, 140));
  return getSortedFrames(tabId);
}

async function sendToFrame(tabId, frameId, payload) {
  if (typeof frameId === 'number') {
    return chrome.tabs.sendMessage(tabId, payload, { frameId });
  }
  return chrome.tabs.sendMessage(tabId, payload);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  // Content script reporting its video / subtitle status
  if (msg.type === 'FRAME_REPORT') {
    if (sender.tab && sender.tab.id != null) {
      upsertFrameReport(sender.tab.id, sender.frameId ?? 0, msg.payload || {});
    }
    return false;
  }

  // Popup asking for all video frames in the active tab
  if (msg.type === 'QUERY_TAB_STATE') {
    (async () => {
      const tabId = msg.tabId;
      if (tabId == null) {
        sendResponse({ ok: false, error: 'NO_TAB' });
        return;
      }
      const frames = await refreshTabFrames(tabId);
      const videoFrames = frames.filter((f) => f.videoCount > 0 || f.hasSubtitle);
      const best = videoFrames[0] || frames[0] || null;
      sendResponse({
        ok: true,
        frames: videoFrames.length > 0 ? videoFrames : frames,
        selectedFrameId: best ? best.frameId : 0
      });
    })();
    return true;
  }

  // Forward a command from popup or loader window to a specific frame (or best video frame)
  if (msg.type === 'FORWARD_TO_FRAME') {
    (async () => {
      const { tabId, frameId, payload, broadcastAllFrames } = msg;
      if (tabId == null) {
        sendResponse({ ok: false, error: 'NO_TAB' });
        return;
      }
      try {
        if (broadcastAllFrames) {
          const frames = getSortedFrames(tabId);
          if (frames.length > 0) {
            await Promise.all(
              frames.map((f) => sendToFrame(tabId, f.frameId, payload).catch(() => null))
            );
          } else {
            await chrome.tabs.sendMessage(tabId, payload).catch(() => null);
          }
          sendResponse({ ok: true });
          return;
        }

        let targetFrameId = frameId;
        if (typeof targetFrameId !== 'number') {
          const frames = getSortedFrames(tabId);
          const best = frames.find((f) => f.videoCount > 0 || f.hasSubtitle) || frames[0];
          targetFrameId = best ? best.frameId : 0;
        }

        const res = await sendToFrame(tabId, targetFrameId, payload);
        sendResponse({ ok: true, response: res, frameId: targetFrameId });
      } catch (err) {
        sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
      }
    })();
    return true;
  }

  // Open standalone small file-picker popup window so Windows File Explorer doesn't close popup.html
  if (msg.type === 'OPEN_LOADER_WINDOW') {
    (async () => {
      const { tabId, frameId } = msg;
      const url = chrome.runtime.getURL(
        `loader.html?tabId=${encodeURIComponent(tabId)}&frameId=${encodeURIComponent(frameId ?? 0)}`
      );
      try {
        const win = await chrome.windows.create({
          url,
          type: 'popup',
          width: 460,
          height: 310,
          focused: true
        });
        sendResponse({ ok: true, windowId: win ? win.id : null });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  return false;
});
