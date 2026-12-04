import { createSubmissionWorkflowHandlers } from '../lib/submission-workflow';

const PROPERTY = 'Test Restaurant - City';

function timeoutError() {
    return Object.assign(new Error('timeout of 5000ms exceeded'), { code: 'ECONNABORTED', isAxiosError: true });
}

function setup(createError: any, lookup: (id: string) => any) {
    const calls: any[] = [];
    const axios = {
        post: jest.fn(async (url: string, payload: any, config?: any) => {
            calls.push({ url, config });
            if (url.endsWith('/create-task')) return { data: { taskId: 'task-1' } };
            if (url === 'http://db.test/submissions') throw createError;
            return { data: {} };
        }),
        put: jest.fn().mockResolvedValue({ data: {} }),
        get: jest.fn(async (url: string) => lookup(decodeURIComponent(url.split('/').pop() || ''))),
    };
    const sendSubmissionConfirmationEmails = jest.fn();
    const deps: any = {
        axios,
        fs: { access: jest.fn(), mkdir: jest.fn(), copyFile: jest.fn() },
        DB_SERVICE_URL: 'http://db.test',
        AI_REVIEW_URL: 'http://ai.test',
        CLICKUP_SERVICE_URL: 'http://clickup.test',
        DEFAULT_ALLERGEN_KEY: 'V - Vegetarian',
        AI_REVIEW_SUBMIT_TIMEOUT_MS: 1000,
        CLICKUP_TASK_CREATE_TIMEOUT_MS: 1000,
        getTempUploadsDir: () => '/tmp/uploads',
        getSubmissionDocumentDir: () => '/tmp/docs',
        getPropertyCatalogFromDb: async () => [{ name: PROPERTY }],
        resolveCityCountryFromCatalog: () => 'City',
        normalizeMenuFooter: (text: string) => ({ body: text, normalizedAllergenLine: '', hadRawNotice: false, preservedFooterText: '' }),
        stripManagedFooterFromHtml: (html: string) => html,
        detectRawUndercookedContent: () => false,
        generateDocxFromForm: jest.fn().mockResolvedValue('/tmp/docs/test.docx'),
        sendAdminAlert: jest.fn(),
        sendSubmissionConfirmationEmails,
        isClientInputError: () => false,
    };
    const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: any) { this.body = b; return this; } };
    const req: any = {
        hostname: 'menus.example.com',
        get: () => '',
        body: {
            submitterName: 'Chef', submitterEmail: 'chef@example.com', submitterJobTitle: 'Chef',
            projectName: 'Restaurant Week Menu', property: PROPERTY, orientation: 'Portrait', menuType: 'prix_fixe',
            servicePeriod: 'Lunch', templateType: 'food', dateNeeded: '2026-12-07', assetType: 'PRINT',
            printRegion: 'US', printWidth: '8.5', printHeight: '14', folded: 'no', cropMarks: 'no', bleedMarks: 'no',
            fileSizeLimit: 'no', turnaroundDays: '5', menuContent: 'Soup\n30', approvals: [], skipAiReview: true,
            submissionMode: 'new',
        },
    };
    return { deps, req, res, calls, sendSubmissionConfirmationEmails };
}

describe('submission save that times out', () => {
    beforeEach(() => {
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        jest.spyOn(console, 'log').mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    it('finishes the submission when the row was saved anyway', async () => {
        const t = setup(timeoutError(), (id) => ({ data: { id: 'uuid', legacy_id: id, approver_dispute_token: 'tok' } }));
        await createSubmissionWorkflowHandlers(t.deps).submitMenu(t.req, t.res);
        expect(t.res.statusCode).toBe(200);
        expect(t.res.body.clickup.taskId).toBe('task-1');
        expect(t.sendSubmissionConfirmationEmails).toHaveBeenCalledWith(expect.objectContaining({ approverDisputeToken: 'tok' }));
        expect(t.calls.filter((c) => c.url === 'http://db.test/submissions')).toHaveLength(1);
        expect(t.calls[0].config).toEqual({ timeout: 30000 });
        expect(t.deps.sendAdminAlert).not.toHaveBeenCalled();
    });

    it.each([
        ['the row was not saved', timeoutError(), () => { throw new Error('404'); }],
        ['the lookup returns another row', timeoutError(), () => ({ data: { id: 'other' } })],
        ['the db answered with an error', Object.assign(timeoutError(), { response: { status: 500 } }), (id: string) => ({ data: { id } })],
    ])('still fails when %s', async (_name, error, lookup) => {
        const t = setup(error, lookup as any);
        await createSubmissionWorkflowHandlers(t.deps).submitMenu(t.req, t.res);
        expect(t.res.statusCode).toBe(500);
        expect(t.calls.some((c) => c.url.endsWith('/create-task'))).toBe(false);
        expect(t.sendSubmissionConfirmationEmails).not.toHaveBeenCalled();
    });
});
