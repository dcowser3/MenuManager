/**
 * Live redline preview: the one place that turns "baseline + current editor"
 * into the right-hand redline preview.
 *
 * Every editor surface (submission form, legacy form, approval editor) uses
 * this so they share the same rules:
 *   - the editor HTML is always sent to the renderer, so edited and newly
 *     bolded words keep their formatting (the approval editor once dropped it
 *     on long menus because it had its own copy of this logic);
 *   - transient AI review highlights are stripped before rendering;
 *   - typing is debounced, and only the latest render is applied;
 *   - rendering can run in a Web Worker (optional) with a timeout and a
 *     main-thread fallback.
 *
 * The page supplies where the baseline and the editor content come from and
 * what to do with a rendered result. It keeps its own page-specific state.
 */
(function (global) {
    const redlinePreview = global.MenuRedlinePreview ||
        (typeof require === 'function' ? require('./redline-preview') : null);

    if (!redlinePreview) {
        throw new Error('MenuRedlinePreview must be loaded before live-redline-preview.js');
    }

    function nowMs() {
        return global.performance && typeof global.performance.now === 'function'
            ? global.performance.now()
            : Date.now();
    }

    function hasOwn(obj, key) {
        return Object.prototype.hasOwnProperty.call(obj || {}, key);
    }

    function noop() {}

    /**
     * Render one preview synchronously. Shared by the main thread and the worker
     * so both produce identical output.
     */
    function renderLivePreview(input) {
        const payload = input || {};
        return redlinePreview.renderPersistentPreview(
            String(payload.baseText || ''),
            String(payload.revisedText || ''),
            {
                baselineHtml: String(payload.baseHtml || ''),
                revisedHtml: String(payload.revisedHtml || ''),
            }
        );
    }

    /**
     * @param {object} config
     * @param {function(): {text: string, html: string}} config.getBaseline
     * @param {function(): {text: string, html: string}} config.getRevised  current editor content
     * @param {function(object, object)} config.onRendered  (rendered, request) for the latest render
     * @param {function()} [config.onStale]  an update is pending
     * @param {function(Error)} [config.onError]
     * @param {function(string, object)} [config.onTiming]
     * @param {function(string): string} [config.cleanRevisedHtml]  defaults to stripping transient AI highlights
     * @param {number} [config.debounceMs=140]
     * @param {string} [config.workerUrl]  render in a Web Worker when set and supported
     * @param {number} [config.workerTimeoutMs=6000]
     */
    function createLiveRedlinePreview(config) {
        const settings = config || {};
        if (typeof settings.getBaseline !== 'function' || typeof settings.getRevised !== 'function') {
            throw new Error('createLiveRedlinePreview needs getBaseline and getRevised');
        }

        const onRendered = settings.onRendered || noop;
        const onStale = settings.onStale || noop;
        const onError = settings.onError || noop;
        const onTiming = settings.onTiming || noop;
        const cleanRevisedHtml = typeof settings.cleanRevisedHtml === 'function'
            ? settings.cleanRevisedHtml
            : redlinePreview.stripTransientReviewHighlights;
        const debounceMs = Number.isFinite(settings.debounceMs) ? settings.debounceMs : 140;
        const workerTimeoutMs = Number.isFinite(settings.workerTimeoutMs) ? settings.workerTimeoutMs : 6000;
        const canUseWorker = !!settings.workerUrl && typeof global.Worker === 'function';

        let worker = null;
        let debounceTimer = null;
        let revision = 0;
        let nextRequestId = 0;
        let activeRequest = null;
        let queuedRequest = null;
        let stale = false;
        let destroyed = false;
        let last = { baseText: null, baseHtml: null, revisedText: null, revisedHtml: null, html: '' };

        function buildRequest(options) {
            const opts = options || {};
            const startedAt = nowMs();
            const baseline = hasOwn(opts, 'baseText') ? null : (settings.getBaseline() || {});
            const revised = (hasOwn(opts, 'revisedText') && hasOwn(opts, 'revisedHtml'))
                ? null
                : (settings.getRevised() || {});
            const rawRevisedHtml = hasOwn(opts, 'revisedHtml') ? opts.revisedHtml : revised.html;

            return {
                requestId: ++nextRequestId,
                revision,
                baseText: String(hasOwn(opts, 'baseText') ? opts.baseText : baseline.text || ''),
                baseHtml: String(hasOwn(opts, 'baseHtml') ? opts.baseHtml : (baseline ? baseline.html : '') || ''),
                revisedText: String(hasOwn(opts, 'revisedText') ? opts.revisedText : revised.text || ''),
                revisedHtml: rawRevisedHtml ? String(cleanRevisedHtml(String(rawRevisedHtml)) || '') : '',
                forceRender: !!opts.forceRender,
                waiters: [],
                superseded: false,
                timeoutId: null,
                timings: { buildMs: nowMs() - startedAt },
            };
        }

        function isUnchanged(request) {
            return request.baseText === last.baseText &&
                request.baseHtml === last.baseHtml &&
                request.revisedText === last.revisedText &&
                request.revisedHtml === last.revisedHtml;
        }

        function apply(request, rendered) {
            last = {
                baseText: request.baseText,
                baseHtml: request.baseHtml,
                revisedText: request.revisedText,
                revisedHtml: request.revisedHtml,
                html: rendered.html || '',
            };
            stale = false;
            onRendered(rendered, request);
        }

        function settle(request, error, rendered) {
            const waiters = request.waiters || [];
            request.waiters = [];
            waiters.forEach(function (waiter) {
                if (error) waiter.reject(error);
                else waiter.resolve(rendered);
            });
        }

        function clearActiveTimeout() {
            if (activeRequest && activeRequest.timeoutId) {
                clearTimeout(activeRequest.timeoutId);
                activeRequest.timeoutId = null;
            }
        }

        function startQueued() {
            if (!queuedRequest || activeRequest || destroyed) return;
            const request = queuedRequest;
            queuedRequest = null;
            start(request);
        }

        function handleFailure(request, error) {
            if (activeRequest === request) {
                clearActiveTimeout();
                activeRequest = null;
            }
            settle(request, error);
            if (queuedRequest) {
                startQueued();
                return;
            }
            onError(error);
        }

        function handleRendered(request, data) {
            if (activeRequest !== request) return;
            clearActiveTimeout();
            activeRequest = null;

            const rendered = {
                html: data.html || '',
                insertions: data.insertions || 0,
                deletions: data.deletions || 0,
            };

            if (!request.superseded && request.revision === revision) {
                apply(request, rendered);
                onTiming(data.source || 'live-preview-worker', Object.assign({}, request.timings, {
                    renderMs: data.durationMs || 0,
                }));
                settle(request, null, rendered);
            } else if (queuedRequest) {
                queuedRequest.waiters = request.waiters.concat(queuedRequest.waiters || []);
                request.waiters = [];
            } else {
                settle(request, null, Object.assign({}, rendered, { stale: true }));
            }

            startQueued();
        }

        function createWorker() {
            let nextWorker = null;
            try {
                nextWorker = new global.Worker(settings.workerUrl);
            } catch (error) {
                if (global.console && console.warn) {
                    console.warn('Preview worker unavailable; rendering on the main thread.', error);
                }
                return null;
            }
            nextWorker.onmessage = function (event) {
                const data = event.data || {};
                if (!activeRequest || data.requestId !== activeRequest.requestId) return;
                const request = activeRequest;
                if (data.type === 'error') {
                    handleFailure(request, new Error(data.message || 'Preview render failed'));
                    return;
                }
                if (data.type === 'rendered') handleRendered(request, data);
            };
            nextWorker.onerror = function (event) {
                if (!activeRequest) return;
                handleFailure(activeRequest, new Error(event && event.message ? event.message : 'Preview worker failed'));
            };
            return nextWorker;
        }

        function resetWorker() {
            if (worker && typeof worker.terminate === 'function') worker.terminate();
            worker = (canUseWorker && !destroyed) ? createWorker() : null;
        }

        function start(request) {
            if (destroyed) {
                settle(request, new Error('Live preview was destroyed'));
                return;
            }
            activeRequest = request;

            if (!worker) {
                setTimeout(function () {
                    if (activeRequest !== request) return;
                    try {
                        const startedAt = nowMs();
                        const rendered = renderLivePreview(request);
                        handleRendered(request, {
                            type: 'rendered',
                            html: rendered.html,
                            insertions: rendered.insertions,
                            deletions: rendered.deletions,
                            durationMs: nowMs() - startedAt,
                            source: 'live-preview-main',
                        });
                    } catch (error) {
                        handleFailure(request, error);
                    }
                }, 0);
                return;
            }

            request.timeoutId = setTimeout(function () {
                if (activeRequest !== request) return;
                resetWorker();
                handleFailure(request, new Error('Preview render timed out; keep editing while the preview retries.'));
            }, workerTimeoutMs);

            worker.postMessage({
                type: 'render',
                requestId: request.requestId,
                baseText: request.baseText,
                baseHtml: request.baseHtml,
                revisedText: request.revisedText,
                revisedHtml: request.revisedHtml,
            });
        }

        function enqueue(request) {
            if (activeRequest) {
                activeRequest.superseded = true;
                request.waiters = activeRequest.waiters.concat(request.waiters || []);
                activeRequest.waiters = [];
            }
            if (queuedRequest) {
                request.waiters = queuedRequest.waiters.concat(request.waiters || []);
            }
            queuedRequest = request;
            startQueued();
        }

        /** Queue a render of the current (or given) content. Resolves with the rendered result. */
        function render(options) {
            const request = buildRequest(options);
            if (!request.forceRender && isUnchanged(request)) {
                stale = false;
                return Promise.resolve({ unchanged: true, html: last.html });
            }
            return new Promise(function (resolve, reject) {
                request.waiters.push({ resolve: resolve, reject: reject });
                enqueue(request);
            });
        }

        /** Debounced render for editor input. */
        function schedule(options) {
            const opts = options || {};
            revision++;
            stale = true;
            onStale();
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(function () {
                render().catch(onError);
            }, opts.immediate ? 0 : debounceMs);
        }

        /** Cancel anything pending; settled callers get { stale: true }. */
        function cancel() {
            clearTimeout(debounceTimer);
            if (queuedRequest) {
                settle(queuedRequest, null, { stale: true });
                queuedRequest = null;
            }
            if (activeRequest) {
                activeRequest.superseded = true;
                clearActiveTimeout();
                settle(activeRequest, null, { stale: true });
                activeRequest = null;
            }
            stale = false;
        }

        /** Render on the main thread right now and apply it. Cancels pending renders. */
        function renderNow(options) {
            cancel();
            revision++;
            const request = buildRequest(options);
            const startedAt = nowMs();
            const rendered = renderLivePreview(request);
            request.revision = revision;
            apply(request, rendered);
            onTiming('live-preview-sync', Object.assign({}, request.timings, { renderMs: nowMs() - startedAt }));
            return rendered;
        }

        worker = canUseWorker ? createWorker() : null;

        return {
            render: render,
            renderNow: renderNow,
            schedule: schedule,
            cancel: cancel,
            isStale: function () { return stale; },
            getLastRendered: function () {
                return {
                    html: last.html,
                    revisedText: last.revisedText,
                    revisedHtml: last.revisedHtml,
                };
            },
            getDebugState: function () {
                return {
                    activeRequestId: activeRequest ? activeRequest.requestId : null,
                    queuedRequestId: queuedRequest ? queuedRequest.requestId : null,
                    previewIsStale: stale,
                    latestRevision: revision,
                };
            },
            destroy: function () {
                destroyed = true;
                cancel();
                if (worker && typeof worker.terminate === 'function') worker.terminate();
                worker = null;
            },
        };
    }

    const api = {
        createLiveRedlinePreview: createLiveRedlinePreview,
        renderLivePreview: renderLivePreview,
    };

    global.MenuLiveRedlinePreview = api;

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : globalThis));
