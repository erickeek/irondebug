# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

IronDebug inspects and **edits** the scopes of an **AngularJS** (Angular 1.x) app.
It ships in two forms that share one core engine:

1. **Chrome DevTools extension** (Manifest V3) — adds an "IronDebug" panel.
2. **Standalone overlay** — a single hostable file (`ironbug.js`) that injects a
   floating TanStack-style panel into the page itself, gated on `window.IRONBUG_DEBUG === true`.

There is **no bundler**. The only build step concatenates two files into `ironbug.js`
(see below). The extension loads its sources directly (unpacked).

## Architecture: one core, two consumers

**`ironbug-core.js`** is the single source of truth. It runs in the **page context**
(where `window.angular` exists) and defines `window.__IRONBUG__`:

- `isAngular()` — detects `window.angular` + an `[ng-app]` element.
- `discover()` — (re)builds a registry mapping each `scope.$id` → live scope. Captures
  `$rootScope` (via the app element's injector) and every `[ng-controller]` scope.
- `snapshot()` — `[{ scopeId, label, data }]`; `data` is a JSON-safe deep clone that
  skips `$`-prefixed Angular internals and functions and guards circular refs.
- `setValue(scopeId, path, raw)` — navigates `path` on the live scope, coerces `raw`
  to the target's current type, assigns, then runs a digest (`$apply` / `$applyAsync`
  fallback so it's safe mid-cycle). This is why edits reflect in the view.

Live updates are done by **polling `snapshot()` ~500ms** in both consumers — there is
no `$watch`/push bridge.

**Consumer 1 — DevTools panel** (`panel.js`): cannot touch `angular` directly, so it
talks to the page **only** through `chrome.devtools.inspectedWindow.eval`:
`fetch`es `ironbug-core.js`, evals it into the page once (re-injecting after a
navigation), then evals `__IRONBUG__.discover()/snapshot()/setValue(...)`. No
background/content-script bridge exists anymore — it was dead code and was removed.

**Consumer 2 — standalone overlay** (`ironbug-overlay-ui.js`): runs in the page and
calls `window.__IRONBUG__` directly. Renders a floating button + panel inside a
**Shadow DOM** (isolates the host app's CSS). Mounts only when `IRONBUG_DEBUG === true`.

Both consumers render the same editable tree (collapsible scopes, type-aware inputs)
and **skip a refresh while one of their `.val` inputs has focus**, so auto-polling
never clobbers an in-progress edit.

## Build & commands

```
npm run build:standalone   # ironbug-core.js + ironbug-overlay-ui.js  -> ironbug.js
```

Always rerun this after editing the core or the overlay UI; `ironbug.js` is a
generated artifact (do not hand-edit it).

## Loading / testing

- **Extension:** `chrome://extensions` → Developer mode → "Load unpacked" → repo root.
  Reload the extension card after any source change, then reopen DevTools.
- **Fixtures** live in `test/`: `fixture.html` (manual, for the extension) and
  `verify-standalone.html` (loads the built `ironbug.js` with `IRONBUG_DEBUG`).
- **Automated check:** `.claude/launch.json` defines a `static` http-server. Serve the
  repo, open `test/verify-standalone.html`, and drive `window.__IRONBUG__` /
  the overlay's shadow DOM via the preview tools (this is how the core + overlay were
  verified end-to-end: read scopes, edit string/number/boolean/nested, confirm the
  `{{ }}` bindings update).
- The **DevTools panel** can only be fully exercised by loading the unpacked extension
  in a real Chrome — it isn't covered by the headless fixture, but it shares the
  identical core and rendering logic.

## Conventions

Code comments and `console.log` strings are partly in **Portuguese** — that's
intentional, not stray output. The brand icon `ironbug.png` is the ironbug.com.br
favicon (32×32, under `/imagens/favicons/` on that site).
