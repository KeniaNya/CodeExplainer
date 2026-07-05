import hljs from '/vendor/hljs.js';
import { marked } from '/vendor/marked/lib/marked.esm.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

const state = {
  config: loadJSON('ce-config') || {},
  presentation: null, // { title, subtitle, slides, folder }
  slideIndex: 0,
  fileCache: new Map(),
  analyzeAbort: null,
  modalPath: '',
};

function loadJSON(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function saveJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// View switching
// ---------------------------------------------------------------------------

const VIEWS = ['view-setup', 'view-progress', 'view-pres'];

function showView(name) {
  for (const v of VIEWS) $(v).hidden = v !== name;
  const inPres = name === 'view-pres';
  $('btn-overview').hidden = !inPres;
  $('btn-export').hidden = !inPres;
  $('btn-new').hidden = !inPres;
  if (!inPres) {
    $('overview-drawer').hidden = true;
    $('topbar-center').textContent = '';
  }
}

// ---------------------------------------------------------------------------
// Setup view
// ---------------------------------------------------------------------------

function initSetup() {
  const cfg = state.config;
  $('cfg-baseurl').value = cfg.baseUrl || '';
  $('cfg-apikey').value = cfg.apiKey || '';
  $('cfg-model').value = cfg.model || 'claude-opus-4-8';
  $('cfg-maxtokens').value = cfg.maxTokens || 16000;
  $('folder-input').value = cfg.lastFolder || '';

  const saved = loadJSON('ce-presentation');
  if (saved && saved.slides) $('btn-resume').hidden = false;
}

function collectConfig() {
  const config = {
    baseUrl: $('cfg-baseurl').value.trim(),
    apiKey: $('cfg-apikey').value.trim(),
    model: $('cfg-model').value.trim() || 'claude-opus-4-8',
    maxTokens: parseInt($('cfg-maxtokens').value, 10) || 16000,
    lastFolder: $('folder-input').value.trim(),
  };
  state.config = config;
  saveJSON('ce-config', config);
  return config;
}

$('btn-showkey').addEventListener('click', () => {
  const el = $('cfg-apikey');
  el.type = el.type === 'password' ? 'text' : 'password';
});

$('brand').addEventListener('click', () => showView('view-setup'));
$('btn-new').addEventListener('click', () => showView('view-setup'));

$('btn-resume').addEventListener('click', () => {
  const saved = loadJSON('ce-presentation');
  if (saved && saved.slides) openPresentation(saved);
});

$('import-file').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!data.slides) throw new Error('Not a Code Explainer presentation (missing "slides").');
    openPresentation(data);
  } catch (err) {
    setSetupError(`Import failed: ${err.message}`);
  }
  event.target.value = '';
});

function setSetupError(message) {
  const el = $('setup-error');
  el.textContent = message || '';
  el.hidden = !message;
}

// Quick scan preview when a folder is chosen / typed
let scanTimer = null;
$('folder-input').addEventListener('input', () => {
  clearTimeout(scanTimer);
  scanTimer = setTimeout(scanPreview, 600);
});

async function scanPreview() {
  const folder = $('folder-input').value.trim();
  const box = $('scan-result');
  if (!folder) { box.hidden = true; return; }
  try {
    const res = await fetch('/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Scan failed');
    box.className = 'scan-result ok';
    box.innerHTML =
      `&#10003; <strong>${data.fileCount}</strong> source files (${data.totalSizeHuman})` +
      (data.truncated ? ' — large project, listing truncated' : '') +
      `<div class="files-sample">${data.sample.map(escapeHtml).join(' &middot; ')}</div>`;
    box.hidden = false;
  } catch (err) {
    box.className = 'scan-result err';
    box.textContent = err.message;
    box.hidden = false;
  }
}

// ---------------------------------------------------------------------------
// Folder browse modal
// ---------------------------------------------------------------------------

$('btn-browse').addEventListener('click', () => {
  $('modal-backdrop').hidden = false;
  browseTo($('folder-input').value.trim() || '');
});
$('btn-modal-close').addEventListener('click', () => { $('modal-backdrop').hidden = true; });
$('modal-backdrop').addEventListener('click', (e) => {
  if (e.target === $('modal-backdrop')) $('modal-backdrop').hidden = true;
});

async function browseTo(target) {
  try {
    const res = await fetch(`/api/browse?path=${encodeURIComponent(target)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Cannot browse');
    state.modalPath = data.path;
    state.modalParent = data.parent;
    state.modalHome = data.home || state.modalHome;
    $('modal-path').value = data.path || '(drives)';
    const list = $('dir-list');
    list.innerHTML = '';
    if (data.dirs.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'No subfolders';
      list.appendChild(li);
    }
    for (const dir of data.dirs) {
      const li = document.createElement('li');
      li.textContent = dir;
      li.addEventListener('click', () => {
        browseTo(data.isRoot ? dir : joinPath(data.path, dir));
      });
      list.appendChild(li);
    }
  } catch (err) {
    $('dir-list').innerHTML = `<li class="empty">${escapeHtml(err.message)}</li>`;
  }
}

function joinPath(base, name) {
  const sep = base.includes('\\') || /^[A-Za-z]:/.test(base) ? '\\' : '/';
  return base.endsWith(sep) ? base + name : base + sep + name;
}

$('btn-up').addEventListener('click', () => browseTo(state.modalParent || ''));
$('btn-home').addEventListener('click', () => browseTo(state.modalHome || ''));
$('btn-go').addEventListener('click', () => browseTo($('modal-path').value.trim()));
$('modal-path').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') browseTo($('modal-path').value.trim());
});
$('btn-select-folder').addEventListener('click', () => {
  if (state.modalPath) {
    $('folder-input').value = state.modalPath;
    scanPreview();
  }
  $('modal-backdrop').hidden = true;
});

// ---------------------------------------------------------------------------
// Analysis (SSE over fetch)
// ---------------------------------------------------------------------------

$('btn-start').addEventListener('click', startAnalysis);
$('btn-cancel').addEventListener('click', () => {
  if (state.analyzeAbort) state.analyzeAbort.abort();
  showView('view-setup');
});

async function startAnalysis() {
  setSetupError('');
  const config = collectConfig();
  const folder = $('folder-input').value.trim();
  if (!config.apiKey) return setSetupError('Please enter your API key.');
  if (!folder) return setSetupError('Please choose a project folder.');

  showView('view-progress');
  const log = $('log');
  log.innerHTML = '';
  const spinner = document.querySelector('.spinner');
  if (spinner) { spinner.style.animationPlayState = 'running'; spinner.style.opacity = '1'; }
  $('progress-title').textContent = 'Analyzing codebase…';
  $('progress-sub').textContent = 'The model is exploring your files and taking notes.';
  let narrationEl = null;

  const addStatus = (text) => {
    narrationEl = null;
    const div = document.createElement('div');
    div.className = 'status';
    div.textContent = text;
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
  };
  const addNarration = (text) => {
    if (!narrationEl) {
      narrationEl = document.createElement('div');
      narrationEl.className = 'narration';
      log.appendChild(narrationEl);
    }
    narrationEl.textContent += text;
    log.scrollTop = log.scrollHeight;
  };
  const addFinal = (cls, text) => {
    const div = document.createElement('div');
    div.className = cls;
    div.textContent = text;
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
  };

  const abort = new AbortController();
  state.analyzeAbort = abort;

  try {
    const res = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder, config }),
      signal: abort.signal,
    });
    if (!res.ok || !res.body) throw new Error(`Server error (${res.status})`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finished = false;

    while (!finished) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const chunk = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          let event;
          try { event = JSON.parse(line.slice(6)); } catch { continue; }
          if (event.type === 'status') addStatus(event.message);
          else if (event.type === 'text') addNarration(event.text);
          else if (event.type === 'error') {
            addFinal('err', `Error: ${event.message}`);
            finishProgress('Analysis failed', 'See the error below. Adjust your settings and try again.');
            finished = true;
          } else if (event.type === 'done') {
            addFinal('ok', 'Presentation ready!');
            finishProgress('Done', 'Opening your presentation…');
            finished = true;
            const pres = { ...event.presentation, folder: event.folder };
            saveJSON('ce-presentation', pres);
            setTimeout(() => openPresentation(pres), 500);
          }
        }
      }
    }
    if (!finished) {
      addFinal('err', 'The connection closed before the presentation was finished.');
      finishProgress('Connection lost', 'The stream ended unexpectedly. Try again.');
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      addFinal('err', `Error: ${err.message}`);
      finishProgress('Analysis failed', 'A network error occurred. Try again.');
    }
  } finally {
    state.analyzeAbort = null;
  }
}

function finishProgress(title, sub) {
  const spinner = document.querySelector('.spinner');
  if (spinner) spinner.style.animationPlayState = 'paused';
  if (spinner) spinner.style.opacity = '0.35';
  $('progress-title').textContent = title;
  $('progress-sub').textContent = sub;
}

// ---------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------

function openPresentation(pres) {
  state.presentation = pres;
  state.slideIndex = 0;
  state.fileCache.clear();
  buildOverview();
  showView('view-pres');
  renderSlide(0);
}

function buildOverview() {
  const list = $('overview-list');
  list.innerHTML = '';
  state.presentation.slides.forEach((slide, i) => {
    const li = document.createElement('li');
    li.textContent = slide.title;
    li.addEventListener('click', () => {
      renderSlide(i);
      $('overview-drawer').hidden = true;
    });
    list.appendChild(li);
  });
}

function renderSlide(index) {
  const pres = state.presentation;
  if (!pres) return;
  const total = pres.slides.length;
  state.slideIndex = Math.max(0, Math.min(index, total - 1));
  const slide = pres.slides[state.slideIndex];

  $('topbar-center').textContent = pres.title + (pres.subtitle ? ` — ${pres.subtitle}` : '');
  $('slide-kicker').textContent = `Slide ${state.slideIndex + 1} of ${total}`;
  $('slide-title').textContent = slide.title;
  $('slide-content').innerHTML = marked.parse(slide.content || '');
  $('slide-content').querySelectorAll('pre code').forEach((el) => {
    try { hljs.highlightElement(el); } catch { /* ignore */ }
  });
  $('slide-panel').scrollTop = 0;

  $('slide-counter').textContent = `${state.slideIndex + 1} / ${total}`;
  $('progress-fill').style.width = `${((state.slideIndex + 1) / total) * 100}%`;
  $('btn-prev').disabled = state.slideIndex === 0;
  $('btn-next').disabled = state.slideIndex === total - 1;

  [...$('overview-list').children].forEach((li, i) => {
    li.classList.toggle('active', i === state.slideIndex);
  });

  const layout = $('pres-layout');
  if (slide.file) {
    layout.classList.remove('no-code');
    renderCode(slide);
  } else {
    layout.classList.add('no-code');
  }
}

async function renderCode(slide) {
  const container = $('code-content');
  $('code-filename').textContent = slide.file;
  const ranges = (slide.highlights || []).slice();
  $('code-lines-label').textContent = ranges.length
    ? 'lines ' + ranges.map((r) => (r.start === r.end ? r.start : `${r.start}–${r.end}`)).join(', ')
    : '';
  container.innerHTML = '<div class="code-msg">Loading&hellip;</div>';

  const requestedFile = slide.file;
  let text;
  try {
    text = await getFile(state.presentation.folder, slide.file);
  } catch (err) {
    if (state.presentation.slides[state.slideIndex].file === requestedFile) {
      container.innerHTML = `<div class="code-msg">Could not load ${escapeHtml(slide.file)}: ${escapeHtml(err.message)}</div>`;
    }
    return;
  }
  // A newer slide may have been rendered while we were fetching
  if (state.presentation.slides[state.slideIndex].file !== requestedFile) return;

  const lines = highlightToLines(text, slide.file);
  const total = lines.length;
  const isHl = (n) => ranges.some((r) => n >= r.start && n <= Math.min(r.end, total));

  const html = lines
    .map((lineHtml, i) => {
      const n = i + 1;
      return `<div class="cl${isHl(n) ? ' hl' : ''}" data-n="${n}"><span class="ln">${n}</span><span class="lc">${lineHtml || '&nbsp;'}</span></div>`;
    })
    .join('');
  container.innerHTML = html;

  const first = container.querySelector('.cl.hl');
  const scroll = $('code-scroll');
  if (first) {
    scroll.scrollTop = Math.max(0, first.offsetTop - scroll.clientHeight * 0.3);
  } else {
    scroll.scrollTop = 0;
  }
}

async function getFile(folder, rel) {
  const key = `${folder}::${rel}`;
  if (state.fileCache.has(key)) return state.fileCache.get(key);
  const res = await fetch(`/api/file?folder=${encodeURIComponent(folder)}&path=${encodeURIComponent(rel)}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'fetch failed');
  state.fileCache.set(key, data.content);
  return data.content;
}

// ---------------------------------------------------------------------------
// Syntax highlighting helpers
// ---------------------------------------------------------------------------

const EXT_LANG = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript', py: 'python', rb: 'ruby', go: 'go',
  rs: 'rust', java: 'java', kt: 'kotlin', cs: 'csharp', cpp: 'cpp', cc: 'cpp',
  cxx: 'cpp', c: 'c', h: 'c', hpp: 'cpp', php: 'php', swift: 'swift',
  html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', css: 'css', scss: 'scss',
  less: 'less', json: 'json', yml: 'yaml', yaml: 'yaml', toml: 'ini',
  ini: 'ini', md: 'markdown', sh: 'bash', bash: 'bash', zsh: 'bash',
  ps1: 'powershell', bat: 'dos', cmd: 'dos', sql: 'sql', vue: 'xml',
  dart: 'dart', lua: 'lua', r: 'r', pl: 'perl', ex: 'elixir', exs: 'elixir',
  scala: 'scala', gradle: 'gradle', dockerfile: 'dockerfile', tf: 'ini',
};

function languageFor(filename) {
  const base = filename.split('/').pop().toLowerCase();
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  const ext = base.includes('.') ? base.split('.').pop() : '';
  const lang = EXT_LANG[ext];
  return lang && hljs.getLanguage(lang) ? lang : null;
}

/**
 * Highlight full text, then split into per-line HTML while keeping
 * multi-line spans (comments, strings) intact by re-opening open tags
 * at the start of each line.
 */
function highlightToLines(text, filename) {
  const lang = languageFor(filename);
  let highlighted;
  try {
    highlighted = lang
      ? hljs.highlight(text, { language: lang, ignoreIllegals: true }).value
      : hljs.highlightAuto(text).value;
  } catch {
    highlighted = escapeHtml(text);
  }

  const lines = highlighted.split('\n');
  const result = [];
  const openTags = [];
  const tagRe = /<span[^>]*>|<\/span>/g;

  for (const line of lines) {
    result.push(openTags.join('') + line + '</span>'.repeat(openTags.length));
    let match;
    tagRe.lastIndex = 0;
    while ((match = tagRe.exec(line)) !== null) {
      if (match[0] === '</span>') openTags.pop();
      else openTags.push(match[0]);
    }
  }
  return result;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Navigation + shortcuts
// ---------------------------------------------------------------------------

$('btn-prev').addEventListener('click', () => renderSlide(state.slideIndex - 1));
$('btn-next').addEventListener('click', () => renderSlide(state.slideIndex + 1));

$('btn-overview').addEventListener('click', () => {
  $('overview-drawer').hidden = !$('overview-drawer').hidden;
});

$('btn-export').addEventListener('click', () => {
  const pres = state.presentation;
  if (!pres) return;
  const blob = new Blob([JSON.stringify(pres, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${(pres.title || 'presentation').replace(/[^\w-]+/g, '_')}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});

document.addEventListener('keydown', (e) => {
  if ($('view-pres').hidden) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') {
    e.preventDefault();
    renderSlide(state.slideIndex + 1);
  } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
    e.preventDefault();
    renderSlide(state.slideIndex - 1);
  } else if (e.key === 'Home') {
    renderSlide(0);
  } else if (e.key === 'End') {
    renderSlide(state.presentation.slides.length - 1);
  } else if (e.key.toLowerCase() === 'o') {
    $('overview-drawer').hidden = !$('overview-drawer').hidden;
  } else if (e.key === 'Escape') {
    $('overview-drawer').hidden = true;
  }
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

initSetup();
if ($('folder-input').value.trim()) scanPreview();
showView('view-setup');
