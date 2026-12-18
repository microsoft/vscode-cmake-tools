import { CTestDriver } from '@cmt/ctest';
import type { CodeModelContent, CodeModelTarget } from '@cmt/drivers/codeModel';
import { ExtensionManager } from '@cmt/extension';
import { ProjectController } from '@cmt/projectController';
import { TestCodeLensProvider } from '@cmt/ui/testCodeLensProvider';
import type { DirectoryContext } from '@cmt/workspace';
import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';

suite('CTest CodeLens routing', () => {
    const root = path.join(os.tmpdir(), 'ctest-code-lens');
    const testName = 'shared-test';
    const makeProject = (folder: string, sourceDir: string, useCMakePresets: boolean, names: string[], testFile?: string) => ({
        sourceDir,
        useCMakePresets,
        workspaceFolder: { name: folder, uri: vscode.Uri.file(path.join(root, folder)) },
        cTestController: {
            onTestsChanged: () => ({ dispose() {} }),
            getTestNames: () => names,
            getReportedTestSourceFiles: () => testFile ? [{ name: testName, file: testFile }] : [],
            getTestsForOutline: () => testFile ? [{ name: testName, sourceFilePath: testFile, sourceFileLine: 2 }] : []
        },
        runTest: sinon.stub().resolves({ exitCode: 0 }),
        debugCTest: sinon.stub().resolves(null)
    });

    function makeDiscoveredProject(folder: string, sourceDir: string, testFile: string, reportedLocation = true, hasCommand = true) {
        const cTestController = new CTestDriver({} as DirectoryContext);
        cTestController.tests = {
            kind: 'ctestInfo',
            version: { major: 1, minor: 0 },
            backtraceGraph: { commands: [], files: [testFile], nodes: [{ file: 0, line: 2 }] },
            tests: [{
                name: testName,
                command: hasCommand ? [path.join(sourceDir, 'test-program')] : undefined,
                backtrace: 0,
                properties: reportedLocation ? [{ name: 'DEF_SOURCE_LINE', value: `${testFile}:2` }] : []
            }]
        };
        return Object.assign(makeProject(folder, sourceDir, true, [testName]), { cTestController });
    }

    function makeHarness(projects: ReturnType<typeof makeProject>[]) {
        const controller = { getAllCMakeProjects: () => projects } as unknown as ProjectController;
        const provider = new TestCodeLensProvider(controller);
        const manager: ExtensionManager = Object.create(ExtensionManager.prototype, {
            projectController: { value: controller },
            getActiveProject: { value: () => projects[0] }
        });
        const cancellation = new vscode.CancellationTokenSource();
        return {
            getLenses: (file: string, text = '') => provider.provideCodeLenses({
                uri: vscode.Uri.file(file),
                languageId: 'cpp',
                version: 1,
                getText: () => text,
                positionAt: (index: number) => new vscode.Position(text.slice(0, index).split('\n').length - 1, 0)
            } as vscode.TextDocument, cancellation.token),
            invoke: async (lens: vscode.CodeLens) => {
                const { command, arguments: args } = lens.command!;
                if (command === 'cmake.runTestFromCodeLens') {
                    await manager.runTestFromCodeLens(...args as Parameters<ExtensionManager['runTestFromCodeLens']>);
                } else {
                    expect(command).to.equal('cmake.debugTestFromCodeLens');
                    await manager.debugTestFromCodeLens(...args as Parameters<ExtensionManager['debugTestFromCodeLens']>);
                }
            },
            dispose: () => {
                provider.dispose();
                cancellation.dispose();
            }
        };
    }

    for (const usePresets of [true, false]) {
        const mode = usePresets ? 'presets' : 'kits';
        const sourceA = path.join(root, 'folder-a', 'src');
        const sourceB = path.join(root, 'folder-b', 'src');
        const fileB = path.join(sourceB, 'test.cpp');

        test(`${mode}: discovered Run and Debug use the project that supplied the location`, async () => {
            const a = makeProject('folder-a', sourceA, usePresets, [testName], path.join(sourceA, 'test.cpp'));
            const b = makeProject('folder-b', sourceB, usePresets, [testName], fileB);
            const harness = makeHarness([a, b]);
            try {
                const lenses = harness.getLenses(fileB);
                expect(lenses).to.have.lengthOf(2);
                for (const lens of lenses) {
                    await harness.invoke(lens);
                }
                expect(b.runTest.calledOnceWithExactly(testName)).to.equal(true);
                expect(b.debugCTest.calledOnceWithExactly(testName)).to.equal(true);
                expect(a.runTest.called || a.debugCTest.called).to.equal(false);
            } finally {
                harness.dispose();
            }
        });

        test(`${mode}: a stale lens never dispatches to a same-named test in another project`, async () => {
            const a = makeProject('folder-a', sourceA, usePresets, [testName]);
            const b = makeProject('folder-b', sourceB, usePresets, [testName], fileB);
            const projects = [a, b];
            const harness = makeHarness(projects);
            const message = sinon.stub(vscode.window, 'showErrorMessage').resolves();
            try {
                const lenses = harness.getLenses(fileB);
                expect(lenses).to.have.lengthOf(2);
                projects.pop();
                for (const lens of lenses) {
                    await harness.invoke(lens);
                }
                expect(a.runTest.called || a.debugCTest.called || b.runTest.called || b.debugCTest.called).to.equal(false);
                expect(message.callCount).to.equal(2);
            } finally {
                message.restore();
                harness.dispose();
            }
        });

        test(`${mode}: discovered lenses distinguish workspace folders with the same source directory`, async () => {
            const a = makeProject('folder-a', sourceB, usePresets, [testName], fileB);
            const b = makeProject('folder-b', sourceB, usePresets, [testName], fileB);
            const harness = makeHarness([a, b]);
            try {
                const lenses = harness.getLenses(fileB);
                expect(lenses).to.have.lengthOf(4);
                const bLenses = lenses.filter(lens => lens.command!.title.includes('folder-b'));
                expect(bLenses).to.have.lengthOf(2);
                for (const lens of bLenses) {
                    await harness.invoke(lens);
                }
                expect(b.runTest.calledOnceWithExactly(testName)).to.equal(true);
                expect(b.debugCTest.calledOnceWithExactly(testName)).to.equal(true);
                expect(a.runTest.called || a.debugCTest.called).to.equal(false);
            } finally {
                harness.dispose();
            }
        });

        test(`${mode}: parsed doctest dispatch uses the unique registered decorated name`, async () => {
            const decorated = 'Scenario: verify login [component]';
            const a = makeProject('folder-a', sourceA, usePresets, [decorated]);
            const b = makeProject('folder-b', sourceB, usePresets, [decorated]);
            const harness = makeHarness([a, b]);
            try {
                const lenses = harness.getLenses(fileB, '\nTEST_CASE("verify login") {}');
                expect(lenses).to.have.lengthOf(2);
                expect(lenses[0].range.start.line).to.equal(1);
                for (const lens of lenses) {
                    await harness.invoke(lens);
                }
                expect(b.runTest.calledOnceWithExactly(decorated)).to.equal(true);
                expect(b.debugCTest.calledOnceWithExactly(decorated)).to.equal(true);
                expect(a.runTest.called || a.debugCTest.called).to.equal(false);
            } finally {
                harness.dispose();
            }
        });
    }

    for (const [registered, unrelated] of [
        ['測試登入', '測試登出'],
        ['Login 測試登入', 'Login 測試登出'],
        ['café', 'cafè'],
        ['!!!', '???']
    ]) {
        test(`parsed doctest distinguishes "${registered}" from "${unrelated}"`, async () => {
            const source = path.join(root, 'folder-a');
            const project = makeProject('folder-a', source, true, [registered]);
            const harness = makeHarness([project]);
            try {
                const lenses = harness.getLenses(path.join(source, 'test.cpp'), `TEST_CASE("${registered}") {}\nTEST_CASE("${unrelated}") {}`);
                for (const lens of lenses) {
                    await harness.invoke(lens);
                }
                expect({
                    lines: lenses.map(lens => lens.range.start.line),
                    run: project.runTest.args,
                    debug: project.debugCTest.args
                }).to.deep.equal({ lines: [0, 0], run: [[registered]], debug: [[registered]] });
            } finally {
                harness.dispose();
            }
        });
    }

    test('parsed doctest actions are suppressed when ownership or the registered name is ambiguous', () => {
        const source = path.join(root, 'shared');
        const file = path.join(source, 'test.cpp');
        const a = makeProject('folder-a', source, true, ['Scenario: verify login [a]']);
        const b = makeProject('folder-b', source, false, ['Scenario: verify login [b]']);
        for (const projects of [[a, b], [makeProject('folder-a', source, true, ['Scenario: verify login [a]', 'Scenario: verify login [b]'])]]) {
            const harness = makeHarness(projects);
            try {
                expect(harness.getLenses(file, 'TEST_CASE("verify login") {}')).to.have.lengthOf(0);
            } finally {
                harness.dispose();
            }
        }
    });

    for (const hasCommand of [true, false]) {
        test(`a parsed doctest cannot dispatch to a nested project whose test was reported in another file${hasCommand ? '' : ' before its executable was built'}`, async () => {
            const parentSource = path.join(root, 'repo');
            const childSource = path.join(parentSource, 'sub');
            const file = path.join(childSource, 'test.cpp');
            const parent = makeDiscoveredProject('parent', parentSource, file);
            const child = makeDiscoveredProject('child', childSource, path.join(childSource, 'other.cpp'), true, hasCommand);
            const harness = makeHarness([child, parent]);
            try {
                const lenses = harness.getLenses(file, `TEST_CASE("${testName}") {}`);
                for (const lens of lenses) {
                    await harness.invoke(lens);
                }
                expect({
                    links: lenses.length,
                    parentRuns: parent.runTest.callCount,
                    parentDebugs: parent.debugCTest.callCount,
                    childRuns: child.runTest.callCount,
                    childDebugs: child.debugCTest.callCount
                }).to.deep.equal({ links: 2, parentRuns: 1, parentDebugs: 1, childRuns: 0, childDebugs: 0 });
            } finally {
                harness.dispose();
                child.cTestController.dispose();
                parent.cTestController.dispose();
            }
        });
    }

    test('an outline location inferred from a CMake backtrace does not suppress parsed doctest links', async () => {
        const source = path.join(root, 'repo');
        const project = makeDiscoveredProject('folder-a', source, path.join(source, 'CMakeLists.txt'), false);
        const harness = makeHarness([project]);
        try {
            const lenses = harness.getLenses(path.join(source, 'test.cpp'), `TEST_CASE("${testName}") {}`);
            expect(lenses).to.have.lengthOf(2);
            for (const lens of lenses) {
                await harness.invoke(lens);
            }
            expect(project.runTest.calledOnceWithExactly(testName)).to.equal(true);
            expect(project.debugCTest.calledOnceWithExactly(testName)).to.equal(true);
        } finally {
            harness.dispose();
            project.cTestController.dispose();
        }
    });

    suite('parsed doctest executable ownership', () => {
        const declaration = `TEST_CASE("${testName}") {}`;
        let parentSource: string;
        let childSource: string;
        let file: string;

        setup(() => {
            parentSource = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-codelens-doctest-'));
            childSource = path.join(parentSource, 'sub');
            fs.mkdirSync(childSource);
            file = path.join(childSource, 'test.cpp');
            fs.writeFileSync(file, declaration);
        });

        teardown(() => fs.rmSync(parentSource, { recursive: true, force: true }));

        function projectWithSources(folder: string, sourceDir: string, sources: string[], headerOnlySources: string[] = [], library?: CodeModelTarget) {
            const project = makeDiscoveredProject(folder, sourceDir, path.join(sourceDir, 'CMakeLists.txt'), false);
            const executable: CodeModelTarget = {
                name: 'test-program',
                type: 'EXECUTABLE',
                sourceDirectory: sourceDir,
                artifacts: [path.join(sourceDir, 'test-program')],
                fileGroups: [
                    { language: 'CXX', isGenerated: false, sources },
                    { isGenerated: false, sources: headerOnlySources }
                ],
                dependencies: library ? [{ id: library.name, backtrace: 0 }] : undefined
            };
            const codeModelContent: CodeModelContent = {
                configurations: [{
                    name: 'Debug',
                    projects: [{
                        name: folder,
                        sourceDirectory: sourceDir,
                        targets: library ? [executable, library] : [executable]
                    }]
                }]
            };
            return { ...project, codeModelContent };
        }

        for (const [scenario, childDeclaration, headerOnlySources] of [
            ['declares the same test in another compiled source', declaration, ['test.cpp']],
            ['does not list the document among its executable sources', '#define CASE(name) TEST_CASE(name)\nCASE("shared-test") {}', []]
        ] as const) {
            test(`a parsed doctest cannot dispatch to a nested project that ${scenario}`, async () => {
                fs.writeFileSync(path.join(childSource, 'other.cpp'), childDeclaration);
                const parent = projectWithSources('parent', parentSource, [path.join('sub', 'test.cpp')]);
                const child = projectWithSources('child', childSource, ['other.cpp'], [...headerOnlySources]);
                const harness = makeHarness([child, parent]);
                try {
                    const lenses = harness.getLenses(file, declaration);
                    for (const lens of lenses) {
                        await harness.invoke(lens);
                    }
                    expect({
                        links: lenses.length,
                        parentRuns: parent.runTest.callCount,
                        parentDebugs: parent.debugCTest.callCount,
                        childRuns: child.runTest.callCount,
                        childDebugs: child.debugCTest.callCount
                    }).to.deep.equal({ links: 2, parentRuns: 1, parentDebugs: 1, childRuns: 0, childDebugs: 0 });
                } finally {
                    harness.dispose();
                    child.cTestController.dispose();
                    parent.cTestController.dispose();
                }
            });
        }

        test('an outline location guessed from the first source does not suppress parsed doctest links', async () => {
            fs.writeFileSync(file, ''); // The declaration has been typed but not yet saved.
            fs.writeFileSync(path.join(childSource, 'other.cpp'), '// Test entry point.\n');
            const project = projectWithSources('child', childSource, ['other.cpp', 'test.cpp']);
            const harness = makeHarness([project]);
            try {
                const lenses = harness.getLenses(file, declaration);
                expect(lenses).to.have.lengthOf(2);
                for (const lens of lenses) {
                    await harness.invoke(lens);
                }
                expect(project.runTest.calledOnceWithExactly(testName)).to.equal(true);
                expect(project.debugCTest.calledOnceWithExactly(testName)).to.equal(true);
            } finally {
                harness.dispose();
                project.cTestController.dispose();
            }
        });

        for (const [layout, source] of [['an unlisted header', 'tests.h'], ['a linked library source', 'tests.cpp']] as const) {
            test(`parsed doctest links remain available in ${layout}`, async () => {
                const testFile = path.join(childSource, source);
                fs.writeFileSync(testFile, declaration);
                const library: CodeModelTarget | undefined = source.endsWith('.cpp') ? {
                    name: 'test-library',
                    type: 'STATIC_LIBRARY',
                    sourceDirectory: childSource,
                    artifacts: [path.join(childSource, 'test-library')],
                    fileGroups: [{ language: 'CXX', isGenerated: false, sources: [source] }]
                } : undefined;
                fs.writeFileSync(path.join(childSource, 'runner.cpp'), library ? '// Test entry point.\n' : `#include "${source}"\n`);
                const project = projectWithSources('child', childSource, ['runner.cpp'], [], library);
                const harness = makeHarness([project]);
                try {
                    const lenses = harness.getLenses(testFile, declaration);
                    expect(lenses).to.have.lengthOf(2);
                    for (const lens of lenses) {
                        await harness.invoke(lens);
                    }
                    expect(project.runTest.calledOnceWithExactly(testName)).to.equal(true);
                    expect(project.debugCTest.calledOnceWithExactly(testName)).to.equal(true);
                } finally {
                    harness.dispose();
                    project.cTestController.dispose();
                }
            });
        }
    });

    test('Linux parsed doctests route to the exact case of each source directory without sharing cached owners', async () => {
        const rootPath = vscode.Uri.file(root).fsPath;
        const upper = makeProject('first', path.join(rootPath, 'Source'), true, [testName]);
        const lower = makeProject('second', path.join(rootPath, 'source'), true, [testName]);
        const harness = makeHarness([upper, lower]);
        const platformStub = sinon.stub(process, 'platform').value('linux');
        try {
            for (const [owner, other] of [[upper, lower], [lower, upper]]) {
                const file = path.join(owner.sourceDir, 'test.cpp');
                const lenses = harness.getLenses(file, `TEST_CASE("${testName}") {}`);
                expect(lenses, file).to.have.lengthOf(2);
                for (const lens of lenses) {
                    await harness.invoke(lens);
                }
                expect(owner.runTest.calledOnceWithExactly(testName)).to.equal(true);
                expect(owner.debugCTest.calledOnceWithExactly(testName)).to.equal(true);
                expect(other.runTest.called || other.debugCTest.called).to.equal(false);
                owner.runTest.resetHistory();
                owner.debugCTest.resetHistory();
            }
        } finally {
            platformStub.restore();
            harness.dispose();
        }
    });

    for (const [platform, expectedParsedLenses] of [['darwin', 2], ['win32', 2], ['linux', 0]] as const) {
        test(`discovered document matching and parsed project ownership use their respective case rules on ${platform}`, () => {
            const rootPath = vscode.Uri.file(root).fsPath;
            const source = path.join(rootPath, 'folder-a', 'Source');
            const exact = path.join(source, 'test.cpp');
            const differentCase = path.join(rootPath, 'folder-a', 'source', 'Test.cpp');
            const discovered = makeHarness([makeProject('folder-a', source, true, [testName], exact)]);
            const parsed = makeHarness([makeProject('folder-a', source, true, [testName])]);
            const platformStub = sinon.stub(process, 'platform').value(platform);
            try {
                expect(discovered.getLenses(differentCase), 'discovered source').to.have.lengthOf(2);
                expect(parsed.getLenses(differentCase, `TEST_CASE("${testName}") {}`), 'parsed source').to.have.lengthOf(expectedParsedLenses);
                expect(discovered.getLenses(exact)).to.have.lengthOf(2);
            } finally {
                platformStub.restore();
                discovered.dispose();
                parsed.dispose();
            }
        });
    }

    test('labels two projects in one folder with readable folder-relative source directories', () => {
        const folder = 'Example Workspace';
        const first = 'App One';
        const second = path.join('examples', 'App Two');
        const sharedFile = path.join(root, 'test.cpp');
        const harness = makeHarness([
            makeProject(folder, path.join(root, folder, first), true, [testName], sharedFile),
            makeProject(folder, path.join(root, folder, second), true, [testName], sharedFile)
        ]);
        try {
            expect(harness.getLenses(sharedFile).map(lens => lens.command!.title)).to.deep.equal([
                `$(run) Run (${folder}: ${first})`, `$(debug) Debug (${folder}: ${first})`,
                `$(run) Run (${folder}: ${second})`, `$(debug) Debug (${folder}: ${second})`
            ]);
        } finally {
            harness.dispose();
        }
    });
});
