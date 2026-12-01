(function (global) {
    const redlinePreview = global.MenuRedlinePreview ||
        (typeof require === 'function' ? require('./redline-preview') : null);
    const liveRedlinePreview = global.MenuLiveRedlinePreview ||
        (typeof require === 'function' ? require('./live-redline-preview') : null);

    if (!redlinePreview || !liveRedlinePreview) {
        throw new Error('MenuRedlinePreview and MenuLiveRedlinePreview must be loaded before approval-preview-controller.js');
    }

    function roundTiming(value) {
        return Math.round(value * 10) / 10;
    }

    const DRAFT_KEY_PREFIX = 'menumanager.approvalDraft.v1:';
    const DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
    const DRAFT_SAVE_DEBOUNCE_MS = 1500;

    function draftStorageKey(submissionId) {
        return `${DRAFT_KEY_PREFIX}${submissionId || 'unknown'}`;
    }

    /**
     * Cheap content fingerprint, used to tell whether a stored draft still belongs to
     * the baseline now being edited. Restoring a draft onto different source content
     * would silently submit edits made against a document the reviewer never saw.
     */
    function fingerprintText(value) {
        const text = String(value || '');
        let hash = 5381;
        for (let i = 0; i < text.length; i++) {
            hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
        }
        return `${text.length}:${hash}`;
    }

    function isRestorableDraft(draft, expected) {
        if (!draft || typeof draft !== 'object') return false;
        if (!draft.html || typeof draft.html !== 'string') return false;
        if (draft.baseline !== expected.baselineFingerprint) return false;
        if (!Number.isFinite(draft.savedAt)) return false;
        if (expected.now - draft.savedAt > expected.maxAgeMs) return false;
        // Nothing to recover when the draft never diverged from the submitted text.
        return `${draft.text || ''}` !== `${expected.baselineText || ''}`;
    }

    function formatDraftAge(savedAt, now) {
        // Floor, not round: a draft saved 30 seconds ago reads as "moments ago", not
        // "1 minute ago".
        const minutes = Math.max(0, Math.floor((now - savedAt) / 60000));
        if (minutes < 1) return 'moments ago';
        if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
        const hours = Math.round(minutes / 60);
        if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
        const days = Math.round(hours / 24);
        return `${days} day${days === 1 ? '' : 's'} ago`;
    }

    function createApprovalPreviewController(config) {
        const settings = config || {};
        const elements = settings.elements || {};
        const editor = elements.editor;
        const preview = elements.preview;
        const loading = elements.loading;
        const submitBtn = elements.submitBtn;
        const restoreBtn = elements.restoreBtn;
        const alertBox = elements.alertBox;
        const diffSummary = elements.diffSummary;

        if (!editor || !preview || !submitBtn || !restoreBtn || !diffSummary) {
            throw new Error('Approval preview controller is missing required elements');
        }

        const baselineText = String(settings.baselineText || '');
        const baselinePreviewText = String(settings.baselinePreviewText || baselineText);
        const baselineAnnotations = Array.isArray(settings.baselineAnnotations)
            ? settings.baselineAnnotations
            : [];
        const baselineHtml = String(settings.baselineHtml || '');
        const displayBaselineHtml = redlinePreview.stripTransientReviewHighlights(baselineHtml);
        const debugPreviewTiming = !!settings.debugPreviewTiming;
        const debounceMs = Number.isFinite(settings.debounceMs) ? settings.debounceMs : 140;
        const workerTimeoutMs = Number.isFinite(settings.workerTimeoutMs)
            ? settings.workerTimeoutMs
            : 6000;
        const hasImportedAnnotations = baselineAnnotations.some((row) => Array.isArray(row) && row.length);
        const annotationMap = Array.isArray(baselineAnnotations) && baselineAnnotations.length
            ? redlinePreview.buildAnnotationMapFromParagraphAnnotations(baselinePreviewText, baselineAnnotations)
            : redlinePreview.buildAnnotationMapFromHtml(
                displayBaselineHtml,
                baselinePreviewText,
                { trimText: false }
            );
        const canonicalBaseline = redlinePreview.buildRevisionComparisonFromAnnotatedPreview(
            baselinePreviewText,
            annotationMap,
            {
                baselineText,
                baselineHtml: displayBaselineHtml,
            }
        );
        const baselineOriginalText = canonicalBaseline.originalText || baselineText;
        const baselineFixedText = canonicalBaseline.currentText || baselineText;
        const baselineOriginalHtml = canonicalBaseline.originalHtml || displayBaselineHtml || '';
        const baselineEditorHtml = canonicalBaseline.editorHtml ||
            redlinePreview.buildEditableHtmlFromBaseline(displayBaselineHtml, baselineFixedText);
        const workerUrl = settings.workerUrl || '/js/live-redline-preview-worker.js?v=20261201-shared-live-preview';
        let editorHasUserInput = false;
        let livePreview = null;

        function showAlert(message, type) {
            if (!alertBox) return;
            alertBox.textContent = message;
            alertBox.className = `alert show ${type || 'success'}`;
            global.scrollTo({ top: 0, behavior: 'smooth' });
        }

        function setLoading(isLoading) {
            if (!loading) return;
            loading.hidden = !isLoading;
        }

        function setPreviewStatus(message) {
            diffSummary.textContent = message;
        }

        function markPreviewStale() {
            setLoading(true);
            setPreviewStatus('Live changes: updating preview...');
        }

        function markPreviewFresh(rendered) {
            setLoading(false);
            if (rendered) {
                setPreviewStatus(`Live changes: ${rendered.insertions} insertions, ${rendered.deletions} deletions`);
            }
        }

        function getEditorText() {
            return redlinePreview.extractCleanTextFromElement(editor).replace(/\r/g, '');
        }

        function getEditorHtml() {
            return editor.innerHTML || '';
        }

        // Local draft recovery. This editor has no server-side draft store, and adding one
        // would mean a hand-applied migration that has silently lagged in production before
        // — failing back to container-local JSON that a redeploy discards, which is exactly
        // the loss this guards against. localStorage keeps a reviewer's session across a
        // crash, an accidental close, or a failed submit without that risk.
        const draftKey = draftStorageKey(settings.submissionId);
        const draftSaveDebounceMs = Number.isFinite(settings.draftSaveDebounceMs)
            ? settings.draftSaveDebounceMs
            : DRAFT_SAVE_DEBOUNCE_MS;
        const draftMaxAgeMs = Number.isFinite(settings.draftMaxAgeMs)
            ? settings.draftMaxAgeMs
            : DRAFT_MAX_AGE_MS;
        const baselineFingerprint = fingerprintText(baselineFixedText);
        let draftSaveTimer = null;

        function getDraftStorage() {
            if (settings.storage) return settings.storage;
            try {
                return global.localStorage || null;
            } catch (error) {
                return null; // Private mode or blocked storage.
            }
        }

        function readStoredDraft() {
            const storage = getDraftStorage();
            if (!storage) return null;
            try {
                const raw = storage.getItem(draftKey);
                return raw ? JSON.parse(raw) : null;
            } catch (error) {
                return null;
            }
        }

        function clearStoredDraft() {
            clearTimeout(draftSaveTimer);
            const storage = getDraftStorage();
            if (!storage) return;
            try {
                storage.removeItem(draftKey);
            } catch (error) {
                // Storage unavailable; nothing to clean up.
            }
        }

        function saveDraftNow() {
            const storage = getDraftStorage();
            if (!storage) return;
            const text = getEditorText();
            if (text === baselineFixedText) {
                clearStoredDraft(); // Back at the submitted text — nothing worth recovering.
                return;
            }
            try {
                storage.setItem(draftKey, JSON.stringify({
                    html: getEditorHtml(),
                    text,
                    savedAt: Date.now(),
                    baseline: baselineFingerprint,
                }));
            } catch (error) {
                // Quota or blocked storage. Recovery is best-effort and must never
                // interrupt an edit in progress.
                console.warn('Could not save approval editor draft:', error && error.message);
            }
        }

        function scheduleDraftSave() {
            clearTimeout(draftSaveTimer);
            draftSaveTimer = setTimeout(saveDraftNow, draftSaveDebounceMs);
        }

        function restoreDraftIfAvailable() {
            const draft = readStoredDraft();
            const restorable = isRestorableDraft(draft, {
                baselineFingerprint,
                baselineText: baselineFixedText,
                maxAgeMs: draftMaxAgeMs,
                now: Date.now(),
            });
            if (!restorable) return null;
            editor.innerHTML = draft.html;
            return draft;
        }

        function logPreviewTiming(label, timings) {
            if (!debugPreviewTiming || !global.console || !console.table) return;
            const rounded = {};
            Object.entries(timings || {}).forEach(([key, value]) => {
                rounded[key] = typeof value === 'number' ? roundTiming(value) : value;
            });
            console.table({ [label]: rounded });
        }

        function lastRendered() {
            return livePreview.getLastRendered();
        }

        function renderLatestPreview(options) {
            return livePreview.render(options).then((rendered) => {
                if (rendered && rendered.unchanged) markPreviewFresh();
                return rendered;
            });
        }

        function schedulePreviewUpdate(options) {
            editorHasUserInput = true;
            livePreview.schedule(options);
        }

        function buildSubmissionPreviewHtml() {
            const lastRenderedHtml = lastRendered().html;
            if (!lastRenderedHtml) {
                return displayBaselineHtml || '';
            }
            return lastRenderedHtml
                .split('\n')
                .map((lineHtml) => `<p>${lineHtml || '<br>'}</p>`)
                .join('');
        }

        async function submitApproval() {
            submitBtn.disabled = true;
            submitBtn.textContent = 'Submitting...';

            try {
                const menuContentText = getEditorText();
                if (livePreview.isStale() || lastRendered().revisedText !== menuContentText) {
                    submitBtn.textContent = 'Refreshing preview...';
                    await renderLatestPreview({ revisedText: menuContentText, forceRender: true });
                }
                const editorHtml = buildSubmissionPreviewHtml();

                if (!menuContentText.trim()) {
                    throw new Error('Approval editor is empty.');
                }

                const response = await fetch(settings.submitUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        editorHtml,
                        menuContentText,
                    }),
                });

                const data = await response.json();
                if (!response.ok) {
                    // Show the server's reason too, so a failure explains itself instead of
                    // only saying "Failed to submit browser approval".
                    const reason = data.error || 'Failed to submit approval';
                    throw new Error(data.details ? `${reason} (${data.details})` : reason);
                }

                const targetSubmissionId = (data && data.submissionId) || settings.submissionId;
                // Only after the server confirms the approval — a failed submit must leave
                // the draft intact, since that is precisely when it is needed.
                clearStoredDraft();
                submitBtn.textContent = 'Loading corrections...';
                global.location.assign(settings.learningUrlBase + encodeURIComponent(targetSubmissionId));
            } catch (error) {
                console.error(error);
                showAlert(`Error submitting approval: ${error.message}`, 'error');
                submitBtn.disabled = false;
                submitBtn.textContent = 'Submit Approval';
            }
        }

        function restoreOriginal() {
            editor.innerHTML = baselineEditorHtml;
            editorHasUserInput = false;
            livePreview.renderNow({ revisedText: baselineFixedText, revisedHtml: baselineEditorHtml });
            clearStoredDraft(); // Explicit revert — the recovered session is no longer wanted.
            editor.focus();
            showAlert('Editor reset to the submitted menu text.', 'success');
        }

        // The preview pipeline (debounce, worker, latest-render-wins, always
        // sending editor HTML) is shared with the submission form.
        livePreview = liveRedlinePreview.createLiveRedlinePreview({
            getBaseline: () => ({ text: baselineOriginalText, html: baselineOriginalHtml || '' }),
            getRevised: () => ({ text: getEditorText(), html: getEditorHtml() }),
            onStale: markPreviewStale,
            onRendered: (rendered) => {
                preview.innerHTML = rendered.html;
                markPreviewFresh(rendered);
            },
            onError: (error) => {
                setLoading(false);
                setPreviewStatus(`Live changes: preview error - ${error.message || 'unable to render'}`);
            },
            onTiming: logPreviewTiming,
            debounceMs,
            // Imported-redline menus are the heavy case; render those off the main thread.
            workerUrl: hasImportedAnnotations ? workerUrl : null,
            workerTimeoutMs,
        });

        editor.innerHTML = baselineEditorHtml;
        const restoredDraft = restoreDraftIfAvailable();
        livePreview.renderNow(restoredDraft
            ? { revisedText: getEditorText(), revisedHtml: getEditorHtml() }
            : { revisedText: baselineFixedText, revisedHtml: baselineEditorHtml });

        if (restoredDraft) {
            editorHasUserInput = true;
            showAlert(
                `Restored your unsaved edits from ${formatDraftAge(restoredDraft.savedAt, Date.now())}. `
                + 'Use "Restore Original" to go back to the submitted menu.',
                'success'
            );
        }

        editor.addEventListener('input', () => {
            schedulePreviewUpdate();
            scheduleDraftSave();
        });

        // Closing the tab mid-debounce would otherwise drop the last edits — the exact
        // moment recovery matters most.
        const flushDraftOnExit = () => saveDraftNow();
        if (typeof global.addEventListener === 'function') {
            global.addEventListener('beforeunload', flushDraftOnExit);
        }
        editor.addEventListener('keydown', (event) => {
            const key = String(event.key || '').toLowerCase();
            if ((event.metaKey || event.ctrlKey) && key === 'b') {
                setTimeout(() => schedulePreviewUpdate(), 0);
            }
        });
        restoreBtn.addEventListener('click', restoreOriginal);
        submitBtn.addEventListener('click', submitApproval);

        return {
            schedulePreviewUpdate,
            renderLatestPreview,
            getDebugState() {
                return livePreview.getDebugState();
            },
            saveDraftNow,
            clearStoredDraft,
            destroy() {
                destroyed = true;
                clearTimeout(draftSaveTimer);
                if (typeof global.removeEventListener === 'function') {
                    global.removeEventListener('beforeunload', flushDraftOnExit);
                }
                livePreview.destroy();
            },
        };
    }

    const api = {
        createApprovalPreviewController,
        draftStorageKey,
        fingerprintText,
        isRestorableDraft,
        formatDraftAge,
    };

    global.MenuApprovalPreviewController = api;

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
