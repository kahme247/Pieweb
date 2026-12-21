# Changelog

All notable changes to Pieweb are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Code comments and project metadata cleaned up for the public release.
- Upgraded the Pi SDK to 1.10.0 and Svelte to 5.61.1. Settings now use
  Pi's `notices.*` keys (cache misses, cache warming, compaction costs,
  reasoning drops); the legacy `showCacheMissNotices` key is migrated by
  Pi itself, and `enableInstallTelemetry` no longer exists upstream.

## [0.1.0] - 2026-12-08

### Added

- Browser workspace for the Pi coding agent: sidebar with workspace/session
  trees, search, and menus.
- Deck multiplexer: up to 6 panes in a 1/2/3-column grid, drag reorder,
  keyboard move, focus-only mode, deep links, animated reflows with
  Reduce-motion support, one multiplexed SSE stream per tab.
- Live transcript: streaming assistant text, thinking cards, activity groups,
  tool cards (codemode timelines, truncation badges), unified and
  side-by-side diffs, changed-files summary, search, and bookmarks.
- Composer with attachments, autocomplete, model/thinking/tools/context
  popovers fed by live session data, send/steer/stop, per-workspace drafts,
  and a durable prompt queue that delivers exactly once across restarts.
- Pi panel: providers and models, skills, prompt templates, MCP servers with
  live connection status, packages (list/install/remove/update,
  enable/disable).
- Extensions page for the built-in `codemode`, `mcp`, and `tool-search`
  extensions.
- Terminal page and `!` shell turns backed by worker bash execution.
- Settings: appearance (theme, contrast, font size, chat width, Reduce
  motion) plus the full Pi settings schema mutated live.
- Dark, light, and high-contrast themes with density controls.
- Supervisor/worker backend: per-workspace forked workers with isolated Pi
  sessions created from the user's Pi defaults; MCP servers connect through
  the built-in extensions with codemode-default exposure.
- MIT license.

[Unreleased]: https://github.com/kahme247/Pieweb/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/kahme247/Pieweb/releases/tag/v0.1.0
