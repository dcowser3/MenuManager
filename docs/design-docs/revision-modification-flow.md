# Revision / Modification Flow

## Status

Complete (MVP implemented)

## Goal

Support two chef submission paths in the same form:

1. **Brand New Menu**
2. **Modification of Existing Menu**

For modification flows, the baseline text must come from one of:

- Latest approved submission in Menu Manager database, or
- Chef-uploaded approved/redlined DOCX (for legacy projects not yet in DB), or
- Chef-uploaded **unapproved** DOCX with existing redlines/highlights preserved.

## Key Rules

- AI output is **not** final approval.
- Canonical approved text is captured only after Isabella uploads corrected DOCX in ClickUp and task reaches the configured approval status.
- Chef revision redlines are **persistent** (design-facing).
- AI suggestion highlights are **temporary** (review UX only).

## User Experience

## Step 1: Mode Selection

- `Brand New Menu Submission`
- `Modification to Existing Menu` (default)

## Step 2 (Modification only): Baseline Source Selection

- `I'll make menu changes here`:
  - No modification source is preselected; the chef must choose a path before loading a baseline.
  - The database option is labeled `Choose from database (recommended)`.
  - Search approved submissions by project/property/service period/submitter. Search ignores accent/tone marks, so plain-text queries can find accented project, property, or submitter names. Submitted ClickUp tasks do not appear here until an approved DOCX has been processed and the submission status is `approved`.
  - Results are newest-first, with exact property + service-period matches prioritized when those fields are already selected.
  - Each result indicates whether it is the latest approved baseline for its property/service period.
  - Load approved baseline text into editor.
  - If the approved menu is not in the database yet, the chef can choose `My menu is not in database yet` and select a previously approved/redlined DOCX instead. The system starts extraction automatically after file selection, then extracts clean menu text + project details to prefill fields.
- `I already made my menu edits on a doc` (`Upload Unapproved DOCX (Preserve Redlines)`):
  - Select a DOCX still under review with existing tracked changes / highlights; extraction starts automatically after file selection.
  - System extracts all visible text (including deletions) and preserves existing redlines as `existing-del` / `existing-ins` CSS classes.
  - Python script returns per-paragraph annotation ranges and annotated HTML; the dashboard derives a synthetic original/current pair so the persistent preview can render uploaded and new edits through one dynamic diff.

## Step 3: Editing + Review

- Chef edits menu as usual.
- The upload review path and Approved Menus `Edit This Menu` drafts converge on the same `reviewedContentArea` editor. A shared rich-text controller supplies both an unobtrusive in-editor Bold action and Command-B, preserves/restores the selected DOM range before formatting (required for reliable Safari/WebKit behavior), and emits the normal editor input event so preview and draft autosave stay synchronized. Browser-specific handling lives only in `public/js/rich-text-editor.js`.
- Before AI review or final submission, the form checks the selected property/service period against the latest approved baseline. If the user selected an older or mismatched baseline, or starts a new menu where an approved baseline already exists, the form opens a full-screen decision dialog with explicit actions to load the existing approved menu, keep the selected baseline, continue as brand new, or return to the form. Background freshness checks update state only and do not stack warning banners while the chef is editing fields.
- Uploaded unapproved/redlined DOCX mode skips that database-baseline replacement prompt after extraction. The uploaded DOCX is already the explicit revision source, and replacing it with the latest database baseline would discard preserved redlines/highlights before final submit.
- Right-side persistent preview shows live diff against approved baseline:
  - Deletions: red strike-through
  - Insertions: yellow highlight
- The Step 2 paired editor layout aligns the left editor with the first visible right-side work box (AI suggestions or persistent preview) through shared data hooks and matched top padding, so database baseline edits, uploaded unapproved DOCX edits, and brand-new submissions all start their scrollable text boxes and first menu rows at the same vertical position.
- Extracted DOCX rich HTML drops leading empty paragraphs before rendering the browser editor, so template spacing above the first real menu line does not appear as an extra editable blank row.
- Separator and punctuation edits are diffed as first-class changes, so hyphen/comma/slash rewrites render as explicit insertions/deletions instead of being treated as unchanged text.
- In normal modification mode, Basic AI Check sends only changed lines for correction (computed against the approved baseline) and includes the complete current menu as numbered, read-only context. The final allergen-program check uses the complete menu: a false claim that no dish carries codes is removed, while partial and item-specific concerns remain. Missing-name and missing-price flags on an edited ingredient row are cleared only when its immediately preceding priced name and original description are confirmed by the approved baseline. Unchanged menu bytes remain outside the correction merge.
- In uploaded unapproved/redlined DOCX mode, AI review runs against the full accepted visible menu text. Existing redline edits can already contain typos, so the full candidate text must be reviewed even when the chef makes no additional browser edits after upload. Imported deletion/cross-out spans (`existing-del`, `persistent-del`, DOCX strikethrough equivalents) are removed from the AI-review text so deleted dishes are not corrected.
- Re-run AI Check uses the same normalized editor text extraction as the initial check; it does not read raw browser `innerText`, which can introduce extra blank lines around rendered block elements on each pass.
- Managed footer handling is split into structured fields:
  - Menu body is used for AI review and persistent design redlines.
  - Allergen legends are normalized into the Allergen Key field and appended once during DOCX generation.
  - Property-specific legal/footer notes and custom raw-food warnings are preserved as footer text and appended during generation, but excluded from the editor diff so design does not see them as deleted menu changes.
- AI suggestion highlights remain temporary and separate from persistent chef revision markup, but they now preserve punctuation/separator mutations in the highlighted ranges instead of normalizing them away.
- In uploaded unapproved/redlined DOCX mode, the form derives a synthetic original/current pair from the uploaded redline HTML. The left AI-reviewed menu stays clean and shows the accepted/current text with temporary green AI highlights only; the right persistent preview recreates uploaded and later edits through the same dynamic diff used by other modification routes.

## Data Model Additions (JSON DB)

Submission fields:

- `project_name`
- `property`
- `date_needed`
- `menu_content`
- `menu_content_html`
- `submission_mode` (`new` | `modification`)
- `revision_source` (`database` | `uploaded_baseline` | `uploaded_unapproved`)
- `revision_base_submission_id` (nullable)
- `revision_baseline_doc_path` (nullable)
- `revision_baseline_file_name` (nullable)
- `base_approved_menu_content` (nullable)
- `chef_persistent_diff` (summary for now)
- `critical_overrides`

Attempt telemetry:

- Supabase `form_attempt_logs` records baseline upload, preserve-redlines extraction, Basic AI Check, final submit, and parser-level `413` events.
- Rows are keyed by browser-generated `attempt_id` and store mode/source metadata, payload length estimates, critical AI suggestions, and failure details.
- Full menu bodies are intentionally not duplicated into this log; final successful submissions remain the source of truth for content.

Approved-text fields set by ClickUp webhook:

- `approved_menu_content_raw`
- `approved_menu_content`
- `approved_menu_content_html` (clean post-approval HTML used by click-to-edit)
- `approved_text_extracted_at`

## File Storage Metadata (Teams-ready)

New `assets` collection supports storage abstraction:

- `original_docx` (chef form output)
- `baseline_approved_docx` (chef uploaded baseline for modification flow)
- `approved_docx` (Isabella-approved DOCX from ClickUp webhook)

Fields include provider/path/source to allow future migration from local filesystem to Teams/SharePoint.

## New / Updated Endpoints

Dashboard service:

- `GET /api/submissions/search`
- `GET /api/submissions/latest-approved` (non-authoritative property + service-period hint; the form no longer calls it)
- `GET /api/submissions/baseline-freshness?id=` (is there a newer approved version of this baseline's menu — menu identity only)
- `GET /api/submissions/approved-for-service?property=&servicePeriod=` (every approved menu in a service period, by name)
- `POST /api/modification/baseline-upload`
- `POST /api/modification/unapproved-upload`

DB service:

- `GET /submissions/search`
- `GET /submissions/latest-approved` (non-authoritative hint)
- `GET /submissions/baseline-freshness`
- `GET /submissions/approved-for-service`
- `POST /assets`
- `GET /assets/by-submission/:submissionId`

ClickUp integration:

- Webhook now extracts/stores canonical approved text from Isabella upload.
- Task creation now includes modification metadata and attaches uploaded baseline DOCX when provided.
- Form submit persists the generated DOCX and baseline asset before triggering the full Tier 2 AI review asynchronously, so uploaded approved-baseline modification submissions are not held open by slow OpenAI review calls.

## Baseline Freshness and Submit Guards (2026-11-16)

See the [incident note](incident-2026-11-16-load-newer-menu.md). In short:

- The form asks "is there a newer version?" by **menu identity** (menu pointer, then lineage), never by property + service period. Search results show "Current version" / "Older version of this menu" from the menu pointer.
- Where loading another baseline is still offered (non-draft flows), the dialog names the menu ("Replace your menu with \"…\"?"), states how many edited lines would be discarded and asks a second time when there are any, focuses Cancel, never styles the replacing button as primary, and asks once per issue (a "keep" answer holds at submit). In brand-new mode with several approved menus for the service period, it lists them by name.
- A modification of a database baseline with zero changed lines and no project-detail change is blocked on the form and rejected by the server (422). Size, orientation, asset type and other detail-only changes are allowed. Uploaded-baseline and unapproved-upload flows are not gated.
- Submit is disabled synchronously at click and the server de-duplicates a repeat of the same attempt within 2 minutes.

## ClickUp Behavior for Modifications

When chef uses uploaded baseline flow:

- The uploaded prior approved DOCX is attached to the ClickUp task.
- This gives Isabella direct visibility to verify the baseline version submitted by chef.
- The persistent preview receives the extracted baseline HTML, and `@menumanager/diff-core` maps text offsets back to rich HTML ranges so unchanged/deleted tokens keep baseline inline styles such as bold and italic. DOCX non-breaking spaces are treated as equivalent to normal spaces for style-index matching, and body-only rich HTML can still style the menu body when preserved footer text is present in the baseline text.

## Approval Editor Source Reuse

- The browser approval editor loads the **submitted** menu DOCX first (`submission.original_path`) so the rich editor and downloads match the generated file from the form (including chef edits such as intentional spellings). The modification **baseline** artifact (`revision_baseline_doc_path`) remains stored for ClickUp attachments, differ, and training — it is only used when no submission DOCX path is available.
- Source priority (shared with “Download Original DOCX” resolution) is:
  1. `original_path`
  2. `final_path`
  3. `revision_baseline_doc_path`
  4. saved submission HTML/text fallback if every DOCX path fails extraction
- Extraction mode follows the candidate’s `revision_source` when the revision baseline path is chosen:
  - `uploaded_baseline` → clean baseline extraction
  - `uploaded_unapproved` → unapproved extraction with preserved redlines
- When an unapproved/redlined DOCX is used as the approval source, the editor keeps separate canonical text baselines: original text is reconstructed from deleted/unmarked DOCX runs, and fixed text is reconstructed from inserted/unmarked DOCX runs. The left rich editor starts from the fixed text; the right preview renders `original -> current editor text` on every update.
- Extractor-provided paragraph annotation ranges are used only to derive those canonical original/fixed sides from the imported preview text. The live approval preview no longer reinserts old deletion runs into the revised text, so blank-line or word edits in the left editor cannot shift old spans into repeated nearby menu text.
- DOCX-derived preview HTML is normalized to strip leading/trailing empty `<p><br></p>` blocks so the live preview aligns vertically with the editor (which trims leading blank lines).
- The left rich editor is initialized by projecting the DOCX baseline HTML onto the clean accepted text, removing imported deletion spans, unwrapping imported insertion spans, and preserving inline markup such as `<strong>` and `<em>`.
- When the editor must fall back to saved `menu_content_html`, temporary green AI-review highlight spans are unwrapped before display/submission so the approval editor only shows formatting plus imported/live redlines.
- If the reviewer changes accepted text back to the original deleted value, the `original -> current` comparison naturally produces no insertion/deletion for that group instead of stacking stale imported markup.
- Whole-row imported deletions and insertions remain separate because the shared renderer performs row-level alignment before token-level diffing.
- Row alignment is weighted by token similarity, not just "similar enough or not". An unweighted alignment let a tracked-inserted row that shares words with the next row ("Waygu Enchiladas, farm eggs any style" before "Steak & Eggs, ... Eggs any style") take that row's partner, shifting every later row into whole-word churn until an edit happened to realign them (incident `err-20261009T205923Z-9699af86`, 2026-10-09).
- The token renderer filters whitespace-only anchors inside changed runs and renders replacement runs as grouped deletion/insertion chunks. This prevents adjacent replacement spans such as deleted `Wagyu` plus inserted `Mignon` from becoming synthetic tokens or duplicating old deletion text when a reviewer removes one accepted word.
- Rows with no word-like tokens, such as dashed separators, are only aligned when their normalized literal text matches. They are not protected from diffing; this prevents separator rows from acting as wildcard anchors while still highlighting them if the separator text actually changes.
- **One live preview pipeline for every editor.** The submission form (`form.ejs`), the legacy form, and the approval editor all drive their right-hand preview through `public/js/live-redline-preview.js` (`createLiveRedlinePreview`). It owns the debounce, latest-render-wins queue, optional Web Worker (`live-redline-preview-worker.js`, used by the approval editor for imported-redline menus) with timeout, AI highlight stripping (`stripTransientReviewHighlights`), and always passes the editor HTML to `renderPersistentPreview`. Pages only supply where the baseline and editor content come from and what to do with a result. Change preview behavior there, not in a page.
- The approval editor passes the current left-editor HTML into the shared preview renderer, which maps accepted and inserted tokens back to the reviewer-edited rich text so live bolding is visible in the right preview; deleted tokens still render from the original baseline HTML. The controller sends that HTML on every render regardless of menu length. It used to skip it above 2,400 characters, so any word edited in a long menu rendered unbolded in the preview (approval form-1795825662884, "Toasted Marshmello" -> "Marshmellow"). The renderer cannot recover the formatting of new text without the editor HTML, so callers must always pass it.
- For imported-redline approval documents, left-side text edits schedule an automatic worker-backed preview render and show a right-panel loading state, so the expensive redline render does not block the editor cursor. The worker controller allows one active render, coalesces rapid edits to the latest text, ignores stale worker responses, and times out/restarts failed renders so `Updating Preview` cannot stay stuck.
- The approval preview worker receives the same canonical original text and original HTML as the main-thread fallback, then renders against the current editor text. This keeps the worker path deterministic without a separate imported-redline resolver.
- After the chef edits, the live redline preview passes `baselineHtml` into `renderPersistentPreview` so unchanged and deleted tokens keep inline markup (`<strong>`, `<em>`, etc.) via `Range#cloneContents` instead of flattening to plain text.
- Approval-editor text normalization preserves leading indentation from extracted DOCX paragraphs so alignment-sensitive content such as allergen legends is not flattened in the review UI.

Manual/automated regression commands:

```bash
npm run approval-editor:harness
npm run test:approval-editor-browser
npm run benchmark:approval-preview
```

The harness uses `services/dashboard/__fixtures__/approval-editor/venga-unapproved.json` and renders the real approval editor template, controller, worker, and redline preview assets. The browser regression covers blank-line deletion before `SPICY SWINGER`, two-line insertion, rapid edits during a worker render, spinner completion, and the known corruption strings (`65S`, `SPICYPICY`, `MakemakemaMakeke`, `73727273`).

## Unapproved DOCX Flow (Preserve Existing Redlines)

When a chef uploads an unapproved DOCX:

1. **Python extraction** (`extract_clean_menu_text.py --mode unapproved`):
   - Returns `visible_text` (all text including deletions), `unapproved_html` (with `existing-del`/`existing-ins` spans), and per-paragraph `annotations` (char-offset ranges with type `del`/`ins`).
2. **Dashboard endpoint** (`POST /api/modification/unapproved-upload`):
   - Calls the Python script with `--mode unapproved` and also attempts project-detail extraction.
   - Project metadata and allergen-key extraction are best-effort; if `extract_project_details.py` times out or fails, the upload still succeeds and the redline editor opens with blank metadata/allergen fields rather than returning `500`.
   - Allergen-key extraction supports pipe-delimited keys and parenthesized keys such as `(C) CELERY (D) DAIRY`, normalizing detected keys into the pipe-delimited form used by the dashboard field and AI review prompt.
3. **Frontend** (`form.ejs`):
   - Builds a reusable revision comparison from `unapprovedBaseHtml`: `originalText` removes imported insertions and keeps imported deletions, while `currentText` keeps imported insertions and removes imported deletions.
   - Renders the left editor from clean `editorHtml`, with imported annotation wrappers removed and bold/italic markup preserved.
   - Renders the right persistent preview by diffing synthetic `originalText` against the current left-editor text, rather than by replaying imported annotation ranges.
   - Strips managed footer paragraphs from uploaded baseline/unapproved HTML before building the editable/diff baseline, while retaining preserved footer text separately for submission.
   - `renderPersistentPreview()` uses the same dynamic `originalText` vs current text contract for uploaded-unapproved and regular modification routes; row-level diffing keeps normal same-row edits token-level, but treats clearly unrelated aligned rows as full-row insert/delete pairs so whole inserted/deleted menu rows do not interleave. New changes get `persistent-del`/`persistent-ins` as usual.
   - Annotation wrapping splits tokens at imported redline boundaries, so adjacent DOCX deletion/insertion runs such as `neapolitan` + `Neapolitan` remain separately styled after a later live edit.
   - Tokenization, token equality, and LCS alignment come from `@menumanager/diff-core`, the same shared helper package used by the backend differ service.
   - Runs the AI check in full-review mode for uploaded unapproved DOCX content, while approved-baseline modification flows keep changed-only review. The AI-review extractor reads clean current left-editor text.
   - Requires one re-run when the chef edits after the first Basic AI Check; during that state, the main submission button runs Basic AI Check again instead of acting as a disabled submit gate. Once a second Basic AI Check completes, later edits do not block final submit, which lets chefs keep intentional wording when AI repeatedly applies an unwanted correction.
   - After AI review, the corrected accepted text is projected into the rich editor first; AI highlight offsets and the right preview then use the actual rich-editor text so browser/Quill normalization cannot drop the final character of a highlighted range.
   - The right preview compares the synthetic original to the corrected accepted text, so uploaded redlines and AI changes share one reusable diff path.
   - Root cause note: apparent row-combining bugs came from offset/range drift after rich HTML projection, a same-line-count positional diff shortcut that could cascade after one Quill blank-line shift, and unsafe preview text serialization that stripped `<br>` instead of converting it to a newline. The preview now validates cloned rich ranges against their fallback text, line-matches multi-row diffs even when line counts are equal, computes AI highlight ranges after Quill has normalized the editor HTML, and uses a preview-HTML-to-text serializer that preserves row breaks.
   - The preview diff tokenizes punctuation and separators separately so ingredient-separator edits are visible in the persistent redline.
   - Extracted Date Needed values only apply when they are valid `YYYY-MM-DD` values; otherwise the read-only Date Needed field remains at the turnaround-derived minimum date.
4. **DOCX generation** (`generate_from_form.py`):
   - `existing-del` → red strikethrough, `existing-ins` → yellow highlight (same formatting as `persistent-del`/`persistent-ins`).
   - Submission-time footer normalization removes chef-supplied allergen legends from the editable body, normalizes the allergen key, and appends one managed allergen legend.
   - Legal/price/footer copy after the allergen legend, including AED service-charge text and venue-specific foodborne warnings, is preserved and appended after the managed allergen legend instead of being rewritten to the canonical warning.
   - The foodborne warning is normally already in the menu text: the editor keeps it visible and the AI check adds it when the menu has raw items. If a raw menu still reaches submit without one, the workflow appends the canonical warning, unless the chef ticked "This menu doesn't need the raw/undercooked foodborne notice". See `critical-error-blocking.md` (Foodborne notice).

## Notes / Limits

- Canonical text extraction is robust for:
  - manual strikethrough deletions
  - tracked changes deletions (`w:del`, `w:moveFrom`)
- Future improvement:
  - deeper handling for uncommon track-change edge cases across mixed run structures.

## Basic Test Coverage

- `services/dashboard/__tests__/modification-workflow.test.js`
  - Modification submit with DB baseline source
  - Modification submit with uploaded baseline source
  - Basic check short-circuits when no modification lines changed
  - Basic check sends only changed lines to AI in modification mode
  - Verifies revision fields are persisted and ClickUp payload includes baseline DOCX metadata
