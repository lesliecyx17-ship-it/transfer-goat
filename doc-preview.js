'use strict';

(() => {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const loadedScripts = new Map();
  function loadScript(src) {
    if (loadedScripts.has(src)) return loadedScripts.get(src);
    const p = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => { loadedScripts.delete(src); reject(new Error('脚本加载失败: ' + src)); };
      document.head.appendChild(s);
    });
    loadedScripts.set(src, p);
    return p;
  }

  /* ==================== Lightweight Pure-JS ZIP Reader (for PPTX & ZIP) ==================== */
  async function inflateRaw(u8) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('当前浏览器内核不支持在线解压');
    }
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(u8);
    writer.close();
    const out = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(out);
  }

  function parseZipCentralDir(buf) {
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    // Find End of Central Directory (0x06054b50)
    let eocd = -1;
    const minOff = Math.max(0, u8.length - 65558);
    for (let i = u8.length - 22; i >= minOff; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('无效的 ZIP / Office 文档结构');
    const totalEntries = dv.getUint16(eocd + 10, true);
    const cdOffset = dv.getUint32(eocd + 16, true);
    const td = new TextDecoder('utf-8');
    const entries = new Map();
    let p = cdOffset;
    for (let i = 0; i < totalEntries && p + 46 <= u8.length; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true);
      const compSize = dv.getUint32(p + 20, true);
      const uncompSize = dv.getUint32(p + 24, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const localOff = dv.getUint32(p + 42, true);
      const name = td.decode(u8.subarray(p + 46, p + 46 + nameLen));
      entries.set(name, { name, method, compSize, uncompSize, localOff, isDir: name.endsWith('/') });
      p += 46 + nameLen + extraLen + commentLen;
    }

    async function readEntryBytes(name) {
      const e = entries.get(name);
      if (!e || e.isDir) return null;
      const lo = e.localOff;
      if (dv.getUint32(lo, true) !== 0x04034b50) throw new Error('ZIP 文件头损坏');
      const lNameLen = dv.getUint16(lo + 26, true);
      const lExtraLen = dv.getUint16(lo + 28, true);
      const dataStart = lo + 30 + lNameLen + lExtraLen;
      const raw = u8.subarray(dataStart, dataStart + e.compSize);
      if (e.method === 0) return raw.slice();
      if (e.method === 8) return await inflateRaw(raw);
      throw new Error('不支持的压缩方式: ' + e.method);
    }

    async function readEntryText(name) {
      const bytes = await readEntryBytes(name);
      return bytes ? td.decode(bytes) : '';
    }

    return { entries, readEntryBytes, readEntryText };
  }

  /* ==================== Markdown Renderer ==================== */
  function renderMarkdown(md) {
    const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
    let html = '';
    let i = 0;

    const inline = (str) => {
      let s = esc(str);
      s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
      s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
      return s;
    };

    while (i < lines.length) {
      const line = lines[i];
      if (/^```/.test(line.trim())) {
        const lang = line.trim().slice(3).trim();
        let code = '';
        i++;
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          code += lines[i] + '\n';
          i++;
        }
        i++;
        html += `<pre class="dp-code"><code data-lang="${esc(lang)}">${esc(code.replace(/\n$/, ''))}</code></pre>`;
        continue;
      }
      if (!line.trim()) { i++; continue; }
      const hm = line.match(/^(#{1,6})\s+(.+)$/);
      if (hm) {
        const lvl = hm[1].length;
        html += `<h${lvl}>${inline(hm[2])}</h${lvl}>`;
        i++; continue;
      }
      if (/^([-*_])\1{2,}\s*$/.test(line.trim())) {
        html += '<hr>';
        i++; continue;
      }
      if (/^>\s?/.test(line)) {
        const q = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          q.push(lines[i].replace(/^>\s?/, ''));
          i++;
        }
        html += `<blockquote>${q.map(inline).join('<br>')}</blockquote>`;
        continue;
      }
      // Markdown table
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*[:\-]+\s*\|/.test(lines[i + 1])) {
        const splitRow = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map(c => inline(c.trim()));
        const heads = splitRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          rows.push(splitRow(lines[i]));
          i++;
        }
        html += `<div class="dp-tbl-wrap"><table><thead><tr>${heads.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
        continue;
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        html += '<ul>';
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          html += `<li>${inline(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`;
          i++;
        }
        html += '</ul>';
        continue;
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        html += '<ol>';
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          html += `<li>${inline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`;
          i++;
        }
        html += '</ol>';
        continue;
      }
      const para = [];
      while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|>|\s*[-*+]\s|\s*\d+\.\s)/.test(lines[i])) {
        para.push(lines[i]);
        i++;
      }
      html += `<p>${para.map(inline).join('<br>')}</p>`;
    }
    return html;
  }

  /* ==================== PDF Canvas Renderer (Works on Android WebView, iOS, Desktop) ==================== */
  async function renderPdf(buf, container, setCleanup) {
    await loadScript('./vendor/pdf.min.js');
    const pdfjsLib = window.pdfjsLib;
    if (!pdfjsLib) throw new Error('PDF 引擎初始化失败');
    pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';

    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(buf),
      cMapUrl: './vendor/cmaps/',
      cMapPacked: true
    });
    const pdf = await loadingTask.promise;
    const total = pdf.numPages;

    let zoom = 1;
    let destroyed = false;
    const renderedPages = new Map();

    container.innerHTML = `
      <div class="dp-pdf-bar">
        <span class="dp-pdf-page" id="dpPdfPage">共 ${total} 页</span>
        <div class="dp-pdf-zoom">
          <button type="button" class="dp-zbtn" id="dpZoomOut" aria-label="缩小">−</button>
          <span class="dp-zval" id="dpZoomVal">100%</span>
          <button type="button" class="dp-zbtn" id="dpZoomIn" aria-label="放大">+</button>
        </div>
      </div>
      <div class="dp-pdf-pages" id="dpPdfPages"></div>
    `;

    const pagesEl = container.querySelector('#dpPdfPages');
    const pageLabel = container.querySelector('#dpPdfPage');
    const zoomVal = container.querySelector('#dpZoomVal');

    const firstPage = await pdf.getPage(1);
    const baseVp = firstPage.getViewport({ scale: 1 });
    const aspect = baseVp.height / Math.max(1, baseVp.width);

    const slots = [];
    for (let p = 1; p <= total; p++) {
      const wrap = document.createElement('div');
      wrap.className = 'dp-pdf-slot';
      wrap.dataset.page = String(p);
      wrap.innerHTML = `<div class="dp-pdf-num">${p} / ${total}</div><canvas></canvas>`;
      pagesEl.appendChild(wrap);
      slots.push(wrap);
    }

    function computeWidth() {
      const avail = Math.max(280, Math.min(860, (pagesEl.clientWidth || window.innerWidth) - 24));
      return avail * zoom;
    }

    function sizePlaceholders() {
      const w = computeWidth();
      const h = Math.round(w * aspect);
      slots.forEach(s => {
        s.style.width = Math.round(w) + 'px';
        if (!renderedPages.has(Number(s.dataset.page))) {
          s.style.minHeight = h + 'px';
        }
      });
    }
    sizePlaceholders();

    async function drawPage(pageNum) {
      if (destroyed || renderedPages.get(pageNum) === zoom) return;
      renderedPages.set(pageNum, zoom);
      try {
        const page = await pdf.getPage(pageNum);
        if (destroyed) return;
        const slot = slots[pageNum - 1];
        const canvas = slot.querySelector('canvas');
        const targetW = computeWidth();
        const vp1 = page.getViewport({ scale: 1 });
        const scale = targetW / vp1.width;
        const dpr = Math.min(window.devicePixelRatio || 1, 2.2);
        const vp = page.getViewport({ scale: scale * dpr });
        canvas.width = Math.floor(vp.width);
        canvas.height = Math.floor(vp.height);
        canvas.style.width = Math.round(targetW) + 'px';
        canvas.style.height = Math.round(targetW * (vp1.height / vp1.width)) + 'px';
        slot.style.minHeight = '';
        const ctx = canvas.getContext('2d', { alpha: false });
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
      } catch {}
    }

    const io = new IntersectionObserver((entries) => {
      let topVisible = null;
      for (const e of entries) {
        if (e.isIntersecting) {
          const p = Number(e.target.dataset.page);
          drawPage(p);
          if (p + 1 <= total) drawPage(p + 1);
          if (topVisible === null || p < topVisible) topVisible = p;
        }
      }
      if (topVisible !== null) pageLabel.textContent = `第 ${topVisible} / ${total} 页`;
    }, { root: container, rootMargin: '400px 0px' });

    slots.forEach(s => io.observe(s));
    drawPage(1);
    if (total >= 2) drawPage(2);

    const applyZoom = (next) => {
      zoom = Math.max(0.6, Math.min(2.4, Math.round(next * 10) / 10));
      zoomVal.textContent = Math.round(zoom * 100) + '%';
      renderedPages.clear();
      sizePlaceholders();
      const rect = container.getBoundingClientRect();
      for (const s of slots) {
        const r = s.getBoundingClientRect();
        if (r.bottom >= rect.top - 300 && r.top <= rect.bottom + 300) {
          drawPage(Number(s.dataset.page));
        }
      }
    };
    container.querySelector('#dpZoomOut').onclick = () => applyZoom(zoom - 0.2);
    container.querySelector('#dpZoomIn').onclick = () => applyZoom(zoom + 0.2);

    setCleanup(() => {
      destroyed = true;
      io.disconnect();
      try { pdf.destroy(); } catch {}
    });
  }

  /* ==================== Word (.docx) Renderer ==================== */
  async function renderDocx(buf, container, onTextReady) {
    await loadScript('./vendor/mammoth.browser.min.js');
    if (!window.mammoth) throw new Error('Word 预览引擎加载失败');
    const [htmlRes, rawRes] = await Promise.all([
      window.mammoth.convertToHtml({ arrayBuffer: buf }),
      window.mammoth.extractRawText({ arrayBuffer: buf })
    ]);
    container.innerHTML = `<article class="dp-paper dp-docx">${htmlRes.value || '<p style="color:var(--pd-secondary)">（文档内容为空）</p>'}</article>`;
    if (onTextReady && rawRes.value) onTextReady(rawRes.value);
  }

  /* ==================== Excel (.xlsx / .xls / .csv) Renderer ==================== */
  async function renderExcel(buf, name, container) {
    await loadScript('./vendor/xlsx.mini.min.js');
    if (!window.XLSX) throw new Error('表格预览引擎加载失败');
    const wb = /\.csv$/i.test(name)
      ? window.XLSX.read(new TextDecoder('utf-8').decode(buf), { type: 'string' })
      : window.XLSX.read(new Uint8Array(buf), { type: 'array' });
    const sheets = wb.SheetNames || [];
    if (!sheets.length) throw new Error('工作簿中没有工作表');

    container.innerHTML = `
      <div class="dp-sheet-tabs" id="dpSheetTabs">${sheets.map((s, idx) =>
        `<button type="button" class="dp-stab${idx === 0 ? ' on' : ''}" data-idx="${idx}">${esc(s)}</button>`
      ).join('')}</div>
      <div class="dp-sheet-wrap" id="dpSheetWrap"></div>
    `;
    const wrap = container.querySelector('#dpSheetWrap');
    const renderSheet = (idx) => {
      const ws = wb.Sheets[sheets[idx]];
      const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
      const maxRows = 500;
      const truncated = rows.length > maxRows;
      const slice = rows.slice(0, maxRows);
      const maxCols = slice.reduce((m, r) => Math.max(m, r.length), 0);
      if (!slice.length || !maxCols) {
        wrap.innerHTML = `<div class="dp-empty">该工作表为空</div>`;
        return;
      }
      let tbl = '<table class="dp-xlsx-table"><tbody>';
      slice.forEach((r, ri) => {
        tbl += ri === 0 ? '<tr class="dp-xlsx-head">' : '<tr>';
        tbl += `<td class="dp-row-num">${ri + 1}</td>`;
        for (let ci = 0; ci < maxCols; ci++) {
          const val = r[ci] == null ? '' : String(r[ci]);
          tbl += `<td>${esc(val)}</td>`;
        }
        tbl += '</tr>';
      });
      tbl += '</tbody></table>';
      if (truncated) tbl += `<div class="dp-trunc">仅预览前 ${maxRows} 行（共 ${rows.length} 行），下载后可查看完整表格</div>`;
      wrap.innerHTML = tbl;
    };
    renderSheet(0);
    container.querySelectorAll('.dp-stab').forEach(btn => {
      btn.onclick = () => {
        container.querySelectorAll('.dp-stab').forEach(b => b.classList.remove('on'));
        btn.classList.add('on');
        renderSheet(Number(btn.dataset.idx));
      };
    });
  }

  /* ==================== PowerPoint (.pptx) Renderer ==================== */
  async function renderPptx(buf, container, setCleanup, onTextReady) {
    const zip = parseZipCentralDir(buf);
    const parser = new DOMParser();
    const blobUrls = [];

    // Resolve ordered slide paths
    let slidePaths = [];
    const presXml = await zip.readEntryText('ppt/presentation.xml');
    const presRels = await zip.readEntryText('ppt/_rels/presentation.xml.rels');
    if (presXml && presRels) {
      const relMap = new Map();
      const relDoc = parser.parseFromString(presRels, 'application/xml');
      relDoc.querySelectorAll('Relationship').forEach(r => {
        const id = r.getAttribute('Id');
        let target = r.getAttribute('Target') || '';
        if (target.startsWith('/')) target = target.slice(1);
        else if (!target.startsWith('ppt/')) target = 'ppt/' + target.replace(/^\.\//, '');
        if (id) relMap.set(id, target);
      });
      const presDoc = parser.parseFromString(presXml, 'application/xml');
      const sldIds = presDoc.getElementsByTagNameNS('*', 'sldId');
      for (const el of sldIds) {
        const rid = el.getAttribute('r:id') || el.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
        if (rid && relMap.has(rid)) slidePaths.push(relMap.get(rid));
      }
    }
    if (!slidePaths.length) {
      slidePaths = [...zip.entries.keys()]
        .filter(k => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
        .sort((a, b) => Number(a.match(/(\d+)\.xml/)[1]) - Number(b.match(/(\d+)\.xml/)[1]));
    }
    if (!slidePaths.length) throw new Error('未在 PPTX 中找到幻灯片内容');

    const imgMime = (path) => {
      if (/\.png$/i.test(path)) return 'image/png';
      if (/\.gif$/i.test(path)) return 'image/gif';
      if (/\.webp$/i.test(path)) return 'image/webp';
      if (/\.svg$/i.test(path)) return 'image/svg+xml';
      return 'image/jpeg';
    };

    const slidesHtml = [];
    const allPlain = [];

    for (let idx = 0; idx < slidePaths.length; idx++) {
      const spath = slidePaths[idx];
      const xml = await zip.readEntryText(spath);
      if (!xml) continue;
      const doc = parser.parseFromString(xml, 'application/xml');

      // Load slide rels for embedded images
      const fname = spath.split('/').pop();
      const relPath = `ppt/slides/_rels/${fname}.rels`;
      const sRels = await zip.readEntryText(relPath);
      const mediaMap = new Map();
      if (sRels) {
        const rd = parser.parseFromString(sRels, 'application/xml');
        rd.querySelectorAll('Relationship').forEach(r => {
          const id = r.getAttribute('Id');
          const t = r.getAttribute('Target') || '';
          if (id && /media\//i.test(t)) {
            const norm = t.replace(/^\.\.\//, 'ppt/').replace(/^\//, '');
            mediaMap.set(id, norm);
          }
        });
      }

      // Extract text blocks grouped by paragraph
      const paragraphs = [];
      const pNodes = doc.getElementsByTagNameNS('*', 'p');
      for (const p of pNodes) {
        const tNodes = p.getElementsByTagNameNS('*', 't');
        let line = '';
        for (const t of tNodes) line += t.textContent || '';
        line = line.trim();
        if (line) paragraphs.push(line);
      }

      // Extract embedded images
      const imgs = [];
      const blips = doc.getElementsByTagNameNS('*', 'blip');
      const seenRids = new Set();
      for (const b of blips) {
        const rid = b.getAttribute('r:embed') || b.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'embed');
        if (!rid || seenRids.has(rid) || !mediaMap.has(rid)) continue;
        seenRids.add(rid);
        const mPath = mediaMap.get(rid);
        if (/\.(emf|wmf)$/i.test(mPath)) continue;
        try {
          const bytes = await zip.readEntryBytes(mPath);
          if (bytes && bytes.length) {
            const url = URL.createObjectURL(new Blob([bytes], { type: imgMime(mPath) }));
            blobUrls.push(url);
            imgs.push(url);
          }
        } catch {}
      }

      const title = paragraphs[0] || `第 ${idx + 1} 页`;
      const bodyParas = paragraphs.slice(1);
      allPlain.push(`--- 第 ${idx + 1} 页 ---\n` + paragraphs.join('\n'));

      slidesHtml.push(`
        <section class="dp-slide">
          <div class="dp-slide-head">
            <span class="dp-slide-badge">${idx + 1} / ${slidePaths.length}</span>
          </div>
          <h4 class="dp-slide-title serif">${esc(title)}</h4>
          ${bodyParas.length ? `<div class="dp-slide-body">${bodyParas.map(l => `<p>${esc(l)}</p>`).join('')}</div>` : ''}
          ${imgs.length ? `<div class="dp-slide-imgs">${imgs.map(u => `<img src="${u}" loading="lazy" alt="">`).join('')}</div>` : ''}
          ${!bodyParas.length && !imgs.length && !paragraphs.length ? `<div class="dp-slide-empty">（纯图形/空白页）</div>` : ''}
        </section>
      `);
    }

    container.innerHTML = `<div class="dp-slides">${slidesHtml.join('')}</div>`;
    if (onTextReady && allPlain.length) onTextReady(allPlain.join('\n\n'));
    setCleanup(() => { blobUrls.forEach(u => { try { URL.revokeObjectURL(u); } catch {} }); });
  }

  /* ==================== ZIP Archive Peek Renderer ==================== */
  async function renderZipPeek(buf, container, fmtSize, onExtractFile) {
    const zip = parseZipCentralDir(buf);
    const list = [...zip.entries.values()].filter(e => !e.isDir && !/^__MACOSX\//.test(e.name));
    if (!list.length) {
      container.innerHTML = `<div class="dp-empty">压缩包内没有文件</div>`;
      return;
    }
    container.innerHTML = `
      <div class="dp-paper dp-zip">
        <div class="dp-zip-head">压缩包内共 ${list.length} 个文件（点击可单独提取下载）</div>
        <div class="dp-zip-list">
          ${list.map((e, i) => `
            <button type="button" class="dp-zip-row" data-zi="${i}">
              <span class="dp-zip-name">${esc(e.name)}</span>
              <span class="dp-zip-sz">${esc(fmtSize ? fmtSize(e.uncompSize) : e.uncompSize + ' B')}</span>
            </button>
          `).join('')}
        </div>
      </div>
    `;
    container.querySelectorAll('[data-zi]').forEach(btn => {
      btn.onclick = async () => {
        const entry = list[Number(btn.dataset.zi)];
        try {
          const bytes = await zip.readEntryBytes(entry.name);
          if (!bytes) return;
          const baseName = entry.name.split('/').pop() || 'file';
          if (onExtractFile) onExtractFile(baseName, bytes);
        } catch (err) {
          alert('提取失败：' + err.message);
        }
      };
    });
  }

  /* ==================== Public Entry ==================== */
  function detectKind(name = '', mime = '') {
    const n = String(name || '');
    const m = String(mime || '');
    if (/\.pdf$/i.test(n) || /^application\/pdf$/i.test(m)) return 'pdf';
    if (/\.docx$/i.test(n) || /wordprocessingml/i.test(m)) return 'docx';
    if (/\.(xlsx|xls|csv)$/i.test(n) || /spreadsheetml|ms-excel/i.test(m)) return 'excel';
    if (/\.pptx$/i.test(n) || /presentationml/i.test(m)) return 'pptx';
    if (/\.(md|markdown)$/i.test(n)) return 'markdown';
    if (/\.zip$/i.test(n) || /^application\/(zip|x-zip-compressed)$/i.test(m)) return 'zip';
    if (/^image\/(jpeg|png|gif|webp|avif|bmp|svg\+xml)$/i.test(m) || /\.(jpe?g|png|gif|webp|avif|bmp|svg)$/i.test(n)) return 'image';
    if (/^video\//i.test(m) || /\.(mp4|webm|mov|m4v)$/i.test(n)) return 'video';
    if (/^audio\//i.test(m) || /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(n)) return 'audio';
    if (/^(text\/|application\/(json|xml|javascript))|\.(txt|json|js|ts|jsx|tsx|py|java|c|cpp|h|hpp|cs|go|rs|sh|bat|ps1|css|html|xml|yaml|yml|toml|ini|log|sql)$/i.test(n + ' ' + m)) return 'text';
    return 'other';
  }

  async function render({ url, name, mime, size, container, fmtSize, onTextReady, onCleanup, onDownload, onOpenExt }) {
    const kind = detectKind(name, mime);
    let cleanupFn = null;
    const setCleanup = (fn) => { cleanupFn = fn; if (onCleanup) onCleanup(fn); };

    if (kind === 'image') {
      container.innerHTML = `<div class="dp-media-stage"><img src="${esc(url)}" alt="${esc(name)}"></div>`;
      return kind;
    }
    if (kind === 'video') {
      container.innerHTML = `<div class="dp-media-stage"><video src="${esc(url)}" controls autoplay playsinline></video></div>`;
      return kind;
    }
    if (kind === 'audio') {
      container.innerHTML = `<div class="dp-media-stage"><audio class="pv-audio" src="${esc(url)}" controls autoplay></audio></div>`;
      return kind;
    }

    if (kind === 'other') {
      const ext = (name.includes('.') ? name.split('.').pop().toUpperCase().slice(0, 6) : 'FILE');
      const isLegacyOffice = /\.(doc|ppt)$/i.test(name);
      container.innerHTML = `
        <div class="dp-fallback-card">
          <div class="dp-fb-badge">${esc(ext)}</div>
          <h3 class="serif">${esc(name)}</h3>
          <p>${esc(fmtSize ? fmtSize(size) : '')}${isLegacyOffice ? ' · 旧版 Office 格式建议用本机应用打开' : ' · 该格式暂不支持内嵌预览'}</p>
          <div class="pd-pill-pair">
            <button type="button" class="pd-pill outlined" id="dpFbDl">下载到本地</button>
            <button type="button" class="pd-pill solid" id="dpFbOpen">用其他应用打开</button>
          </div>
        </div>
      `;
      container.querySelector('#dpFbDl').onclick = () => onDownload && onDownload();
      container.querySelector('#dpFbOpen').onclick = () => onOpenExt && onOpenExt();
      return kind;
    }

    if ((size || 0) > 60 * 1024 * 1024) {
      container.innerHTML = `<div class="dp-fallback-card"><h3 class="serif">文件较大（${esc(fmtSize ? fmtSize(size) : '')}）</h3><p>为避免内存占用过高，建议下载后用专业应用打开。</p></div>`;
      return kind;
    }

    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);

    if (kind === 'text' || kind === 'markdown') {
      const text = await res.text();
      if (onTextReady) onTextReady(text);
      if (kind === 'markdown') {
        container.innerHTML = `<article class="dp-paper dp-md">${renderMarkdown(text)}</article>`;
      } else {
        container.innerHTML = `<pre class="pv-text">${esc(text)}</pre>`;
      }
      return kind;
    }

    const buf = await res.arrayBuffer();
    if (kind === 'pdf') {
      await renderPdf(buf, container, setCleanup);
    } else if (kind === 'docx') {
      await renderDocx(buf, container, onTextReady);
    } else if (kind === 'excel') {
      await renderExcel(buf, name, container);
    } else if (kind === 'pptx') {
      await renderPptx(buf, container, setCleanup, onTextReady);
    } else if (kind === 'zip') {
      await renderZipPeek(buf, container, fmtSize, (baseName, bytes) => {
        const blobUrl = URL.createObjectURL(new Blob([bytes]));
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = baseName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
      });
    }
    return kind;
  }

  window.ArcDocPreview = { detectKind, render };
})();
