/**
 * Standalone File Picker Window
 * Avoids the Chrome/Edge popup auto-close issue when opening native OS file dialogs.
 */
(function () {
  'use strict';

  const Parser = window.WebSubParser;
  const params = new URLSearchParams(location.search);
  const tabId = parseInt(params.get('tabId'), 10);
  const frameId = parseInt(params.get('frameId'), 10);

  const dropPanel = document.getElementById('dropPanel');
  const btnChoose = document.getElementById('btnChoose');
  const fileInput = document.getElementById('fileInput');
  const statusEl = document.getElementById('status');

  function setStatus(text, kind = '') {
    statusEl.textContent = text;
    statusEl.className = `status ${kind}`.trim();
  }

  async function processFile(file) {
    if (!file) return;
    setStatus(`正在读取 ${file.name} ...`);
    try {
      const buffer = await file.arrayBuffer();
      const text = Parser.decodeSubtitleBuffer(buffer);
      const preview = Parser.parseSubtitle(text, file.name);
      if (!preview || !preview.cues || preview.cues.length === 0) {
        setStatus('未解析到有效字幕内容，请确认文件格式为 SRT / VTT / ASS / SSA。', 'err');
        return;
      }

      const res = await chrome.runtime.sendMessage({
        type: 'FORWARD_TO_FRAME',
        tabId,
        frameId: Number.isNaN(frameId) ? undefined : frameId,
        payload: {
          type: 'LOAD_SUBTITLE_TEXT',
          filename: file.name,
          text
        }
      });

      if (res && res.ok && res.response && res.response.ok) {
        setStatus(`已加载 ${file.name}（${preview.cues.length} 条），窗口即将关闭...`, 'ok');
        setTimeout(() => window.close(), 550);
      } else {
        setStatus('未能连接到视频页面，请先刷新视频网页后再重试。', 'err');
      }
    } catch (err) {
      setStatus(`加载失败：${err && err.message ? err.message : err}`, 'err');
    }
  }

  btnChoose.addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (file) processFile(file);
  });

  dropPanel.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropPanel.classList.add('drag-over');
  });

  dropPanel.addEventListener('dragleave', () => {
    dropPanel.classList.remove('drag-over');
  });

  dropPanel.addEventListener('drop', (e) => {
    e.preventDefault();
    dropPanel.classList.remove('drag-over');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) processFile(file);
  });
})();
