export function normalizeTestName(testName: string): string {
    return testName
        .toLowerCase()
        .normalize('NFC')
        .replace(/^\s*scenario:\s*/, '')
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
        .trim()
        .replace(/\s+/g, ' ');
}
