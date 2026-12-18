import * as path from 'path';
import * as vscode from 'vscode';
import * as nls from 'vscode-nls';
import type { CMakeProject } from '@cmt/cmakeProject';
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
            const showProject = new Set(testLocations.map(location => location.project.key)).size > 1;
            for (const testLoc of testLocations) {
                const range = new vscode.Range(
                    new vscode.Position(testLoc.line, 0),
                    new vscode.Position(testLoc.line, 0)
                );

                codeLenses.push(new vscode.CodeLens(range, {
                    title: showProject ? localize('test.codelens.run.project', '$(run) Run ({0})', testLoc.project.label)
                        : localize('test.codelens.run', '$(run) Run'),
                    command: 'cmake.runTestFromCodeLens',
                    arguments: [testLoc.testName, testLoc.project.owner]
                }));

                codeLenses.push(new vscode.CodeLens(range, {
                    title: showProject ? localize('test.codelens.debug.project', '$(debug) Debug ({0})', testLoc.project.label)
                        : localize('test.codelens.debug', '$(debug) Debug'),
                    command: 'cmake.debugTestFromCodeLens',
                    arguments: [testLoc.testName, testLoc.project.owner]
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
            for (const testInfo of testsForOutline) {
                const normalizedSourcePath = testInfo.sourceFilePath
                    ? this.normalizeSourcePath(testInfo.sourceFilePath)
                    : undefined;

                if (normalizedSourcePath === filePath && testInfo.sourceFileLine !== undefined) {
                    mappedLocations.push({
                        testName: testInfo.name,
                        line: Math.max(0, testInfo.sourceFileLine - 1),
                        project: lensProject
                    });
                }
            }

            const sourceDir = this.normalizeOwnershipPath(project.sourceDir);
            const sourcePrefix = sourceDir.endsWith(path.posix.sep) ? sourceDir : `${sourceDir}${path.posix.sep}`;
            if (!ownershipPath.startsWith(sourcePrefix)) {
                continue;
            }
            const excludedTests = new Set(project.cTestController.getReportedTestSourceFiles()
                .filter(test => this.normalizeSourcePath(test.file) !== filePath)
                .map(test => test.name));
            const targetDocumentRelations = new Map<string, TestDocumentRelation>();
            const testDocumentRelations = new Map<string, TestDocumentRelation>();
            for (const testInfo of testsForOutline) {
                if (testInfo.sourceFileIsDeclaration && testInfo.sourceFilePath && this.normalizeSourcePath(testInfo.sourceFilePath) !== filePath) {
                    excludedTests.add(testInfo.name);
                    continue;
                }
                const executableSources = testInfo.executableSources;
                if (executableSources) {
                    let relation = targetDocumentRelations.get(testInfo.executablePath);
                    if (relation === undefined) {
                        const isDocument = (source: string) =>
                            this.normalizeOwnershipPath(path.resolve(executableSources.sourceDir, source)) === ownershipPath;
                        relation = executableSources.compilableSources.some(isDocument) ? 'compiled'
                            : executableSources.sources.some(isDocument) ? 'listed' : 'unlisted';
                        targetDocumentRelations.set(testInfo.executablePath, relation);
                    }
                    testDocumentRelations.set(testInfo.name, relation);
                }
            }
            const testNames = project.cTestController.getTestNames()?.filter(testName => !excludedTests.has(testName)) ?? [];
            if (testNames.length) {
                const exactNames = new Set(testNames);
                const normalizedNames = new Map<string, string | null>();
                for (const testName of exactNames) {
                    const normalized = this.normalizeTestName(testName);
                    normalizedNames.set(normalized, normalizedNames.has(normalized) ? null : testName);
                }
                parsedProjects.push({ ...lensProject, sourceDirLength: sourceDir.length, exactNames, normalizedNames, testDocumentRelations });
            }
        }

        const parsedLocations = this.findDoctestLocations(document, parsedProjects);
        const key = (location: TestLocation) => JSON.stringify([location.project.key, location.testName]);
        const parsedTests = new Set(parsedLocations.map(key));
        const resolvedLocations = parsedLocations.length > 0
            ? [
                ...mappedLocations.filter(location => !parsedTests.has(key(location))),
                ...parsedLocations
            ]
            : mappedLocations;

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

            const normalized = this.normalizeTestName(testName);
            const candidates = projects.flatMap(project => {
                const name = project.exactNames.has(testName) ? testName
                    : normalized ? project.normalizedNames.get(normalized) : undefined;
                return name === undefined ? [] : [{ project, name, relation: name === null ? undefined : project.testDocumentRelations.get(name) }];
            });
            const compilingOwners = new Set(candidates.filter(candidate => candidate.relation === 'compiled').map(candidate => candidate.project.key));
            let best: TestLocation | undefined;
            let bestLength = -1;
            for (const { project, name, relation } of candidates) {
                const length = project.sourceDirLength;
                // A declaration can reach an executable through a header or linked library, so a missing
                // direct source only rules out this candidate when a competing project compiles it.
                const anotherOwnerCompiles = compilingOwners.size > (compilingOwners.has(project.key) ? 1 : 0);
                if (length < bestLength || (relation === 'unlisted' && anotherOwnerCompiles)) {
                    continue;
                }
                // Do not guess among equally specific projects or names that normalize alike.
                best = length > bestLength && name !== null
                    ? { testName: name, line: document.positionAt(match.index).line, project }
                    : undefined;
                bestLength = length;
            }
            if (best) {
                locations.push(best);
            }
        }

        return locations;
    }

    private deduplicateLocations(locations: TestLocation[]): TestLocation[] {
        const deduped = new Map<string, TestLocation>();
        for (const location of locations) {
            const key = JSON.stringify([location.project.key, location.testName, location.line]);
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

    private normalizeTestName(testName: string): string {
        return testName
            .toLowerCase()
            .replace(/^\s*scenario:\s*/, '')
            .replace(/\[[^\]]*\]/g, ' ')
            .replace(/[^\p{L}\p{N}]+/gu, ' ')
            .trim()
            .replace(/\s+/g, ' ');
    }

    dispose() {
        this.onDidChangeCodeLensesEmitter.dispose();
    }
}

interface TestLocation {
    testName: string;
    line: number;
    project: CodeLensProject;
}

interface CodeLensProject {
    owner: TestCodeLensOwner;
    key: string;
    label: string;
}

interface ParsedCodeLensProject extends CodeLensProject {
    sourceDirLength: number;
    exactNames: ReadonlySet<string>;
    normalizedNames: ReadonlyMap<string, string | null>;
    testDocumentRelations: ReadonlyMap<string, TestDocumentRelation>;
}

type TestDocumentRelation = 'compiled' | 'listed' | 'unlisted';

interface CachedLocations {
    documentVersion: number;
    timestamp: number;
    locations: TestLocation[];
}
