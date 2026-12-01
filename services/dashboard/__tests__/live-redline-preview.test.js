const liveRedlinePreview = require('../public/js/live-redline-preview');

describe('shared live redline preview', () => {
    const baselineHtml = '<p><strong>Toasted Marshmello</strong> 20</p>';
    const baseText = 'Toasted Marshmello 20';

    function createEditorState(text, html) {
        return { text, html };
    }

    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('renderNow keeps editor bold on an edited word and applies the result', () => {
        const onRendered = jest.fn();
        const editor = createEditorState(
            'Toasted Marshmellow 20',
            '<p><strong>Toasted Marshmellow</strong> 20</p>'
        );
        const live = liveRedlinePreview.createLiveRedlinePreview({
            getBaseline: () => ({ text: baseText, html: baselineHtml }),
            getRevised: () => editor,
            onRendered,
        });

        const rendered = live.renderNow();

        expect(rendered.html).toContain('<span class="persistent-ins"><strong>Marshmellow</strong></span>');
        expect(onRendered).toHaveBeenCalledWith(rendered, expect.objectContaining({ revisedText: editor.text }));
        expect(live.getLastRendered().revisedText).toBe(editor.text);
    });

    test('always sends the editor HTML, however long the menu is', () => {
        const filler = Array.from({ length: 120 }, (_, i) => `dish ${i}, citrus, herbs, olive oil 18`);
        const longBase = [baseText, ...filler].join('\n');
        const longRevised = longBase.replace('Marshmello', 'Marshmellow');
        const longRevisedHtml = `<p><strong>Toasted Marshmellow</strong> 20</p>${filler.map((l) => `<p>${l}</p>`).join('')}`;
        expect(longRevised.length).toBeGreaterThan(2400);

        const live = liveRedlinePreview.createLiveRedlinePreview({
            getBaseline: () => ({ text: longBase, html: `${baselineHtml}${filler.map((l) => `<p>${l}</p>`).join('')}` }),
            getRevised: () => ({ text: longRevised, html: longRevisedHtml }),
        });

        expect(live.renderNow().html).toContain('<strong>Marshmellow</strong>');
    });

    test('strips transient AI highlights but keeps bold by default', () => {
        const onRendered = jest.fn();
        const live = liveRedlinePreview.createLiveRedlinePreview({
            getBaseline: () => ({ text: baseText, html: baselineHtml }),
            getRevised: () => ({
                text: baseText,
                html: '<p><strong>Toasted <span style="background-color: rgba(74, 124, 89, 0.2)">Marshmello</span></strong> 20</p>',
            }),
            onRendered,
        });

        const rendered = live.renderNow();
        expect(rendered.html).not.toContain('background');
        expect(onRendered.mock.calls[0][1].revisedHtml).toBe('<p><strong>Toasted Marshmello</strong> 20</p>');
    });

    test('schedule debounces typing and renders only the latest editor content', async () => {
        const onRendered = jest.fn();
        const onStale = jest.fn();
        const editor = createEditorState(baseText, baselineHtml);
        const live = liveRedlinePreview.createLiveRedlinePreview({
            getBaseline: () => ({ text: baseText, html: baselineHtml }),
            getRevised: () => editor,
            onRendered,
            onStale,
            debounceMs: 100,
        });

        editor.text = 'Toasted Marshmellox 20';
        editor.html = '<p><strong>Toasted Marshmellox</strong> 20</p>';
        live.schedule();
        editor.text = 'Toasted Marshmellow 20';
        editor.html = '<p><strong>Toasted Marshmellow</strong> 20</p>';
        live.schedule();

        expect(onStale).toHaveBeenCalledTimes(2);
        expect(live.isStale()).toBe(true);
        jest.advanceTimersByTime(100); // debounce
        jest.runOnlyPendingTimers(); // main-thread render tick
        await Promise.resolve();

        expect(onRendered).toHaveBeenCalledTimes(1);
        expect(onRendered.mock.calls[0][0].html).toContain('<strong>Marshmellow</strong>');
        expect(live.isStale()).toBe(false);
    });

    test('render resolves unchanged when nothing changed since the last render', async () => {
        const live = liveRedlinePreview.createLiveRedlinePreview({
            getBaseline: () => ({ text: baseText, html: baselineHtml }),
            getRevised: () => ({ text: baseText, html: baselineHtml }),
        });
        live.renderNow();

        await expect(live.render()).resolves.toMatchObject({ unchanged: true });
    });

    test('explicit base text overrides the configured baseline for one render', () => {
        const live = liveRedlinePreview.createLiveRedlinePreview({
            getBaseline: () => ({ text: 'unused', html: '' }),
            getRevised: () => ({ text: 'unused', html: '' }),
        });

        const rendered = live.renderNow({
            baseText,
            baseHtml: baselineHtml,
            revisedText: 'Toasted Marshmellow 20',
            revisedHtml: '<p><strong>Toasted Marshmellow</strong> 20</p>',
        });

        expect(rendered.html).toContain('<span class="persistent-del"><strong>Marshmello</strong></span>');
        expect(rendered.html).not.toContain('unused');
    });
});
