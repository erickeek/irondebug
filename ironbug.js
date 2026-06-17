/**
 * IronDebug core — runs in the inspected PAGE context (where `window.angular` lives).
 *
 * Defines `window.__IRONBUG__`, the single source of truth shared by:
 *   - the DevTools panel (panel.js injects this file via inspectedWindow.eval), and
 *   - the standalone overlay (ironbug.js = this file + ironbug-overlay-ui.js).
 *
 * It is intentionally dependency-free and idempotent: re-evaluating it just
 * re-assigns the API. Live updates are done by the consumers polling snapshot().
 */
(function () {
    'use strict';

    // Maps a stable AngularJS scope.$id to the live scope object. Rebuilt by discover().
    var registry = {};
    // Ordered list of { scopeId, label } so snapshot()/the UI keep a deterministic order.
    var order = [];

    function getAngular() {
        return (typeof window !== 'undefined' && window.angular) ? window.angular : null;
    }

    function getAppElement() {
        // ng-app can sit on <html>, <body> or any element; querySelector finds it anywhere.
        return document.querySelector('[ng-app]') || document.querySelector('.ng-scope') || null;
    }

    function isAngular() {
        return !!(getAngular() && getAppElement());
    }

    function getRootScope(angular, appEl) {
        try {
            var injector = angular.element(appEl).injector();
            if (injector) {
                return injector.get('$rootScope');
            }
        } catch (e) { /* fall through */ }
        try {
            return angular.element(appEl).scope();
        } catch (e) {
            return null;
        }
    }

    function register(scopeId, label, scope) {
        if (scope == null) return;
        if (!registry.hasOwnProperty(scopeId)) {
            order.push({ scopeId: scopeId, label: label });
        }
        registry[scopeId] = scope;
    }

    /**
     * Rebuild the scope registry. Captures $rootScope and every [ng-controller] scope.
     * Returns the number of scopes found (0 when AngularJS is absent).
     */
    function discover() {
        registry = {};
        order = [];

        var angular = getAngular();
        var appEl = getAppElement();
        if (!angular || !appEl) {
            return 0;
        }

        var rootScope = getRootScope(angular, appEl);
        if (rootScope) {
            register(rootScope.$id, '$rootScope', rootScope);
        }

        var controllerEls = document.querySelectorAll('[ng-controller]');
        for (var i = 0; i < controllerEls.length; i++) {
            var el = controllerEls[i];
            var scope;
            try {
                scope = angular.element(el).scope();
            } catch (e) {
                continue;
            }
            if (!scope) continue;
            var label = el.getAttribute('ng-controller') || ('scope ' + scope.$id);
            register(scope.$id, label, scope);
        }

        return order.length;
    }

    // Deep clone of a scope's own data, skipping Angular internals ($-prefixed) and
    // functions, guarding against circular references. Result is JSON-safe.
    function cloneScopeData(scope) {
        var seen = new WeakSet();

        function clone(obj) {
            if (obj === null || typeof obj !== 'object') {
                return obj;
            }
            if (seen.has(obj)) {
                return '[Circular]';
            }
            seen.add(obj);

            var copy = Array.isArray(obj) ? [] : {};
            for (var key in obj) {
                if (!obj.hasOwnProperty(key)) continue;
                if (key.charAt(0) === '$') continue;        // Angular internals
                if (typeof obj[key] === 'function') continue; // methods
                copy[key] = clone(obj[key]);
            }
            return copy;
        }

        return clone(scope);
    }

    /**
     * Snapshot of all discovered scopes. Each entry: { scopeId, label, data }.
     * `data` is a plain JSON-safe clone; consumers derive tree paths/types from it.
     */
    function snapshot() {
        var result = [];
        for (var i = 0; i < order.length; i++) {
            var entry = order[i];
            var scope = registry[entry.scopeId];
            if (!scope) continue;
            result.push({
                scopeId: entry.scopeId,
                label: entry.label,
                data: cloneScopeData(scope)
            });
        }
        return result;
    }

    // Cast an incoming raw value to match the type currently held at the target.
    function coerce(currentValue, raw) {
        var t = typeof currentValue;
        if (t === 'number') {
            var n = Number(raw);
            return isNaN(n) ? currentValue : n;
        }
        if (t === 'boolean') {
            return raw === true || raw === 'true';
        }
        if (t === 'string') {
            return String(raw);
        }
        if (currentValue !== null && t === 'object') {
            if (typeof raw === 'string') {
                try { return JSON.parse(raw); } catch (e) { return currentValue; }
            }
            return raw;
        }
        // null / undefined / unknown: try to be helpful with JSON-ish strings.
        if (typeof raw === 'string') {
            try { return JSON.parse(raw); } catch (e) { return raw; }
        }
        return raw;
    }

    /**
     * Edit a scope value identified by scopeId + path (array of keys), then run a
     * digest so the change reflects in the view. Returns { ok, error? }.
     */
    function setValue(scopeId, path, raw) {
        var scope = registry[scopeId];
        if (!scope) {
            return { ok: false, error: 'scope ' + scopeId + ' not found (run discover first)' };
        }
        if (!path || !path.length) {
            return { ok: false, error: 'empty path' };
        }

        var parent = scope;
        for (var i = 0; i < path.length - 1; i++) {
            if (parent == null) {
                return { ok: false, error: 'path not reachable: ' + path.join('.') };
            }
            parent = parent[path[i]];
        }
        if (parent == null || typeof parent !== 'object') {
            return { ok: false, error: 'parent not an object at ' + path.join('.') };
        }

        var key = path[path.length - 1];
        var next = coerce(parent[key], raw);

        function assign() { parent[key] = next; }

        try {
            // $applyAsync avoids "$digest already in progress" when called mid-cycle.
            if (scope.$root && scope.$root.$$phase) {
                assign();
                scope.$applyAsync();
            } else {
                scope.$apply(assign);
            }
            return { ok: true };
        } catch (e) {
            try {
                assign();
                scope.$applyAsync();
                return { ok: true };
            } catch (e2) {
                return { ok: false, error: String(e2 && e2.message || e2) };
            }
        }
    }

    window.__IRONBUG__ = {
        version: '1.0',
        isAngular: isAngular,
        discover: discover,
        snapshot: snapshot,
        setValue: setValue
    };
})();

/**
 * IronDebug standalone overlay UI.
 *
 * Runs in the page, consumes window.__IRONBUG__ (defined by ironbug-core.js, which is
 * concatenated before this file into the hosted ironbug.js). Renders a floating,
 * TanStack-style button + panel inside a Shadow DOM so the host app's CSS can't leak in.
 *
 * Activation: only mounts when window.IRONBUG_DEBUG === true.
 */
(function () {
    'use strict';

    if (window.IRONBUG_DEBUG !== true) return;
    if (window.__IRONBUG_OVERLAY__) return;   // avoid double-mount
    window.__IRONBUG_OVERLAY__ = true;

    var POLL_MS = 500;
    var core = window.__IRONBUG__;
    if (!core) return;

    var openPaths = {};
    var panelOpen = false;
    var timer = null;
    var root, scopesEl, statusEl;

    function waitForAngular(cb) {
        var tries = 0;
        (function poll() {
            if (core.isAngular()) { cb(); return; }
            if (tries++ > 100) { cb(); return; }   // ~20s, mount anyway (shows "not detected")
            setTimeout(poll, 200);
        })();
    }

    var CSS = [
        ':host { all: initial; }',
        '.fab { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;',
        '  font-family: monospace; font-size: 12px; background: #ff7a45; color: #1e1e22;',
        '  border: none; border-radius: 20px; padding: 8px 14px; cursor: pointer;',
        '  font-weight: 700; box-shadow: 0 2px 10px rgba(0,0,0,.4); }',
        '.panel { position: fixed; right: 16px; bottom: 60px; z-index: 2147483647;',
        '  width: 380px; max-height: 70vh; display: flex; flex-direction: column;',
        '  background: #1e1e22; color: #e6e6e6; border: 1px solid #34343b; border-radius: 8px;',
        '  font-family: "SF Mono", Consolas, monospace; font-size: 12px; overflow: hidden;',
        '  box-shadow: 0 8px 30px rgba(0,0,0,.5); }',
        '.hd { display:flex; align-items:center; gap:8px; padding:8px 10px;',
        '  background:#26262b; border-bottom:1px solid #34343b; }',
        '.hd .brand { color:#ff7a45; font-weight:700; }',
        '.hd .status { margin-left:auto; color:#8a8a93; }',
        '.hd .status.error { color:#ff6b6b; }',
        '.hd button { background:#343440; color:#e6e6e6; border:1px solid #34343b;',
        '  border-radius:4px; padding:2px 8px; cursor:pointer; }',
        '.body { overflow:auto; padding:8px 10px; }',
        '.empty { padding:20px; text-align:center; color:#8a8a93; }',
        'details { margin:2px 0; }',
        'summary { cursor:pointer; list-style:none; padding:2px 4px; border-radius:3px; }',
        'summary::-webkit-details-marker { display:none; }',
        'summary::before { content:"\\25B8"; display:inline-block; width:12px; color:#8a8a93; }',
        'details[open]>summary::before { content:"\\25BE"; }',
        'summary:hover { background:#26262b; }',
        'details.scope>summary { background:#26262b; border:1px solid #34343b; margin-top:4px; }',
        '.children { margin-left:14px; border-left:1px solid #34343b; padding-left:6px; }',
        '.scope-label { color:#ff7a45; font-weight:600; }',
        '.key { color:#7cc7ff; } .type { color:#b48ead; font-size:11px; }',
        '.row { display:flex; align-items:center; gap:8px; padding:1px 4px 1px 16px; }',
        '.row .key::after { content:":"; color:#8a8a93; }',
        '.val { background:#16161a; color:#e6e6e6; border:1px solid #34343b; border-radius:3px;',
        '  padding:1px 5px; font:inherit; min-width:60px; }',
        '.val:focus { outline:1px solid #ff7a45; border-color:#ff7a45; }',
        '.val.readonly { background:transparent; border:none; color:#8a8a93; }',
        '.val.num { color:#b5cea8; max-width:110px; } .val.str { color:#ce9178; min-width:120px; }',
        '.val.bool { min-width:auto; }'
    ].join('\n');

    function mount() {
        var host = document.createElement('div');
        host.id = 'irondebug-overlay';
        document.documentElement.appendChild(host);
        root = host.attachShadow({ mode: 'open' });

        var style = document.createElement('style');
        style.textContent = CSS;
        root.appendChild(style);

        var fab = document.createElement('button');
        fab.className = 'fab';
        fab.textContent = 'IronDebug';
        fab.addEventListener('click', togglePanel);
        root.appendChild(fab);

        var panel = document.createElement('div');
        panel.className = 'panel';
        panel.style.display = 'none';
        panel.innerHTML =
            '<div class="hd"><span class="brand">IronDebug</span>' +
            '<button data-act="refresh">Refresh</button>' +
            '<span class="status"></span></div>' +
            '<div class="body"><div class="scopes"></div></div>';
        root.appendChild(panel);
        root._panel = panel;

        statusEl = panel.querySelector('.status');
        scopesEl = panel.querySelector('.scopes');
        panel.querySelector('[data-act="refresh"]').addEventListener('click', refresh);
    }

    function togglePanel() {
        panelOpen = !panelOpen;
        root._panel.style.display = panelOpen ? 'flex' : 'none';
        if (panelOpen) { refresh(); startAuto(); } else { stopAuto(); }
    }

    function startAuto() { stopAuto(); timer = setInterval(refresh, POLL_MS); }
    function stopAuto() { if (timer) { clearInterval(timer); timer = null; } }

    // ---- rendering (mirrors panel.js, but calls the core directly) -------

    function pathKey(scopeId, path) { return scopeId + '/' + path.join('.'); }
    function typeLabel(v) {
        if (v === null) return 'null';
        if (Array.isArray(v)) return 'array[' + v.length + ']';
        return typeof v;
    }
    function escapeHtml(s) {
        return String(s).replace(/[&<>"]/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
        });
    }

    function commit(scopeId, path, raw) {
        var res = core.setValue(scopeId, path, raw);
        if (res && !res.ok) { setStatus('Edit failed: ' + res.error, true); }
        else { setStatus('Updated ' + path.join('.')); refresh(); }
    }

    function makeRow(scopeId, key, value, path) {
        var row = document.createElement('div');
        row.className = 'row';
        var label = document.createElement('span');
        label.className = 'key';
        label.textContent = key;
        row.appendChild(label);

        var t = typeof value, input;
        if (value === null || value === '[Circular]') {
            input = document.createElement('span');
            input.className = 'val readonly';
            input.textContent = value === null ? 'null' : '[Circular]';
        } else if (t === 'boolean') {
            input = document.createElement('input');
            input.type = 'checkbox'; input.className = 'val bool'; input.checked = value;
            input.addEventListener('change', function () { commit(scopeId, path, input.checked); });
        } else if (t === 'number') {
            input = document.createElement('input');
            input.type = 'number'; input.className = 'val num'; input.value = String(value);
            bindCommit(input, scopeId, path, function () { return Number(input.value); });
        } else {
            input = document.createElement('input');
            input.type = 'text'; input.className = 'val str'; input.value = String(value);
            bindCommit(input, scopeId, path, function () { return input.value; });
        }
        row.appendChild(input);
        return row;
    }

    function bindCommit(input, scopeId, path, getVal) {
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter') input.blur(); });
        input.addEventListener('change', function () { commit(scopeId, path, getVal()); });
    }

    function buildTree(scopeId, value, path, container) {
        Object.keys(value).forEach(function (key) {
            var child = value[key];
            var childPath = path.concat(key);
            if (child !== null && typeof child === 'object' && child !== '[Circular]') {
                var details = document.createElement('details');
                var pk = pathKey(scopeId, childPath);
                details.open = !!openPaths[pk];
                details.addEventListener('toggle', function () {
                    if (details.open) openPaths[pk] = true; else delete openPaths[pk];
                });
                var summary = document.createElement('summary');
                summary.innerHTML = '<span class="key">' + escapeHtml(key) +
                    '</span> <span class="type">' + typeLabel(child) + '</span>';
                details.appendChild(summary);
                var inner = document.createElement('div');
                inner.className = 'children';
                buildTree(scopeId, child, childPath, inner);
                details.appendChild(inner);
                container.appendChild(details);
            } else {
                container.appendChild(makeRow(scopeId, key, child, childPath));
            }
        });
    }

    function setStatus(msg, isError) {
        statusEl.textContent = msg;
        statusEl.className = isError ? 'status error' : 'status';
    }

    function refresh() {
        if (!panelOpen) return;
        var active = root.activeElement;
        if (active && active.classList && active.classList.contains('val')) return;

        var count = core.discover();
        if (!core.isAngular()) {
            scopesEl.innerHTML = '<div class="empty">AngularJS not detected on this page.</div>';
            setStatus('no AngularJS');
            return;
        }
        setStatus(count + ' scope(s)');
        scopesEl.innerHTML = '';
        core.snapshot().forEach(function (s, idx) {
            var pk = pathKey(s.scopeId, []);
            if (!(pk in openPaths) && idx === 0) openPaths[pk] = true;
            var details = document.createElement('details');
            details.className = 'scope';
            details.open = !!openPaths[pk];
            details.addEventListener('toggle', function () {
                if (details.open) openPaths[pk] = true; else delete openPaths[pk];
            });
            var summary = document.createElement('summary');
            summary.innerHTML = '<span class="scope-label">' + escapeHtml(s.label) +
                '</span> <span class="type">#' + escapeHtml(s.scopeId) + '</span>';
            details.appendChild(summary);
            var inner = document.createElement('div');
            inner.className = 'children';
            if (s.data && typeof s.data === 'object') buildTree(s.scopeId, s.data, [], inner);
            details.appendChild(inner);
            scopesEl.appendChild(details);
        });
    }

    waitForAngular(mount);
})();
