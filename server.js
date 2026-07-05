'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Anthropic } = require('@anthropic-ai/sdk');

const app = express();
const PORT = process.env.PORT || 4321;

app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/vendor/highlight.js', express.static(path.join(__dirname, 'node_modules', 'highlight.js')));
app.use('/vendor/marked', express.static(path.join(__dirname, 'node_modules', 'marked')));

// ---------------------------------------------------------------------------
// Codebase scanning
// ---------------------------------------------------------------------------

const IGNORE_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', '.next', '.nuxt',
  '__pycache__', '.venv', 'venv', 'env', '.idea', '.vs', '.vscode', 'bin', 'obj',
  'target', 'coverage', '.pytest_cache', '.mypy_cache', '.gradle', '.dart_tool',
  'Pods', 'DerivedData', '.terraform', 'bower_components', '.cache',
]);

const SKIP_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.icns', '.svgz',
  '.exe', '.dll', '.so', '.dylib', '.a', '.o', '.obj', '.class', '.jar', '.pyc',
  '.zip', '.tar', '.gz', '.bz2', '.7z', '.rar', '.pdf', '.doc', '.docx', '.xls',
  '.xlsx', '.ppt', '.pptx', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.ogg', '.avi', '.mov', '.mkv', '.flac', '.webm',
  '.db', '.sqlite', '.sqlite3', '.bin', '.dat', '.pak', '.wasm', '.psd', '.ai',
]);

const SKIP_FILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'composer.lock',
  'poetry.lock', 'Cargo.lock', 'Gemfile.lock', 'go.sum', '.ds_store',
]);

const MAX_FILES = 3000;
const MAX_DEPTH = 14;

function scanFolder(root) {
  const files = []; // { path (posix relative), size }
  let truncated = false;

  function walk(dir, rel, depth) {
    if (truncated || depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= MAX_FILES) { truncated = true; return; }
      const name = entry.name;
      if (name.startsWith('.') && (entry.isDirectory() && name !== '.github')) continue;
      const relPath = rel ? `${rel}/${name}` : name;
      if (entry.isDirectory()) {
        if (IGNORE_DIRS.has(name.toLowerCase())) continue;
        walk(path.join(dir, name), relPath, depth + 1);
      } else if (entry.isFile()) {
        const lower = name.toLowerCase();
        if (SKIP_FILES.has(lower)) continue;
        const ext = path.extname(lower);
        if (SKIP_EXTENSIONS.has(ext)) continue;
        if (lower.endsWith('.min.js') || lower.endsWith('.min.css') || lower.endsWith('.map')) continue;
        let size = 0;
        try { size = fs.statSync(path.join(dir, name)).size; } catch { continue; }
        if (size > 2 * 1024 * 1024) continue; // skip huge files entirely
        files.push({ path: relPath, size });
      }
    }
  }

  walk(root, '', 0);
  return { files, truncated };
}

function humanSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function resolveInside(root, relPath) {
  const resolved = path.resolve(root, relPath);
  const normalRoot = path.resolve(root);
  if (resolved !== normalRoot && !resolved.startsWith(normalRoot + path.sep)) return null;
  return resolved;
}

// ---------------------------------------------------------------------------
// Folder browsing (for the folder picker UI)
// ---------------------------------------------------------------------------

app.get('/api/browse', (req, res) => {
  const requested = (req.query.path || '').toString();

  if (!requested) {
    // List roots: drive letters on Windows, "/" elsewhere
    if (process.platform === 'win32') {
      const drives = [];
      for (let c = 65; c <= 90; c++) {
        const letter = String.fromCharCode(c) + ':\\';
        try { fs.readdirSync(letter); drives.push(letter); } catch { /* not present */ }
      }
      return res.json({ path: '', parent: null, dirs: drives, isRoot: true, home: os.homedir() });
    }
    return res.json({ path: '', parent: null, dirs: ['/'], isRoot: true, home: os.homedir() });
  }

  try {
    const target = path.resolve(requested);
    const entries = fs.readdirSync(target, { withFileTypes: true });
    const dirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !IGNORE_DIRS.has(e.name.toLowerCase()))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
    const fileCount = entries.filter((e) => e.isFile()).length;
    const parent = path.dirname(target);
    res.json({
      path: target,
      parent: parent === target ? '' : parent,
      dirs,
      fileCount,
      isRoot: false,
    });
  } catch (err) {
    res.status(400).json({ error: `Cannot read folder: ${err.message}` });
  }
});

// ---------------------------------------------------------------------------
// Scan preview + file serving
// ---------------------------------------------------------------------------

app.post('/api/scan', (req, res) => {
  const folder = (req.body.folder || '').toString();
  if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
    return res.status(400).json({ error: 'Folder does not exist or is not a directory.' });
  }
  const { files, truncated } = scanFolder(folder);
  const totalSize = files.reduce((sum, f) => sum + f.size, 0);
  res.json({
    ok: true,
    folder: path.resolve(folder),
    fileCount: files.length,
    totalSize,
    totalSizeHuman: humanSize(totalSize),
    truncated,
    sample: files.slice(0, 12).map((f) => f.path),
  });
});

app.get('/api/file', (req, res) => {
  const folder = (req.query.folder || '').toString();
  const rel = (req.query.path || '').toString();
  if (!folder || !rel) return res.status(400).json({ error: 'folder and path are required' });
  const abs = resolveInside(folder, rel);
  if (!abs) return res.status(400).json({ error: 'Path escapes the project folder' });
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return res.status(400).json({ error: 'Not a file' });
    const MAX = 1024 * 1024;
    let content = fs.readFileSync(abs, 'utf8');
    let truncated = false;
    if (content.length > MAX) { content = content.slice(0, MAX); truncated = true; }
    res.json({ content, truncated });
  } catch (err) {
    res.status(404).json({ error: `Cannot read file: ${err.message}` });
  }
});

// ---------------------------------------------------------------------------
// LLM analysis: agentic loop streamed to the client via SSE
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are Code Explainer, an expert software architect who studies unfamiliar codebases and teaches them to other developers.

You will be given the file tree of a project. Your job has two phases:

PHASE 1 — EXPLORE. Use the read_files tool to read the files you need. Work like a senior engineer doing a code walkthrough prep:
- Start with entry points, manifests, and configuration (package.json, main/index files, setup.py, go.mod, etc.) to understand what the project is and how it starts.
- Then follow the information flow: trace how data/control moves from the entry point through the core modules to the outputs.
- Read the files that carry the core logic. Skip generated code, boilerplate and assets.
- Take mental notes on: purpose, architecture, key modules and their responsibilities, the main data/control flow, notable design decisions, and gotchas.
- Be selective: read at most ~12 files per tool call and stop exploring once you genuinely understand how the system works. You do not need to read every file.

PHASE 2 — PRESENT. Call the create_presentation tool exactly once with a complete presentation. Requirements:
- 10 to 35 slides forming a narrative arc: (1) what the project is and does, (2) high-level architecture / how the pieces fit, (3) the entry point and startup, (4) a step-by-step walkthrough of the main flow(s) through the code — this is the heart of the presentation, trace real execution paths across multiple slides, (5) the key modules/subsystems in more detail, (6) data structures and how information flows between components, (7) noteworthy patterns, gotchas or design decisions, (8) a closing summary / mental model recap.
- Each slide's content is Markdown: short paragraphs and bullet points, 60–180 words. Bold the key terms. Use \`inline code\` for identifiers. Explain in plain language — the audience is a developer seeing this codebase for the first time.
- Whenever a slide discusses specific code, set "file" to the exact relative path (as it appears in the file tree) and "highlights" to the exact 1-based line ranges you are talking about. The UI will display that file with those lines highlighted, so the highlights must match the numbered content you read. Most slides should point at code.
- Slides without a file (intro, architecture overview, summary) are fine — use them for the big-picture moments. For architecture overviews you may include a small ASCII diagram in a fenced code block.
- Never invent files or line numbers. Only reference files you actually read, with line numbers taken from the numbered output of read_files.

Narrate briefly as you work (one or two sentences between tool calls about what you learned or what you'll look at next) — the user sees this narration as live progress.`;

const TOOLS = [
  {
    name: 'read_files',
    description:
      'Read the contents of one or more source files from the project. Returns each file with 1-based line numbers. Use the exact relative paths from the file tree. Maximum 12 files per call.',
    input_schema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relative paths from the project root, exactly as listed in the file tree.',
        },
      },
      required: ['paths'],
    },
  },
  {
    name: 'create_presentation',
    description:
      'Create the final step-by-step presentation that explains the codebase. Call this exactly once, after you have finished exploring.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Presentation title (usually the project name).' },
        subtitle: { type: 'string', description: 'One-line description of the project.' },
        slides: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short slide title.' },
              content: { type: 'string', description: 'Slide body in Markdown (60–180 words).' },
              file: {
                type: 'string',
                description: 'Optional: relative path of the file to display next to this slide.',
              },
              highlights: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    start: { type: 'integer', description: '1-based first line of the range.' },
                    end: { type: 'integer', description: '1-based last line of the range (inclusive).' },
                  },
                  required: ['start', 'end'],
                },
                description: 'Optional: line ranges to highlight in the displayed file.',
              },
            },
            required: ['title', 'content'],
          },
        },
      },
      required: ['title', 'slides'],
    },
  },
];

const MAX_READ_FILES_PER_CALL = 12;
const MAX_FILE_CHARS = 160 * 1024;
const MAX_ITERATIONS = 40;

function numberedContent(text) {
  const lines = text.split('\n');
  const width = String(lines.length).length;
  return lines.map((l, i) => `${String(i + 1).padStart(width)}| ${l}`).join('\n');
}

function readFilesTool(root, fileSet, paths) {
  const parts = [];
  const list = Array.isArray(paths) ? paths.slice(0, MAX_READ_FILES_PER_CALL) : [];
  if (Array.isArray(paths) && paths.length > MAX_READ_FILES_PER_CALL) {
    parts.push(`NOTE: only the first ${MAX_READ_FILES_PER_CALL} of ${paths.length} requested files were read.`);
  }
  for (const p of list) {
    const rel = String(p).replace(/\\/g, '/').replace(/^\.\//, '');
    const abs = resolveInside(root, rel);
    if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      parts.push(`=== ${rel} ===\nERROR: file not found. Use exact paths from the file tree.`);
      continue;
    }
    try {
      let text = fs.readFileSync(abs, 'utf8');
      let note = '';
      if (text.length > MAX_FILE_CHARS) {
        text = text.slice(0, MAX_FILE_CHARS);
        note = `\n... [TRUNCATED at ${MAX_FILE_CHARS} characters — the file continues beyond this point]`;
      }
      parts.push(`=== ${rel} ===\n${numberedContent(text)}${note}`);
      if (!fileSet.has(rel)) fileSet.add(rel);
    } catch (err) {
      parts.push(`=== ${rel} ===\nERROR reading file: ${err.message}`);
    }
  }
  return parts.join('\n\n');
}

function validatePresentation(input, root) {
  if (!input || typeof input !== 'object') throw new Error('Presentation input is not an object');
  const title = String(input.title || 'Code Explainer').slice(0, 200);
  const subtitle = input.subtitle ? String(input.subtitle).slice(0, 400) : '';
  if (!Array.isArray(input.slides) || input.slides.length === 0) {
    throw new Error('Presentation has no slides');
  }
  const slides = input.slides.slice(0, 60).map((s) => {
    const slide = {
      title: String(s.title || 'Untitled').slice(0, 200),
      content: String(s.content || ''),
    };
    if (s.file) {
      const rel = String(s.file).replace(/\\/g, '/').replace(/^\.\//, '');
      const abs = resolveInside(root, rel);
      if (abs && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        slide.file = rel;
        if (Array.isArray(s.highlights)) {
          slide.highlights = s.highlights
            .filter((h) => h && Number.isFinite(+h.start) && Number.isFinite(+h.end))
            .map((h) => ({ start: Math.max(1, Math.floor(+h.start)), end: Math.max(1, Math.floor(+h.end)) }))
            .map((h) => (h.end < h.start ? { start: h.end, end: h.start } : h))
            .slice(0, 10);
        }
      }
    }
    return slide;
  });
  return { title, subtitle, slides };
}

app.post('/api/analyze', async (req, res) => {
  const folder = (req.body.folder || '').toString();
  const config = req.body.config || {};

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (type, data = {}) => {
    if (res.writableEnded) return;
    res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);
  };

  // Heartbeat: SSE comment lines keep the connection alive through proxies
  // during long, quiet model calls (tool-use turns often stream little text).
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, 15000);

  const abort = new AbortController();
  let clientClosed = false;
  // NOTE: listen on the RESPONSE, not the request. `req` emits 'close' as soon
  // as Express finishes reading the POST body — which would abort the analysis
  // the instant it starts. `res` 'close' only fires when the response finishes
  // (writableEnded true — normal) or the client actually disconnects mid-stream.
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
      abort.abort();
    }
  });

  try {
    if (!config.apiKey) throw new Error('No API key configured.');
    if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
      throw new Error('Folder does not exist or is not a directory.');
    }
    const root = path.resolve(folder);

    send('status', { message: `Scanning ${root} ...` });
    const { files, truncated } = scanFolder(root);
    if (files.length === 0) throw new Error('No readable source files found in that folder.');
    const fileSet = new Set(files.map((f) => f.path));
    send('status', {
      message: `Found ${files.length} files (${humanSize(files.reduce((a, f) => a + f.size, 0))})${truncated ? ' — listing truncated' : ''}.`,
    });

    const treeText = files.map((f) => `${f.path} (${humanSize(f.size)})`).join('\n');

    let readme = '';
    for (const candidate of ['README.md', 'readme.md', 'README.rst', 'README.txt', 'README']) {
      if (fileSet.has(candidate)) {
        try {
          readme = fs.readFileSync(path.join(root, candidate), 'utf8').slice(0, 20 * 1024);
          readme = `\n\nThe project README (${candidate}) for context:\n<readme>\n${readme}\n</readme>`;
        } catch { /* ignore */ }
        break;
      }
    }

    const client = new Anthropic({
      apiKey: config.apiKey,
      baseURL: config.baseUrl || undefined,
      timeout: 10 * 60 * 1000,
      maxRetries: 2,
    });
    const model = config.model || 'claude-opus-4-8';
    const maxTokens = Math.min(Math.max(parseInt(config.maxTokens, 10) || 16000, 4000), 64000);

    const messages = [
      {
        role: 'user',
        content: `Analyze the codebase in "${path.basename(root)}" and build the presentation.\n\nFile tree (${files.length} files${truncated ? ', truncated' : ''}):\n<file_tree>\n${treeText}\n</file_tree>${readme}\n\nBegin Phase 1 now: explore the code with read_files, then finish with create_presentation.`,
      },
    ];

    send('status', { message: `Starting analysis with ${model} ...` });

    let presentation = null;
    let nudges = 0;

    for (let iteration = 0; iteration < MAX_ITERATIONS && !presentation; iteration++) {
      const stream = client.messages.stream(
        {
          model,
          max_tokens: maxTokens,
          system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
          tools: TOOLS,
          messages,
        },
        { signal: abort.signal },
      );

      stream.on('text', (delta) => send('text', { text: delta }));

      const message = await stream.finalMessage();
      messages.push({ role: 'assistant', content: message.content });

      if (message.stop_reason === 'refusal') {
        throw new Error('The model refused to process this request.');
      }

      const toolUses = message.content.filter((b) => b.type === 'tool_use');

      if (message.stop_reason === 'max_tokens') {
        send('status', { message: 'Response hit the token limit — asking the model to continue more concisely.' });
        messages.push({
          role: 'user',
          content:
            'Your last response was cut off by the token limit. Continue, but be more concise. If you were building the presentation, call create_presentation again with slightly shorter slide contents.',
        });
        continue;
      }

      if (toolUses.length === 0) {
        if (nudges >= 2) throw new Error('The model finished without creating a presentation.');
        nudges++;
        messages.push({
          role: 'user',
          content: 'You have not called create_presentation yet. If you understand the codebase, call create_presentation now with the full slide deck. Otherwise continue exploring with read_files.',
        });
        continue;
      }

      const toolResults = [];
      for (const tool of toolUses) {
        if (tool.name === 'read_files') {
          const paths = (tool.input && tool.input.paths) || [];
          send('status', {
            message: `Reading ${paths.length} file${paths.length === 1 ? '' : 's'}: ${paths.slice(0, 4).join(', ')}${paths.length > 4 ? ` (+${paths.length - 4} more)` : ''}`,
          });
          toolResults.push({
            type: 'tool_result',
            tool_use_id: tool.id,
            content: readFilesTool(root, fileSet, paths),
          });
        } else if (tool.name === 'create_presentation') {
          send('status', { message: 'Building the presentation ...' });
          try {
            presentation = validatePresentation(tool.input, root);
          } catch (err) {
            toolResults.push({
              type: 'tool_result',
              tool_use_id: tool.id,
              content: `Presentation rejected: ${err.message}. Fix the issue and call create_presentation again.`,
              is_error: true,
            });
            continue;
          }
          toolResults.push({ type: 'tool_result', tool_use_id: tool.id, content: 'Presentation accepted.' });
        } else {
          toolResults.push({
            type: 'tool_result',
            tool_use_id: tool.id,
            content: `Unknown tool: ${tool.name}`,
            is_error: true,
          });
        }
      }

      if (presentation) break;
      messages.push({ role: 'user', content: toolResults });
    }

    if (!presentation) throw new Error('Analysis ended without a presentation (iteration limit reached).');

    send('done', { presentation, folder: root });
  } catch (err) {
    if (clientClosed) {
      // The browser genuinely disconnected — nothing to report to.
      console.error('[analyze] client disconnected during analysis:', err && err.message);
    } else {
      // A real failure (bad endpoint, auth, model error, etc.). Always log it
      // server-side and surface a useful message to the client.
      console.error('[analyze] error:', err);
      send('error', { message: describeError(err) });
    }
  } finally {
    clearInterval(heartbeat);
    res.end();
  }
});

function describeError(err) {
  if (!err) return 'Unknown error.';
  const status = err.status || (err.response && err.response.status);
  const apiMsg = (err.error && err.error.error && err.error.error.message) || err.message;
  let msg = apiMsg || String(err);
  if (status === 401 || status === 403) {
    msg = `Authentication failed (HTTP ${status}). Check your API key. — ${msg}`;
  } else if (status === 404) {
    msg = `Not found (HTTP 404). Check the Base URL and model name — some endpoints need the URL without a trailing /v1. — ${msg}`;
  } else if (status === 400) {
    msg = `Bad request (HTTP 400). The endpoint may not support tool use or the cache_control / system format this app sends. — ${msg}`;
  } else if (status === 429) {
    msg = `Rate limited (HTTP 429). — ${msg}`;
  } else if (status) {
    msg = `HTTP ${status}: ${msg}`;
  } else if (err.code) {
    msg = `${err.code}: ${msg}`;
  }
  return msg;
}

app.listen(PORT, () => {
  console.log(`Code Explainer running at http://localhost:${PORT}`);
});
