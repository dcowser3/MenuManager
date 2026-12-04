import * as path from 'path';
import { getTenantConfig } from '@menumanager/tenant-config';
import {
    ALLOWED_MENU_IMAGE_EXTENSIONS,
    MAX_LONG_TEXT_LENGTH,
    assertUploadedFileType,
    buildMenuFilename,
    hasAllowedExtension,
    sanitizePlainTextInput,
    sanitizeStoredFileName,
} from './upload-security';
import { normalizeSubmissionBody } from './request-normalization';
import { containsAnyRawNotice, readRawNoticeNotNeeded } from './menu-footer';
import { countMenuLineChanges } from './changed-lines';
import {
    describeServiceError,
    mergeClickUpHandoffMetadata,
    withSubmissionReference,
} from './clickup-handoff';

type SubmissionWorkflowDeps = {
    axios: any;
    fs: typeof import('fs').promises;
    DB_SERVICE_URL: string;
    AI_REVIEW_URL: string;
    CLICKUP_SERVICE_URL: string;
    DEFAULT_ALLERGEN_KEY: string;
    PUBLIC_FORM_SUPPORT_EMAIL?: string;
    AI_REVIEW_SUBMIT_TIMEOUT_MS: number;
    AI_REVIEW_SEED?: number;
    CLICKUP_TASK_CREATE_TIMEOUT_MS: number;
    // How long to wait for the db service to save a new submission. Default 30 s.
    SUBMISSION_CREATE_TIMEOUT_MS?: number;
    getTempUploadsDir: () => string;
    getSubmissionDocumentDir: (projectName: string, property: string, submissionId: string) => string;
    getPropertyCatalogFromDb: () => Promise<any[]>;
    resolveCityCountryFromCatalog: (property: string, catalog: any[]) => string;
    normalizeMenuFooter: (text: string, fallbackAllergens?: string) => {
        body: string;
        normalizedAllergenLine: string;
        hadRawNotice: boolean;
        preservedFooterText: string;
    };
    stripManagedFooterFromHtml: (html: string) => string;
    detectRawUndercookedContent: (text: string) => boolean;
    generateDocxFromForm: (submissionId: string, formData: any, options?: { outputPath?: string }) => Promise<string>;
    sendAdminAlert: (alert: any) => void;
    sendSubmissionConfirmationEmails?: (input: {
        submissionId: string;
        projectName: string;
        property: string;
        submitterName: string;
        submitterEmail: string;
        approvals: Array<{ approved: boolean; name: string; position: string; email: string }>;
        docxPath: string;
        filename: string;
        approverDisputeToken?: string;
    }) => void;
    isClientInputError: (error: any) => boolean;
    linkBasicAiCheckAuditsToSubmission?: (attemptId: string, submissionId: string) => Promise<void>;
    getDraftSession?: (token: string) => Promise<any>;
    // Menu-identity freshness of a baseline (db /submissions/baseline-freshness).
    getBaselineFreshness?: (baselineId: string) => Promise<any>;
    // Raw approved baseline row from the database (never the request body).
    getApprovedBaseline?: (baselineId: string) => Promise<any>;
    logFormAttemptEvent?: (event: Record<string, any>) => void | Promise<void>;
    // Window in which a repeat of the same attempt id + draft token returns the
    // first submission instead of creating another. Default 2 minutes.
    submitIdempotencyWindowMs?: number;
    lockDraftSession?: (token: string, submittedSubmissionId: string) => Promise<any>;
    runSubmissionReview?: (input: {
        submissionId: string;
        text: string;
        submitterEmail: string;
        filename: string;
        originalPath: string;
        projectName: string;
        property: string;
        templateType: string;
        menuType: string;
        allergens: string;
        submissionMode: string;
        revisionSource: string;
    }) => Promise<{
        reviewStatus: { complete: boolean; transportStatus: string; reusable: boolean };
        outputHash: string;
        policyHash: string;
        contextHash: string;
        engineVersion: string;
        correctedMenu: string;
        reason?: string;
        diagnostics?: Array<Record<string, unknown>>;
    }>;
    recordSubmissionReviewAudit?: (input: {
        submissionId: string;
        projectName: string;
        property: string;
        templateType: string;
        status: string;
        complete: boolean;
        transportStatus: string;
        reusable: boolean;
        reason: string;
        artifactProvenance: 'coordinator_reviewed' | 'unreviewed_fallback';
        outputHash: string;
        policyHash: string;
        contextHash: string;
        engineVersion: string;
        diagnostics?: Array<Record<string, unknown>>;
    }) => void | Promise<void>;
};

function getRequestHostname(req: any): string {
    const hostHeader = `${req?.hostname || (typeof req?.get === 'function' ? req.get('host') : '') || req?.headers?.host || ''}`.trim();
    if (!hostHeader) return '';
    if (hostHeader.startsWith('[')) {
        return hostHeader.slice(1, hostHeader.indexOf(']')).toLowerCase();
    }
    return hostHeader.split(':')[0].toLowerCase();
}

function isLocalDashboardRequest(req: any): boolean {
    if (process.env.NODE_ENV === 'production') return false;
    const hostname = getRequestHostname(req);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function mergeFooterText(...values: string[]): string {
    const seen = new Set<string>();
    const lines: string[] = [];

    for (const value of values) {
        for (const line of `${value || ''}`.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const key = trimmed.replace(/\s+/g, ' ').toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            lines.push(trimmed);
        }
    }

    return lines.join('\n');
}

function hasRequiredSubmissionValue(value: unknown): boolean {
    if (value === null || value === undefined) return false;
    if (typeof value === 'string') return value.trim().length > 0;
    return !!value;
}

export function getMissingRequiredSubmissionFieldLabels(fields: Record<string, unknown>): string[] {
    return Object.entries(fields)
        .filter(([, value]) => !hasRequiredSubmissionValue(value))
        .map(([label]) => label);
}

function buildMissingRequiredSubmissionFieldsError(labels: string[]): string {
    return `Please complete these required fields: ${labels.join(', ')}.`;
}


function normalizeComparableDetail(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (value === true) return 'yes';
    if (value === false) return '';
    return `${value}`.trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeComparableFlag(value: unknown): string {
    return value === true || `${value || ''}`.trim().toLowerCase() === 'yes' || `${value || ''}`.trim().toLowerCase() === 'true' ? 'yes' : '';
}

function idSetForBaseline(...sources: any[]): Set<string> {
    const ids = new Set<string>();
    for (const source of sources) {
        const values = Array.isArray(source) ? source : [source];
        for (const value of values) {
            const normalized = `${value || ''}`.trim();
            if (normalized) ids.add(normalized);
        }
    }
    return ids;
}

function formatApprovalDate(value: unknown): string {
    const parsed = Date.parse(`${value || ''}`);
    if (Number.isNaN(parsed)) return 'an unknown date';
    return new Date(parsed).toISOString().slice(0, 10);
}

// Project details that make a modification a real change even when the menu
// text is identical (size, orientation, asset type, ...). Request-only fields
// (date needed, turnaround, submitter, approvers) are deliberately excluded:
// they change on every request and say nothing about the menu.
export function listProjectDetailChanges(baseline: any, submitted: Record<string, unknown>): string[] {
    const comparisons: Array<[string, unknown, unknown, 'text' | 'flag']> = [
        ['project name', baseline?.project_name, submitted.projectName, 'text'],
        ['template type', baseline?.template_type || 'food', submitted.templateType, 'text'],
        ['menu type', baseline?.menu_type || 'standard', submitted.menuType || 'standard', 'text'],
        ['service period', baseline?.service_period, submitted.servicePeriod, 'text'],
        ['orientation', baseline?.orientation, submitted.orientation, 'text'],
        ['asset type', baseline?.asset_type, submitted.assetType, 'text'],
        ['print width', baseline?.print_width, submitted.printWidth, 'text'],
        ['print height', baseline?.print_height, submitted.printHeight, 'text'],
        ['print region', baseline?.print_region, submitted.printRegion, 'text'],
        ['print size', baseline?.print_size, submitted.printSize, 'text'],
        ['digital width', baseline?.digital_width, submitted.digitalWidth, 'text'],
        ['digital height', baseline?.digital_height, submitted.digitalHeight, 'text'],
        ['folded', baseline?.folded, submitted.folded, 'flag'],
        ['crop marks', baseline?.crop_marks, submitted.cropMarks, 'flag'],
        ['bleed marks', baseline?.bleed_marks, submitted.bleedMarks, 'flag'],
        ['file size limit', baseline?.file_size_limit, submitted.fileSizeLimit, 'flag'],
        ['file size limit (MB)', baseline?.file_size_limit_mb, submitted.fileSizeLimitMb, 'text'],
        ['file delivery notes', baseline?.file_delivery_notes, submitted.fileDeliveryNotes, 'text'],
        ['allergen line', baseline?.allergens, submitted.allergens, 'text'],
    ];
    return comparisons
        .filter(([, before, after, kind]) => kind === 'flag'
            ? normalizeComparableFlag(before) !== normalizeComparableFlag(after)
            : normalizeComparableDetail(before) !== normalizeComparableDetail(after))
        .map(([label]) => label);
}

export function createSubmissionWorkflowHandlers(deps: SubmissionWorkflowDeps) {
    const publicSupportEmail = deps.PUBLIC_FORM_SUPPORT_EMAIL || getTenantConfig().emails.publicSupport;

    const triggerAiReview = async (input: {
        submissionId: string;
        submitterEmail: string;
        filename: string;
        originalPath: string;
        projectName: string;
        skipAi: boolean;
        templateType: string;
        reviewText?: string;
        property?: string;
        menuType?: string;
        allergens?: string;
        submissionMode?: string;
        revisionSource?: string;
        artifactFormData?: Record<string, unknown>;
    }) => {
        try {
            if (input.skipAi) {
                console.log(`Skipping AI review for submission ${input.submissionId} (template: ${input.templateType})`);
                return;
            }

            if (deps.runSubmissionReview) {
                const text = input.reviewText || (await require('mammoth').extractRawText({ path: input.originalPath })).value;
                const review = await deps.runSubmissionReview({
                    submissionId: input.submissionId,
                    text,
                    submitterEmail: input.submitterEmail,
                    filename: input.filename,
                    originalPath: input.originalPath,
                    projectName: input.projectName,
                    property: input.property || '',
                    templateType: input.templateType,
                    menuType: input.menuType || 'standard',
                    allergens: input.allergens || '',
                    submissionMode: input.submissionMode || 'new',
                    revisionSource: input.revisionSource || '',
                });

                const reviewed = review.reviewStatus.complete && review.reviewStatus.transportStatus === 'complete';
                const draftPath = path.join(path.dirname(input.originalPath), `${input.submissionId}-draft.docx`);
                if (reviewed) {
                    if (input.artifactFormData && deps.generateDocxFromForm && review.correctedMenu) {
                        await deps.generateDocxFromForm(input.submissionId, {
                            ...input.artifactFormData,
                            menuContent: review.correctedMenu,
                            menuContentHtml: undefined,
                        }, { outputPath: draftPath });
                    } else {
                        await deps.fs.copyFile(input.originalPath, draftPath);
                    }
                    await deps.axios.put(`${deps.DB_SERVICE_URL}/submissions/${input.submissionId}`, {
                        status: 'pending_human_review',
                        ai_draft_path: draftPath,
                    });
                } else {
                    await deps.axios.put(`${deps.DB_SERVICE_URL}/submissions/${input.submissionId}`, {
                        status: 'pending_human_review',
                    });
                }
                await deps.recordSubmissionReviewAudit?.({
                    submissionId: input.submissionId,
                    projectName: input.projectName,
                    property: input.property || '',
                    templateType: input.templateType,
                    status: review.reviewStatus.complete ? review.reviewStatus.transportStatus : 'rejected',
                    complete: review.reviewStatus.complete,
                    transportStatus: review.reviewStatus.transportStatus,
                    reusable: review.reviewStatus.reusable,
                    reason: review.reason || (reviewed ? 'completed' : 'coordinator_not_complete'),
                    artifactProvenance: reviewed ? 'coordinator_reviewed' : 'unreviewed_fallback',
                    outputHash: review.outputHash,
                    policyHash: review.policyHash,
                    contextHash: review.contextHash,
                    engineVersion: review.engineVersion,
                    diagnostics: review.diagnostics,
                });
                console.log(`Coordinated AI review ${reviewed ? 'completed' : 'did not complete'} for ${input.submissionId} (${review.reviewStatus.transportStatus})`);
                return;
            }

            const mammoth = require('mammoth');
            const result = await mammoth.extractRawText({ path: input.originalPath });
            const text = result.value;

            await deps.axios.post(`${deps.AI_REVIEW_URL}/ai-review`, {
                text,
                submission_id: input.submissionId,
                submitter_email: input.submitterEmail,
                filename: input.filename,
                original_path: input.originalPath,
                seed: deps.AI_REVIEW_SEED ?? null,
            }, { timeout: deps.AI_REVIEW_SUBMIT_TIMEOUT_MS });

            console.log(`✓ AI review triggered for ${input.submissionId}`);
        } catch (aiError: any) {
            console.error('Error triggering AI review:', aiError.message);
            try {
                await deps.axios.put(`${deps.DB_SERVICE_URL}/submissions/${input.submissionId}`, {
                    status: input.skipAi ? 'submitted_no_ai_review' : 'pending_human_review'
                });
            } catch (statusError: any) {
                console.error('Failed to keep submission in manual review after AI review failure:', statusError.message);
            }
            deps.sendAdminAlert({
                alert_type: 'ai_review_failed',
                severity: 'warning',
                service: 'dashboard',
                submission_id: input.submissionId,
                message: `AI review failed for "${input.projectName}". Submission moved to manual review.`,
                details: { error: aiError.message },
            });
        }
    };

    // Saves the submission row. A save that times out may still have landed in the
    // db; failing there left a saved menu with no ClickUp task, email or review.
    // So when no response came back, look the row up before calling it a failure.
    const createSubmissionRecord = async (submissionId: string, payload: Record<string, unknown>) => {
        try {
            return await deps.axios.post(`${deps.DB_SERVICE_URL}/submissions`, payload, {
                timeout: deps.SUBMISSION_CREATE_TIMEOUT_MS ?? 30000,
            });
        } catch (createError: any) {
            if (createError?.response || !createError?.isAxiosError) throw createError;
            try {
                const existing = await deps.axios.get(`${deps.DB_SERVICE_URL}/submissions/${encodeURIComponent(submissionId)}`);
                const row = existing?.data;
                if (row && (row.id === submissionId || row.legacy_id === submissionId)) {
                    console.warn(`Submission ${submissionId} was saved although the save call failed (${createError.message}); continuing.`);
                    return existing;
                }
            } catch (lookupError: any) {
                console.error(`Could not confirm whether ${submissionId} was saved:`, lookupError?.message || lookupError);
            }
            throw createError;
        }
    };

    const uploadMenuImage = async (req: any, res: any) => {
        try {
            if (!req.file) {
                return res.status(400).json({ error: 'No image uploaded' });
            }

            const fileName = sanitizeStoredFileName(req.file.originalname, path.basename(req.file.path));
            if (!hasAllowedExtension(fileName, ALLOWED_MENU_IMAGE_EXTENSIONS)) {
                return res.status(400).json({ error: 'Only PNG, JPG, GIF, WEBP, or PDF uploads are allowed' });
            }
            await assertUploadedFileType(req.file.path, ['png', 'jpg', 'gif', 'webp', 'pdf']);

            res.json({
                success: true,
                menuImagePath: req.file.path,
                menuImageFileName: fileName,
            });
        } catch (error: any) {
            console.error('Error uploading menu image:', error.message);
            res.status(deps.isClientInputError(error) ? 400 : 500).json({ error: 'Failed to upload menu image', details: error.message });
        }
    };

    const submitMenuOnce = async (req: any, res: any) => {
        try {
            const {
                width,
                height,
                printWidth,
                printHeight,
                printRegion,
                printSize,
                folded,
                digitalWidth,
                digitalHeight,
                cropMarks,
                bleedMarks,
                fileSizeLimit,
                fileSizeLimitMb,
                fileDeliveryNotes,
                turnaroundDays,
                containsRawUndercooked,
                chefPersistentDiff,
                skipAiReview,
            } = req.body;

            const {
                safeSubmitterName,
                safeSubmitterEmail,
                safeSubmitterJobTitle,
                safeProjectName,
                safeProperty,
                safeOrientation,
                safeMenuType,
                safeServicePeriod,
                safeTemplateType,
                safeDateNeeded,
                safeAssetType,
                safeHotelName,
                safeCityCountryInput,
                safeAllergens,
                safeMenuContent,
                safeMenuContentHtml,
                safePersistentDiffHtml,
                safePreservedFooterText,
                safeFileDeliveryNotes,
                safeSubmissionMode,
                safeRevisionBaseSubmissionId,
                safeRevisionSource,
                safeRevisionBaselineFileName,
                safeBaseApprovedMenuContent,
                safeMenuImageFileName,
                normalizedApprovals,
                normalizedCriticalOverrides,
                safeRevisionBaselineDocPath,
                safeMenuImagePath,
            } = normalizeSubmissionBody(req.body, deps.getTempUploadsDir());

            const wantsPrint = safeAssetType === 'PRINT' || safeAssetType === 'BOTH';
            const wantsDigital = safeAssetType === 'DIGITAL' || safeAssetType === 'BOTH';
            const normalizedTemplateType = safeTemplateType || 'food';
            const skipAi = !!skipAiReview || normalizedTemplateType === 'non_beverage';
            const minTurnaroundDays = safeSubmissionMode === 'modification' ? 2 : 5;
            const parsedTurnaroundDays = Number.parseInt(`${turnaroundDays || ''}`, 10);
            const normalizedTurnaroundDays = Number.isFinite(parsedTurnaroundDays) ? parsedTurnaroundDays : minTurnaroundDays;
            const normalizedProperty = safeProperty;
            const propertyCatalog = await deps.getPropertyCatalogFromDb();
            const normalizedCityCountry = deps.resolveCityCountryFromCatalog(normalizedProperty, propertyCatalog) || safeCityCountryInput;

            const missingRequiredFields = getMissingRequiredSubmissionFieldLabels({
                'submitter name': safeSubmitterName,
                'submitter email': safeSubmitterEmail,
                'submitter job title': safeSubmitterJobTitle,
                'project name': safeProjectName,
                property: normalizedProperty,
                orientation: safeOrientation,
                'menu type': safeMenuType,
                'service period': safeServicePeriod,
                'template type': safeTemplateType,
                'date needed': safeDateNeeded,
                'asset type': safeAssetType,
                'menu content': safeMenuContent,
            });
            if (missingRequiredFields.length) {
                return res.status(400).json({
                    error: buildMissingRequiredSubmissionFieldsError(missingRequiredFields),
                    missingFields: missingRequiredFields,
                });
            }
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(safeSubmitterEmail)) {
                return res.status(400).json({ error: 'A valid submitter email is required' });
            }
            if (!normalizedCityCountry) {
                return res.status(400).json({ error: 'Selected property must map to a configured location' });
            }
            const isAllowedProperty = propertyCatalog.some((item) => item.name.toLowerCase() === normalizedProperty.toLowerCase());
            if (!isAllowedProperty) {
                return res.status(400).json({ error: 'Property must be selected from the configured property list' });
            }
            if (normalizedTurnaroundDays < minTurnaroundDays) {
                return res.status(400).json({
                    error: `Turnaround days must be at least ${minTurnaroundDays} for ${safeSubmissionMode === 'modification' ? 'modification' : 'new'} submissions`
                });
            }
            if (wantsDigital) {
                const missingDigitalFields = getMissingRequiredSubmissionFieldLabels({
                    'digital width': digitalWidth,
                    'digital height': digitalHeight,
                });
                if (missingDigitalFields.length) {
                    return res.status(400).json({
                        error: buildMissingRequiredSubmissionFieldsError(missingDigitalFields),
                        missingFields: missingDigitalFields,
                    });
                }
            }
            if (wantsPrint) {
                const missingPrintFields = getMissingRequiredSubmissionFieldLabels({
                    'print region': printRegion,
                    folded,
                    'crop marks': cropMarks,
                    'bleed marks': bleedMarks,
                    'file size limit': fileSizeLimit,
                });
                if (missingPrintFields.length) {
                    return res.status(400).json({
                        error: buildMissingRequiredSubmissionFieldsError(missingPrintFields),
                        missingFields: missingPrintFields,
                    });
                }
                if (printRegion === 'US') {
                    const missingUsPrintFields = getMissingRequiredSubmissionFieldLabels({
                        'print width': printWidth,
                        'print height': printHeight,
                    });
                    if (missingUsPrintFields.length) {
                        return res.status(400).json({
                            error: buildMissingRequiredSubmissionFieldsError(missingUsPrintFields),
                            missingFields: missingUsPrintFields,
                        });
                    }
                }
                if (printRegion === 'NON_US' && !printSize) {
                    return res.status(400).json({
                        error: buildMissingRequiredSubmissionFieldsError(['A-size selection']),
                        missingFields: ['A-size selection'],
                    });
                }
            }
            if (safeSubmissionMode === 'modification' && !safeRevisionBaseSubmissionId && !safeRevisionBaselineDocPath) {
                return res.status(400).json({ error: 'Modification flow requires a prior approved submission or uploaded approved baseline document' });
            }
            if (safeSubmissionMode === 'modification' && safeRevisionSource === 'uploaded_baseline' && safeRevisionBaseSubmissionId) {
                const lineageConfirmed = req.body?.lineageConfirmed === true || req.body?.lineageConfirmed === 'true';
                if (!lineageConfirmed) {
                    return res.status(400).json({ error: 'Uploaded-baseline lineage must be explicitly confirmed' });
                }
                try {
                    const baselineResponse = await deps.axios.get(`${deps.DB_SERVICE_URL}/submissions/${encodeURIComponent(safeRevisionBaseSubmissionId)}`);
                    const baseline = baselineResponse.data || {};
                    const approved = ['approved', 'approved_override'].includes(`${baseline.status || ''}`.toLowerCase());
                    if (!approved || `${baseline.property || ''}`.trim().toLowerCase() !== normalizedProperty.toLowerCase()) {
                        return res.status(400).json({ error: 'Confirmed baseline must be an approved submission for the same property' });
                    }
                } catch (error: any) {
                    return res.status(400).json({ error: 'Confirmed baseline could not be validated' });
                }
            }

            const printSizeForDocx = wantsPrint
                ? (printRegion === 'NON_US' ? (printSize || 'N/A') : `${printWidth || width || ''} x ${printHeight || height || ''} inches`)
                : '';
            const digitalSizeForDocx = wantsDigital
                ? `${digitalWidth || width || ''} x ${digitalHeight || height || ''} pixels`
                : '';
            const sizeForDocx = safeAssetType === 'BOTH'
                ? `Digital: ${digitalSizeForDocx} | Print: ${printSizeForDocx}`
                : (wantsPrint ? printSizeForDocx : digitalSizeForDocx);
            const footerMetadata = deps.normalizeMenuFooter(safeMenuContent, safeAllergens || '');
            const explicitFooterMetadata = deps.normalizeMenuFooter(safePreservedFooterText || '', '');
            const effectiveAllergens = footerMetadata.normalizedAllergenLine || deps.DEFAULT_ALLERGEN_KEY;
            const normalizedMenuContent = footerMetadata.body;
            const normalizedMenuContentHtml = deps.stripManagedFooterFromHtml(safeMenuContentHtml || '');
            const normalizedPersistentDiffHtml = deps.stripManagedFooterFromHtml(safePersistentDiffHtml || '');
            const preservedFooterText = mergeFooterText(
                footerMetadata.preservedFooterText,
                explicitFooterMetadata.preservedFooterText
            );
            const docxMenuContentHtml =
                safeSubmissionMode === 'modification' && normalizedPersistentDiffHtml
                    ? normalizedPersistentDiffHtml
                    : normalizedMenuContentHtml;
            // The notice is normally already in the menu text (the AI check adds it when
            // the menu needs it). This append is the safety net for a menu submitted
            // without it; the chef's "doesn't need the notice" box always wins.
            const selectedRawFlag = `${containsRawUndercooked}` === 'true' || containsRawUndercooked === true;
            const rawNoticeNotNeeded = readRawNoticeNotNeeded(req.body);
            const detectedRawFlag = deps.detectRawUndercookedContent(normalizedMenuContent);
            const hadRawNotice = footerMetadata.hadRawNotice
                || explicitFooterMetadata.hadRawNotice
                || containsAnyRawNotice(safeMenuContent)
                || containsAnyRawNotice(safePreservedFooterText || '');
            const shouldAddRawNotice = !hadRawNotice && !rawNoticeNotNeeded && (selectedRawFlag || detectedRawFlag);

            const submissionId = `form-${Date.now()}`;
            const formAttemptId = sanitizePlainTextInput(
                (typeof req.get === 'function' ? req.get('x-menumanager-attempt-id') : '') || req.body?.attemptId,
                { maxLength: 100 }
            ) || null;
            const draftSessionToken = sanitizePlainTextInput(req.body?.draftSessionToken, { maxLength: 160 }).trim();
            let draftSessionId: string | null = null;
            let draft: any = null;
            if (draftSessionToken && deps.getDraftSession) {
                draft = await deps.getDraftSession(draftSessionToken);
                draftSessionId = `${draft?.id || ''}`.trim() || null;
                if (draft?.status === 'submitted') {
                    const error: any = new Error('This shared draft has already been submitted. Reload the edit link to view the submitted state.');
                    error.statusCode = 409;
                    throw error;
                }
                if (draft?.status === 'expired') {
                    const error: any = new Error('This shared draft has expired. Start a fresh edit from the approved menu.');
                    error.statusCode = 410;
                    throw error;
                }
            }

            // Every guard below runs before any DOCX, submission row, or ClickUp
            // task exists. A rejection is a plain-language 4xx the form shows,
            // and is logged to form_attempt_logs as `submit_rejected`.
            const rejectSubmission = (statusCode: number, code: string, message: string, extra: Record<string, unknown> = {}) => {
                void Promise.resolve(deps.logFormAttemptEvent?.({
                    attemptId: formAttemptId,
                    eventType: 'submit_rejected',
                    route: '/api/form/submit',
                    statusCode,
                    submitterEmail: safeSubmitterEmail,
                    submitterName: safeSubmitterName,
                    projectName: safeProjectName,
                    property: normalizedProperty,
                    servicePeriod: safeServicePeriod,
                    templateType: normalizedTemplateType,
                    submissionMode: safeSubmissionMode,
                    revisionSource: safeRevisionSource,
                    draftSessionId,
                    errorMessage: message,
                    details: {
                        code,
                        revisionBaseSubmissionId: safeRevisionBaseSubmissionId || null,
                        draftBaseSubmissionId: draft?.base_submission_id || null,
                        ...extra,
                    },
                })).catch((logError: any) => console.error('Failed to log rejected submission:', logError?.message || logError));
                console.warn(`Submission rejected (${code}): ${message}`);
                return res.status(statusCode).json({ error: message, code, ...extra });
            };

            if (draft && draft.status === 'active') {
                const draftBaseline = draft.baseline || {};
                const draftBaseName = `${draftBaseline.projectName || 'the approved menu'}`;
                const draftBaseIds = idSetForBaseline(draft.base_submission_id, draftBaseline.id, draftBaseline.idAliases, draft.baselineFreshness?.baselineIdForms);
                // (3a) The body must be an edit of the draft's own baseline.
                if (safeSubmissionMode !== 'modification' || !safeRevisionBaseSubmissionId || !draftBaseIds.has(safeRevisionBaseSubmissionId)) {
                    return rejectSubmission(409, 'draft_baseline_mismatch',
                        `This submission does not match its draft. The draft is an edit of "${draftBaseName}", but the form sent a different menu. Nothing was submitted. Reload the draft link and try again.`,
                        { draftBaseline: { id: draftBaseline.id || draft.base_submission_id, projectName: draftBaseline.projectName || '' } });
                }

                // (3b) Server is the authority on staleness at submit time.
                let freshness: any = draft.baselineFreshness || null;
                if (!freshness && deps.getBaselineFreshness) {
                    try {
                        freshness = await deps.getBaselineFreshness(`${draft.base_submission_id || safeRevisionBaseSubmissionId}`);
                    } catch (freshnessError: any) {
                        // Unknown lineage never gates.
                        console.warn('Baseline freshness unavailable at submit (not gating):', freshnessError?.message || freshnessError);
                    }
                }
                if (freshness?.stale) {
                    const newer = freshness.newerVersion || {};
                    return rejectSubmission(409, 'draft_baseline_stale',
                        `A newer version of this menu ("${newer.projectName || draftBaseName}", approved ${formatApprovalDate(newer.reviewedAt || newer.updatedAt)}) was approved after this draft started. Nothing was submitted, and this draft and its saved text were not changed. Open the current version to make your edits.`,
                        { newerVersion: { id: newer.id || '', projectName: newer.projectName || '', reviewedAt: newer.reviewedAt || newer.updatedAt || '' } });
                }

                // (3c) Name or template type moving away from the draft's
                // baseline needs an explicit confirmation from the chef.
                const metadataChanges: Array<{ field: string; from: string; to: string }> = [];
                if (normalizeComparableDetail(draftBaseline.projectName) !== normalizeComparableDetail(safeProjectName)) {
                    metadataChanges.push({ field: 'project name', from: `${draftBaseline.projectName || ''}`, to: safeProjectName });
                }
                if (normalizeComparableDetail(draftBaseline.templateType || 'food') !== normalizeComparableDetail(normalizedTemplateType)) {
                    metadataChanges.push({ field: 'template type', from: `${draftBaseline.templateType || 'food'}`, to: normalizedTemplateType });
                }
                const metadataChangeConfirmed = req.body?.metadataChangeConfirmed === true || req.body?.metadataChangeConfirmed === 'true';
                if (metadataChanges.length && !metadataChangeConfirmed) {
                    const described = metadataChanges.map((change) => `${change.field} from "${change.from}" to "${change.to}"`).join(' and ');
                    return rejectSubmission(409, 'metadata_change_unconfirmed',
                        `This draft would change the ${described}. Nothing was submitted. Confirm the change in the form, then submit again.`,
                        { metadataChanges });
                }
            }

            // (4) A modification of a database baseline with zero changed menu
            // lines and no project-detail change is not a submission. Compared
            // against the baseline loaded from the database (never the request's
            // baseApprovedMenuContent), with the Basic AI check's line comparison.
            // Brand-new and uploaded-baseline/unapproved flows are not gated.
            const unapprovedModeRequested = req.body?.unapprovedMode === true || req.body?.unapprovedMode === 'true';
            if (safeSubmissionMode === 'modification' && safeRevisionSource === 'database' && safeRevisionBaseSubmissionId
                && !unapprovedModeRequested && deps.getApprovedBaseline) {
                let baselineRow: any = null;
                try {
                    baselineRow = await deps.getApprovedBaseline(safeRevisionBaseSubmissionId);
                } catch (baselineError: any) {
                    // Fail toward keeping the chef's submission.
                    console.warn('Zero-change guard skipped: baseline unavailable:', baselineError?.message || baselineError);
                }
                const baselineText = `${baselineRow?.approved_menu_content || baselineRow?.menu_content || ''}`;
                if (baselineRow && baselineText.trim()) {
                    const baselineBody = deps.normalizeMenuFooter(baselineText, '').body;
                    const lineChanges = countMenuLineChanges(baselineBody, normalizedMenuContent);
                    const detailChanges = listProjectDetailChanges(baselineRow, {
                        projectName: safeProjectName,
                        templateType: normalizedTemplateType,
                        menuType: safeMenuType,
                        servicePeriod: safeServicePeriod,
                        orientation: safeOrientation,
                        assetType: safeAssetType,
                        printWidth, printHeight, printRegion, printSize,
                        digitalWidth, digitalHeight,
                        folded, cropMarks, bleedMarks, fileSizeLimit, fileSizeLimitMb,
                        fileDeliveryNotes: safeFileDeliveryNotes,
                        allergens: footerMetadata.normalizedAllergenLine || safeAllergens || baselineRow.allergens || '',
                    });
                    if (lineChanges.total === 0 && detailChanges.length === 0) {
                        return rejectSubmission(422, 'no_changes',
                            `Nothing changed from the approved menu "${baselineRow.project_name || 'this menu'}". Edit the menu text or a project detail before submitting a modification. Nothing was submitted.`,
                            { baselineId: safeRevisionBaseSubmissionId });
                    }
                }
            }
            const localTestingRequest = isLocalDashboardRequest(req);
            const docxPath = await deps.generateDocxFromForm(submissionId, {
                projectName: safeProjectName,
                property: normalizedProperty,
                size: sizeForDocx,
                orientation: safeOrientation,
                menuType: safeMenuType || 'standard',
                templateType: normalizedTemplateType === 'non_beverage' ? 'food' : normalizedTemplateType,
                dateNeeded: safeDateNeeded,
                menuContent: normalizedMenuContent,
                menuContentHtml: docxMenuContentHtml,
                allergens: effectiveAllergens,
                footerText: preservedFooterText,
                shouldAddRawNotice
            });

            console.log(`📝 Generated document for submission ${submissionId}: ${docxPath}`);

            let persistedBaselineDocPath: string | null = null;
            if (safeRevisionBaselineDocPath) {
                try {
                    await deps.fs.access(safeRevisionBaselineDocPath);
                    const submissionDir = deps.getSubmissionDocumentDir(safeProjectName, normalizedProperty, submissionId);
                    const baselineDir = path.join(submissionDir, 'baseline');
                    await deps.fs.mkdir(baselineDir, { recursive: true });
                    const baselineFile = sanitizeStoredFileName(safeRevisionBaselineFileName, path.basename(safeRevisionBaselineDocPath));
                    persistedBaselineDocPath = path.join(baselineDir, baselineFile);
                    if (path.resolve(safeRevisionBaselineDocPath) !== path.resolve(persistedBaselineDocPath)) {
                        await deps.fs.copyFile(safeRevisionBaselineDocPath, persistedBaselineDocPath);
                    }
                } catch (baselineError: any) {
                    console.warn(`Failed to persist baseline doc for ${submissionId}:`, baselineError.message);
                    persistedBaselineDocPath = safeRevisionBaselineDocPath;
                }
            }

            let persistedMenuImagePath: string | null = null;
            if (safeMenuImagePath) {
                try {
                    await deps.fs.access(safeMenuImagePath);
                    const submissionDir = deps.getSubmissionDocumentDir(safeProjectName, normalizedProperty, submissionId);
                    const assetDir = path.join(submissionDir, 'assets');
                    await deps.fs.mkdir(assetDir, { recursive: true });
                    const imageFileName = sanitizeStoredFileName(safeMenuImageFileName, path.basename(safeMenuImagePath));
                    persistedMenuImagePath = path.join(assetDir, imageFileName);
                    if (path.resolve(safeMenuImagePath) !== path.resolve(persistedMenuImagePath)) {
                        await deps.fs.copyFile(safeMenuImagePath, persistedMenuImagePath);
                    }
                } catch (imageError: any) {
                    console.warn(`Failed to persist menu image for ${submissionId}:`, imageError.message);
                    persistedMenuImagePath = safeMenuImagePath;
                }
            }

            const submissionStatus = skipAi ? 'submitted_no_ai_review' : 'pending_human_review';
            const generatedMenuFilename = buildMenuFilename(
                safeProjectName,
                normalizedProperty,
                safeServicePeriod,
                safeDateNeeded
            );

            const submissionRecordPayload = {
                id: submissionId,
                submitter_email: safeSubmitterEmail,
                submitter_name: safeSubmitterName,
                submitter_job_title: safeSubmitterJobTitle,
                project_name: safeProjectName,
                property: normalizedProperty,
                date_needed: safeDateNeeded,
                filename: generatedMenuFilename,
                original_path: docxPath,
                status: submissionStatus,
                created_at: new Date().toISOString(),
                source: 'form',
                menu_type: safeMenuType || 'standard',
                service_period: safeServicePeriod || 'other',
                template_type: normalizedTemplateType,
                hotel_name: safeHotelName || null,
                city_country: normalizedCityCountry,
                asset_type: safeAssetType,
                width: width || (wantsPrint ? (printRegion === 'NON_US' ? printSize : printWidth) : digitalWidth),
                height: height || (wantsPrint ? (printRegion === 'NON_US' ? printSize : printHeight) : digitalHeight),
                print_width: printWidth || null,
                print_height: printHeight || null,
                print_region: printRegion || null,
                print_size: printSize || null,
                folded: folded === 'yes',
                digital_width: digitalWidth || null,
                digital_height: digitalHeight || null,
                turnaround_days: normalizedTurnaroundDays,
                crop_marks: cropMarks === 'yes',
                bleed_marks: bleedMarks === 'yes',
                file_size_limit: fileSizeLimit === 'yes',
                file_size_limit_mb: fileSizeLimitMb || null,
                file_delivery_notes: safeFileDeliveryNotes || null,
                orientation: safeOrientation,
                approvals: JSON.stringify(normalizedApprovals),
                critical_overrides: JSON.stringify(normalizedCriticalOverrides || []),
                menu_content: normalizedMenuContent,
                menu_content_html: normalizedMenuContentHtml || null,
                allergens: effectiveAllergens,
                submission_mode: safeSubmissionMode || 'new',
                revision_source: safeRevisionSource || null,
                revision_base_submission_id: safeRevisionBaseSubmissionId || null,
                revision_baseline_doc_path: persistedBaselineDocPath || null,
                revision_baseline_file_name: safeRevisionBaselineFileName || null,
                base_approved_menu_content: safeBaseApprovedMenuContent || null,
                chef_persistent_diff: chefPersistentDiff ? JSON.stringify(chefPersistentDiff) : null,
                form_attempt_id: formAttemptId,
            };

            const createResponse = await createSubmissionRecord(submissionId, submissionRecordPayload);

            console.log(`✓ Submission created in database: ${submissionId}`);

            // Email the submitter and each approver a copy of the submitted document.
            // Fire-and-forget: a mail failure must never fail the submission itself.
            if (deps.sendSubmissionConfirmationEmails) {
                deps.sendSubmissionConfirmationEmails({
                    submissionId,
                    projectName: safeProjectName,
                    property: normalizedProperty,
                    submitterName: safeSubmitterName,
                    submitterEmail: safeSubmitterEmail,
                    approvals: normalizedApprovals,
                    docxPath,
                    filename: generatedMenuFilename,
                    approverDisputeToken: `${createResponse?.data?.approver_dispute_token || ''}`,
                });
            }

            if (formAttemptId && deps.linkBasicAiCheckAuditsToSubmission) {
                deps.linkBasicAiCheckAuditsToSubmission(formAttemptId, submissionId)
                    .catch((err: any) => console.error('Failed to link basic check audits to submission:', err.message));
            }

            deps.axios.post(`${deps.DB_SERVICE_URL}/assets`, {
                submission_id: submissionId,
                asset_type: 'original_docx',
                source: 'chef_form',
                storage_provider: 'local',
                storage_path: docxPath,
                file_name: sanitizeStoredFileName(generatedMenuFilename, 'submission.docx')
            }).catch((err: any) => console.error('Failed to save original_docx asset metadata:', err.message));

            if (persistedBaselineDocPath) {
                deps.axios.post(`${deps.DB_SERVICE_URL}/assets`, {
                    submission_id: submissionId,
                    asset_type: 'baseline_approved_docx',
                    source: 'chef_modification_upload',
                    storage_provider: 'local',
                    storage_path: persistedBaselineDocPath,
                    file_name: sanitizeStoredFileName(safeRevisionBaselineFileName || path.basename(persistedBaselineDocPath), 'baseline.docx'),
                }).catch((err: any) => console.error('Failed to save baseline_approved_docx asset metadata:', err.message));
            }

            if (persistedMenuImagePath) {
                deps.axios.post(`${deps.DB_SERVICE_URL}/assets`, {
                    submission_id: submissionId,
                    asset_type: 'menu_image',
                    source: 'chef_form',
                    storage_provider: 'local',
                    storage_path: persistedMenuImagePath,
                    file_name: sanitizeStoredFileName(safeMenuImageFileName || path.basename(persistedMenuImagePath), 'menu-upload'),
                }).catch((err: any) => console.error('Failed to save menu_image asset metadata:', err.message));
            }

            deps.axios.post(`${deps.DB_SERVICE_URL}/submitter-profiles`, {
                name: safeSubmitterName,
                email: safeSubmitterEmail,
                jobTitle: safeSubmitterJobTitle
            }).catch((err: any) => console.error('Failed to save submitter profile:', err.message));

            void triggerAiReview({
                submissionId,
                submitterEmail: safeSubmitterEmail,
                filename: generatedMenuFilename,
                originalPath: docxPath,
                projectName: safeProjectName,
                skipAi,
                templateType: normalizedTemplateType,
                reviewText: normalizedMenuContent,
                property: normalizedProperty,
                menuType: safeMenuType || 'standard',
                allergens: effectiveAllergens,
                submissionMode: safeSubmissionMode || 'new',
                revisionSource: safeRevisionSource || '',
                artifactFormData: {
                    projectName: safeProjectName,
                    property: normalizedProperty,
                    size: sizeForDocx,
                    orientation: safeOrientation,
                    menuType: safeMenuType || 'standard',
                    templateType: normalizedTemplateType === 'non_beverage' ? 'food' : normalizedTemplateType,
                    dateNeeded: safeDateNeeded,
                    allergens: effectiveAllergens,
                    footerText: preservedFooterText,
                    shouldAddRawNotice,
                },
            });

            let clickupWarning: string | undefined;
            let clickupTaskId: string | undefined;
            let clickupDiagnosticReference: string | undefined;
            const clickupTaskPayload = {
                submissionId,
                submitterName: safeSubmitterName,
                submitterEmail: safeSubmitterEmail,
                submitterJobTitle: safeSubmitterJobTitle,
                projectName: safeProjectName,
                property: normalizedProperty,
                width: width || (wantsPrint ? (printRegion === 'NON_US' ? printSize : printWidth) : digitalWidth),
                height: height || (wantsPrint ? (printRegion === 'NON_US' ? printSize : printHeight) : digitalHeight),
                printWidth,
                printHeight,
                printRegion,
                printSize,
                folded,
                digitalWidth,
                digitalHeight,
                cropMarks,
                bleedMarks,
                fileSizeLimit,
                fileSizeLimitMb,
                fileDeliveryNotes,
                orientation: safeOrientation,
                menuType: safeMenuType,
                servicePeriod: safeServicePeriod,
                templateType: normalizedTemplateType,
                turnaroundDays: normalizedTurnaroundDays,
                dateNeeded: safeDateNeeded,
                hotelName: safeHotelName,
                cityCountry: normalizedCityCountry,
                assetType: safeAssetType,
                docxPath,
                menuImagePath: persistedMenuImagePath,
                menuImageFileName: safeMenuImageFileName,
                filename: generatedMenuFilename,
                submissionMode: safeSubmissionMode,
                revisionSource: safeRevisionSource,
                revisionBaseSubmissionId: safeRevisionBaseSubmissionId,
                chefPersistentDiff,
                criticalOverrides: normalizedCriticalOverrides,
                approvals: normalizedApprovals,
            };
            const recordClickUpHandoff = async (metadata: Record<string, any>) => {
                const rawPayload = mergeClickUpHandoffMetadata(
                    {
                        ...submissionRecordPayload,
                        form_payload: req.body,
                    },
                    metadata
                );
                try {
                    await deps.axios.put(`${deps.DB_SERVICE_URL}/submissions/${submissionId}`, { raw_payload: rawPayload });
                } catch (handoffError: any) {
                    console.error('Failed to save ClickUp handoff metadata:', handoffError.response?.data || handoffError.message);
                }
            };
            if (localTestingRequest) {
                clickupWarning = 'Local testing mode: ClickUp task creation was skipped. Use the downloaded DOCX and approval editor link to test review locally.';
                console.log(`Skipping ClickUp task creation for local submission ${submissionId}`);
                await recordClickUpHandoff({
                    status: 'skipped_local_testing',
                    last_attempt_at: new Date().toISOString(),
                    last_payload: clickupTaskPayload,
                    retry_count: 0,
                });
            } else {
                try {
                    await recordClickUpHandoff({
                        status: 'attempting',
                        last_attempt_at: new Date().toISOString(),
                        last_payload: clickupTaskPayload,
                        retry_count: 0,
                    });
                    const clickupResponse = await deps.axios.post(
                        `${deps.CLICKUP_SERVICE_URL}/create-task`,
                        clickupTaskPayload,
                        { timeout: deps.CLICKUP_TASK_CREATE_TIMEOUT_MS }
                    );

                    const clickupData = clickupResponse.data || {};
                    clickupTaskId = clickupData.taskId;
                    if (clickupData.skipped) {
                        clickupDiagnosticReference = submissionId;
                        clickupWarning = withSubmissionReference(
                            `Menu submitted, but ClickUp integration is not configured yet. If this persists, please email the Word document to ${publicSupportEmail}.`,
                            clickupDiagnosticReference
                        );
                        await recordClickUpHandoff({
                            status: 'skipped_not_configured',
                            last_response: clickupData,
                            last_payload: clickupTaskPayload,
                            last_attempt_at: new Date().toISOString(),
                            retry_count: 0,
                        });
                    } else if (clickupData.warning || clickupData.attachmentUploadFailed) {
                        clickupDiagnosticReference = submissionId;
                        clickupWarning = withSubmissionReference(
                            `Menu submitted, but we could not upload the Word document to ClickUp. If this persists, please email the Word document directly to ${publicSupportEmail}.`,
                            clickupDiagnosticReference
                        );
                        await recordClickUpHandoff({
                            status: 'task_created_with_warning',
                            task_id: clickupTaskId,
                            last_response: clickupData,
                            last_payload: clickupTaskPayload,
                            last_attempt_at: new Date().toISOString(),
                            retry_count: 0,
                        });
                    } else {
                        await recordClickUpHandoff({
                            status: 'task_created',
                            task_id: clickupTaskId,
                            last_response: clickupData,
                            last_payload: clickupTaskPayload,
                            last_attempt_at: new Date().toISOString(),
                            retry_count: 0,
                        });
                    }
                } catch (clickupError: any) {
                    const errorDetails = describeServiceError(clickupError);
                    console.error('Failed to create ClickUp task:', errorDetails.response || errorDetails.message);
                    clickupDiagnosticReference = submissionId;
                    clickupWarning = withSubmissionReference(
                        `Menu submitted, but we could not create your ClickUp task. If this persists, please email the Word document directly to ${publicSupportEmail}.`,
                        clickupDiagnosticReference
                    );
                    await recordClickUpHandoff({
                        status: 'failed',
                        last_error: errorDetails,
                        last_payload: clickupTaskPayload,
                        last_attempt_at: new Date().toISOString(),
                        retry_count: 0,
                        diagnosticReference: clickupDiagnosticReference,
                    });
                    deps.sendAdminAlert({
                        alert_type: 'clickup_task_failed',
                        severity: 'error',
                        service: 'dashboard',
                        submission_id: submissionId,
                        message: `ClickUp task creation failed for "${safeProjectName}" (${normalizedProperty})`,
                        details: {
                            error: errorDetails,
                            submitter: safeSubmitterEmail,
                            projectName: safeProjectName,
                            property: normalizedProperty,
                            filename: generatedMenuFilename,
                            docxPath,
                            clickupServiceUrl: deps.CLICKUP_SERVICE_URL,
                            diagnosticReference: clickupDiagnosticReference,
                        },
                    });
                }
            }

            const localTesting = localTestingRequest
                ? {
                    downloadUrl: `/download/original/${encodeURIComponent(submissionId)}`,
                    approvalUrl: `/approval/${encodeURIComponent(submissionId)}`,
                }
                : undefined;

            if (draftSessionToken && deps.lockDraftSession) {
                const lockedDraft = await deps.lockDraftSession(draftSessionToken, submissionId);
                draftSessionId = `${lockedDraft?.id || draftSessionId || ''}`.trim() || null;
            }

            res.json({
                success: true,
                submissionId: submissionId,
                draftSessionId,
                message: 'Menu submitted successfully',
                clickup: {
                    taskId: clickupTaskId,
                    warning: clickupWarning,
                    diagnosticReference: clickupDiagnosticReference,
                },
                localTesting,
            });
        } catch (error: any) {
            console.error('Error submitting form:', error);
            const statusCode = error?.statusCode || (deps.isClientInputError(error) ? 400 : 500);
            deps.sendAdminAlert({
                alert_type: 'submission_failed',
                severity: 'critical',
                service: 'dashboard',
                message: `Menu submission failed completely: ${error.message}`,
                details: { error: error.message, stack: error.stack?.slice(0, 500) },
            });
            res.status(statusCode).json({
                error: 'Failed to submit menu',
                details: error.message
            });
        }
    };

    // (6) Idempotent submit: a repeat of the same form attempt id + draft token
    // within the window (e.g. two clicks 300 ms apart) waits for and returns the
    // first submission instead of creating a second one. A failed first attempt
    // is forgotten so a genuine retry runs normally.
    const idempotencyWindowMs = deps.submitIdempotencyWindowMs ?? 2 * 60 * 1000;
    const recentSubmits = new Map<string, { startedAt: number; result: Promise<{ status: number; body: any }> }>();
    const buildSubmitIdempotencyKey = (req: any): string | null => {
        const attemptId = sanitizePlainTextInput(
            (typeof req.get === 'function' ? req.get('x-menumanager-attempt-id') : '') || req.body?.attemptId,
            { maxLength: 100 }
        ).trim();
        if (!attemptId) return null;
        const draftToken = sanitizePlainTextInput(req.body?.draftSessionToken, { maxLength: 160 }).trim();
        return `${attemptId}|${draftToken}`;
    };

    const submitMenu = async (req: any, res: any) => {
        const now = Date.now();
        for (const [key, entry] of recentSubmits) {
            if (now - entry.startedAt > idempotencyWindowMs) recentSubmits.delete(key);
        }
        const key = buildSubmitIdempotencyKey(req);
        if (key) {
            const existing = recentSubmits.get(key);
            if (existing) {
                const first = await existing.result;
                if (first.status < 400 && first.body?.success) {
                    console.warn(`Duplicate submit for attempt ${key.split('|')[0]} returned first submission ${first.body.submissionId}`);
                    return res.status(first.status).json({ ...first.body, duplicateOfFirstSubmission: true });
                }
                if (recentSubmits.get(key) === existing) recentSubmits.delete(key);
            }
        }

        let settle!: (value: { status: number; body: any }) => void;
        const result = new Promise<{ status: number; body: any }>((resolve) => { settle = resolve; });
        if (key) recentSubmits.set(key, { startedAt: now, result });
        const capture: any = {
            statusCode: 200,
            status(code: number) { this.statusCode = code; return this; },
            json(body: any) { settle({ status: this.statusCode || 200, body }); return this; },
        };
        try {
            await submitMenuOnce(req, capture);
        } catch (error: any) {
            settle({ status: 500, body: { error: 'Failed to submit menu', details: error?.message || 'Unknown error' } });
        }
        settle({ status: 500, body: { error: 'Failed to submit menu', details: 'No response was produced' } });
        const outcome = await result;
        if (key && !(outcome.status < 400 && outcome.body?.success)) {
            const entry = recentSubmits.get(key);
            if (entry && entry.result === result) recentSubmits.delete(key);
        }
        return res.status(outcome.status).json(outcome.body);
    };

    return {
        uploadMenuImage,
        submitMenu,
    };
}
