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

    function makeDiscoveredProject(folder: string, sourceDir: string, testFile: string, reportedLocation = true, hasCommand = true, names = [testName]) {
        const cTestController = new CTestDriver({} as DirectoryContext);
        cTestController.tests = {
            kind: 'ctestInfo',
            version: { major: 1, minor: 0 },
            backtraceGraph: { commands: [], files: [testFile], nodes: [{ file: 0, line: 2 }] },
            tests: names.map(name => ({
                name,
                command: hasCommand ? [path.join(sourceDir, 'test-program')] : undefined,
                backtrace: 0,
                properties: reportedLocation ? [{ name: 'DEF_SOURCE_LINE', value: `${testFile}:2` }] : []
            }))
        };
        return Object.assign(makeProject(folder, sourceDir, true, names), { cTestController });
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

        test(`${mode}: parsed doctest links keep the literal name when only a decorated name matches`, async () => {
            const decorated = 'Scenario: verify login [component]';
            const a = makeProject('folder-a', sourceA, usePresets, [decorated]);
            const b = makeProject('folder-b', sourceB, usePresets, [decorated]);
            const harness = makeHarness([a, b]);
            const message = sinon.stub(vscode.window, 'showErrorMessage').resolves();
            try {
                const lenses = harness.getLenses(fileB, '\nTEST_CASE("verify login") {}');
                expect(lenses).to.have.lengthOf(2);
                expect(lenses[0].range.start.line).to.equal(1);
                for (const lens of lenses) {
                    await harness.invoke(lens);
                }
                expect(lenses.map(lens => lens.command!.arguments![0])).to.deep.equal(['verify login', 'verify login']);
                expect(a.runTest.called || a.debugCTest.called || b.runTest.called || b.debugCTest.called).to.equal(false);
                expect(message.callCount).to.equal(2);
            } finally {
                message.restore();
                harness.dispose();
            }
        });
    }

    for (const [registered, unrelated] of [
        ['測試登入', '測試登出'],
        ['Login 測試登入', 'Login 測試登出'],
        ['café', 'cafè'],
        ['cafe\u0301', 'cafe\u0300'],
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

    test('ambiguous normalized names keep the literal links without dispatching either test', async () => {
        const source = path.join(root, 'shared');
        const file = path.join(source, 'test.cpp');
        const a = makeProject('folder-a', source, true, ['Scenario: verify login [a]']);
        const b = makeProject('folder-b', source, false, ['Scenario: verify login [b]']);
        for (const projects of [[a, b], [makeProject('folder-a', source, true, ['Scenario: verify login [a]', 'Scenario: verify login [b]'])]]) {
            const harness = makeHarness(projects);
            const message = sinon.stub(vscode.window, 'showErrorMessage').resolves();
            try {
                const lenses = harness.getLenses(file, 'TEST_CASE("verify login") {}');
                expect(lenses.map(lens => lens.command!.arguments)).to.deep.equal([['verify login'], ['verify login']]);
                for (const lens of lenses) {
                    await harness.invoke(lens);
                }
                expect(projects.some(project => project.runTest.called || project.debugCTest.called)).to.equal(false);
                expect(message.callCount).to.equal(2);
            } finally {
                message.restore();
                harness.dispose();
            }
        }
    });

    test('an exact parsed name with several possible owners cannot dispatch to either one', async () => {
        const parent = path.join(root, 'repo');
        const child = path.join(parent, 'sub');
        const a = makeProject('parent', parent, true, [testName]);
        const b = makeProject('child', child, false, [testName]);
        for (const projects of [[a, b], [makeProject('child', child, false, [testName, testName])]]) {
            const harness = makeHarness(projects);
            const message = sinon.stub(vscode.window, 'showErrorMessage').resolves();
            try {
                const lenses = harness.getLenses(path.join(child, 'test.cpp'), `TEST_CASE("${testName}") {}`);
                expect(lenses.map(lens => lens.command!.arguments)).to.deep.equal([[testName], [testName]]);
                for (const lens of lenses) {
                    await harness.invoke(lens);
                }
                expect(projects.some(project => project.runTest.called || project.debugCTest.called)).to.equal(false);
                expect(message.callCount).to.equal(2);
            } finally {
                message.restore();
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

        function projectWithSources(folder: string, sourceDir: string, sources: string[], headerOnlySources: string[] = [], library?: CodeModelTarget, names = [testName]) {
            const project = makeDiscoveredProject(folder, sourceDir, path.join(sourceDir, 'CMakeLists.txt'), false, true, names);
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

        const wrappedDeclaration = '#define CASE(name) TEST_CASE(name)\nCASE("shared-test") {}';
        for (const [scenario, childDeclaration, headerOnlySources] of [
            ['declares the same test in another compiled source', declaration, ['test.cpp']],
            ['does not list the document among its executable sources', wrappedDeclaration, []],
            ['only lists the document without compiling it', wrappedDeclaration, ['test.cpp']]
        ] as const) {
            test(`a parsed doctest cannot dispatch to a nested project that ${scenario}`, async () => {
                if (childDeclaration === wrappedDeclaration) {
                    fs.writeFileSync(file, ''); // Source ownership is known even before the declaration is saved.
                }
                fs.writeFileSync(path.join(childSource, 'other.cpp'), childDeclaration);
                fs.writeFileSync(path.join(parentSource, 'main.cpp'), '// Test entry point.\n');
                const parent = projectWithSources('parent', parentSource, ['main.cpp', path.join('sub', 'test.cpp')]);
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

        test('a normalized declaration collision cannot hide the linked library test', async () => {
            const names = ['login [fast]', 'login [slow]'];
            const declarations = names.map(name => `TEST_CASE("${name}") {}`);
            const libraryFile = path.join(childSource, 'library.cpp');
            fs.writeFileSync(file, declarations[0]);
            fs.writeFileSync(libraryFile, declarations[1]);
            const library: CodeModelTarget = {
                name: 'test-library',
                type: 'STATIC_LIBRARY',
                sourceDirectory: childSource,
                artifacts: [path.join(childSource, 'test-library')],
                fileGroups: [{ language: 'CXX', isGenerated: false, sources: ['library.cpp'] }]
            };
            const project = projectWithSources('child', childSource, ['test.cpp'], [], library, names);
            const harness = makeHarness([project]);
            try {
                const lenses = harness.getLenses(libraryFile, declarations[1]);
                for (const lens of lenses) {
                    await harness.invoke(lens);
                }
                expect(lenses.map(lens => lens.command!.arguments![0])).to.deep.equal([names[1], names[1]]);
                expect(project.runTest.calledOnceWithExactly(names[1])).to.equal(true);
                expect(project.debugCTest.calledOnceWithExactly(names[1])).to.equal(true);
                expect(harness.getLenses(file, declarations[0]).map(lens => lens.command!.arguments![0])).to.deep.equal([names[0], names[0]]);
            } finally {
                harness.dispose();
                project.cTestController.dispose();
            }
        });

        test('a duplicate exact declaration cannot hide the test in another source', async () => {
            fs.writeFileSync(path.join(childSource, 'other.cpp'), declaration);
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

        test('declaration navigation distinguishes accents without substituting a decorated test name', async () => {
            const declared = 'TEST_CASE("café") {}';
            const unrelated = 'TEST_CASE("cafè") {}';
            const otherFile = path.join(childSource, 'other.cpp');
            fs.writeFileSync(file, declared);
            fs.writeFileSync(otherFile, unrelated);
            const project = projectWithSources('child', childSource, ['other.cpp', 'test.cpp'], [], undefined, ['Scenario: café [tag]']);
            const harness = makeHarness([project]);
            const message = sinon.stub(vscode.window, 'showErrorMessage').resolves();
            try {
                const lenses = harness.getLenses(file, declared);
                expect({
                    navigation: project.cTestController.getTestsForOutline(project.codeModelContent)[0].sourceFilePath,
                    names: lenses.map(lens => lens.command!.arguments![0]),
                    unrelatedLinks: harness.getLenses(otherFile, unrelated).length
                }).to.deep.equal({ navigation: file, names: ['café', 'café'], unrelatedLinks: 0 });
                for (const lens of lenses) {
                    await harness.invoke(lens);
                }
                expect(project.runTest.called || project.debugCTest.called).to.equal(false);
                expect(message.callCount).to.equal(2);
            } finally {
                message.restore();
                harness.dispose();
                project.cTestController.dispose();
            }
        });

        for (const [kind, source, registered] of [
            ['discovery TEST_PREFIX and TEST_SUFFIX', 'TEST_CASE("alpha") {}', 'unit.alpha.smoke'],
            ['doctest SCENARIO', 'SCENARIO("beta") {}', 'Scenario: beta']
        ] as const) {
            test(`Run and Debug keep the project for ${kind}`, async () => {
                const text = `\n${source}\n`;
                fs.writeFileSync(file, text);
                const project = projectWithSources('child', childSource, ['test.cpp'], [], undefined, [registered]);
                const harness = makeHarness([project]);
                const message = sinon.stub(vscode.window, 'showErrorMessage').resolves();
                try {
                    const lenses = harness.getLenses(file, text);
                    expect(lenses.map(lens => lens.range.start.line)).to.deep.equal([1, 1]);
                    for (const lens of lenses) {
                        await harness.invoke(lens);
                    }
                    expect({
                        run: project.runTest.args,
                        debug: project.debugCTest.args,
                        errors: message.callCount
                    }).to.deep.equal({ run: [[registered]], debug: [[registered]], errors: 0 });
                } finally {
                    message.restore();
                    harness.dispose();
                    project.cTestController.dispose();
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
