# Code Explainer

Point it at any project folder and an LLM (Claude, or any Anthropic-compatible API) reads the codebase, maps the information flow, and builds a **guided slide presentation** — each slide paired with the exact file and highlighted lines it's explaining.

## How it works

1. **Configure** — enter your API base URL (defaults to Anthropic), API key, and model in the UI. Settings are stored in your browser's `localStorage` only.
2. **Pick a folder** — type a path or use the built-in folder browser. A quick scan shows how many source files were found (binaries, lockfiles, `node_modules`, `.git`, etc. are skipped automatically).
3. **Analyze** — the server runs an agentic loop: the model receives the file tree, reads the files it needs through a `read_files` tool (with numbered lines), narrates its progress live, and finishes by calling `create_presentation`.
4. **Present** — step through slides with the arrow keys or buttons. When a slide discusses code, the right panel shows the file with the referenced lines highlighted and scrolled into view.

## Run it

```bash
npm install
npm start
```

Then open http://localhost:4321

## Presentation features

- ← / → / Space / PageUp / PageDown navigation, `Home`/`End` to jump, `O` for the slide overview drawer
- Syntax highlighting (highlight.js) with line numbers and highlighted ranges
- Markdown slide content (marked)
- Export / import presentations as JSON; the last presentation is remembered

## Notes

- The API key never leaves your machine except to the endpoint you configure.
- Default model is `claude-opus-4-8`; any model your endpoint serves works (free-text field).
- Large projects: the scanner lists up to 3000 files, and the model is instructed to read selectively.
