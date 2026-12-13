import * as vscode from 'vscode';
import * as nls from 'vscode-nls';
import * as logging from '@cmt/logging';
import { platformNormalizePath } from './util';

const { lcovParser } = require("@friedemannsommer/lcov-parser");

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();

const log = logging.createLogger('ctest-coverage');

function validRunnerLcov(contents: Uint8Array): boolean {
    let inRecord = false;
    let records = 0;
    for (const rawLine of Buffer.from(contents).toString('utf8').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || line.startsWith('TN:')) {
            continue;
        }
        if (line.startsWith('SF:')) {
            if (inRecord || !line.slice(3).trim()) {
                return false;
            }
            inRecord = true;
            continue;
        }
        if (line === 'end_of_record') {
            if (!inRecord) {
                return false;
            }
            inRecord = false;
            records++;
            continue;
        }
        if (!inRecord) {
            return false;
        }
        if (/^(FNF|FNH|BRF|BRH|LF|LH):\d+$/.test(line)
            || /^DA:[1-9]\d*,\d+(?:,[^,\s]+)?$/.test(line)
            || /^BRDA:[1-9]\d*,e?\d+,.+,(?:\d+|-)$/.test(line)
            || /^FN:[1-9]\d*,.+$/.test(line)
            || /^FNDA:\d+,.+$/.test(line)
            || /^FNL:\d+,[1-9]\d*(?:,[1-9]\d*)?$/.test(line)
            || /^FNA:\d+,\d+,.+$/.test(line)
            || /^VER:.+$/.test(line)) {
            continue;
        }
        return false;
    }
    return records > 0 && !inRecord;
}

interface LcovCounts {
    hit: number;
    instrumented: number;
    details: { line: number; hit: number }[];
}

interface LcovSection {
    path: string;
    lines: LcovCounts;
    branches: LcovCounts & { details: { line: number; hit: number; branch: string }[] };
    functions: LcovCounts & { details: { line: number; hit: number; name: string }[] };
}

function validParsedRunnerLcov(sections: LcovSection[]): boolean {
    const validCount = (value: number) => Number.isSafeInteger(value) && value >= 0;
    const validCounts = (counts: LcovCounts, checkDetailsAgainstSummary: boolean) =>
        validCount(counts.hit) && validCount(counts.instrumented) && counts.hit <= counts.instrumented
        && (!checkDetailsAgainstSummary || (counts.details.length === counts.instrumented
            && counts.details.filter(detail => detail.hit > 0).length === counts.hit))
        && counts.details.every(detail => Number.isSafeInteger(detail.line) && detail.line > 0 && validCount(detail.hit));
    return sections.length > 0 && sections.some(section =>
        section.lines.instrumented > 0 || section.branches.instrumented > 0 || section.functions.instrumented > 0)
        && sections.every(section => !!section.path.trim()
            && validCounts(section.lines, true)
            && validCounts(section.branches, true)
            && validCounts(section.functions, false));
}

/**
 * Processes coverage information files and updates the provided test run with coverage data.
 *
 * @param run - The test run to update with coverage data.
 * @param coverageInfoFiles - An array of file paths to coverage information files.
 * @param coverageData - A WeakMap to store the coverage data, mapping `vscode.FileCoverage` to an array of `vscode.FileCoverageDetail`.
 *
 * This function reads each coverage information file, parses its contents, and extracts coverage data for lines, branches, and functions.
 * It then creates `vscode.FileCoverage` objects and populates them with the extracted data, including branch coverage and function declarations.
 * The coverage data is stored in the provided `coverageData` WeakMap and added to the test run.
 *
 * If a coverage information file cannot be opened, a warning is logged and the file is skipped.
 */
export async function handleCoverageInfoFiles(run: vscode.TestRun, coverageInfoFiles: string[], coverageData: WeakMap<vscode.FileCoverage, vscode.FileCoverageDetail[]>, strict = false) {
    const pendingCoverage: vscode.FileCoverage[] = [];
    for (const coverageInfoFile of coverageInfoFiles) {
        let contents: Uint8Array;
        try {
            contents = await vscode.workspace.fs.readFile(vscode.Uri.file(coverageInfoFile));
        } catch (e) {
            if (strict) {
                throw new Error(localize('test.coverageInfoFileUnreadable', 'Could not open coverage info file: {0}: {1}', coverageInfoFile, String(e)));
            }
            log.warning(localize('test.openCoverageInfoFile', 'Could not open coverage info file: {0}. Skipping...', coverageInfoFile));
            return;
        }
        if (strict && !validRunnerLcov(contents)) {
            throw new Error(localize('test.coverageInfoFileMalformed', 'Coverage info file contains invalid coverage data: {0}', coverageInfoFile));
        }
        const sections: LcovSection[] = await lcovParser({ from: contents });
        if (strict && (!Array.isArray(sections) || !validParsedRunnerLcov(sections))) {
            throw new Error(localize('test.coverageInfoFileInvalid', 'Coverage info file contains no valid coverage data: {0}', coverageInfoFile));
        }
        for (const section of sections) {
            const coverage = new vscode.FileCoverage(vscode.Uri.file(platformNormalizePath(section.path.trim())),
                new vscode.TestCoverageCount(
                    section.lines.hit,
                    section.lines.instrumented
                ), new vscode.TestCoverageCount(
                    section.branches.hit,
                    section.branches.instrumented
                ), new vscode.TestCoverageCount(
                    section.functions.hit,
                    section.functions.instrumented
                ));

            const lineBranches = new Map<number, vscode.BranchCoverage[]>();
            for (const branch of section.branches.details) {
                const branchCoverage = new vscode.BranchCoverage(branch.hit,
                    new vscode.Position(branch.line - 1, 0), branch.branch);

                const curr = lineBranches.get(branch.line);
                if (curr === undefined) {
                    lineBranches.set(branch.line, [branchCoverage]);
                } else {
                    curr.push(branchCoverage);
                    lineBranches.set(branch.line, curr);
                }
            }

            const declarations: vscode.DeclarationCoverage[] = [];
            for (const declaration of section.functions.details) {
                declarations.push(new vscode.DeclarationCoverage(declaration.name, declaration.hit,
                    new vscode.Position(declaration.line - 1, 0)));
            }

            const statements: vscode.StatementCoverage[] = [];
            for (const line of section.lines.details) {
                statements.push(new vscode.StatementCoverage(line.hit,
                    new vscode.Position(line.line - 1, 0),
                    lineBranches.get(line.line) ?? []));
            }
            coverageData.set(coverage, [...statements, ...declarations]);
            if (strict) {
                pendingCoverage.push(coverage);
            } else {
                run.addCoverage(coverage);
            }
        }
    }
    for (const coverage of pendingCoverage) {
        run.addCoverage(coverage);
    }
}
