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
