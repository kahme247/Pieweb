# Pieweb

A browser workspace for the [Pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent).

Pieweb gives Pi a proper home in the browser: a sidebar of workspaces and saved sessions, a deck of up to six panes so several agent sessions can run side by side, live transcripts with tool cards and diffs, and full pages for the Pi panel, packages, extensions, terminal, and settings. It talks to Pi through the official SDK — sessions are created from your own Pi defaults, so your providers, models, skills, templates, and MCP servers come with you. Nothing is hardcoded and no credentials are stored by Pieweb itself.

## Quick start

Requires Node.js 24 or newer.

```sh
npm install
npm run build
npm start
```

Then open <http://127.0.0.1:4318>. The server binds loopback only (`HOST`/`PORT` override); there is no authentication layer, so keep it on your own machine or behind your own tunnel.

For development:

```sh
npm run dev:server   # supervisor + workers on 4318
npm run dev:client   # Vite dev server on 5173, proxies /api to 4318
```

Tests:

```sh
npm test             # client + server suites (281 tests)
```

## What you get

- **Deck multiplexer** — up to 6 panes in a 1/2/3-column grid, drag reorder with a drop line, keyboard move, focus-only mode that preserves hidden panes, deep links (`?panes=…&focus=…`), and animated reflows that respect Reduce motion. One multiplexed SSE stream per browser tab carries every pane's updates.
- **Sidebar** — resizable, collapsible, with workspace and session trees, search, menus, and an add-directory dialog. The same workspace can appear in two panes with different sessions.
- **Transcript** — streaming assistant text with a live caret, thinking cards, activity groups, tool cards (including codemode timelines and truncation badges), unified and side-by-side diffs with `+N −M` stats, changed-files summary, search, and bookmarks.
- **Composer** — attachments, autocomplete, model/thinking/tools/context popovers fed by live session data, send/steer/stop, per-workspace drafts, and a durable prompt queue: a prompt sent while a worker is down is delivered exactly once when it comes back, even across a supervisor restart.
- **Pi panel** — providers and models, skills, prompt templates, MCP servers with live connection status, and packages (list/install/remove/update, enable/disable).
- **Extensions page** — the built-in `codemode`, `mcp`, and `tool-search` extensions with toggles that take effect on the next session start.
- **Terminal** — `!` shell turns and a terminal page backed by the worker's bash execution.
- **Settings** — appearance (theme, contrast, font size, chat width, Reduce motion) plus the full Pi settings schema, mutated live through typed setters.
- **Themes** — dark, light, and high-contrast, with density controls.

## How it works

Pieweb is a Node HTTP server with a supervisor/worker split:

- The **supervisor** owns the workspace registry and routes every request. Each workspace runs in a forked **worker** process with its own Pi runtime, SDK instance, settings, and active session, so workspaces are isolated — opening a session that's already owned by another pane returns `409` instead of corrupting state.
- The browser talks JSON over HTTP and receives state changes over one multiplexed server-sent-events stream per tab; every frame carries a pane key.
- Sessions are created with `createAgentSession()` and zero model/provider/thinking overrides — **your Pi defaults decide**. Log in a provider in Pi (`/login` or a provider API key) and Pieweb picks it up. With no provider logged in, the session exists but a prompt fails honestly with "No API key found for the selected model" and the text is returned to the composer, never faked as delivered.
- **MCP servers actually connect.** The live session loads Pi's three built-in extensions (`codemode`, `tool-search`, `mcp`) and binds them, so servers from your `mcp.json` connect for real. MCP tools are exposed through codemode by default: they don't appear in the model's direct tool list and are reachable via the `codemode` tool and tool search.
- The client is Svelte 5 + Vite, built to static files the supervisor serves.

## Project status

Pieweb is functional and heavily verified, with honest edges:

- **281/281 tests pass**, covering the deck, transcript, composer, worker isolation, durable prompt queue, and MCP wiring, plus end-to-end scenario checks in headless Chromium (150 saved sessions, 6 panes streaming concurrently, fork chains, reconnect storms, a queued prompt surviving a supervisor kill).
- **Live model turns work**, including real model-driven tool calls (verified with a local Qwen2.5-0.5B-Instruct via Ollama emitting native `read`/`bash` calls through Pi, tool cards rendering live). A 0.5B model skips the call in about half of turns — for reliable tool use, log in a real provider.
- **Known limits:** full-screen terminal apps need a PTY (not yet), and a few routes return honest `501`s (editor state, session delete, some settings keys with no persisting setter).
- See [CHANGELOG.md](CHANGELOG.md) for what changed in each release.

## Layout

```
web-client/   Svelte 5 client (src/components, src/lib, theme.css)
web-server/   supervisor, workers, Pi session wiring, tests
tests/        shared test fixtures
```

## License

[MIT](LICENSE)
