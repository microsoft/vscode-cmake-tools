import * as path from 'path';
import * as vscode from 'vscode';
import * as nls from 'vscode-nls';
import type { CMakeProject } from '@cmt/cmakeProject';
import { normalizeTestName } from '@cmt/ctestTestName';
import * as logging from '@cmt/logging';
import { ProjectController } from '@cmt/projectController';
import { normalizePath, platformNormalizePath } from '@cmt/util';

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();
const log = logging.createLogger('testCodeLensProvider');

export interface TestCodeLensOwner {
    workspaceFolderUri: string;
    sourceDir: string;
}

export function getTestCodeLensOwner(project: CMakeProject): TestCodeLensOwner {
    return { workspaceFolderUri: project.workspaceFolder.uri.toString(), sourceDir: platformNormalizePath(project.sourceDir) };
}

/**
 * Provides CodeLens entries for running and debugging tests directly from the editor.
 * Shows inline "Run" and "Debug" buttons at test definition locations.
 */
export class TestCodeLensProvider implements vscode.CodeLensProvider {
    private onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
    public readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;

    // Cache test locations by normalized file path.
    private testLocationCache: Map<string, CachedLocations> = new Map();
    private readonly CACHE_VALIDITY_MS = 2000;

    constructor(private projectController: ProjectController) {
        // Watch for test changes to invalidate cache.
        for (const project of projectController.getAllCMakeProjects()) {
            project.cTestController.onTestsChanged(() => {
                this.testLocationCache.clear();
                this.onDidChangeCodeLensesEmitter.fire();
            });
        }
    }

    public provideCodeLenses(
        document: vscode.TextDocument,
        token: vscode.CancellationToken
    ): vscode.CodeLens[] {
        const language = document.languageId;
        if (!['cpp', 'c', 'cmake'].includes(language)) {
            return [];
        }

        try {
            const testLocations = this.getTestLocationsForDocument(document);

            if (token.isCancellationRequested) {
                return [];
            }

            const codeLenses: vscode.CodeLens[] = [];
            const showProject = new Set(testLocations.flatMap(location => location.project ? [location.project.key] : [])).size > 1;
            for (const testLoc of testLocations) {
                const { project, testName } = testLoc;
                const args = project ? [testName, project.owner] : [testName];
                const range = new vscode.Range(
                    new vscode.Position(testLoc.line, 0),
                    new vscode.Position(testLoc.line, 0)
                );

                codeLenses.push(new vscode.CodeLens(range, {
                    title: showProject && project ? localize('test.codelens.run.project', '$(run) Run ({0})', project.label)
                        : localize('test.codelens.run', '$(run) Run'),
                    command: 'cmake.runTestFromCodeLens',
                    arguments: args
                }));

                codeLenses.push(new vscode.CodeLens(range, {
                    title: showProject && project ? localize('test.codelens.debug.project', '$(debug) Debug ({0})', project.label)
                        : localize('test.codelens.debug', '$(debug) Debug'),
                    command: 'cmake.debugTestFromCodeLens',
                    arguments: args
                }));
            }

            return codeLenses;
        } catch (err) {
            log.error(`Error in provideCodeLenses: ${err}`);
            return [];
        }
    }

    public resolveCodeLens(
        codeLens: vscode.CodeLens,
        token: vscode.CancellationToken
    ): vscode.CodeLens {
        if (token.isCancellationRequested) {
            return codeLens;
        }

        return codeLens;
    }

    /**
     * Uses discovered test metadata first, then falls back to parsing doctest macros
     * from the current document when source mapping is unavailable.
     */
    private getTestLocationsForDocument(document: vscode.TextDocument): TestLocation[] {
        const filePath = this.normalizeSourcePath(document.uri.fsPath);
        const ownershipPath = this.normalizeOwnershipPath(document.uri.fsPath);
        const now = Date.now();

        const cached = this.testLocationCache.get(ownershipPath);
        if (cached && cached.documentVersion === document.version && (now - cached.timestamp) < this.CACHE_VALIDITY_MS) {
            return cached.locations;
        }

        const mappedLocations: TestLocation[] = [];
        const inferredLocations: TestLocation[] = [];
        const parsedProjects: ParsedCodeLensProject[] = [];
        const projects = this.projectController.getAllCMakeProjects().map(project => ({ project, owner: getTestCodeLensOwner(project) }));
        const workspaceNameCounts = new Map<string, number>();
        const workspaceProjectCounts = new Map<string, number>();
        for (const { project, owner } of projects) {
            const name = project.workspaceFolder.name;
            workspaceNameCounts.set(name, (workspaceNameCounts.get(name) ?? 0) + 1);
            workspaceProjectCounts.set(owner.workspaceFolderUri, (workspaceProjectCounts.get(owner.workspaceFolderUri) ?? 0) + 1);
        }
        for (const { project, owner } of projects) {
            const { name, uri } = project.workspaceFolder;
            const projectsInFolder = workspaceProjectCounts.get(owner.workspaceFolderUri) ?? 0;
            const folderLabel = (workspaceNameCounts.get(name) ?? 0) > projectsInFolder
                ? localize('test.codelens.workspace.label', '{0} ({1})', name, uri.fsPath)
                : name;
            const lensProject = {
                owner,
                key: JSON.stringify([owner.workspaceFolderUri, owner.sourceDir]),
                label: projectsInFolder > 1
                    ? localize('test.codelens.project.label', '{0}: {1}', folderLabel, path.relative(uri.fsPath, project.sourceDir) || '.')
                    : folderLabel
            };
            const testsForOutline = project.cTestController.getTestsForOutline(project.codeModelContent);
            const testNames = project.cTestController.getTestNames() ?? [];
            const nameCounts = new Map<string, number>();
            for (const testName of testNames) {
                nameCounts.set(testName, (nameCounts.get(testName) ?? 0) + 1);
            }
            for (const testInfo of testsForOutline) {
                const normalizedSourcePath = testInfo.sourceFilePath
                    ? this.normalizeSourcePath(testInfo.sourceFilePath)
                    : undefined;

                if (normalizedSourcePath === filePath && testInfo.sourceFileLine !== undefined) {
                    const owned = nameCounts.get(testInfo.name) === 1 && testInfo.declarationMatch !== 'inferred';
                    const locations = owned ? mappedLocations : inferredLocations;
                    locations.push({
                        testName: testInfo.name,
                        line: Math.max(0, testInfo.sourceFileLine - 1),
                        project: nameCounts.get(testInfo.name) === 1 ? lensProject : undefined
                    });
                }
            }

            const sourceDir = this.normalizeOwnershipPath(project.sourceDir);
            const sourcePrefix = sourceDir.endsWith(path.posix.sep) ? sourceDir : `${sourceDir}${path.posix.sep}`;
            if (!testNames.length || !ownershipPath.startsWith(sourcePrefix)) {
                continue;
            }
            const excludedTests = new Set(project.cTestController.getReportedTestSourceFiles()
                .filter(test => nameCounts.get(test.name) === 1 && this.normalizeSourcePath(test.file) !== filePath)
                .map(test => test.name));
            const targetCompilesDocument = new Map<string, boolean>();
            const testCompilesDocument = new Map<string, boolean>();
            for (const testInfo of testsForOutline) {
                if (nameCounts.get(testInfo.name) !== 1) {
                    continue;
                }
                if (testInfo.declarationMatch === 'exact' && testInfo.sourceFilePath && this.normalizeSourcePath(testInfo.sourceFilePath) !== filePath) {
                    excludedTests.add(testInfo.name);
                    continue;
                }
                const executableSources = testInfo.executableSources;
                if (executableSources) {
                    let compiles = targetCompilesDocument.get(testInfo.executablePath);
                    if (compiles === undefined) {
                        compiles = executableSources.compilableSources.some(source =>
                            this.normalizeOwnershipPath(path.resolve(executableSources.sourceDir, source)) === ownershipPath);
                        targetCompilesDocument.set(testInfo.executablePath, compiles);
                    }
                    testCompilesDocument.set(testInfo.name, compiles);
                }
            }
            parsedProjects.push({ ...lensProject, nameCounts, excludedTests, normalizedNames: new Set(testNames.map(normalizeTestName)), testCompilesDocument });
        }

        const mappedNames = new Set(mappedLocations.map(location => location.testName));
        const parsedLocations = this.findDoctestLocations(document, parsedProjects)
            .filter(location => location.project || !mappedNames.has(location.testName));
        const ownerKey = (location: TestLocation) => JSON.stringify([location.project?.key, location.testName]);
        const parsedTests = new Set(parsedLocations.filter(location => location.project).map(ownerKey));
        const declarationKey = ({ testName, line }: TestLocation) => JSON.stringify([line, normalizeTestName(testName) || testName]);
        const parsedDeclarations = new Set(parsedLocations.map(declarationKey));
        const resolvedLocations = [
            ...mappedLocations.filter(location => !parsedTests.has(ownerKey(location))),
            // A navigation guess must not replace a declaration (or add a second pair on the same line).
            ...inferredLocations.filter(location => !parsedDeclarations.has(declarationKey(location))),
            ...parsedLocations
        ];

        const dedupedLocations = this.deduplicateLocations(resolvedLocations);
        this.testLocationCache.set(ownershipPath, {
            documentVersion: document.version,
            timestamp: now,
            locations: dedupedLocations
        });

        return dedupedLocations;
    }

    /**
     * Fallback for cases where ctest source metadata is missing.
     */
    private findDoctestLocations(document: vscode.TextDocument, projects: readonly ParsedCodeLensProject[]): TestLocation[] {
        if (!projects.length) {
            return [];
        }
        const text = document.getText();
        const locations: TestLocation[] = [];
        const doctestRegex = /\bTEST_CASE\s*\(\s*"([^"]+)"/g;
        let match: RegExpExecArray | null;

        while ((match = doctestRegex.exec(text)) !== null) {
            const testName = match[1].trim();
            if (!testName) {
                continue;
            }

            const line = document.positionAt(match.index).line;
            const exactMatches = projects.filter(project => project.nameCounts.has(testName));
            if (exactMatches.length) {
                const candidates = exactMatches.filter(project => !project.excludedTests.has(testName));
                const hasCompilingProject = candidates.some(project => project.testCompilesDocument.get(testName) === true);
                // A declaration can reach an executable through a header or linked library, so a missing
                // compile only rules out this candidate when a competing project compiles the document.
                const eligible = candidates.filter(project => !hasCompilingProject || project.testCompilesDocument.get(testName) !== false);
                if (eligible.length) {
                    const project = eligible.length === 1 && eligible[0].nameCounts.get(testName) === 1 ? eligible[0] : undefined;
                    locations.push({ testName, line, project });
                }
            } else {
                const normalized = normalizeTestName(testName);
                if (normalized && projects.some(project => project.normalizedNames.has(normalized))) {
                    // Like name-only links on main, retain the literal spelling; do not pick a test or project.
                    locations.push({ testName, line });
                }
            }
        }

        return locations;
    }

    private deduplicateLocations(locations: TestLocation[]): TestLocation[] {
        const deduped = new Map<string, TestLocation>();
        for (const location of locations) {
            const key = JSON.stringify([location.project?.key, location.testName, location.line]);
            if (!deduped.has(key)) {
                deduped.set(key, location);
            }
        }

        return Array.from(deduped.values()).sort((a, b) => a.line - b.line);
    }

    private normalizeSourcePath(filePath: string): string {
        const normalized = normalizePath(filePath, { normUnicode: 'platform' });
        return normalized.toLowerCase();
    }

    private normalizeOwnershipPath(filePath: string): string {
        return process.platform === 'win32' || process.platform === 'darwin'
            ? this.normalizeSourcePath(filePath) : platformNormalizePath(filePath);
    }

    dispose() {
        this.onDidChangeCodeLensesEmitter.dispose();
    }
}

interface TestLocation {
    testName: string;
    line: number;
    project?: CodeLensProject;
}

interface CodeLensProject {
    owner: TestCodeLensOwner;
    key: string;
    label: string;
}

interface ParsedCodeLensProject extends CodeLensProject {
    nameCounts: ReadonlyMap<string, number>;
    excludedTests: ReadonlySet<string>;
    normalizedNames: ReadonlySet<string>;
    testCompilesDocument: ReadonlyMap<string, boolean>;
}

interface CachedLocations {
    documentVersion: number;
    timestamp: number;
    locations: TestLocation[];
}
