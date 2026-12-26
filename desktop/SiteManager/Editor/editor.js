/* 富文本编辑器脚本：
   - 基于 contenteditable，外观像 Word 页面，工具栏由 WPF 侧绘制
   - 与宿主通过 window.chrome.webview.postMessage 通信；
     宿主通过 window.editorApi 调用命令
   - 所有命令都走 document.execCommand（Chromium 内核），输出干净的 HTML */

(function () {
  'use strict';

  var editor = document.getElementById('paper');
  var sourceArea = document.getElementById('sourceArea');
  var scrollContainer = document.getElementById('scroll');

  var sourceMode = false;
  var savedRange = null;
  var stateTimer = null;
  var lastStateJson = '';

  var KNOWN_FONTS = [
    'Microsoft YaHei', 'SimSun', 'SimHei', 'KaiTi', 'FangSong',
    'Arial', 'Segoe UI', 'Georgia', 'Times New Roman', 'Consolas'
  ];

  var TAG_COMMANDS = { bold: true, italic: true, underline: true, strikeThrough: true };
  var STYLE_COMMANDS = {
    justifyLeft: true, justifyCenter: true, justifyRight: true, justifyFull: true,
    indent: true, outdent: true
  };
  var SIMPLE_COMMANDS = {
    bold: true, italic: true, underline: true, strikeThrough: true,
    justifyLeft: true, justifyCenter: true, justifyRight: true, justifyFull: true,
    insertUnorderedList: true, insertOrderedList: true,
    indent: true, outdent: true, insertHorizontalRule: true,
    undo: true, redo: true
  };

  // ---------------------------------------------------------------- 与宿主通信

  function post(message) {
    try {
      if (window.chrome && window.chrome.webview) {
        window.chrome.webview.postMessage(message);
      }
    } catch (error) {
      console.error('postMessage failed', error);
    }
  }

  // ---------------------------------------------------------------- HTML 读写

  function looksLikeHtml(value) {
    return /<\/?[a-z][^>]*>/i.test(value);
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function htmlToEditorMarkup(value) {
    var text = value == null ? '' : String(value);
    if (text.trim() === '') {
      return '';
    }
    if (looksLikeHtml(text)) {
      return text;
    }
    return text.split(/\r?\n/).map(function (line) {
      return '<p>' + (line.trim() === '' ? '<br>' : escapeHtml(line)) + '</p>';
    }).join('');
  }

  /* 把编辑器里的 HTML 清理后交给 WPF：
     去掉只含零宽空格的占位 span（光标处改字号/颜色时临时插入的）。 */
  function cleanHtmlFromEditor() {
    var clone = editor.cloneNode(true);
    var spans = clone.querySelectorAll('span');
    for (var i = spans.length - 1; i >= 0; i--) {
      var span = spans[i];
      if (span.children.length === 0 && span.textContent.replace(/\u200B/g, '') === '') {
        span.parentNode.removeChild(span);
      }
    }
    var walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
    var nodes = [];
    while (walker.nextNode()) {
      nodes.push(walker.currentNode);
    }
    nodes.forEach(function (node) {
      if (node.nodeValue.indexOf('\u200B') !== -1) {
        node.nodeValue = node.nodeValue.replace(/\u200B/g, '');
      }
    });
    return clone.innerHTML;
  }

  function getHtml() {
    return sourceMode ? sourceArea.value : cleanHtmlFromEditor();
  }

  function computeStats(html) {
    var div = document.createElement('div');
    div.innerHTML = html || '';
    var text = div.textContent || '';
    var chars = text.replace(/\s/g, '').length;
    var cjk = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
    var latin = text.replace(/[\u4e00-\u9fa5]/g, ' ').match(/[A-Za-z0-9]+(?:['\u2019-][A-Za-z0-9]+)*/g) || [];
    return { words: cjk + latin.length, chars: chars };
  }

  function notifyChange() {
    var html = getHtml();
    post({ type: 'change', html: html });
    post({ type: 'stats', stats: computeStats(html) });
    queueState();
  }

  function setHtml(html) {
    var value = html == null ? '' : String(html);
    if (sourceMode) {
      sourceArea.value = value;
    } else {
      editor.innerHTML = htmlToEditorMarkup(value);
    }
    post({ type: 'stats', stats: computeStats(value) });
    queueState();
  }

  // ---------------------------------------------------------------- 选区工具

  function focusEditor() {
    if (sourceMode) {
      sourceArea.focus();
    } else {
      editor.focus();
    }
  }

  function selectionInsideEditor() {
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) {
      return false;
    }
    var node = selection.anchorNode;
    return node === editor || editor.contains(node);
  }

  function saveSelection() {
    var selection = window.getSelection();
    if (selection && selection.rangeCount > 0 && selectionInsideEditor()) {
      savedRange = selection.getRangeAt(0).cloneRange();
    }
  }

  function restoreSelection() {
    if (!savedRange) {
      return;
    }
    if (savedRange.startContainer !== editor && !editor.contains(savedRange.startContainer)) {
      savedRange = null;
      return;
    }
    var selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(savedRange);
  }

  function ensureStyleWithCss(enabled) {
    try {
      document.execCommand('styleWithCSS', false, enabled);
    } catch (error) {
      console.warn('styleWithCSS failed', error);
    }
  }

  /* 选区 → 编辑器内纯文本字符偏移；DOM 节点被替换（例如 font 换成 span）后，
     用偏移重新定位选区，避免 Chrome 把选区折叠到末尾。 */
  function textOffsetOf(node, offset) {
    if (node === editor) {
      var total = 0;
      for (var index = 0; index < offset && index < editor.childNodes.length; index++) {
        total += (editor.childNodes[index].textContent || '').length;
      }
      return total;
    }
    var pre = document.createRange();
    pre.selectNodeContents(editor);
    pre.setEnd(node, offset);
    return pre.toString().length;
  }

  function getSelectionOffsets() {
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selectionInsideEditor()) {
      return null;
    }
    var range = selection.getRangeAt(0);
    return {
      start: textOffsetOf(range.startContainer, range.startOffset),
      end: textOffsetOf(range.endContainer, range.endOffset)
    };
  }

  function restoreSelectionOffsets(offsets) {
    if (!offsets) {
      return;
    }
    var walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    var accumulated = 0;
    var startNode = null;
    var startOffset = 0;
    var endNode = null;
    var endOffset = 0;
    while (walker.nextNode()) {
      var node = walker.currentNode;
      var length = node.nodeValue.length;
      if (!startNode && offsets.start <= accumulated + length) {
        startNode = node;
        startOffset = Math.min(length, offsets.start - accumulated);
      }
      if (!endNode && offsets.end <= accumulated + length) {
        endNode = node;
        endOffset = Math.min(length, offsets.end - accumulated);
        break;
      }
      accumulated += length;
    }
    if (!startNode || !endNode) {
      return;
    }
    var range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    var selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  /* 光标是折叠的（没有选中文字）时，插入一个带指定样式的占位 span，
     这样接下来输入的文字就带上该样式，跟 Word 的行为一致。 */
  function insertCaretSpan(styleText) {
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) {
      return;
    }
    var range = selection.getRangeAt(0);
    if (!range.collapsed || !selectionInsideEditor()) {
      return;
    }
    var span = document.createElement('span');
    if (styleText) {
      span.setAttribute('style', styleText);
    }
    span.appendChild(document.createTextNode('\u200B'));
    range.insertNode(span);
    var next = document.createRange();
    next.setStart(span.firstChild, 1);
    next.collapse(true);
    selection.removeAllRanges();
    selection.addRange(next);
  }

  function wrapSelectionWithStyle(styleText) {
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selectionInsideEditor()) {
      return;
    }
    var range = selection.getRangeAt(0);
    if (range.collapsed) {
      insertCaretSpan(styleText);
      return;
    }
    var span = document.createElement('span');
    span.setAttribute('style', styleText);
    var fragment = range.extractContents();
    span.appendChild(fragment);
    range.insertNode(span);
    var next = document.createRange();
    next.selectNodeContents(span);
    selection.removeAllRanges();
    selection.addRange(next);
  }

  function fontFamilyCss(value) {
    if (/\s/.test(value)) {
      return "'" + value.replace(/'/g, '') + "'";
    }
    return value;
  }

  // ---------------------------------------------------------------- 格式命令

  function execSimple(cmd, value) {
    editor.focus();
    if (TAG_COMMANDS[cmd]) {
      ensureStyleWithCss(false);
    } else if (STYLE_COMMANDS[cmd]) {
      ensureStyleWithCss(true);
    }
    try {
      document.execCommand(cmd, false, value == null ? undefined : value);
    } catch (error) {
      console.error('execCommand failed', cmd, error);
    }
    notifyChange();
  }

  function applyBlock(tag) {
    var blockTag = (tag || 'p').toLowerCase().replace(/[<>]/g, '');
    editor.focus();
    var selection = window.getSelection();
    if (selection && selection.rangeCount > 0 && !selectionInsideEditor()) {
      // 光标不在正文里：放到正文末尾再格式化
      var range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    ensureStyleWithCss(false);
    try {
      document.execCommand('formatBlock', false, blockTag);
    } catch (error) {
      console.error('formatBlock failed', error);
    }
    notifyChange();
  }

  function replaceProducedFonts(selector, applyToSpan) {
    var produced = editor.querySelectorAll(selector);
    Array.prototype.forEach.call(produced, function (font) {
      var span = document.createElement('span');
      applyToSpan(span, font);
      var existingStyle = font.getAttribute('style');
      if (existingStyle) {
        span.setAttribute('style', existingStyle + ';' + (span.getAttribute('style') || ''));
      }
      while (font.firstChild) {
        span.appendChild(font.firstChild);
      }
      font.parentNode.replaceChild(span, font);
    });
    return produced.length;
  }

  function applyFontSize(px) {
    var size = Number(px);
    if (!size || size <= 0) {
      return;
    }
    editor.focus();
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selectionInsideEditor()) {
      return;
    }
    if (selection.isCollapsed) {
      insertCaretSpan('font-size:' + size + 'px');
      notifyChange();
      return;
    }

    // 用 <font size="7"> 作为临时载体（styleWithCSS=false 才会生成 font 标签），
    // 再把它换成精确像素的 span —— execCommand 自带的字号只有 1~7 档。
    var offsets = getSelectionOffsets();
    ensureStyleWithCss(false);
    try {
      document.execCommand('fontSize', false, '7');
    } catch (error) {
      console.error('fontSize failed', error);
    }
    ensureStyleWithCss(true);
    var replaced = replaceProducedFonts('font[size="7"]', function (span) {
      span.setAttribute('style', 'font-size:' + size + 'px');
    });
    if (replaced === 0) {
      wrapSelectionWithStyle('font-size:' + size + 'px');
    }
    restoreSelectionOffsets(offsets);
    notifyChange();
  }

  function applyFontFamily(family) {
    var value = (family == null ? '' : String(family)).trim();
    if (!value) {
      value = 'inherit';
    }
    editor.focus();
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selectionInsideEditor()) {
      return;
    }
    if (selection.isCollapsed) {
      insertCaretSpan('font-family:' + (value === 'inherit' ? 'inherit' : fontFamilyCss(value)));
      notifyChange();
      return;
    }
    var offsets = getSelectionOffsets();
    ensureStyleWithCss(true);
    try {
      document.execCommand('fontName', false, value);
    } catch (error) {
      console.error('fontName failed', error);
    }
    // 无论浏览器输出 <font face> 还是 span，都统一成 span style
    replaceProducedFonts('font[face]', function (span, font) {
      span.setAttribute('style', 'font-family:' + fontFamilyCss(font.getAttribute('face') || value));
    });
    restoreSelectionOffsets(offsets);
    notifyChange();
  }

  function applyColor(prop, hex) {
    var value = (hex == null ? '' : String(hex)).trim();
    var fallback = prop === 'color' ? '#1f2328' : 'transparent';
    if (!value) {
      value = fallback;
    }
    editor.focus();
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selectionInsideEditor()) {
      return;
    }
    if (selection.isCollapsed) {
      insertCaretSpan(prop + ':' + value);
      notifyChange();
      return;
    }
    var offsets = getSelectionOffsets();
    ensureStyleWithCss(true);
    try {
      if (prop === 'color') {
        document.execCommand('foreColor', false, value);
      } else {
        var ok = document.execCommand('hiliteColor', false, value);
        if (!ok) {
          document.execCommand('backColor', false, value);
        }
      }
    } catch (error) {
      console.error('applyColor failed', prop, error);
    }
    restoreSelectionOffsets(offsets);
    notifyChange();
  }

  function clearFormatting() {
    editor.focus();
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selectionInsideEditor()) {
      return;
    }
    ensureStyleWithCss(false);
    try {
      document.execCommand('removeFormat', false, undefined);
      document.execCommand('unlink', false, undefined);
    } catch (error) {
      console.error('clearFormatting failed', error);
    }
    notifyChange();
  }

  // ---------------------------------------------------------------- 链接 / 图片 / 表格

  function sanitizeUrl(raw, allowMailto) {
    var value = (raw == null ? '' : String(raw)).trim();
    if (!value) {
      return '';
    }
    // 去掉控制字符，防止 "java\nscript:" 之类的绕过
    value = value.replace(/[\u0000-\u001f\u007f]/g, '');
    var lower = value.toLowerCase();
    if (lower.indexOf('javascript:') === 0 || lower.indexOf('vbscript:') === 0) {
      return '';
    }
    if (lower.indexOf('data:') === 0) {
      // 正文里只允许图片内嵌 data URI；链接和其它 data: 一律拒绝
      if (!allowMailto && lower.indexOf('data:image/') === 0) {
        return value;
      }
      return '';
    }
    // 没有协议、也不像站内路径时，补 https://
    if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
      return value;
    }
    if (value.charAt(0) === '/' || value.charAt(0) === '#' || value.charAt(0) === '?'
        || value.indexOf('./') === 0 || value.indexOf('../') === 0) {
      return value;
    }
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      return 'mailto:' + value;
    }
    if (/^[^\s/]+\.[^\s/]+/.test(value)) {
      return 'https://' + value;
    }
    return value;
  }

  function isInsideEditorNode(node) {
    return node === editor || editor.contains(node);
  }

  function placeCaretAfter(node) {
    var selection = window.getSelection();
    var range = document.createRange();
    range.setStartAfter(node);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function insertLink(text, rawUrl) {
    var href = sanitizeUrl(rawUrl, true);
    if (!href) {
      return false;
    }
    editor.focus();
    restoreSelection();
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selectionInsideEditor()) {
      var fallbackRange = document.createRange();
      fallbackRange.selectNodeContents(editor);
      fallbackRange.collapse(false);
      selection.removeAllRanges();
      selection.addRange(fallbackRange);
    }
    var anchor = document.createElement('a');
    anchor.setAttribute('href', href);
    anchor.setAttribute('target', '_blank');
    anchor.setAttribute('rel', 'noopener');
    anchor.textContent = (text && text.trim()) ? text.trim() : href;
    var range = selection.getRangeAt(0);
    range.deleteContents();
    range.insertNode(anchor);
    placeCaretAfter(anchor);
    notifyChange();
    return true;
  }

  function insertImage(rawUrl, alt) {
    var src = sanitizeUrl(rawUrl, false);
    if (!src) {
      return false;
    }
    editor.focus();
    restoreSelection();
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selectionInsideEditor()) {
      return false;
    }
    var range = selection.getRangeAt(0);
    range.deleteContents();
    var image = document.createElement('img');
    image.setAttribute('src', src);
    if (alt && alt.trim()) {
      image.setAttribute('alt', alt.trim());
    }
    image.setAttribute('style', 'max-width:100%;height:auto;');
    range.insertNode(image);
    placeCaretAfter(image);
    notifyChange();
    return true;
  }

  function buildTableHtml(dataRows, cols) {
    var rows = Math.max(1, Math.min(50, dataRows || 1));
    var columns = Math.max(1, Math.min(12, cols || 1));
    var cellStyle = 'border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;';
    var html = '<table style="width:100%;border-collapse:collapse;margin:12px 0;">';
    html += '<thead><tr>';
    for (var c = 0; c < columns; c++) {
      html += '<th style="' + cellStyle + 'background-color:#f6f8fa;text-align:left;">标题 ' + (c + 1) + '</th>';
    }
    html += '</tr></thead><tbody>';
    for (var r = 0; r < rows; r++) {
      html += '<tr>';
      for (var i = 0; i < columns; i++) {
        html += '<td style="' + cellStyle + '"><br></td>';
      }
      html += '</tr>';
    }
    html += '</tbody></table><p><br></p>';
    return html;
  }

  function insertTable(dataRows, cols) {
    editor.focus();
    restoreSelection();
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selectionInsideEditor()) {
      var range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    ensureStyleWithCss(false);
    try {
      document.execCommand('insertHTML', false, buildTableHtml(dataRows, cols));
    } catch (error) {
      console.error('insertTable failed', error);
      return false;
    }
    notifyChange();
    return true;
  }

  // ---------------------------------------------------------------- 对话框

  var linkDialog = document.getElementById('linkDialog');
  var imageDialog = document.getElementById('imageDialog');
  var tableDialog = document.getElementById('tableDialog');

  function showError(id, text) {
    var element = document.getElementById(id);
    element.textContent = text;
    element.hidden = false;
  }

  function hideError(id) {
    document.getElementById(id).hidden = true;
  }

  function openLinkDialog() {
    editor.focus();
    saveSelection();
    var selection = window.getSelection();
    var selectedText = selection ? selection.toString() : '';
    document.getElementById('linkText').value = selectedText || '';
    document.getElementById('linkUrl').value = '';
    hideError('linkError');
    linkDialog.hidden = false;
    var urlInput = document.getElementById('linkUrl');
    if (selectedText) {
      urlInput.focus();
    } else {
      document.getElementById('linkText').focus();
    }
  }

  function closeLinkDialog() {
    linkDialog.hidden = true;
    editor.focus();
    restoreSelection();
  }

  function openImageDialog() {
    editor.focus();
    saveSelection();
    document.getElementById('imageUrl').value = '';
    document.getElementById('imageAlt').value = '';
    hideError('imageError');
    imageDialog.hidden = false;
    document.getElementById('imageUrl').focus();
  }

  function closeImageDialog() {
    imageDialog.hidden = true;
    editor.focus();
    restoreSelection();
  }

  function openTableDialog() {
    editor.focus();
    saveSelection();
    document.getElementById('tableRows').value = '3';
    document.getElementById('tableCols').value = '3';
    hideError('tableError');
    tableDialog.hidden = false;
    document.getElementById('tableRows').focus();
  }

  function closeTableDialog() {
    tableDialog.hidden = true;
    editor.focus();
    restoreSelection();
  }

  function anyDialogOpen() {
    return !linkDialog.hidden || !imageDialog.hidden || !tableDialog.hidden;
  }

  function closeTopDialog() {
    if (!linkDialog.hidden) { closeLinkDialog(); return true; }
    if (!imageDialog.hidden) { closeImageDialog(); return true; }
    if (!tableDialog.hidden) { closeTableDialog(); return true; }
    return false;
  }

  document.getElementById('linkCancel').addEventListener('click', closeLinkDialog);
  document.getElementById('linkOk').addEventListener('click', function () {
    var text = document.getElementById('linkText').value;
    var url = document.getElementById('linkUrl').value;
    if (!sanitizeUrl(url, true)) {
      showError('linkError', '请输入有效的链接地址');
      document.getElementById('linkUrl').focus();
      return;
    }
    linkDialog.hidden = true;
    if (!insertLink(text, url)) {
      showError('linkError', '链接地址无效');
      linkDialog.hidden = false;
    }
  });

  document.getElementById('imageCancel').addEventListener('click', closeImageDialog);
  document.getElementById('imageOk').addEventListener('click', function () {
    var url = document.getElementById('imageUrl').value;
    var alt = document.getElementById('imageAlt').value;
    if (!sanitizeUrl(url, false)) {
      showError('imageError', '请输入有效的图片地址');
      document.getElementById('imageUrl').focus();
      return;
    }
    imageDialog.hidden = true;
    if (!insertImage(url, alt)) {
      showError('imageError', '图片地址无效');
      imageDialog.hidden = false;
    }
  });

  document.getElementById('tableCancel').addEventListener('click', closeTableDialog);
  document.getElementById('tableOk').addEventListener('click', function () {
    var rows = parseInt(document.getElementById('tableRows').value, 10);
    var cols = parseInt(document.getElementById('tableCols').value, 10);
    if (!rows || rows < 1 || !cols || cols < 1) {
      showError('tableError', '行数和列数都必须是正整数');
      return;
    }
    tableDialog.hidden = true;
    insertTable(rows, cols);
  });

  ['linkText', 'linkUrl'].forEach(function (id) {
    document.getElementById(id).addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        document.getElementById('linkOk').click();
      }
    });
  });
  ['imageUrl', 'imageAlt'].forEach(function (id) {
    document.getElementById(id).addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        document.getElementById('imageOk').click();
      }
    });
  });
  ['tableRows', 'tableCols'].forEach(function (id) {
    document.getElementById(id).addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        document.getElementById('tableOk').click();
      }
    });
  });

  // ---------------------------------------------------------------- 源码模式

  function setSourceMode(enabled) {
    var next = !!enabled;
    if (next === sourceMode) {
      post({ type: 'sourceMode', enabled: sourceMode });
      return;
    }
    if (next) {
      sourceArea.value = cleanHtmlFromEditor();
      sourceMode = true;
      editor.hidden = true;
      sourceArea.hidden = false;
      document.body.classList.add('source-mode');
      sourceArea.focus();
    } else {
      var html = sourceArea.value;
      sourceMode = false;
      sourceArea.hidden = true;
      editor.hidden = false;
      document.body.classList.remove('source-mode');
      editor.innerHTML = htmlToEditorMarkup(html);
      editor.focus();
    }
    post({ type: 'sourceMode', enabled: sourceMode });
    notifyChange();
  }

  // ---------------------------------------------------------------- 工具栏状态回传

  function colorToHex(cssColor) {
    if (!cssColor) {
      return '';
    }
    var match = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(cssColor);
    if (!match) {
      return cssColor.charAt(0) === '#' ? cssColor : '';
    }
    var alpha = match[4] === undefined ? 1 : parseFloat(match[4]);
    if (alpha === 0) {
      return '';
    }
    return '#' + [1, 2, 3].map(function (i) {
      var part = parseInt(match[i], 10).toString(16);
      return ('0' + part).slice(-2);
    }).join('');
  }

  function currentElement() {
    var selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) {
      return null;
    }
    var node = selection.anchorNode;
    if (!node || !isInsideEditorNode(node)) {
      return null;
    }
    if (node.nodeType === 3) {
      node = node.parentElement;
    }
    return node;
  }

  function currentFontFamily(element) {
    if (!element) {
      return '';
    }
    var computed = window.getComputedStyle(element);
    var raw = computed.fontFamily || '';
    // 与纸张默认字体栈完全一致 → 视为「系统默认」，避免下拉框总显示 Segoe UI
    if (raw === (window.getComputedStyle(editor).fontFamily || '')) {
      return '';
    }
    var first = (raw.split(',')[0] || '').trim().replace(/^['"]|['"]$/g, '');
    for (var i = 0; i < KNOWN_FONTS.length; i++) {
      if (KNOWN_FONTS[i].toLowerCase() === first.toLowerCase()) {
        return KNOWN_FONTS[i];
      }
    }
    return '';
  }

  function currentFontSize(element) {
    if (!element) {
      return 16;
    }
    var computed = window.getComputedStyle(element);
    var size = parseFloat(computed.fontSize);
    return isNaN(size) ? 16 : Math.round(size);
  }

  function currentBackground(element) {
    var node = element;
    while (node && node !== editor) {
      var background = window.getComputedStyle(node).backgroundColor;
      var hex = colorToHex(background);
      if (hex) {
        return hex;
      }
      node = node.parentElement;
    }
    return '';
  }

  function currentBlock(element) {
    if (!element) {
      return 'p';
    }
    var block = element.closest('h1,h2,h3,h4,blockquote,pre,p,div');
    if (!block || !isInsideEditorNode(block)) {
      return 'p';
    }
    var tag = block.tagName.toLowerCase();
    if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'blockquote' || tag === 'pre') {
      return tag;
    }
    return 'p';
  }

  function currentJustify(element) {
    if (!element) {
      return 'left';
    }
    var block = element.closest('p,h1,h2,h3,h4,blockquote,pre,li,div') || element;
    var align = window.getComputedStyle(block).textAlign;
    if (align === 'center' || align === 'right' || align === 'justify') {
      return align;
    }
    if (align === 'start' || align === 'end') {
      // 默认 LTR：start=left，end=right
      return align === 'end' ? 'right' : 'left';
    }
    return 'left';
  }

  function currentListKind(element) {
    if (!element) {
      return '';
    }
    var item = element.closest('li');
    if (!item || !isInsideEditorNode(item) || !item.parentElement) {
      return '';
    }
    var tag = item.parentElement.tagName.toLowerCase();
    return tag === 'ul' || tag === 'ol' ? tag : '';
  }

  function queryStateSafe(cmd) {
    try {
      return document.queryCommandState(cmd);
    } catch (error) {
      return false;
    }
  }

  function buildState() {
    var element = currentElement();
    var computed = element ? window.getComputedStyle(element) : null;
    return {
      active: !!element,
      bold: queryStateSafe('bold'),
      italic: queryStateSafe('italic'),
      underline: queryStateSafe('underline'),
      strikeThrough: queryStateSafe('strikeThrough'),
      justify: currentJustify(element),
      list: currentListKind(element),
      block: currentBlock(element),
      fontFamily: currentFontFamily(element),
      fontSize: currentFontSize(element),
      foreColor: computed ? colorToHex(computed.color) : '',
      hiliteColor: currentBackground(element),
      sourceMode: sourceMode
    };
  }

  function queueState() {
    if (stateTimer !== null) {
      return;
    }
    stateTimer = setTimeout(function () {
      stateTimer = null;
      sendState(false);
    }, 40);
  }

  function sendState(force) {
    var state = buildState();
    var json = JSON.stringify(state);
    if (!force && json === lastStateJson) {
      return;
    }
    lastStateJson = json;
    post({ type: 'state', state: state });
  }

  // ---------------------------------------------------------------- 事件

  editor.addEventListener('input', function () {
    notifyChange();
  });

  sourceArea.addEventListener('input', function () {
    notifyChange();
  });

  editor.addEventListener('keyup', queueState);
  editor.addEventListener('mouseup', queueState);
  editor.addEventListener('focus', queueState);

  document.addEventListener('selectionchange', function () {
    if (!sourceMode) {
      queueState();
    }
  });

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      if (anyDialogOpen()) {
        event.preventDefault();
        closeTopDialog();
      }
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      var key = (event.key || '').toLowerCase();
      if (key === 's') {
        event.preventDefault();
        post({ type: 'change', html: getHtml() });
        post({ type: 'stats', stats: computeStats(getHtml()) });
        post({ type: 'shortcut', action: event.shiftKey ? 'savePush' : 'save' });
      }
    }
  });

  // ---------------------------------------------------------------- 暴露给宿主

  window.editorApi = {
    setHtml: function (html) {
      setHtml(html);
    },
    getHtml: function () {
      return getHtml();
    },
    emitState: function () {
      sendState(true);
    },
    focus: function () {
      focusEditor();
    },
    setSourceMode: function (enabled) {
      setSourceMode(enabled);
    },
    setTheme: function (theme) {
      var isLight = theme === 'light';
      document.body.classList.toggle('dark', !isLight);
      document.body.classList.toggle('light', isLight);
    },
    cmd: function (name, value) {
      if (value === undefined) {
        value = null;
      }
      if (SIMPLE_COMMANDS[name]) {
        execSimple(name, value);
        return;
      }
      switch (name) {
        case 'clearFormatting':
          clearFormatting();
          break;
        case 'formatBlock':
          applyBlock(value);
          break;
        case 'fontSize':
          applyFontSize(value);
          break;
        case 'fontFamily':
          applyFontFamily(value);
          break;
        case 'foreColor':
          applyColor('color', value);
          break;
        case 'hiliteColor':
          applyColor('background-color', value);
          break;
        case 'link':
          openLinkDialog();
          break;
        case 'image':
          openImageDialog();
          break;
        case 'table':
          openTableDialog();
          break;
        default:
          console.warn('unknown editor command', name);
      }
    }
  };

  // 内容区域点击时保证编辑器获得焦点
  scrollContainer.addEventListener('mousedown', function (event) {
    if (event.target === scrollContainer && !sourceMode) {
      editor.focus();
    }
  });

  post({ type: 'ready' });
})();