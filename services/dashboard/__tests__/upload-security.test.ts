import {
    MAX_UPLOAD_BYTES,
    UPLOAD_TOO_LARGE_CODE,
    buildMenuFilename,
    buildUploadTooLargeMessage,
    sanitizePlainTextInput,
    sanitizeRichTextHtml,
    sanitizeStoredFileName,
} from '../lib/upload-security';

describe('upload size errors', () => {
    test('uses a stable request-too-large code and a message that matches the configured limit', () => {
        expect(UPLOAD_TOO_LARGE_CODE).toBe('REQUEST_ENTITY_TOO_LARGE');
        expect(buildUploadTooLargeMessage(MAX_UPLOAD_BYTES, 'support@example.test')).toBe(
            'File is too large. The maximum upload size is 15 MB. Reduce embedded images or email support@example.test if the document must exceed this.'
        );
    });
});

describe('buildMenuFilename', () => {
    test('names generated menus as restaurant, service period, and date', () => {
        expect(buildMenuFilename(
            'Seasonal Breakfast Update',
            'Aqimero - Ritz-Carlton - Philadelphia',
            'Breakfast',
            '2023-11-06'
        )).toBe('Aqimero_Breakfast_11.6.23.docx');
    });

    test('normalizes service period underscores and unsafe filename characters', () => {
        expect(buildMenuFilename(
            'Spring Menu',
            'Toro/Toro - Four Seasons - Doha',
            'late_night',
            '2026-05-11'
        )).toBe('Toro Toro_Late Night_5.11.26.docx');
    });

    test('preserves Unicode tone marks and accents in generated menu filenames', () => {
        expect(buildMenuFilename(
            'Dinner Update',
            'Tān - Midtown - New York',
            'dinner',
            '2026-05-14'
        )).toBe('Tān_Dinner_5.14.26.docx');
    });

    test('keeps the legacy format when service period and date are not supplied', () => {
        expect(buildMenuFilename('Spring Menu', 'Aqimero')).toBe('Aqimero - Spring Menu.docx');
    });
});

describe('sanitizeStoredFileName', () => {
    test('preserves Unicode letters while removing reserved filename characters', () => {
        expect(sanitizeStoredFileName('Tān/Dinner:5.14.26.docx')).toBe('Dinner_5.14.26.docx');
        expect(sanitizeStoredFileName('Tān_Dinner_5.14.26.docx')).toBe('Tān_Dinner_5.14.26.docx');
    });

    test('strips path traversal segments', () => {
        expect(sanitizeStoredFileName('../../etc/passwd', 'upload.bin')).toBe('passwd');
        expect(sanitizeStoredFileName('menu?.docx', 'upload.bin')).toBe('menu_.docx');
    });
});

describe('sanitizeRichTextHtml', () => {
    test('removes active content from rich HTML', () => {
        const html = '<p onclick="alert(1)">Safe</p><script>alert(2)</script><a href="javascript:alert(3)">Link</a>';
        expect(sanitizeRichTextHtml(html)).toBe('<p>Safe</p><a href="alert(3)">Link</a>');
    });
});

describe('sanitizePlainTextInput', () => {
    test('strips control characters from plain text inputs', () => {
        expect(sanitizePlainTextInput(' Chef\u0000 Name \n', { multiline: true })).toBe('Chef Name');
    });
});

describe('lone surrogate stripping', () => {
    const LOW_HALF_OF_CHILI = '\uDF36';

    test('rich text drops a half emoji left in a preserved redline span but keeps whole emoji', () => {
        const html = `<p>SLEEPING DRAGON 75 <span class="persistent-del">${LOW_HALF_OF_CHILI}</span><span class="persistent-ins">🌶</span></p>`;
        expect(sanitizeRichTextHtml(html)).toBe(
            '<p>SLEEPING DRAGON 75 <span class="persistent-del"></span><span class="persistent-ins">🌶</span></p>'
        );
    });

    test('plain text drops unpaired high and low surrogates, including one cut by maxLength', () => {
        expect(sanitizePlainTextInput(`YUZU PICANTE 70 ${LOW_HALF_OF_CHILI}🌶`, { multiline: true })).toBe('YUZU PICANTE 70 🌶');
        expect(sanitizePlainTextInput('ab🌶', { maxLength: 3 })).toBe('ab');
    });
});
