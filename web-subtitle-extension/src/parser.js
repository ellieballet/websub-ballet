/**
 * WebSub Subtitle Parser & Language Classifier
 * Supports SRT, WebVTT, ASS, and SSA with encoding fallback, ASS style/tag parsing,
 * and smart Chinese / Foreign bilingual filtering.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.WebSubParser = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const CJK_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
  const FOREIGN_ALPHA_REGEX = /[A-Za-z\u0400-\u04ff\u00c0-\u024f\u0370-\u03ff\u3040-\u30ff\uac00-\ud7af]/g;

  /**
   * Decode an ArrayBuffer with smart UTF-8 / UTF-16 / GB18030 / Windows-1251 fallback.
   */
  function decodeSubtitleBuffer(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.length === 0) return '';

    // Check BOMs first
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      return new TextDecoder('utf-8').decode(bytes.subarray(3));
    }
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    }
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    }

    // Try strict UTF-8
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (_) {
      // Fallback encodings commonly seen in Chinese & Russian subtitles
    }

    // Score GB18030 vs Windows-1251
    const candidates = ['gb18030', 'windows-1251', 'utf-8'];
    let bestText = '';
    let bestScore = -Infinity;

    for (const enc of candidates) {
      try {
        const decoded = new TextDecoder(enc, { fatal: false }).decode(bytes);
        const replacementCount = (decoded.match(/\uFFFD/g) || []).length;
        const cjkCount = (decoded.match(CJK_REGEX) || []).length;
        const cyrillicCount = (decoded.match(/[\u0400-\u04ff]/g) || []).length;
        const score = cjkCount * 2 + cyrillicCount * 2 - replacementCount * 20;
        if (score > bestScore) {
          bestScore = score;
          bestText = decoded;
        }
      } catch (_) {
        // Ignore unsupported encodings
      }
    }

    return bestText || new TextDecoder('utf-8').decode(bytes);
  }

  /**
   * Parse timestamp string to seconds.
   * Supports:
   * - SRT: 00:01:23,456 or 00:01:23.456
   * - VTT: 01:23.456 or 00:01:23.456
   * - ASS: 0:01:23.45 (centiseconds)
   */
  function parseTimestamp(str) {
    if (!str) return NaN;
    const s = str.trim().replace(',', '.');
    const parts = s.split(':');
    if (parts.length === 3) {
      const h = parseInt(parts[0], 10);
      const m = parseInt(parts[1], 10);
      const sec = parseFloat(parts[2]);
      if (Number.isNaN(h) || Number.isNaN(m) || Number.isNaN(sec)) return NaN;
      return h * 3600 + m * 60 + sec;
    }
    if (parts.length === 2) {
      const m = parseInt(parts[0], 10);
      const sec = parseFloat(parts[1]);
      if (Number.isNaN(m) || Number.isNaN(sec)) return NaN;
      return m * 60 + sec;
    }
    return NaN;
  }

  /**
   * Convert ASS &HAABBGGRR or &HBBGGRR color into CSS rgba().
   */
  function assColorToCss(assColor, overrideAlphaHex) {
    if (!assColor) return null;
    let hex = String(assColor).trim().replace(/^&?H/i, '').replace(/&$/, '');
    hex = hex.replace(/[^0-9a-f]/gi, '');
    if (!hex) return null;

    let alphaByte = 0; // ASS alpha: 00 = opaque, FF = transparent
    let b, g, r;

    if (hex.length <= 6) {
      hex = hex.padStart(6, '0');
      b = parseInt(hex.slice(0, 2), 16);
      g = parseInt(hex.slice(2, 4), 16);
      r = parseInt(hex.slice(4, 6), 16);
    } else {
      hex = hex.padStart(8, '0').slice(-8);
      alphaByte = parseInt(hex.slice(0, 2), 16);
      b = parseInt(hex.slice(2, 4), 16);
      g = parseInt(hex.slice(4, 6), 16);
      r = parseInt(hex.slice(6, 8), 16);
    }

    if (overrideAlphaHex !== undefined && overrideAlphaHex !== null) {
      const aHex = String(overrideAlphaHex).replace(/^&?H/i, '').replace(/&$/, '');
      const parsed = parseInt(aHex, 16);
      if (!Number.isNaN(parsed)) alphaByte = Math.max(0, Math.min(255, parsed));
    }

    const alpha = +(1 - alphaByte / 255).toFixed(3);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  /**
   * Classify a line of text as 'zh', 'foreign', or 'neutral'.
   */
  function classifyLineLanguage(text) {
    const clean = String(text || '').trim();
    if (!clean) return 'neutral';
    const cjk = (clean.match(CJK_REGEX) || []).length;
    const foreign = (clean.match(FOREIGN_ALPHA_REGEX) || []).length;
    if (cjk > 0) {
      // Even if a Chinese line contains names like "Nikiya" or "Tatyana Nikolayevna",
      // CJK characters clearly identify it as a Chinese translation line.
      return 'zh';
    }
    if (foreign > 0) {
      return 'foreign';
    }
    return 'neutral';
  }

  /**
   * Parse simple HTML-like inline formatting in SRT / VTT into structured spans.
   */
  function parseInlineHtmlLine(rawLine) {
    // Replace <br> variants beforehand
    const normalized = rawLine.replace(/<br\s*\/?>/gi, '\n');
    const segments = [];
    const stack = [{ bold: false, italic: false, underline: false, color: null }];
    const tokenRegex = /(<\/?(?:b|i|u|font|c)(?:\s+[^>]*)?>)/gi;
    const parts = normalized.split(tokenRegex);

    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith('<') && part.endsWith('>')) {
        const lower = part.toLowerCase();
        if (lower === '<b>') {
          stack.push({ ...stack[stack.length - 1], bold: true });
        } else if (lower === '<i>') {
          stack.push({ ...stack[stack.length - 1], italic: true });
        } else if (lower === '<u>') {
          stack.push({ ...stack[stack.length - 1], underline: true });
        } else if (lower.startsWith('<font')) {
          const colorMatch = part.match(/color\s*=\s*["']?([^"'\s>]+)["']?/i);
          stack.push({
            ...stack[stack.length - 1],
            color: colorMatch ? colorMatch[1] : stack[stack.length - 1].color
          });
        } else if (lower.startsWith('</')) {
          if (stack.length > 1) stack.pop();
        }
        // Ignore unknown VTT <c.*> or timestamp tags
      } else {
        const text = decodeHtmlEntities(part);
        if (text) {
          const cur = stack[stack.length - 1];
          segments.push({
            text,
            bold: cur.bold,
            italic: cur.italic,
            underline: cur.underline,
            color: cur.color
          });
        }
      }
    }

    if (segments.length === 0) {
      return [{ text: decodeHtmlEntities(normalized.replace(/<[^>]+>/g, '')) }];
    }
    return segments;
  }

  function decodeHtmlEntities(str) {
    return str
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ');
  }

  /**
   * Build line objects from plain / HTML text.
   */
  function buildHtmlLines(rawText) {
    const rawLines = rawText
      .replace(/<br\s*\/?>/gi, '\n')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    return rawLines.map((line) => {
      const segments = parseInlineHtmlLine(line);
      const plainText = segments.map((s) => s.text).join('');
      return {
        text: plainText,
        lang: classifyLineLanguage(plainText),
        segments
      };
    });
  }

  /**
   * Parse SRT content.
   */
  function parseSRT(content) {
    const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const blocks = normalized.split(/\n{2,}/);
    const cues = [];

    for (const block of blocks) {
      const lines = block.split('\n').map((l) => l.trimEnd());
      while (lines.length && !lines[0].trim()) lines.shift();
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      if (lines.length < 2) continue;

      let timeLineIdx = 0;
      if (!lines[0].includes('-->')) {
        if (lines.length >= 2 && lines[1].includes('-->')) {
          timeLineIdx = 1;
        } else {
          continue;
        }
      }

      const timeMatch = lines[timeLineIdx].match(
        /(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}|\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}|\d{1,2}:\d{2}[.,]\d{1,3})/
      );
      if (!timeMatch) continue;

      const start = parseTimestamp(timeMatch[1]);
      const end = parseTimestamp(timeMatch[2]);
      if (Number.isNaN(start) || Number.isNaN(end) || end <= start) continue;

      const textBody = lines.slice(timeLineIdx + 1).join('\n').trim();
      if (!textBody) continue;

      const parsedLines = buildHtmlLines(textBody);
      if (!parsedLines.length) continue;

      cues.push({
        id: cues.length + 1,
        start,
        end,
        layer: 0,
        styleName: 'Default',
        alignment: 2,
        pos: null,
        fade: null,
        lines: parsedLines,
        text: parsedLines.map((l) => l.text).join('\n')
      });
    }

    cues.sort((a, b) => a.start - b.start || a.end - b.end);

    return {
      format: 'srt',
      scriptInfo: { playResX: 1920, playResY: 1080 },
      styles: {},
      cues,
      hasBilingual: detectDatasetBilingual(cues)
    };
  }

  /**
   * Parse WebVTT content.
   */
  function parseVTT(content) {
    const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const blocks = normalized.split(/\n{2,}/);
    const cues = [];

    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i].trim();
      if (!block) continue;
      if (i === 0 && /^WEBVTT\b/i.test(block)) continue;
      if (/^(NOTE|STYLE|REGION)\b/i.test(block)) continue;

      const lines = block.split('\n');
      let timeLineIdx = lines.findIndex((l) => l.includes('-->'));
      if (timeLineIdx === -1) continue;

      const timeMatch = lines[timeLineIdx].match(
        /(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}|\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}|\d{1,2}:\d{2}[.,]\d{1,3})/
      );
      if (!timeMatch) continue;

      const start = parseTimestamp(timeMatch[1]);
      const end = parseTimestamp(timeMatch[2]);
      if (Number.isNaN(start) || Number.isNaN(end) || end <= start) continue;

      const textBody = lines.slice(timeLineIdx + 1).join('\n').trim();
      if (!textBody) continue;

      const parsedLines = buildHtmlLines(textBody);
      if (!parsedLines.length) continue;

      cues.push({
        id: cues.length + 1,
        start,
        end,
        layer: 0,
        styleName: 'Default',
        alignment: 2,
        pos: null,
        fade: null,
        lines: parsedLines,
        text: parsedLines.map((l) => l.text).join('\n')
      });
    }

    cues.sort((a, b) => a.start - b.start || a.end - b.end);

    return {
      format: 'vtt',
      scriptInfo: { playResX: 1920, playResY: 1080 },
      styles: {},
      cues,
      hasBilingual: detectDatasetBilingual(cues)
    };
  }

  /**
   * Convert legacy SSA alignment (1-3 bottom, 5-7 top, 9-11 mid) to ASS numpad alignment (1-9).
   */
  function legacyAlignmentToAss(a) {
    const map = { 1: 1, 2: 2, 3: 3, 5: 7, 6: 8, 7: 9, 9: 4, 10: 5, 11: 6 };
    return map[a] || 2;
  }

  /**
   * Parse ASS / SSA override tags and split into styled lines & segments.
   */
  function parseAssDialogueText(rawText, baseStyle, allStyles) {
    const meta = {
      alignment: baseStyle ? baseStyle.alignment : 2,
      pos: null,
      fade: null,
      isDrawing: false
    };

    const makeStateFromStyle = (st) => ({
      fontName: st ? st.fontName : null,
      fontSize: st ? st.fontSize : null,
      color: st ? st.primaryColor : null,
      outlineColor: st ? st.outlineColor : null,
      bold: st ? st.bold : false,
      italic: st ? st.italic : false,
      underline: st ? st.underline : false,
      strikeout: st ? st.strikeout : false,
      alpha: null
    });

    let state = makeStateFromStyle(baseStyle);
    const lines = [[]];

    // Tokenize override blocks `{...}` and text
    const tokenRegex = /(\{[^}]*\})/g;
    const parts = rawText.split(tokenRegex);

    for (const part of parts) {
      if (!part) continue;

      if (part.startsWith('{') && part.endsWith('}')) {
        const inner = part.slice(1, -1);
        // Extract individual backslash tags
        const tagRegex = /\\([a-zA-Z0-9]+)(\([^)]*\)|[^\\]*)/g;
        let match;
        while ((match = tagRegex.exec(inner)) !== null) {
          const rawTag = match[1];
          const rawArg = (match[2] || '').trim();

          // Drawing mode \p1.. etc.
          if (/^p([1-9]\d*)$/.test(rawTag) || (rawTag === 'p' && parseInt(rawArg, 10) > 0)) {
            meta.isDrawing = true;
            continue;
          }
          if (rawTag === 'p0' || (rawTag === 'p' && rawArg === '0')) {
            meta.isDrawing = false;
            continue;
          }

          // Alignment \an1..\an9
          if (/^an([1-9])$/.test(rawTag)) {
            meta.alignment = parseInt(rawTag.slice(2), 10);
            continue;
          }
          // Legacy alignment \a1..\a11
          if (/^a(\d{1,2})$/.test(rawTag)) {
            meta.alignment = legacyAlignmentToAss(parseInt(rawTag.slice(1), 10));
            continue;
          }

          // Position \pos(x,y) or \move(x1,y1,...)
          if ((rawTag === 'pos' || rawTag === 'move') && rawArg.startsWith('(')) {
            const nums = rawArg
              .slice(1, -1)
              .split(',')
              .map((n) => parseFloat(n.trim()));
            if (nums.length >= 2 && !Number.isNaN(nums[0]) && !Number.isNaN(nums[1])) {
              meta.pos = { x: nums[0], y: nums[1] };
            }
            continue;
          }

          // Fade \fad(inMs, outMs)
          if (rawTag === 'fad' && rawArg.startsWith('(')) {
            const nums = rawArg
              .slice(1, -1)
              .split(',')
              .map((n) => parseFloat(n.trim()));
            if (nums.length >= 2 && !Number.isNaN(nums[0]) && !Number.isNaN(nums[1])) {
              meta.fade = { inMs: Math.max(0, nums[0]), outMs: Math.max(0, nums[1]) };
            }
            continue;
          }

          // Reset style \r or \rStyleName
          if (rawTag === 'r') {
            const targetStyle = (rawArg && allStyles[rawArg]) || baseStyle;
            state = makeStateFromStyle(targetStyle);
            continue;
          }

          // Primary color \c&HBBGGRR& or \1c&HBBGGRR&
          if (rawTag === 'c' || rawTag === '1c') {
            const css = assColorToCss(rawArg, state.alpha);
            if (css) state = { ...state, color: css };
            continue;
          }

          // Outline color \3c
          if (rawTag === '3c') {
            const css = assColorToCss(rawArg);
            if (css) state = { ...state, outlineColor: css };
            continue;
          }

          // Alpha \alpha or \1a
          if (rawTag === 'alpha' || rawTag === '1a') {
            state = { ...state, alpha: rawArg };
            continue;
          }

          // Font size \fs42
          if (/^fs(\d+(?:\.\d+)?)$/.test(rawTag)) {
            state = { ...state, fontSize: parseFloat(rawTag.slice(2)) };
            continue;
          }
          if (rawTag === 'fs' && rawArg) {
            const fs = parseFloat(rawArg);
            if (!Number.isNaN(fs)) state = { ...state, fontSize: fs };
            continue;
          }

          // Font name \fnFontName
          if (rawTag === 'fn') {
            state = { ...state, fontName: rawArg || (baseStyle ? baseStyle.fontName : null) };
            continue;
          }

          // Bold \b0, \b1, \b700
          if (/^b(\d+)$/.test(rawTag)) {
            const val = parseInt(rawTag.slice(1), 10);
            state = { ...state, bold: val === 1 || val >= 600 };
            continue;
          }
          if (/^i([01])$/.test(rawTag)) {
            state = { ...state, italic: rawTag[1] === '1' };
            continue;
          }
          if (/^u([01])$/.test(rawTag)) {
            state = { ...state, underline: rawTag[1] === '1' };
            continue;
          }
          if (/^s([01])$/.test(rawTag)) {
            state = { ...state, strikeout: rawTag[1] === '1' };
            continue;
          }
        }
      } else {
        if (meta.isDrawing) continue;
        // Handle \N (hard break), \n (soft break), \h (non-breaking space)
        const withSpaces = part.replace(/\\h/g, '\u00A0');
        const subLines = withSpaces.split(/\\[Nn]/);
        for (let i = 0; i < subLines.length; i++) {
          if (i > 0) lines.push([]);
          const text = subLines[i];
          if (text) {
            lines[lines.length - 1].push({
              text,
              bold: state.bold,
              italic: state.italic,
              underline: state.underline,
              strikeout: state.strikeout,
              color: state.color,
              outlineColor: state.outlineColor,
              fontSize: state.fontSize,
              fontName: state.fontName
            });
          }
        }
      }
    }

    const parsedLines = lines
      .map((segments) => {
        const plainText = segments.map((s) => s.text).join('').trim();
        return {
          text: plainText,
          lang: classifyLineLanguage(plainText),
          segments
        };
      })
      .filter((l) => l.text.length > 0);

    return { meta, lines: parsedLines };
  }

  /**
   * Parse ASS / SSA content.
   */
  function parseASS(content) {
    const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const rawLines = normalized.split('\n');

    let section = '';
    const scriptInfo = {
      playResX: 1920,
      playResY: 1080,
      scriptType: 'v4.00+'
    };
    const styles = {};
    let styleFormat = [];
    let eventFormat = [];
    const cues = [];

    for (const rawLine of rawLines) {
      const line = rawLine.trim();
      if (!line || line.startsWith(';')) continue;

      if (line.startsWith('[') && line.endsWith(']')) {
        section = line.slice(1, -1).trim().toLowerCase();
        continue;
      }

      if (section === 'script info') {
        const colon = line.indexOf(':');
        if (colon === -1) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        const val = line.slice(colon + 1).trim();
        if (key === 'playresx') {
          const n = parseInt(val, 10);
          if (n > 0) scriptInfo.playResX = n;
        } else if (key === 'playresy') {
          const n = parseInt(val, 10);
          if (n > 0) scriptInfo.playResY = n;
        } else if (key === 'scripttype') {
          scriptInfo.scriptType = val;
        }
        continue;
      }

      if (section === 'v4+ styles' || section === 'v4 styles') {
        if (line.toLowerCase().startsWith('format:')) {
          styleFormat = line
            .slice(7)
            .split(',')
            .map((f) => f.trim().toLowerCase());
          continue;
        }
        if (line.toLowerCase().startsWith('style:')) {
          const values = line.slice(6).split(',').map((v) => v.trim());
          const obj = {};
          for (let i = 0; i < styleFormat.length && i < values.length; i++) {
            obj[styleFormat[i]] = values[i];
          }
          const name = obj.name || 'Default';
          const isLegacy = section === 'v4 styles';
          const rawAlign = parseInt(obj.alignment || '2', 10);
          styles[name] = {
            name,
            fontName: obj.fontname || 'Microsoft YaHei',
            fontSize: parseFloat(obj.fontsize) || 48,
            primaryColor: assColorToCss(obj.primarycolour) || 'rgba(255, 255, 255, 1)',
            secondaryColor: assColorToCss(obj.secondarycolour) || 'rgba(255, 255, 0, 1)',
            outlineColor: assColorToCss(obj.outlinecolour) || 'rgba(0, 0, 0, 1)',
            backColor: assColorToCss(obj.backcolour) || 'rgba(0, 0, 0, 0.5)',
            bold: obj.bold === '-1' || obj.bold === '1' || parseInt(obj.bold, 10) >= 600,
            italic: obj.italic === '-1' || obj.italic === '1',
            underline: obj.underline === '-1' || obj.underline === '1',
            strikeout: obj.strikeout === '-1' || obj.strikeout === '1',
            borderStyle: parseInt(obj.borderstyle || '1', 10),
            outline: parseFloat(obj.outline ?? '2'),
            shadow: parseFloat(obj.shadow ?? '1'),
            alignment: isLegacy ? legacyAlignmentToAss(rawAlign) : rawAlign || 2,
            marginL: parseFloat(obj.marginl || '20'),
            marginR: parseFloat(obj.marginr || '20'),
            marginV: parseFloat(obj.marginv || '24')
          };
        }
        continue;
      }

      if (section === 'events') {
        if (line.toLowerCase().startsWith('format:')) {
          eventFormat = line
            .slice(7)
            .split(',')
            .map((f) => f.trim().toLowerCase());
          continue;
        }
        if (line.toLowerCase().startsWith('dialogue:')) {
          if (!eventFormat.length) {
            eventFormat = [
              'layer',
              'start',
              'end',
              'style',
              'name',
              'marginl',
              'marginr',
              'marginv',
              'effect',
              'text'
            ];
          }
          const payload = line.slice(9);
          // Split only up to eventFormat.length - 1 commas so commas inside Text stay intact
          const fields = [];
          let pos = 0;
          for (let i = 0; i < eventFormat.length - 1; i++) {
            const commaIdx = payload.indexOf(',', pos);
            if (commaIdx === -1) break;
            fields.push(payload.slice(pos, commaIdx).trim());
            pos = commaIdx + 1;
          }
          fields.push(payload.slice(pos));

          const ev = {};
          for (let i = 0; i < eventFormat.length && i < fields.length; i++) {
            ev[eventFormat[i]] = fields[i];
          }

          const start = parseTimestamp(ev.start);
          const end = parseTimestamp(ev.end);
          if (Number.isNaN(start) || Number.isNaN(end) || end <= start) continue;

          const styleName = (ev.style || 'Default').replace(/^\*/, '');
          const baseStyle = styles[styleName] || styles.Default || Object.values(styles)[0] || null;

          const parsed = parseAssDialogueText(ev.text || '', baseStyle, styles);
          if (!parsed.lines.length) continue;

          cues.push({
            id: cues.length + 1,
            start,
            end,
            layer: parseInt(ev.layer || '0', 10) || 0,
            styleName,
            style: baseStyle,
            alignment: parsed.meta.alignment,
            pos: parsed.meta.pos,
            fade: parsed.meta.fade,
            marginL: parseFloat(ev.marginl || '0') || (baseStyle ? baseStyle.marginL : 20),
            marginR: parseFloat(ev.marginr || '0') || (baseStyle ? baseStyle.marginR : 20),
            marginV: parseFloat(ev.marginv || '0') || (baseStyle ? baseStyle.marginV : 24),
            lines: parsed.lines,
            text: parsed.lines.map((l) => l.text).join('\n')
          });
        }
      }
    }

    cues.sort((a, b) => a.start - b.start || a.layer - b.layer || a.id - b.id);

    return {
      format: 'ass',
      scriptInfo,
      styles,
      cues,
      hasBilingual: detectDatasetBilingual(cues)
    };
  }

  /**
   * Detect whether a parsed subtitle dataset contains both Chinese and foreign lines.
   */
  function detectDatasetBilingual(cues) {
    let zhCount = 0;
    let foreignCount = 0;
    for (const cue of cues) {
      for (const line of cue.lines) {
        if (line.lang === 'zh') zhCount++;
        else if (line.lang === 'foreign') foreignCount++;
      }
    }
    return zhCount > 0 && foreignCount > 0;
  }

  /**
   * Auto-detect format by filename extension or content header and parse.
   */
  function parseSubtitle(content, filename) {
    const name = String(filename || '').toLowerCase();
    const trimmed = String(content || '').replace(/^\uFEFF/, '').trimStart();

    if (
      name.endsWith('.ass') ||
      name.endsWith('.ssa') ||
      /^\[Script Info\]/i.test(trimmed) ||
      /\[V4\+? Styles\]/i.test(trimmed)
    ) {
      return parseASS(content);
    }

    if (name.endsWith('.vtt') || /^WEBVTT\b/i.test(trimmed)) {
      return parseVTT(content);
    }

    return parseSRT(content);
  }

  /**
   * Filter a cue's lines according to bilingualMode ('bilingual' | 'zh' | 'foreign').
   */
  function filterCueLines(cue, bilingualMode) {
    if (!cue || !cue.lines) return [];
    if (!bilingualMode || bilingualMode === 'bilingual') {
      return cue.lines;
    }

    const hasZh = cue.lines.some((l) => l.lang === 'zh');
    const hasForeign = cue.lines.some((l) => l.lang === 'foreign');

    if (bilingualMode === 'zh') {
      if (hasZh) {
        return cue.lines.filter((l) => l.lang === 'zh' || l.lang === 'neutral');
      }
      // Purely foreign line -> hide in zh-only mode
      return hasForeign ? [] : cue.lines;
    }

    if (bilingualMode === 'foreign') {
      if (hasForeign) {
        return cue.lines.filter((l) => l.lang === 'foreign' || l.lang === 'neutral');
      }
      // Purely Chinese line -> hide in foreign-only mode
      return hasZh ? [] : cue.lines;
    }

    return cue.lines;
  }

  /**
   * Query active cues at `timeSec` (supports overlapping multi-layer cues).
   */
  function getActiveCues(cues, timeSec) {
    if (!cues || cues.length === 0 || Number.isNaN(timeSec)) return [];
    const active = [];
    // Cues are sorted by start; scan efficiently
    // Find rightmost index where start <= timeSec via binary search
    let lo = 0;
    let hi = cues.length - 1;
    let upper = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= timeSec) {
        upper = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (upper === -1) return [];

    // Scan backwards from upper; cap lookback only by checking cues that could still be active.
    // Subtitle cues can occasionally be long (e.g. 90s interviews or persistent notes),
    // so scanning backwards up to 120s or full window is very fast for typical <5000 cues.
    for (let i = upper; i >= 0; i--) {
      const c = cues[i];
      if (c.start <= timeSec && timeSec < c.end) {
        active.push(c);
      } else if (timeSec - c.start > 300) {
        // Safe early stop only when start is > 5 minutes earlier
        break;
      }
    }

    // Preserve original ascending layer/id order
    active.sort((a, b) => a.layer - b.layer || a.id - b.id);
    return active;
  }

  return {
    decodeSubtitleBuffer,
    parseTimestamp,
    assColorToCss,
    classifyLineLanguage,
    parseSRT,
    parseVTT,
    parseASS,
    parseSubtitle,
    filterCueLines,
    getActiveCues
  };
});
