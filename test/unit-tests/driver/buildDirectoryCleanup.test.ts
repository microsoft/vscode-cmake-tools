import { getCMakeExecutableInformation } from '@cmt/cmakeExecutable';
import { CMakeProject, ConfigureTrigger, ConfigureType } from '@cmt/cmakeProject';
import { ConfigurationReader, OptionConfig } from '@cmt/config';
import { CMakeOutputConsumer } from '@cmt/diagnostics/cmake';
import { InputFileSet } from '@cmt/dirty';
import * as buildDirectoryGuard from '@cmt/drivers/buildDirectoryGuard';
import { CMakeDriver, ConfigureResult, ConfigureResultType } from '@cmt/drivers/cmakeDriver';
import { CMakeFileApiDriver } from '@cmt/drivers/cmakeFileApiDriver';
import { BadHomeDirectoryError } from '@cmt/drivers/cmakeServerClient';
import { CMakeServerDriver } from '@cmt/drivers/cmakeServerDriver';
import { ExtensionManager } from '@cmt/extension';
import { KitsController } from '@cmt/kits/kitsController';
import * as preset from '@cmt/presets/preset';
import { PresetsController } from '@cmt/presets/presetsController';
import { fs as cmakeFs } from '@cmt/pr';
import { ProjectController } from '@cmt/projectController';
import { Property } from '@cmt/prop';
import rollbar from '@cmt/rollbar';
import { lightNormalizePath, ProgressHandle } from '@cmt/util';
import { WorkflowDriver } from '@cmt/workflow';
import { DirectoryContext } from '@cmt/workspace';
import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';

async function withProjectCleanupFixture(
    sourcesInWorkspace: boolean,
    run: (fixture: {
        sandbox: sinon.SinonSandbox;
        source: string;
        build: string;
        folder: vscode.WorkspaceFolder;
        controller: ProjectController;
        projects: CMakeProject[];
        remove: sinon.SinonStub<[string], Promise<void>>;
    }) => Promise<void>
): Promise<void> {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-project-cleanup-')));
    const workspace = path.join(root, 'workspace');
    const sourceParent = sourcesInWorkspace ? workspace : root;
    const source = path.join(sourceParent, 'source');
    const build = path.join(sourceParent, 'build');
    const folder = { uri: vscode.Uri.file(workspace), name: 'workspace', index: 0 };
    const projects: CMakeProject[] = [];
    const controller: ProjectController = Object.create(ProjectController.prototype, {
        folderToProjectsMap: { value: new Map([[folder, projects]]) },
        extensionContext: { value: {} }
    });
    const sandbox = sinon.createSandbox();
    try {
        fs.mkdirSync(workspace);
        fs.mkdirSync(source);
        fs.mkdirSync(build);
        fs.writeFileSync(path.join(build, 'CMakeLists.txt'), 'project(ProtectedSource NONE)\n');
        fs.writeFileSync(path.join(build, 'CMakeCache.txt'), `CMAKE_HOME_DIRECTORY:INTERNAL=${build}\n`);
        const target = fs.realpathSync.native(build);
        expect(target).to.equal(path.join(root, ...(sourcesInWorkspace ? ['workspace', 'build'] : ['build'])));
        process.stdout.write(`Checked disposable cleanup target ${target} under ${root}\n`);
        const remove = sandbox.stub(cmakeFs, 'rmdir').callsFake(async directory => {
            expect(fs.realpathSync.native(directory)).to.equal(target);
        });
        await run({ sandbox, source, build, folder, controller, projects, remove });
    } finally {
        sandbox.restore();
        process.stdout.write(`Removing verified test fixture ${root}\n`);
        fs.rmSync(root, { recursive: true, force: true });
    }
}

function createFileApiCleanupDriver(source: string, build: string, folder: vscode.WorkspaceFolder): CMakeFileApiDriver {
    return Object.create(CMakeFileApiDriver.prototype, {
        binaryDir: { value: build },
        sourceDir: { value: source },
        workspaceFolder: { value: folder.uri.fsPath },
        cmakeBuildRunner: { value: { isBuildInProgress: () => false } },
        onCodeModelChanged: { value: () => ({ dispose() {} }) }
    });
}

function configureThroughProject(project: CMakeProject, driver: CMakeDriver): Promise<ConfigureResult> {
    const configure = project as unknown as {
        doConfigure(type: ConfigureType, progress: ProgressHandle, operation: (output: CMakeOutputConsumer) => Promise<ConfigureResult>): Promise<ConfigureResult>;
    };
    return configure.doConfigure(ConfigureType.FullClean, { report() {} }, consumer => driver.fullCleanConfigure(ConfigureTrigger.api, [], consumer));
}

function openRecoveryPrompt(sandbox: sinon.SinonSandbox, count = 1) {
    const messages = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
    const prompts = Array.from({ length: count }, (_, index) => {
        let choose!: (choice: vscode.MessageItem) => void;
        const choice = new Promise<vscode.MessageItem>(resolve => choose = resolve);
        messages.onCall(index).returns(choice);
        return { choose, choice };
    });
    const pending: Thenable<unknown>[] = [];
    sandbox.stub(rollbar, 'takePromise').callsFake((_what, _additional, promise) => {
        pending.push(promise);
    });
    return {
        messages,
        accept: async (index = 0) => {
            const { choose, choice } = prompts[index];
            const previous = pending.length;
            choose({ title: 'Clean Configure' });
            await choice;
            await Promise.all(pending.slice(previous));
        }
    };
}

function createRecoveryProject(folder: vscode.WorkspaceFolder, source: string, cachedSource: string, build: string): CMakeProject {
    const disposable = { dispose() {} };
    return Object.create(CMakeProject.prototype, {
        driverStrand: { value: { execute: (work: () => unknown) => work() } },
        workspaceContext: { value: { folder, config: { deleteBuildDirOnCleanConfigure: true } } },
        useCMakePresets: { value: true },
        sourceDir: { value: source },
        getCMakeExecutable: { value: async () => ({ isPresent: true }) },
        cmakeDriver: { value: Promise.resolve(null), writable: true },
        cacheRecoveryGeneration: { value: {}, writable: true },
        startNewCMakeDriver: {
            value: async () => {
                throw new BadHomeDirectoryError(cachedSource, source, path.join(build, 'CMakeCache.txt'));
            }
        },
        disposeEmitter: { value: new vscode.EventEmitter<void>() },
        termCloseSub: { value: disposable },
        launchTerminals: { value: new Map() },
        disposables: { value: [] },
        generatorSub: { value: disposable },
        preferredGeneratorsSub: { value: disposable },
        communicationModeSub: { value: disposable },
        cmakePathSub: { value: disposable },
        languageServerOnlyModeSub: { value: disposable },
        shellSub: { value: disposable },
        kitsController: { value: disposable },
        asyncDispose: { value: async () => {} },
        removeTestExplorerRoot: { value: () => {} }
    });
}

suite('Build directory cleanup', () => {
    const remedy = 'Choose a separate build directory';

    test('a delayed cache recovery refuses cleanup after the source directory changes', async () => {
        const source = path.join(os.tmpdir(), 'original-source');
        const build = path.join(os.tmpdir(), 'original-build');
        let currentSource = source;
        const project: CMakeProject = Object.create(CMakeProject.prototype, {
            driverStrand: { value: { execute: (work: () => unknown) => work() } },
            workspaceContext: { value: { config: { deleteBuildDirOnCleanConfigure: true } } },
            workspaceFolder: { value: { uri: vscode.Uri.file(source) } },
            useCMakePresets: { value: true },
            sourceDir: { get: () => currentSource },
            getCMakeExecutable: { value: async () => ({ isPresent: true }) },
            cmakeDriver: { value: Promise.resolve(null), writable: true },
            cacheRecoveryGeneration: { value: {}, writable: true },
            startNewCMakeDriver: {
                value: async () => {
                    throw new BadHomeDirectoryError('cached-source', source, path.join(build, 'CMakeCache.txt'));
                }
            }
        });
        const sandbox = sinon.createSandbox();
        try {
            let accept!: (choice: vscode.MessageItem) => void;
            const choice = new Promise<vscode.MessageItem>(resolve => accept = resolve);
            let action!: (result: string) => void;
            const outcome = new Promise<string>(resolve => action = resolve);
            const errorMessage = sandbox.stub(vscode.window, 'showErrorMessage');
            errorMessage.onFirstCall().returns(choice);
            errorMessage.onSecondCall().callsFake(async () => {
                action('refused');
                return undefined;
            });
            sandbox.stub(CMakeDriver, 'deleteBuildDirectory').callsFake(async () => action('attempted deletion'));
            const configure = sandbox.stub(project, 'configureInternal');
            expect(await project.getCMakeDriverInstance()).to.equal(null);
            currentSource = build;
            accept({ title: 'Clean Configure' });

            expect(await outcome).to.equal('refused');
            expect(errorMessage.secondCall.args[0]).to.equal(`Cannot delete build directory "${build}" because the source directory changed. Run configure again for the current project.`);
            expect(configure.called).to.equal(false);
        } finally {
            sandbox.restore();
        }
    });

    test('an open cache recovery action is cancelled when its project is replaced', async () => {
        await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, projects, controller }) => {
            const previousSource = path.join(path.dirname(source), 'previous');
            fs.mkdirSync(previousSource);
            fs.writeFileSync(path.join(build, 'CMakeCache.txt'), `CMAKE_HOME_DIRECTORY:INTERNAL=${previousSource}\n`);
            const project = createRecoveryProject(folder, source, previousSource, build);
            project.projectController = controller;
            projects.push(project);
            const prompt = openRecoveryPrompt(sandbox);
            const remove = sandbox.spy(CMakeDriver, 'deleteBuildDirectory');
            const configure = sandbox.stub(project, 'configureInternal').resolves();
            expect(await project.getCMakeDriverInstance()).to.equal(null);

            const replacement: CMakeProject = Object.create(CMakeProject.prototype, {
                workspaceContext: { value: { folder } },
                sourceDir: { value: build },
                addTestExplorerRoot: { value: () => {} }
            });
            sandbox.stub(CMakeProject, 'create').resolves(replacement);
            sandbox.stub(DirectoryContext, 'createForDirectory').returns({
                folder, config: { sourceDirectory: [build] }
            } as unknown as DirectoryContext);
            await (controller as unknown as {
                doSourceDirectoryChange(folder: vscode.WorkspaceFolder, value: string, options: OptionConfig): Promise<void>;
            }).doSourceDirectoryChange(folder, build, {} as OptionConfig);
            expect(controller.getAllCMakeProjects()).to.have.lengthOf(1);
            expect(controller.getAllCMakeProjects()[0]).to.equal(replacement);
            expect(project.sourceDir).to.equal(source);

            await prompt.accept();
            expect(remove.called, 'the disposed project must not attempt cleanup').to.equal(false);
            expect(configure.called).to.equal(false);
        });
    });

    test('whole-directory cache recovery refuses the previous in-source build', async () => {
        await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, remove }) => {
            const project = createRecoveryProject(folder, source, build, build);
            const prompt = openRecoveryPrompt(sandbox);
            const configure = sandbox.stub(project, 'configureInternal').resolves();
            expect(await project.getCMakeDriverInstance()).to.equal(null);

            await prompt.accept();
            expect(remove.called, 'the cached source tree must not be removed').to.equal(false);
            expect(prompt.messages.secondCall?.args[0]).to.contain(build);
            expect(configure.called).to.equal(false);
        });
    });

    test('whole-directory cache recovery proceeds after the previous source was moved', async () => {
        await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, remove }) => {
            const previousSource = path.join(path.dirname(source), 'previous');
            fs.writeFileSync(path.join(build, 'CMakeCache.txt'), `CMAKE_HOME_DIRECTORY:INTERNAL=${previousSource}\n`);
            const project = createRecoveryProject(folder, source, previousSource, build);
            const prompt = openRecoveryPrompt(sandbox);
            const configure = sandbox.stub(project, 'configureInternal').resolves();
            expect(await project.getCMakeDriverInstance()).to.equal(null);

            await prompt.accept();
            expect(remove.calledOnceWithExactly(build), 'a missing cached source must not block cleanup').to.equal(true);
            expect(configure.calledOnceWithExactly(ConfigureTrigger.badHomeDir)).to.equal(true);
            expect(configure.calledAfter(remove)).to.equal(true);
            expect(prompt.messages.calledOnce).to.equal(true);
        });
    });

    suite('Server cleanup recovery', () => {
        test('a failed configure permits a new recovery but keeps old prompts stale', async () => {
            await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, remove }) => {
                const previousSource = path.join(path.dirname(source), 'previous');
                fs.writeFileSync(path.join(build, 'CMakeCache.txt'), `CMAKE_HOME_DIRECTORY:INTERNAL=${previousSource}\n`);
                const project = createRecoveryProject(folder, source, previousSource, build);
                const prompt = openRecoveryPrompt(sandbox, 3);
                const failure = new Error('configure failed');
                const configure = sandbox.stub(project, 'configureInternal').resolves({ exitCode: 0, resultType: ConfigureResultType.NormalOperation });
                configure.onFirstCall().rejects(failure);
                expect(await project.getCMakeDriverInstance()).to.equal(null);
                expect(await project.getCMakeDriverInstance()).to.equal(null);
                expect(prompt.messages.callCount).to.equal(2);

                expect(await prompt.accept().then(() => undefined, error => error)).to.equal(failure);
                await prompt.accept(1);
                expect(remove.calledOnce).to.equal(true);
                expect(configure.calledOnce).to.equal(true);
                expect(await project.getCMakeDriverInstance()).to.equal(null);
                expect(prompt.messages.callCount, 'recovery must be available after configure rejects').to.equal(3);
                await prompt.accept(2);
                expect(remove.calledTwice).to.equal(true);
                expect(configure.calledTwice).to.equal(true);
            });
        });

        test('a driver request during cleanup validation cannot queue another recovery', async () => {
            await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, remove }) => {
                const previousSource = path.join(path.dirname(source), 'previous');
                fs.mkdirSync(previousSource);
                const cache = `CMAKE_HOME_DIRECTORY:INTERNAL=${previousSource}\n`;
                const cachePath = path.join(build, 'CMakeCache.txt');
                fs.writeFileSync(cachePath, cache);
                const project = createRecoveryProject(folder, source, previousSource, build);
                const prompt = openRecoveryPrompt(sandbox, 2);
                let startValidation!: () => void;
                let finishValidation!: () => void;
                const validationStarted = new Promise<void>(resolve => startValidation = resolve);
                const validationCanFinish = new Promise<void>(resolve => finishValidation = resolve);
                const readCache = sandbox.stub(cmakeFs, 'readFile').withArgs(cachePath).callsFake(() => fs.promises.readFile(cachePath, 'utf8'));
                readCache.onFirstCall().callsFake(async () => {
                    startValidation();
                    await validationCanFinish;
                    return cache;
                });
                let startConfigure!: () => void;
                let finishConfigure!: () => void;
                const configureStarted = new Promise<void>(resolve => startConfigure = resolve);
                const configureCanFinish = new Promise<void>(resolve => finishConfigure = resolve);
                const configure = sandbox.stub(project, 'configureInternal').resolves();
                configure.onFirstCall().callsFake(async () => {
                    fs.writeFileSync(cachePath, `CMAKE_HOME_DIRECTORY:INTERNAL=${source}\n`);
                    startConfigure();
                    await configureCanFinish;
                    return { exitCode: 0, resultType: ConfigureResultType.NormalOperation };
                });
                expect(await project.getCMakeDriverInstance()).to.equal(null);

                const first = prompt.accept();
                try {
                    await validationStarted;
                    expect(await project.getCMakeDriverInstance()).to.equal(null);
                    finishValidation();
                    await configureStarted;
                    if (prompt.messages.callCount === 2) {
                        await prompt.accept(1);
                    }
                    expect(remove.callCount, 'a prompt requested during validation must not remove the live build').to.equal(1);
                    expect(configure.calledOnce).to.equal(true);
                    expect(prompt.messages.calledOnce).to.equal(true);
                } finally {
                    finishValidation();
                    finishConfigure();
                    await first;
                }
                expect(await project.getCMakeDriverInstance()).to.equal(null);
                expect(prompt.messages.callCount, 'recovery is available again once the first configure settles').to.equal(2);
            });
        });

        test('a second cache recovery prompt cannot clean while the first is configuring', async () => {
            await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, remove }) => {
                const previousSource = path.join(path.dirname(source), 'previous');
                const cmakeFiles = path.join(build, 'CMakeFiles');
                const cache = path.join(build, 'CMakeCache.txt');
                fs.mkdirSync(previousSource);
                fs.mkdirSync(cmakeFiles);
                fs.writeFileSync(cache, `CMAKE_HOME_DIRECTORY:INTERNAL=${previousSource}\n`);
                expect(fs.realpathSync.native(cmakeFiles)).to.equal(cmakeFiles);
                expect(fs.realpathSync.native(cache)).to.equal(cache);
                process.stdout.write(`Checked disposable recovery artifacts ${cmakeFiles} and ${cache}\n`);
                remove.callsFake(async directory => {
                    expect([build, cmakeFiles]).to.include(fs.realpathSync.native(directory));
                });
                sandbox.stub(cmakeFs, 'unlink').callsFake(async file => {
                    expect(fs.realpathSync.native(file)).to.equal(cache);
                });
                const project = createRecoveryProject(folder, source, previousSource, build);
                const prompt = openRecoveryPrompt(sandbox, 2);
                let started!: () => void;
                let finish!: () => void;
                const configureStarted = new Promise<void>(resolve => started = resolve);
                const configureFinished = new Promise<void>(resolve => finish = resolve);
                const configure = sandbox.stub(project, 'configureInternal').resolves();
                configure.onFirstCall().callsFake(async () => {
                    started();
                    await configureFinished;
                    return { exitCode: 0, resultType: ConfigureResultType.NormalOperation };
                });
                expect(await project.getCMakeDriverInstance()).to.equal(null);
                expect(await project.getCMakeDriverInstance()).to.equal(null);
                expect(prompt.messages.callCount).to.equal(2);

                const first = prompt.accept();
                try {
                    await configureStarted;
                    await prompt.accept(1);
                    expect(remove.callCount, 'only the first prompt may clean the build directory').to.equal(1);
                    expect(configure.calledOnce).to.equal(true);
                } finally {
                    finish();
                    await first;
                }
            });
        });

        test('a build reconfigures the server after protected cleanup is refused', async () => {
            await withProjectCleanupFixture(false, async ({ sandbox, folder, build, remove }) => {
                const cache = path.join(build, 'CMakeCache.txt');
                expect(fs.realpathSync.native(cache)).to.equal(cache);
                process.stdout.write(`Checked disposable cleanup cache ${cache}\n`);
                sandbox.stub(cmakeFs, 'unlink').callsFake(async file => {
                    expect(fs.realpathSync.native(file)).to.equal(cache);
                });
                const inputs = {
                    buildFiles: [{ isCMake: true, isTemporary: false, sources: [path.join(build, 'CMakeLists.txt')] }],
                    cmakeRootDirectory: build,
                    sourceDirectory: build
                };
                const shutdown = sandbox.stub().resolves();
                const compute = sandbox.stub().resolves();
                const freshClient = {
                    ended: false,
                    configure: sandbox.stub().resolves(),
                    compute,
                    cmakeInputs: async () => {
                        expect(compute.called, 'cmakeInputs requires a configured server').to.equal(true);
                        return inputs;
                    },
                    getCMakeCacheContent: async () => ({ cache: [] }),
                    codemodel: async () => null
                };
                const driver: CMakeServerDriver = Object.create(CMakeServerDriver.prototype, {
                    binaryDir: { value: build },
                    sourceDir: { value: build },
                    workspaceFolder: { value: folder.uri.fsPath },
                    config: { value: { deleteBuildDirOnCleanConfigure: true } },
                    cmakeBuildRunner: { value: { isBuildInProgress: () => false } },
                    _cmsClient: { value: Promise.resolve({ ended: false, shutdownAsync: shutdown }), writable: true },
                    _clientChangeInProgress: { value: Promise.resolve() },
                    _hadConfigurationChanged: { value: false, writable: true },
                    _cmakeInputFileSet: { value: await InputFileSet.create(inputs), writable: true },
                    _codeModelChanged: { value: { fire() {} } },
                    _startNewClient: { value: async () => freshClient },
                    onMessage: { value: () => ({ dispose() {} }) }
                });
                const server = driver as unknown as {
                    doConfigure(flags: string[], trigger: ConfigureTrigger): Promise<number>;
                    doPostBuild(): Promise<boolean>;
                };
                sandbox.stub(driver, 'configure').callsFake(async trigger => ({
                    exitCode: await server.doConfigure([], trigger),
                    resultType: ConfigureResultType.NormalOperation
                }));
                const project: CMakeProject = Object.create(CMakeProject.prototype, {
                    workspaceContext: { value: { config: { skipConfigureIfCachePresent: false } } },
                    getCMakeDriverInstance: { value: async () => driver },
                    maybeAutoSaveAll: { value: async () => true },
                    configureInternal: { value: (trigger: ConfigureTrigger, args: string[], type: ConfigureType) => {
                        expect(type).to.equal(ConfigureType.Normal);
                        return driver.configure(trigger, args);
                    } }
                });
                sandbox.stub(vscode.window, 'showErrorMessage').resolves();
                expect(await driver.checkNeedsReconfigure(), 'the original server is configured').to.equal(false);

                const cleanResult = await driver.cleanConfigure(ConfigureTrigger.runTests, []);
                const configuredDuringClean = freshClient.configure.called;
                expect((await project.ensureConfigured())?.exitCode).to.equal(0);
                expect(await server.doPostBuild()).to.equal(true);
                expect(freshClient.configure.calledOnce).to.equal(true);
                expect(cleanResult.exitCode, 'clean must refuse to delete its source directory').not.to.equal(0);
                expect(configuredDuringClean).to.equal(false);
                expect(shutdown.calledOnce).to.equal(true);
                expect(remove.called).to.equal(false);
            });
        });
    });

    test('full clean protects a former in-source build recorded in the cache', async () => {
        await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, remove }) => {
            const cachePath = path.join(build, 'CMakeCache.txt');
            const cache = fs.readFileSync(cachePath, 'utf8');
            const driver = createFileApiCleanupDriver(source, build, folder);
            const configure = sandbox.stub(driver, 'configure').resolves({ exitCode: 0, resultType: ConfigureResultType.NormalOperation });
            const messages = sandbox.stub(vscode.window, 'showErrorMessage').resolves();

            const result = await driver.fullCleanConfigure(ConfigureTrigger.runTests, []);
            expect(result.exitCode, 'the cached source must block full clean').not.to.equal(0);
            expect(remove.called).to.equal(false);
            expect(configure.called).to.equal(false);
            expect(messages.firstCall?.args[0]).to.contain(build).and.contain(remedy);
            expect(fs.readFileSync(cachePath, 'utf8')).to.equal(cache);
            expect(fs.existsSync(path.join(build, 'CMakeLists.txt'))).to.equal(true);
        });
    });

    const lanAddress = Object.values(os.networkInterfaces()).flat().find(address => address?.family === 'IPv4' && !address.internal)?.address ?? '192.0.2.153';
    const networkPaths = [
        ['an unrelated network project', '\\\\remote.example\\share', false],
        ['an alternate IPv6 share spelling', '\\\\0--1.ipv6-literal.net', true],
        ['a LAN IP share', `\\\\${lanAddress}`, true],
        ['an mDNS share', `\\\\${os.hostname()}.local`, true],
        ['a WSL view of the Windows drive', '\\\\wsl.localhost\\Ubuntu', true],
        ['a localhost administrative share', '\\\\localhost', true]
    ] as const;
    for (const [label, root, alias] of networkPaths) {
        test(`full clean refuses an unverifiable path from ${label} without removing anything`, async function () {
            if (process.platform !== 'win32') {
                this.skip();
            }
            await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, remove }) => {
                if (!/^[a-z]:\\/i.test(build)) {
                    this.skip();
                }
                const [volume] = path.win32.parse(build).root;
                const share = root === '\\\\wsl.localhost\\Ubuntu'
                    ? path.win32.join(root, 'mnt', volume.toLowerCase(), build.slice(3))
                    : alias ? path.win32.join(root, `${volume}$`, build.slice(3)) : path.win32.join(root, 'project');
                const networkPath = lightNormalizePath(share);
                const check = buildDirectoryGuard.checkBuildDirectoryDeletion;
                // Model providers that preserve the spelling returned by realpath; never access these share names.
                sandbox.stub(buildDirectoryGuard, 'checkBuildDirectoryDeletion').callsFake((directory, protectedPaths) =>
                    check(directory, protectedPaths, { realpath: value => path.win32.normalize(value) }, path.win32)
                );
                const cachePath = path.join(build, 'CMakeCache.txt');
                const cache = `CMAKE_HOME_DIRECTORY:INTERNAL=${alias ? networkPath : source}\n`;
                fs.writeFileSync(cachePath, cache);
                process.stdout.write(`Checked disposable network cleanup target ${build}; network resolution and removal are stubbed\n`);
                remove.resolves();
                const errors = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
                const operands = alias ? [[networkPath, build], [build, networkPath]] : [[source, build]];
                for (const [currentSource, operand] of operands) {
                    const driver = createFileApiCleanupDriver(currentSource, operand, folder);
                    if (!alias) {
                        driver.getProjectSourceDirectories = () => [networkPath];
                    }
                    const configure = sandbox.stub(driver, 'configure').resolves({ exitCode: 0, resultType: ConfigureResultType.NormalOperation });
                    const result = await driver.fullCleanConfigure(ConfigureTrigger.runTests, []);
                    expect(remove.called, 'cleanup must not remove through an unverifiable path').to.equal(false);
                    expect(result.resultType).to.equal(ConfigureResultType.BuildDirectoryDeletionRefused);
                    expect(result.stderr).to.contain('could not verify its relationship').and.contain(networkPath);
                    expect(errors.lastCall?.args[0]).to.contain('close the network folder or use a local path').and.contain(remedy);
                    expect(configure.called).to.equal(false);
                }
                expect(fs.readFileSync(cachePath, 'utf8')).to.equal(cache);
            });
        });
    }

    for (const fromCache of [false, true]) {
        test(`full clean refuses raw UNC from ${fromCache ? 'the cached source' : 'a workspace folder'}`, async function () {
            if (process.platform !== 'win32') {
                this.skip();
            }
            await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, remove }) => {
                if (!/^[a-z]:\\/i.test(build)) {
                    this.skip();
                }
                const unc = path.win32.join('\\\\localhost', `${build[0]}$`, build.slice(3));
                const cachePath = path.join(build, 'CMakeCache.txt');
                const cache = `CMAKE_HOME_DIRECTORY:INTERNAL=${fromCache ? unc : source}\n`;
                fs.writeFileSync(cachePath, cache);
                if (!fromCache) {
                    const networkFolder = { uri: vscode.Uri.file(unc), name: 'network workspace', index: 1 };
                    sandbox.stub(vscode.workspace, 'workspaceFolders').get(() => [folder, networkFolder]);
                }

                const check = buildDirectoryGuard.checkBuildDirectoryDeletion;
                // Preserve both provider spellings without performing network I/O; the cache reader still reads the local fixture.
                sandbox.stub(buildDirectoryGuard, 'checkBuildDirectoryDeletion').callsFake((directory, protectedPaths, _fs, _path, readSource) =>
                    check(directory, protectedPaths, { realpath: value => value }, path.win32, readSource)
                );
                const driver = createFileApiCleanupDriver(source, build, folder);
                const configure = sandbox.stub(driver, 'configure').resolves({ exitCode: 0, resultType: ConfigureResultType.NormalOperation });
                sandbox.stub(vscode.window, 'showErrorMessage').resolves();

                const result = await driver.fullCleanConfigure(ConfigureTrigger.runTests, []);
                expect(remove.called, 'cleanup must not remove the unverified workspace or cached source').to.equal(false);
                expect(result.resultType).to.equal(ConfigureResultType.BuildDirectoryDeletionRefused);
                expect(result.stderr).to.contain('could not verify its relationship').and.contain(unc).and.contain(remedy);
                expect(configure.called).to.equal(false);
                expect(fs.readFileSync(cachePath, 'utf8')).to.equal(cache);
            });
        });
    }

    test('full clean refuses an unreadable cache in an otherwise separate build directory', async () => {
        await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, remove }) => {
            const cachePath = path.join(build, 'CMakeCache.txt');
            sandbox.stub(cmakeFs, 'readFile').withArgs(cachePath).rejects(Object.assign(new Error('Permission denied'), { code: 'EACCES' }));
            const driver = createFileApiCleanupDriver(source, build, folder);
            const configure = sandbox.stub(driver, 'configure').resolves({ exitCode: 0, resultType: ConfigureResultType.NormalOperation });
            const messages = sandbox.stub(vscode.window, 'showErrorMessage').resolves();

            const result = await driver.fullCleanConfigure(ConfigureTrigger.runTests, []);
            expect(result.exitCode, 'cleanup must stop if the cache cannot be read').not.to.equal(0);
            expect(remove.called).to.equal(false);
            expect(configure.called).to.equal(false);
            expect(messages.firstCall?.args[0]).to.contain(cachePath).and.contain(remedy);
        });
    });

    test('preserves the guard refusal in the configure result when CMake did not start', async () => {
        await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, remove }) => {
            const driver = createFileApiCleanupDriver(source, build, folder);
            const project: CMakeProject = Object.create(CMakeProject.prototype, {
                sourceDir: { value: source },
                useCMakePresets: { value: true },
                configurePreset: { value: { name: 'cleanup-test' } },
                maybeAutoSaveAll: { value: async () => true }
            });
            sandbox.stub(vscode.window, 'showErrorMessage').resolves();
            const configure = sandbox.stub(driver, 'configure');
            const result = await configureThroughProject(project, driver);

            expect(result.exitCode).not.to.equal(0);
            expect(result.stderr).to.contain('Cannot delete build directory');
            expect(result.stderr).to.contain(build);
            expect(remove.called).to.equal(false);
            expect(configure.called).to.equal(false);
        });
    });

    test('a refused generator cleanup stops ordinary configure and clears its busy flag', async () => {
        await withProjectCleanupFixture(false, async ({ sandbox, folder, build, remove }) => {
            const cachePath = path.join(build, 'CMakeCache.txt');
            fs.writeFileSync(cachePath, 'CMAKE_GENERATOR:INTERNAL=Previous Generator\n');
            const driver: CMakeFileApiDriver = Object.create(CMakeFileApiDriver.prototype, {
                binaryDir: { value: build },
                sourceDir: { value: build },
                workspaceFolder: { value: folder.uri.fsPath },
                config: { value: { deleteBuildDirOnCleanConfigure: true } },
                cmakeBuildRunner: { value: { isBuildInProgress: () => false } },
                _generator: { value: { name: 'Ninja' } },
                shouldUseCachedConfiguration: { value: () => false },
                _refreshExpansions: { value: async () => {} },
                _beforeConfigureOrBuild: { value: async () => true }
            });
            const configure = sandbox.stub(driver, 'doConfigure').resolves(0);
            const messages = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
            const result = await driver.configure(ConfigureTrigger.api, []);

            expect(result.exitCode).not.to.equal(0);
            expect(result.stderr).to.contain(build);
            expect(result.resultType).to.equal(ConfigureResultType.BuildDirectoryDeletionRefused);
            expect(messages.calledOnce).to.equal(true);
            expect(remove.called).to.equal(false);
            expect(configure.called).to.equal(false);
            expect(driver.configInProgress()).to.equal(false);
            expect(fs.readFileSync(cachePath, 'utf8')).to.equal('CMAKE_GENERATOR:INTERNAL=Previous Generator\n');
        });
    });

    test('keeps a cache regenerated by external CMake between driver startup and configure', async function () {
        const cmake = await getCMakeExecutableInformation(process.env.CMAKE_EXECUTABLE || 'cmake');
        if (!cmake.isFileApiModeSupported) {
            this.skip();
        }
        await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, remove }) => {
            const config = ConfigurationReader.create();
            let driver: CMakeFileApiDriver | undefined;
            try {
                fs.writeFileSync(path.join(source, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.14)\nproject(ReplacedCache NONE)\n');
                fs.writeFileSync(path.join(build, 'CMakeCache.txt'), 'CMAKE_GENERATOR:INTERNAL=Previous Generator\n');
                sandbox.stub(config, 'buildDirectory').returns(build);
                sandbox.stub(config, 'configureOnOpen').get(() => true);
                driver = await CMakeFileApiDriver.create(cmake, config, source, false, false,
                    { name: 'External cache test', isTrusted: true }, null, null, null, null, null, folder.uri.fsPath,
                    async () => false, [{ name: 'Ninja' }]);

                fs.renameSync(build, path.join(path.dirname(build), 'stale-build'));
                execFileSync(cmake.path, ['-S', source, '-B', build, '-G', 'Ninja', '-DEXTERNAL_CACHE_VALUE:STRING=keep']);
                const unlink = sandbox.spy(cmakeFs, 'unlink');
                const result = await driver.configure(ConfigureTrigger.api, []);
                expect(unlink.withArgs(driver.cachePath).called, 'the replacement cache must not be unlinked').to.equal(false);
                expect(result.exitCode).to.equal(0);
                expect(fs.readFileSync(driver.cachePath, 'utf8')).to.contain('EXTERNAL_CACHE_VALUE:STRING=keep');
                expect(remove.called).to.equal(false);
            } finally {
                await driver?.asyncDispose();
                config.dispose();
            }
        });
    });

    for (const failure of ['ordinary configure', 'ordinary build', 'configure cleanup', 'preset switch cleanup']) {
        const refused = failure.endsWith('cleanup');
        const switchRefused = failure === 'preset switch cleanup';
        test(refused ? `stops a workflow and restores its preset after refused ${failure}`
            : `stops a workflow and restores its preset after an ${failure} failure`, async () => {
            await withProjectCleanupFixture(false, async ({ sandbox, folder, build, remove }) => {
                const original = { name: 'original' };
                const workflowConfig = { name: 'workflow-config' };
                const workflowPreset: preset.WorkflowPreset = {
                    name: 'workflow',
                    steps: [{ type: 'configure', name: workflowConfig.name }, { type: 'build', name: 'build' },
                        { type: 'test', name: 'test' }, { type: 'package', name: 'package' }]
                };
                const driver = createFileApiCleanupDriver(build, build, folder);
                Object.assign(driver, { config: { deleteBuildDirOnCleanConfigure: true } });
                sandbox.stub(driver, 'useCMakePresets').get(() => true);
                sandbox.stub(driver, 'workflowPreset').get(() => workflowPreset);
                const configure = sandbox.stub(driver, 'configure').resolves({ exitCode: 0, resultType: ConfigureResultType.NormalOperation });
                const runBuild = sandbox.stub().resolves({ exitCode: failure === 'ordinary build' ? 17 : 0 });
                const runTest = sandbox.stub().resolves({ exitCode: 0 });
                const runPackage = sandbox.stub().resolves(0);
                const setBuild = sandbox.stub().resolves();
                const setTest = sandbox.stub().resolves();
                const setPackage = sandbox.stub().resolves();
                const configureInternal = refused
                    ? sandbox.stub().callsFake(() => driver.cleanConfigure(ConfigureTrigger.workflow, []))
                    : sandbox.stub().resolves({ exitCode: failure === 'ordinary configure' ? 1 : 0, resultType: ConfigureResultType.NormalOperation });
                let selectedPreset = original;
                const select = sandbox.stub().callsFake(async (name: string) => {
                    if (switchRefused && name === workflowConfig.name) {
                        return { exitCode: -1, resultType: ConfigureResultType.BuildDirectoryDeletionRefused };
                    }
                    selectedPreset = name === original.name ? original : workflowConfig;
                    return undefined;
                });
                const project: CMakeProject = Object.create(CMakeProject.prototype, {
                    getCMakeDriverInstance: { value: async () => driver },
                    workflowController: { value: new WorkflowDriver({} as DirectoryContext, {
                        getProjectForFolder: async () => project
                    } as unknown as ProjectController) },
                    configurePreset: { get: () => selectedPreset },
                    workflowPreset: { value: workflowPreset },
                    buildPreset: { value: null },
                    testPreset: { value: null },
                    packagePreset: { value: null },
                    setConfigurePreset: { value: select },
                    setBuildPreset: { value: setBuild },
                    setTestPreset: { value: setTest },
                    setPackagePreset: { value: setPackage },
                    configureInternal: { value: configureInternal },
                    runBuild: { value: runBuild },
                    ctest: { value: runTest },
                    cpack: { value: runPackage }
                });
                preset.setExpandedPresets(folder.uri.fsPath, {
                    version: 6,
                    configurePresets: [original, workflowConfig],
                    buildPresets: [{ name: 'build', configurePreset: workflowConfig.name }],
                    testPresets: [{ name: 'test', configurePreset: workflowConfig.name }],
                    packagePresets: [{ name: 'package', configurePreset: workflowConfig.name }]
                });
                try {
                    const error = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
                    const exitCode = await project.workflow();
                    const buildCalls = failure === 'ordinary build' ? 1 : 0;
                    expect(setBuild.callCount).to.equal(buildCalls);
                    expect(runBuild.callCount).to.equal(buildCalls);
                    for (const step of [setTest, runTest, setPackage, runPackage]) {
                        expect(step.called).to.equal(false);
                    }
                    expect(configureInternal.callCount).to.equal(switchRefused ? 0 : refused ? 1 : 2);
                    if (!switchRefused) {
                        expect(configureInternal.firstCall.args).to.deep.equal([ConfigureTrigger.workflow, [], ConfigureType.Clean]);
                    }
                    expect(select.args).to.deep.equal([[workflowConfig.name], [original.name]]);
                    expect(project.configurePreset).to.equal(original);
                    expect(exitCode).to.equal(refused ? WorkflowDriver.cleanupRefused : buildCalls ? 17 : 1);
                    if (refused && !switchRefused) {
                        expect(error.firstCall?.args[0]).to.contain(build);
                    } else {
                        expect(error.called).to.equal(false);
                    }
                    expect(remove.called).to.equal(false);
                    expect(configure.called).to.equal(false);
                } finally {
                    preset.setExpandedPresets(folder.uri.fsPath, undefined);
                }
            });
        });
    }

    for (const server of [true, false]) {
        test(`a ${server ? 'CMake Server' : 'File API'} workflow restores its preset after a refused switch`, async () => {
            await withProjectCleanupFixture(false, async ({ sandbox, folder, build, remove }) => {
                const original = { name: 'original', generator: 'Ninja', binaryDir: build };
                const next = { ...original, name: 'workflow-config', generator: 'Ninja Multi-Config' };
                const workflow: preset.WorkflowPreset = {
                    name: 'workflow', steps: [{ type: 'configure', name: next.name }, { type: 'build', name: 'build' }]
                };
                const property = <T>(value: T) => ({
                    value,
                    set(nextValue: T) {
                        this.value = nextValue;
                    }
                });
                const disposable = { dispose() {} };
                const restart = sandbox.stub().rejects(new Error('A refused switch must not restart the server'));
                const driver: CMakeDriver = Object.create(server ? CMakeServerDriver.prototype : CMakeFileApiDriver.prototype, {
                    sourceDir: { value: build },
                    binaryDir: { value: build },
                    workspaceFolder: { value: folder.uri.fsPath },
                    config: { value: { deleteBuildDirOnCleanConfigure: true } },
                    useCMakePresets: { value: true },
                    _configurePreset: { value: original, writable: true },
                    _workflowPreset: { value: workflow, writable: true },
                    _generator: { value: { name: original.generator }, writable: true },
                    _cmsClient: { value: Promise.resolve({ ended: false, shutdownAsync: sandbox.stub().resolves() }) },
                    _codeModelChanged: { value: disposable },
                    _progressEmitter: { value: disposable },
                    _cacheWatcher: { value: disposable },
                    _startNewClient: { value: restart }
                });
                const switchPreset = sandbox.spy(driver, 'setConfigurePreset');
                const rememberPreset = sandbox.stub().resolves();
                const configure = sandbox.stub().resolves({ exitCode: 0, resultType: ConfigureResultType.NormalOperation });
                const runBuild = sandbox.stub().resolves({ exitCode: 0 });
                const project: CMakeProject = Object.create(CMakeProject.prototype, {
                    cmakeDriver: { value: Promise.resolve(driver), writable: true },
                    workspaceContext: { value: { folder, state: { setConfigurePresetName: rememberPreset } } },
                    _configurePreset: { value: property<preset.ConfigurePreset | null>(original) },
                    _buildPreset: { value: property(null) },
                    _testPreset: { value: property(null) },
                    _packagePreset: { value: property(null) },
                    _workflowPreset: { value: property(workflow) },
                    statusMessage: { value: property('') },
                    expandConfigPresetbyName: { value: async (name: string) => name === original.name ? original : next },
                    getCMakePathofProject: { value: async () => '' },
                    getCMakeDriverInstance: { value: async () => driver },
                    workflowController: { value: new WorkflowDriver({} as DirectoryContext, {
                        getProjectForFolder: async () => project
                    } as unknown as ProjectController) },
                    configureInternal: { value: configure },
                    runBuild: { value: runBuild }
                });
                preset.setExpandedPresets(folder.uri.fsPath, { version: 6, configurePresets: [original, next] });
                try {
                    const messages = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
                    expect(await project.workflow()).to.equal(WorkflowDriver.cleanupRefused);
                    expect(project.configurePreset).to.equal(original);
                    expect(rememberPreset.args.map(args => args[1])).to.deep.equal([null, original.name]);
                    expect(messages.calledOnce).to.equal(true);
                    expect(messages.firstCall?.args[0]).to.contain(build).and.contain(remedy);
                    expect(restart.called).to.equal(false);
                    expect(configure.called).to.equal(false);
                    expect(runBuild.called).to.equal(false);
                    expect(remove.called).to.equal(false);
                    if (server) {
                        expect(switchPreset.calledOnceWithExactly(next)).to.equal(true);
                    }
                } finally {
                    preset.setExpandedPresets(folder.uri.fsPath, undefined);
                }
            });
        });
    }

    for (const saveDuring of ['configure', 'ordinary configure', 'overlapping watcher reload', 'build', 'test', 'package'] as const) {
        const overlap = saveDuring === 'overlapping watcher reload';
        const beforeConfigure = overlap || saveDuring === 'configure' || saveDuring === 'ordinary configure';
        const generatorChanged = saveDuring !== 'ordinary configure';
        const title = overlap ? 'workflow stops when autosave overlaps a watcher reload that refuses cleanup'
            : generatorChanged ? `workflow stops after refused autosave cleanup during ${saveDuring}`
                : 'workflow configures with an ordinary preset edit saved before configure';
        test(title, async () => {
            await withProjectCleanupFixture(false, async ({ sandbox, folder, build, remove }) => {
                const original = { name: 'original', generator: 'Ninja', binaryDir: lightNormalizePath(build) };
                const edited = { ...original, generator: generatorChanged ? 'Ninja Multi-Config' : original.generator, description: 'Saved edit' };
                const workflow: preset.WorkflowPreset = {
                    name: 'workflow',
                    steps: beforeConfigure ? [{ type: 'configure', name: original.name }, { type: 'build', name: 'build' }] : [
                        { type: 'configure', name: original.name }, { type: saveDuring, name: 'step' }, { type: 'build', name: 'later' }
                    ]
                };
                const presetsFile = path.join(build, 'CMakePresets.json');
                const writePresets = (configurePreset: preset.ConfigurePreset) => fs.writeFileSync(presetsFile, JSON.stringify({
                    version: 6,
                    configurePresets: [configurePreset],
                    buildPresets: ['build', 'step', 'later'].map(name => ({ name, configurePreset: original.name })),
                    testPresets: [{ name: 'step', configurePreset: original.name }],
                    packagePresets: [{ name: 'step', configurePreset: original.name }],
                    workflowPresets: [workflow]
                }));
                writePresets(original);
                const cachePath = path.join(build, 'CMakeCache.txt');
                const cache = fs.readFileSync(cachePath, 'utf8');
                const unlink = sandbox.stub(cmakeFs, 'unlink').withArgs(cachePath).resolves();

                const driver = createFileApiCleanupDriver(build, original.binaryDir, folder);
                const config = { deleteBuildDirOnCleanConfigure: true, saveBeforeBuild: true, configureOnEdit: !beforeConfigure, onChange: () => ({ dispose() {} }) };
                Object.assign(driver, { config, _workflowPreset: workflow });
                sandbox.stub(driver, 'useCMakePresets').get(() => true);
                sandbox.stub(driver, 'shouldUseCachedConfiguration').returns(false);
                sandbox.stub(driver, 'asyncDispose').resolves();
                const document = { uri: vscode.Uri.file(presetsFile), isDirty: beforeConfigure };
                const configure = sandbox.stub(driver, 'configure').callsFake(async () => {
                    if (!beforeConfigure) {
                        document.isDirty = true;
                    }
                    return { exitCode: 0, resultType: ConfigureResultType.NormalOperation };
                });
                const buildProcess = sandbox.stub(driver, 'build').resolves(0);
                const testProcess = sandbox.stub().resolves({ exitCode: 0 });
                const packageProcess = sandbox.stub().resolves(0);
                const resultEvent = sandbox.stub();
                const rememberPreset = sandbox.stub().resolves();
                const activeBuildPreset = new Property<preset.BuildPreset | null>(null);
                const selectBuild = sandbox.stub().callsFake(async (name: string | null) => {
                    activeBuildPreset.set(name === null ? null : { name, configurePreset: original.name });
                });
                const busy = new Property(false);
                const dispose = () => {};
                const project: CMakeProject = Object.create(CMakeProject.prototype, {
                    cmakeDriver: { value: Promise.resolve(null), writable: true },
                    workspaceContext: { value: { folder, config, state: { setConfigurePresetName: rememberPreset,
                        getBuildPresetName: () => undefined, getTestPresetName: () => undefined, getPackagePresetName: () => undefined, getWorkflowPresetName: () => undefined } } },
                    _sourceDir: { value: build },
                    sourceDir: { value: build },
                    useCMakePresets: { value: true },
                    _configurePreset: { value: new Property<preset.ConfigurePreset | null>(null) },
                    _buildPreset: { value: activeBuildPreset },
                    _testPreset: { value: new Property(null) },
                    _packagePreset: { value: new Property(null) },
                    _workflowPreset: { value: new Property(workflow) },
                    statusMessage: { value: new Property('') },
                    isBusy: { value: busy },
                    getCMakePathofProject: { value: async () => '' },
                    getCMakeDriverInstance: { value: async () => driver },
                    binaryDir: { value: Promise.resolve(build) },
                    needsReconfigure: { value: async () => false },
                    getDefaultBuildTargets: { value: async () => [] },
                    workflowController: { value: new WorkflowDriver({} as DirectoryContext, {
                        getProjectForFolder: async () => project
                    } as unknown as ProjectController) },
                    executePreConfigureTask: { value: async () => ({ exitCode: 0, resultType: ConfigureResultType.NormalOperation }) },
                    executePostConfigureTask: { value: async () => {} },
                    startDriverOperation: { value: () => ({ dispose }) },
                    refreshCompileDatabase: { value: async () => {} },
                    refreshTestsAfterConfigure: { value: async () => {} },
                    onReconfiguredEmitter: { value: { fire() {} } },
                    _onConfigureResultEmitter: { value: { fire: resultEvent } },
                    setBuildPreset: { value: selectBuild },
                    setTestPreset: { value: async () => {} },
                    setPackagePreset: { value: async () => {} },
                    setWorkflowPreset: { value: async () => {} },
                    cTestController: { value: { runCTest: testProcess } },
                    cPackageController: { value: { runCPack: packageProcess } }
                });
                const runBuild = sandbox.spy(project, 'runBuild');
                Object.defineProperty(driver, 'onProgress', { value: () => ({ dispose }) });
                Object.defineProperty(driver, 'expansionOptions', { value: {} });
                const token = new vscode.CancellationTokenSource();
                sandbox.stub(vscode.window, 'withProgress').callsFake((_options, task) => task({ report() {} }, token.token));
                let onPresetFileChange: ((uri: vscode.Uri) => unknown) | undefined;
                sandbox.stub(vscode.workspace, 'createFileSystemWatcher').returns({
                    onDidChange: (listener: (uri: vscode.Uri) => unknown) => {
                        onPresetFileChange = listener;
                        return { dispose() {} };
                    },
                    onDidCreate: () => ({ dispose() {} }),
                    onDidDelete: () => ({ dispose() {} }),
                    dispose() {}
                } as unknown as vscode.FileSystemWatcher);
                const messages = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
                const getConfiguration = vscode.workspace.getConfiguration;
                sandbox.stub(vscode.workspace, 'getConfiguration').callsFake((section, scope) => {
                    const settings = getConfiguration(section, scope);
                    return section === 'cmake' ? {
                        ...settings,
                        get: (key: string) => key === 'useVsDeveloperEnvironment' ? 'never' : settings.get(key)
                    } : settings;
                });
                sandbox.stub(vscode.workspace, 'textDocuments').get(() => [document as vscode.TextDocument]);
                const saveEdit = sandbox.spy(writePresets);
                sandbox.stub(vscode.workspace, 'saveAll').callsFake(async () => {
                    if (document.isDirty) {
                        saveEdit(edited);
                        document.isDirty = false;
                    }
                    return true;
                });
                let controller: PresetsController | undefined;
                try {
                    const presetsController = controller = await PresetsController.init(project, {} as KitsController, false);
                    await project.setConfigurePreset(original.name);
                    await driver.setConfigurePreset(project.configurePreset);
                    Object.assign(project, { presetsController: controller, cmakeDriver: Promise.resolve(driver) });
                    rememberPreset.resetHistory();

                    let exitCode: number;
                    let watcherRefusal: ConfigureResult | undefined;
                    if (overlap) {
                        let enteredWatcher!: () => void;
                        let resumeWatcher!: () => void;
                        let queuedAutosave!: () => void;
                        const watcherEntered = new Promise<void>(resolve => enteredWatcher = resolve);
                        const watcherCanResume = new Promise<void>(resolve => resumeWatcher = resolve);
                        const autosaveQueued = new Promise<void>(resolve => queuedAutosave = resolve);
                        const setConfigurePreset = presetsController.setConfigurePreset.bind(presetsController);
                        sandbox.stub(presetsController, 'setConfigurePreset').callThrough().onFirstCall().callsFake(async name => {
                            enteredWatcher();
                            await watcherCanResume;
                            return setConfigurePreset(name);
                        });
                        const reapplyPresets = presetsController.reapplyPresets.bind(presetsController);
                        const reapplies = sandbox.stub(presetsController, 'reapplyPresets').callsFake(() => {
                            const reload = reapplyPresets();
                            if (reapplies.calledTwice) {
                                queuedAutosave();
                            }
                            return reload;
                        });

                        writePresets(edited);
                        onPresetFileChange!(document.uri);
                        await watcherEntered;
                        const workflowRun = project.workflow();
                        try {
                            await Promise.race([autosaveQueued, workflowRun]);
                        } finally {
                            resumeWatcher();
                        }
                        exitCode = await workflowRun;
                        expect(reapplies.calledTwice, 'autosave must queue while the watcher reload is blocked').to.equal(true);
                        watcherRefusal = await reapplies.firstCall.returnValue;
                    } else {
                        exitCode = await project.workflow();
                    }
                    const result: Partial<ConfigureResult> = beforeConfigure ? resultEvent.firstCall.args[0] : await runBuild.firstCall.returnValue;
                    expect({ resultType: result.resultType, builds: buildProcess.callCount, removals: remove.callCount, unlinks: unlink.callCount })
                        .to.deep.equal({ resultType: generatorChanged ? ConfigureResultType.BuildDirectoryDeletionRefused : ConfigureResultType.NormalOperation,
                            builds: generatorChanged ? 0 : 1, removals: 0, unlinks: 0 });
                    expect(resultEvent.calledOnce).to.equal(true);
                    expect(saveEdit.calledOnce).to.equal(true);
                    expect(project.configurePreset?.name, 'restore the original selection after reset').to.equal(original.name);
                    expect(configure.callCount).to.equal(generatorChanged && beforeConfigure ? 0 : 1);
                    expect(selectBuild.calledWith('later')).to.equal(false);
                    expect(testProcess.called || packageProcess.called).to.equal(false);
                    expect(busy.value).to.equal(false);
                    if (generatorChanged) {
                        expect(result.exitCode).not.to.equal(0);
                        expect(result.stderr).to.contain(build).and.contain(remedy);
                        expect(exitCode).to.equal(WorkflowDriver.cleanupRefused);
                        expect(rememberPreset.args.map(args => args[1])).to.deep.equal([null, original.name]);
                        expect(messages.calledOnce).to.equal(true);
                    } else {
                        expect(result.exitCode).to.equal(0);
                        expect(project.configurePreset?.description).to.equal(edited.description);
                        expect(messages.called).to.equal(false);
                    }
                    expect(fs.readFileSync(cachePath, 'utf8')).to.equal(cache);
                    if (overlap) {
                        expect(watcherRefusal?.resultType).to.equal(ConfigureResultType.BuildDirectoryDeletionRefused);
                        expect(result.stderr).to.equal(watcherRefusal?.stderr);
                        await project.setConfigurePreset(null);
                        expect(await presetsController.reapplyPresets(), 'an unrelated reload must not inherit the settled refusal').to.equal(undefined);
                    }
                } finally {
                    controller?.dispose();
                    token.dispose();
                    preset.setExpandedPresets(folder.uri.fsPath, undefined);
                    preset.setOriginalPresetsFile(folder.uri.fsPath, undefined);
                    preset.setPresetsPlusIncluded(folder.uri.fsPath, undefined);
                }
            });
        });
    }

    test('workflow commands preserve exit codes and stop at the first failed project', async () => {
        const runFirst = sinon.stub().resolves(0);
        const runNext = sinon.stub().resolves(0);
        const projects: CMakeProject[] = [runFirst, runNext].map(runWorkflow => Object.create(CMakeProject.prototype, {
            getCMakeDriverInstance: { value: async () => ({}) },
            workflowController: { value: { runWorkflow } },
            workflowPreset: { value: null },
            configurePreset: { value: null },
            buildPreset: { value: null },
            testPreset: { value: null },
            packagePreset: { value: null }
        }));
        const manager: ExtensionManager = Object.create(ExtensionManager.prototype, {
            projectController: { value: { getAllCMakeProjects: () => projects } },
            getProjectFromFolder: { value: () => projects[0] },
            ensureActiveConfigurePresetOrKit: { value: async () => true },
            ensureActiveWorkflowPreset: { value: async () => true }
        });

        const success = {
            single: await manager.workflow(),
            all: await manager.workflowAll(),
            firstCalls: runFirst.callCount,
            nextCalls: runNext.callCount
        };
        expect(success).to.deep.equal({ single: 0, all: 0, firstCalls: 2, nextCalls: 1 });

        runFirst.resolves(-3);
        expect(await manager.workflow()).to.equal(-3);
        expect(await manager.workflowAll()).to.equal(-3);
        expect(runNext.calledOnce).to.equal(true);
    });

    for (const usePresets of [false, true]) {
        test(`a refused ${usePresets ? 'preset' : 'kit'} switch does not start automatic configure`, async () => {
            await withProjectCleanupFixture(false, async ({ sandbox, folder, build, remove }) => {
                const setting = { name: 'selected', isTrusted: true };
                const driver = createFileApiCleanupDriver(build, build, folder);
                sandbox.stub(driver, 'setKit').callsFake(async () => CMakeDriver.deleteBuildDirectory(build, build, folder.uri.fsPath));
                sandbox.stub(driver, 'setConfigurePreset').callsFake(async selected => {
                    if (selected) {
                        await CMakeDriver.deleteBuildDirectory(build, build, folder.uri.fsPath);
                    }
                });
                sandbox.stub(driver, 'setBuildPreset').resolves();
                sandbox.stub(driver, 'setTestPreset').resolves();
                sandbox.stub(driver, 'setPackagePreset').resolves();
                sandbox.stub(driver, 'setWorkflowPreset').resolves();
                const setOrClearPreset = sandbox.stub().resolves();
                const notify = sandbox.stub();
                const configure = sandbox.stub().resolves();
                const prop = () => ({ value: null, set() {} });
                const project: CMakeProject = Object.create(CMakeProject.prototype, {
                    cmakeDriver: { value: Promise.resolve(driver), writable: true },
                    workspaceContext: { value: { folder, config: { automaticReconfigure: true },
                        state: { setConfigurePresetName: setOrClearPreset } } },
                    statusMessage: { value: prop() },
                    _configurePreset: { value: { value: null as preset.ConfigurePreset | null, set(value: preset.ConfigurePreset | null) {
                        this.value = value;
                    } } },
                    _buildPreset: { value: prop() },
                    _testPreset: { value: prop() },
                    _packagePreset: { value: prop() },
                    _workflowPreset: { value: prop() },
                    getPreferredGenerators: { value: () => [] },
                    getCMakePathofProject: { value: async () => '' },
                    expandConfigPresetbyName: { value: async () => ({ name: setting.name }) },
                    notifyOnSelectedConfigurationChanged: { value: notify },
                    configureInternal: { value: configure }
                });
                const token = new vscode.CancellationTokenSource();
                const messages = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
                sandbox.stub(vscode.window, 'withProgress').callsFake((_options, task) => task({ report() {} }, token.token));
                try {
                    if (usePresets) {
                        const controller: PresetsController = Object.create(PresetsController.prototype, {
                            project: { value: project },
                            getAllConfigurePresets: { value: async () => [setting] },
                            folderName: { value: folder.name },
                            selectNonHiddenPreset: { value: async () => setting.name },
                            guessBuildPreset: { value: async () => {} },
                            guessTestPreset: { value: async () => {} },
                            guessPackagePreset: { value: async () => {} },
                            guessWorkflowPreset: { value: async () => {} }
                        });
                        expect(await controller.selectConfigurePreset()).to.equal(false);
                        expect(project.configurePreset).to.equal(null);
                        expect(setOrClearPreset.calledOnceWithExactly(project.folderName, null, project.isMultiProjectFolder)).to.equal(true);
                    } else {
                        const controller: KitsController = Object.create(KitsController.prototype, {
                            project: { value: project },
                            checkHaveKits: { value: async () => true },
                            availableKits: { value: [setting] },
                            _pickKitCancellationTokenSource: { value: token, writable: true }
                        });
                        sandbox.stub(vscode.window, 'showQuickPick').resolves({ label: setting.name, kit: setting } as vscode.QuickPickItem);
                        try {
                            expect(await controller.selectKit()).to.equal(false);
                        } finally {
                            (controller as unknown as { _pickKitCancellationTokenSource: vscode.CancellationTokenSource })._pickKitCancellationTokenSource.dispose();
                        }
                        expect(project.activeKit).to.equal(null);
                        expect(notify.called).to.equal(false);
                    }
                    expect(messages.calledOnce).to.equal(true);
                    expect(messages.firstCall?.args[0]).to.contain(build);
                    expect(configure.called).to.equal(false);
                    expect(remove.called).to.equal(false);
                } finally {
                    token.dispose();
                }
            });
        });
    }

    test('full clean protects a cached source even when the cache is a file symlink', async () => {
        await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, remove }) => {
            const cachePath = path.join(build, 'CMakeCache.txt');
            const cacheTarget = path.join(path.dirname(build), 'linked-cache.txt');
            fs.renameSync(cachePath, cacheTarget);
            try {
                fs.symlinkSync(cacheTarget, cachePath, 'file');
            } catch (error) {
                if (process.platform === 'win32' && ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
                    return;
                }
                throw error;
            }
            const driver = createFileApiCleanupDriver(source, build, folder);
            const configure = sandbox.stub(driver, 'configure').resolves({ exitCode: 0, resultType: ConfigureResultType.NormalOperation });
            const messages = sandbox.stub(vscode.window, 'showErrorMessage').resolves();

            const result = await driver.fullCleanConfigure(ConfigureTrigger.runTests, []);
            expect(result.exitCode).not.to.equal(0);
            expect(remove.called).to.equal(false);
            expect(configure.called).to.equal(false);
            expect(messages.firstCall?.args[0]).to.contain('because it is or contains a source or workspace folder');
            expect(fs.realpathSync.native(cachePath)).to.equal(cacheTarget);
        });
    });

    test('full clean ignores virtual workspace folders but still protects native roots', async () => {
        await withProjectCleanupFixture(false, async ({ sandbox, folder, source, build, remove }) => {
            const cachePath = path.join(build, 'CMakeCache.txt');
            const foreignSource = process.platform === 'win32' ? '/workspaces/source' : 'C:/workspace/source';
            fs.writeFileSync(cachePath, `CMAKE_HOME_DIRECTORY:INTERNAL=${foreignSource}\n`);
            const otherFolder = { uri: vscode.Uri.file(build), name: 'another workspace', index: 1 };
            const virtualFolder = { uri: vscode.Uri.parse('vscode-vfs://github/example/virtual-project'), name: 'virtual project', index: 2 };
            const folders = [folder, otherFolder];
            sandbox.stub(vscode.workspace, 'workspaceFolders').get(() => folders);
            const driver = createFileApiCleanupDriver(source, build, folder);
            const configure = sandbox.stub(driver, 'configure').resolves({ exitCode: 0, resultType: ConfigureResultType.NormalOperation });
            const messages = sandbox.stub(vscode.window, 'showErrorMessage').resolves();

            const refused = await driver.fullCleanConfigure(ConfigureTrigger.runTests, []);
            expect(refused.exitCode, 'a different native workspace root must remain protected').not.to.equal(0);
            expect(remove.called).to.equal(false);
            expect(configure.called).to.equal(false);

            folders[1] = virtualFolder;
            messages.resetHistory();
            const successful = await driver.fullCleanConfigure(ConfigureTrigger.runTests, []);
            expect(successful.exitCode, 'a virtual workspace folder must not block full clean').to.equal(0);
            expect(remove.calledOnceWithExactly(build)).to.equal(true);
            expect(configure.calledOnce).to.equal(true);
            expect(configure.calledAfter(remove)).to.equal(true);
            expect(messages.called).to.equal(false);
        });
    });

    test('full clean refuses another loaded project’s source as the build directory', async () => {
        await withProjectCleanupFixture(true, async ({ sandbox, folder, source, build, projects, controller, remove }) => {
            const driver = createFileApiCleanupDriver(source, build, folder);
            sandbox.stub(CMakeFileApiDriver, 'create').resolves(driver);
            const configure = sandbox.stub(driver, 'configure').resolves({ exitCode: 0, resultType: ConfigureResultType.NormalOperation });
            const project: CMakeProject = Object.create(CMakeProject.prototype, {
                driverStrand: { value: { execute: (work: () => unknown) => work() } },
                workspaceContext: { value: { folder, config: { cmakeCommunicationMode: 'fileApi' } } },
                projectController: { value: controller },
                isMultiProjectFolder: { value: true },
                sourceDir: { value: source },
                getCMakeExecutable: { value: async () => ({ isPresent: true, isFileApiModeSupported: true }) },
                getPreferredGenerators: { value: () => [] },
                useCMakePresets: { value: true },
                activeKit: { value: null },
                configurePreset: { value: { name: 'cleanup-test', binaryDir: build } },
                buildPreset: { value: null },
                testPreset: { value: null },
                packagePreset: { value: null },
                workflowPreset: { value: null },
                defaultBuildTarget: { value: 'all' },
                targetName: { value: { value: 'all' } },
                cTestController: { value: { clearTests() {} } },
                statusMessage: { value: { set() {} } },
                codeModelDriverSub: { value: undefined, writable: true },
                cmakeDriver: { value: Promise.resolve(null), writable: true }
            });
            projects.push(project);
            expect(await project.getCMakeDriverInstance()).to.equal(driver);
            // A sibling can be loaded after this driver was created.
            projects.push(Object.create(CMakeProject.prototype, { workspaceFolder: { value: folder }, sourceDir: { value: build } }));
            const messages = sandbox.stub(vscode.window, 'showErrorMessage').resolves();

            const result = await driver.fullCleanConfigure(ConfigureTrigger.runTests, []);
            expect(result.exitCode, 'the sibling source must block full clean').not.to.equal(0);
            expect(remove.called).to.equal(false);
            expect(messages.firstCall?.args[0]).to.contain(build);
            expect(configure.called).to.equal(false);
            expect(driver.configInProgress()).to.equal(false);

            fs.writeFileSync(path.join(build, 'CMakeCache.txt'), `CMAKE_HOME_DIRECTORY:INTERNAL=${source}\n`);
            projects.pop();
            const missingSource = path.join(folder.uri.fsPath, 'missing-source');
            projects.push(Object.create(CMakeProject.prototype, { workspaceFolder: { value: folder }, sourceDir: { value: missingSource } }));
            messages.resetHistory();
            const resultWithMissingSource = await driver.fullCleanConfigure(ConfigureTrigger.runTests, []);
            expect(resultWithMissingSource.exitCode, 'a missing sibling source must not block full clean').to.equal(0);
            expect(remove.calledOnceWithExactly(build)).to.equal(true);
            expect(configure.calledOnce).to.equal(true);
            expect(configure.calledAfter(remove)).to.equal(true);
            expect(messages.called).to.equal(false);
        });
    });

    for (const usePresets of [false, true]) {
        const mode = usePresets ? 'presets' : 'kits';
        const scenarios = [
            { name: 'refuses a whole-directory clean of the source', inSource: true, staleGenerator: false },
            { name: 'cleans a generated build directory', inSource: false, staleGenerator: false },
            { name: 'allows cache-only generator cleanup but refuses a full clean of the source', inSource: true, staleGenerator: true }
        ];
        const matrix = ['Ninja', 'Ninja Multi-Config'].reduce<{ scenario: typeof scenarios[number]; generator: string }[]>(
            (entries, generator) => entries.concat(scenarios.map(scenario => ({ scenario, generator }))), []
        );
        for (const { scenario: { name, inSource, staleGenerator }, generator } of matrix) {
            test(`${mode} (${generator}): ${name}`, async function () {
                const cmake = await getCMakeExecutableInformation(process.env.CMAKE_EXECUTABLE || 'cmake');
                if (!cmake.isFileApiModeSupported) {
                    this.skip();
                }

                const fixture = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-clean-project-')));
                const source = path.join(fixture, 'source');
                const binary = inSource ? source : path.join(fixture, 'build');
                const config = ConfigurationReader.create();
                const sandbox = sinon.createSandbox();
                let deleteBuildDirectory = true;
                let driver: CMakeFileApiDriver | undefined;
                try {
                    fs.mkdirSync(binary, { recursive: true });
                    fs.mkdirSync(source, { recursive: true });
                    const cmakeLists = [
                        'cmake_minimum_required(VERSION 3.14)',
                        'project(CleanDirectory NONE)',
                        'file(APPEND "${CMAKE_SOURCE_DIR}/configure-count.txt" "configured\\n")'
                    ].join('\n');
                    fs.writeFileSync(path.join(source, 'CMakeLists.txt'), cmakeLists);
                    fs.writeFileSync(path.join(fixture, 'sibling.txt'), 'outside the deletion target');
                    const staleCache = 'CMAKE_GENERATOR:INTERNAL=Previous Generator\n';
                    if (staleGenerator) {
                        fs.writeFileSync(path.join(binary, 'CMakeCache.txt'), staleCache);
                        fs.mkdirSync(path.join(binary, 'CMakeFiles'));
                    }
                    sandbox.stub(config, 'buildDirectory').returns(binary);
                    sandbox.stub(config, 'configureOnOpen').get(() => staleGenerator);
                    sandbox.stub(config, 'deleteBuildDirOnCleanConfigure').get(() => deleteBuildDirectory);

                    driver = await CMakeFileApiDriver.create(
                        cmake, config, source, false, usePresets,
                        usePresets ? null : { name: 'Cleanup test', isTrusted: true },
                        usePresets ? { name: 'cleanup-test', binaryDir: binary, generator } : null,
                        null, null, null, null, source, async () => false, [{ name: generator }]
                    );
                    const target = fs.realpathSync.native(driver.binaryDir);
                    expect(target, 'cleanup must target only the new fixture directory').to.equal(binary);
                    expect(path.dirname(target)).to.equal(fixture);
                    if (staleGenerator) {
                        expect(fs.existsSync(driver.cachePath), 'initialization must not unlink a protected cache').to.equal(true);
                        expect(fs.readFileSync(driver.cachePath, 'utf8')).to.equal(staleCache);
                    } else {
                        expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.equal(0);
                    }
                    let cache = fs.readFileSync(driver.cachePath, 'utf8');
                    const marker = path.join(binary, 'cleanup-marker.txt');
                    const cmakeFilesMarker = path.join(binary, 'CMakeFiles', 'cleanup-marker.txt');
                    fs.writeFileSync(marker, 'inside the deletion target');
                    fs.writeFileSync(cmakeFilesMarker, 'inside CMakeFiles');

                    process.stdout.write(`Checked disposable cleanup target ${target} under ${fixture}\n`);
                    const configure = sandbox.spy(driver, 'doConfigure');
                    if (!inSource && !usePresets) {
                        const remove = sandbox.stub(cmakeFs, 'rmdir').rejects(new Error('Build directory is busy'));
                        const failed = await driver.cleanConfigure(ConfigureTrigger.runTests, []);
                        expect(failed.exitCode).not.to.equal(0);
                        expect(failed.stderr).to.equal(`Failed to delete build directory "${driver.binaryDir}": Error: Build directory is busy`);
                        expect(driver.configInProgress()).to.equal(false);
                        expect(configure.called).to.equal(false);
                        expect(fs.existsSync(marker)).to.equal(true);
                        remove.restore();
                    }

                    const result = staleGenerator
                        ? await driver.configure(ConfigureTrigger.runTests, [])
                        : inSource && !usePresets
                            ? await driver.fullCleanConfigure(ConfigureTrigger.runTests, [])
                            : await driver.cleanConfigure(ConfigureTrigger.runTests, []);

                    if (staleGenerator) {
                        expect(result.exitCode, 'cache-only generator cleanup must let configure run').to.equal(0);
                        cache = fs.readFileSync(driver.cachePath, 'utf8');
                        expect(cache.trim().split(/\r?\n/)).to.include(`CMAKE_GENERATOR:INTERNAL=${generator}`);
                        deleteBuildDirectory = false;
                        const fullClean = await driver.fullCleanConfigure(ConfigureTrigger.runTests, []);
                        expect(fullClean.exitCode).not.to.equal(0);
                    }

                    if (inSource) {
                        expect(fs.existsSync(marker), 'the source contents must survive cleanup refusal').to.equal(true);
                        expect(fs.existsSync(cmakeFilesMarker), 'refusal must not fall back to removing CMakeFiles').to.equal(true);
                        expect(fs.readFileSync(path.join(source, 'CMakeLists.txt'), 'utf8')).to.equal(cmakeLists);
                        expect(fs.readFileSync(driver.cachePath, 'utf8')).to.equal(cache);
                        if (!staleGenerator) {
                            expect(result.exitCode).not.to.equal(0);
                        }
                        expect(configure.callCount).to.equal(staleGenerator ? 1 : 0);
                    } else {
                        expect(fs.existsSync(marker), 'normal cleanup must remove the previous build tree').to.equal(false);
                        expect(fs.existsSync(cmakeFilesMarker)).to.equal(false);
                        expect(result.exitCode).to.equal(0);
                        expect(configure.calledOnce).to.equal(true);
                    }
                    expect(driver.configInProgress()).to.equal(false);
                    expect(fs.readFileSync(path.join(source, 'configure-count.txt'), 'utf8').trim().split(/\r?\n/)).to.deep.equal(
                        inSource ? ['configured'] : ['configured', 'configured']
                    );
                    expect(fs.existsSync(path.join(fixture, 'sibling.txt'))).to.equal(true);
                } finally {
                    await driver?.asyncDispose();
                    sandbox.restore();
                    config.dispose();
                    process.stdout.write(`Removing verified test fixture ${fixture}\n`);
                    fs.rmSync(fixture, { recursive: true, force: true });
                }
            });
        }
    }
});
