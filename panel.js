/**
 * IronDebug DevTools panel.
 *
 * Talks to the inspected page exclusively through chrome.devtools.inspectedWindow.eval:
 *   1. injects ironbug-core.js (defines window.__IRONBUG__) once per page load,
 *   2. polls __IRONBUG__.snapshot() to render an editable tree,
 *   3. pushes edits via __IRONBUG__.setValue().
 * No background/content-script bridge is involved.
 */
(function () {
    'use strict';

    var POLL_MS = 500;

    var statusEl = document.getElementById('status');
    var scopesEl = document.getElementById('scopes');
    var refreshBtn = document.getElementById('refresh');
    var autoEl = document.getElementById('auto');

    var coreText = null;            // cached source of ironbug-core.js
    var openPaths = {};             // pathKey -> true, preserves expand/collapse across polls
    var timer = null;

    function evalInPage(expr) {
        return new Promise(function (resolve, reject) {
            chrome.devtools.inspectedWindow.eval(expr, function (result, exceptionInfo) {
                if (exceptionInfo && (exceptionInfo.isError || exceptionInfo.isException)) {
                    reject(new Error(exceptionInfo.value || exceptionInfo.description || 'eval error'));
                } else {
                    resolve(result);
                }
            });
        });
    }

    function loadCore() {
        if (coreText) return Promise.resolve(coreText);
        return fetch(chrome.runtime.getURL('ironbug-core.js'))
            .then(function (r) { return r.text(); })
            .then(function (text) { coreText = text; return text; });
    }

    function ensureInjected() {
        return evalInPage('!!(window.__IRONBUG__ && window.__IRONBUG__.version)').then(function (present) {
            if (present) return;
            return loadCore().then(function (text) { return evalInPage(text); });
        });
    }

    function fetchSnapshot() {
        var expr =
            '(function(){' +
            ' if(!window.__IRONBUG__) return JSON.stringify({error:"core missing"});' +
            ' var n = window.__IRONBUG__.discover();' +
            ' return JSON.stringify({angular: window.__IRONBUG__.isAngular(), count: n, scopes: window.__IRONBUG__.snapshot()});' +
            '})()';
        return evalInPage(expr).then(function (json) {
            return JSON.parse(json);
        });
    }

    function setValue(scopeId, path, raw) {
        var expr = 'JSON.stringify(window.__IRONBUG__.setValue(' +
            JSON.stringify(scopeId) + ',' + JSON.stringify(path) + ',' + JSON.stringify(raw) + '))';
        return evalInPage(expr).then(function (json) { return JSON.parse(json); });
    }

    // ---- rendering -------------------------------------------------------

    function pathKey(scopeId, path) {
        return scopeId + '/' + path.join('.');
    }

    function typeLabel(value) {
        if (value === null) return 'null';
        if (Array.isArray(value)) return 'array[' + value.length + ']';
        return typeof value;
    }

    function makeRow(scopeId, key, value, path) {
        var row = document.createElement('div');
        row.className = 'row';

        var label = document.createElement('span');
        label.className = 'key';
        label.textContent = key;
        row.appendChild(label);

        var input;
        var t = typeof value;
        if (value === null || value === '[Circular]') {
            input = document.createElement('span');
            input.className = 'val readonly';
            input.textContent = value === null ? 'null' : '[Circular]';
            row.appendChild(input);
            return row;
        }
        if (t === 'boolean') {
            input = document.createElement('input');
            input.type = 'checkbox';
            input.checked = value;
            input.className = 'val bool';
            input.addEventListener('change', function () {
                commit(scopeId, path, input.checked);
            });
        } else if (t === 'number') {
            input = document.createElement('input');
            input.type = 'number';
            input.value = String(value);
            input.className = 'val num';
            bindCommit(input, scopeId, path, function () { return Number(input.value); });
        } else {
            input = document.createElement('input');
            input.type = 'text';
            input.value = String(value);
            input.className = 'val str';
            bindCommit(input, scopeId, path, function () { return input.value; });
        }
        row.appendChild(input);
        return row;
    }

    function bindCommit(input, scopeId, path, getVal) {
        input.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') { input.blur(); }
        });
        input.addEventListener('change', function () {
            commit(scopeId, path, getVal());
        });
    }

    function commit(scopeId, path, raw) {
        setValue(scopeId, path, raw).then(function (res) {
            if (res && !res.ok) {
                setStatus('Edit failed: ' + res.error, true);
            } else {
                setStatus('Updated ' + path.join('.'));
                refresh();
            }
        }).catch(function (err) {
            setStatus('Edit failed: ' + err.message, true);
        });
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

    function escapeHtml(s) {
        return String(s).replace(/[&<>"]/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
        });
    }

    function render(state) {
        if (!state.angular) {
            scopesEl.innerHTML = '<div class="empty">AngularJS not detected on this page.</div>';
            setStatus('no AngularJS');
            return;
        }
        setStatus(state.count + ' scope(s)');
        scopesEl.innerHTML = '';
        state.scopes.forEach(function (s, idx) {
            var pk = pathKey(s.scopeId, []);
            // default-open the first scope on first render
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
            if (s.data && typeof s.data === 'object') {
                buildTree(s.scopeId, s.data, [], inner);
            }
            details.appendChild(inner);
            scopesEl.appendChild(details);
        });
    }

    function setStatus(msg, isError) {
        statusEl.textContent = msg;
        statusEl.className = isError ? 'status error' : 'status';
    }

    function refresh() {
        // Don't yank focus / clobber an input the user is currently editing.
        var active = document.activeElement;
        if (active && active.classList && active.classList.contains('val') &&
            scopesEl.contains(active)) {
            return Promise.resolve();
        }
        return ensureInjected()
            .then(fetchSnapshot)
            .then(render)
            .catch(function (err) { setStatus(err.message, true); });
    }

    // ---- lifecycle -------------------------------------------------------

    function startAuto() {
        stopAuto();
        timer = setInterval(refresh, POLL_MS);
    }
    function stopAuto() {
        if (timer) { clearInterval(timer); timer = null; }
    }

    refreshBtn.addEventListener('click', refresh);
    autoEl.addEventListener('change', function () {
        if (autoEl.checked) startAuto(); else stopAuto();
    });

    // After a navigation/reload the page globals are gone; ensureInjected() (called
    // by refresh) re-injects the cached core source automatically.
    chrome.devtools.network.onNavigated.addListener(refresh);

    refresh();
    if (autoEl.checked) startAuto();
})();
