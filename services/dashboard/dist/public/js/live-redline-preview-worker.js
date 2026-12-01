importScripts('/js/diff-core.js', '/js/redline-preview.js', '/js/live-redline-preview.js');

(function () {
    const liveRedlinePreview = self.MenuLiveRedlinePreview;

    self.onmessage = function (event) {
        const payload = event.data || {};
        if (payload.type !== 'render') return;

        const startedAt = Date.now();
        try {
            const rendered = liveRedlinePreview.renderLivePreview(payload);
            self.postMessage({
                type: 'rendered',
                requestId: payload.requestId,
                html: rendered.html,
                insertions: rendered.insertions,
                deletions: rendered.deletions,
                durationMs: Date.now() - startedAt,
            });
        } catch (error) {
            self.postMessage({
                type: 'error',
                requestId: payload.requestId,
                message: error && error.message ? error.message : String(error),
            });
        }
    };
})();
