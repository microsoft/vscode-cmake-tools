import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { CMakeBuildRunner } from '@cmt/cmakeBuildRunner';
import { CMakeProject } from '@cmt/cmakeProject';
import { CustomBuildTaskTerminal } from '@cmt/cmakeTaskProvider';
import { CMakeOutputConsumer } from '@cmt/diagnostics/cmake';
import { CMakePreconditionProblems } from '@cmt/drivers/cmakeDriver';
import { CMakeFileApiDriver } from '@cmt/drivers/cmakeFileApiDriver';
import { ExtensionManager } from '@cmt/extension';
import { KitsController } from '@cmt/kits/kitsController';
import { PresetsController } from '@cmt/presets/presetsController';
import { ProjectController } from '@cmt/projectController';
import rollbar from '@cmt/rollbar';

suite('CMakeProject useCMakePresets change', () => {
    test('An awaited doUseCMakePresetsChange returns only after a change already in progress has finished', async () => {
        let changeFinished = false;
        // Only the members doUseCMakePresetsChange uses when switching to kits, plus the fields the constructor would set.
        const project: CMakeProject = Object.create(CMakeProject.prototype, {
            workspaceContext: { value: { config: { useCMakePresets: 'never' } } },
            wasUsingCMakePresets: { value: true, writable: true },
            _useCMakePresetsChangeInProgress: { value: Promise.resolve(), writable: true },
            cmakeDriver: { value: Promise.resolve(null), writable: true },
            setUseCMakePresets: { value: async () => {} },
            initializeKitOrPresets: {
                value: async () => {
                    await new Promise(resolve => setTimeout(resolve, 50));
                    changeFinished = true;
                }
            },
            onUseCMakePresetsChangedEmitter: { value: { fire: () => {} } }
        });

        // Like the presets changed listener, which does not await the change.
        const inProgress = project.doUseCMakePresetsChange();
        await project.doUseCMakePresetsChange();

        expect(changeFinished).to.be.true;
        await inProgress;
    });

    // The members doUseCMakePresetsChange uses when switching between presets and kits, with a stubbed presets reload.
    function switchingProject(useCMakePresets: string, waitForReapply: () => Promise<void>, switched: boolean[], setUseCMakePresets = async (value: boolean) => {
        switched.push(value);
    }): CMakeProject {
        return Object.create(CMakeProject.prototype, {
            folderPath: { value: os.tmpdir() },
            onDidOpenTextDocumentListener: { value: undefined, writable: true },
            workspaceContext: { value: { config: { useCMakePresets } } },
            wasUsingCMakePresets: { value: useCMakePresets !== 'always', writable: true },
            _useCMakePresetsChangeInProgress: { value: Promise.resolve(), writable: true },
            cmakeDriver: { value: Promise.resolve(null), writable: true },
            presetsController: { value: { waitForReapply } },
            setUseCMakePresets: { value: setUseCMakePresets },
            initializeKitOrPresets: { value: async () => {} },
            onUseCMakePresetsChangedEmitter: { value: { fire: () => {} } }
        });
    }

    test('Waits for the presets reload in progress before switching to presets', async () => {
        const switched: boolean[] = [];
        let finishReload!: () => void;
        const reload = new Promise<void>(resolve => finishReload = resolve);
        const project = switchingProject('always', () => reload, switched);

        try {
            const change = project.doUseCMakePresetsChange();
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(switched).to.deep.equal([]);

            finishReload();
            await change;
            expect(switched).to.deep.equal([true]);
        } finally {
            // Switching to presets listens for opened presets files.
            (project as any).onDidOpenTextDocumentListener?.dispose();
        }
    });

    test('Switches to presets even if the presets reload that is in progress failed', async () => {
        const switched: boolean[] = [];
        const project = switchingProject('always', () => Promise.reject(new Error('reload failed')), switched);

        try {
            await project.doUseCMakePresetsChange();

            expect(switched).to.deep.equal([true]);
        } finally {
            (project as any).onDidOpenTextDocumentListener?.dispose();
        }
    });

    test('Switches to kits without waiting for a presets reload in progress', async () => {
        const switched: boolean[] = [];
        // A reload that is waiting for the user, for example on the presets file version question.
        const project = switchingProject('never', () => new Promise<void>(() => {}), switched);

        const change = project.doUseCMakePresetsChange();
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(switched).to.deep.equal([false]);
        await change;
    });

    test('Decides again after waiting for the presets reload', async () => {
        const switched: boolean[] = [];
        let finishReload!: () => void;
        const reload = new Promise<void>(resolve => finishReload = resolve);
        const project = switchingProject('always', () => reload, switched);

        try {
            // The value the change was started with no longer counts if the setting changes during the wait.
            const change = project.doUseCMakePresetsChange('always');
            await new Promise(resolve => setTimeout(resolve, 10));
            (project as any).workspaceContext.config.useCMakePresets = 'never';
            finishReload();
            await change;

            expect(switched).to.deep.equal([]);
        } finally {
            (project as any).onDidOpenTextDocumentListener?.dispose();
        }
    });

    // Only the CMakeUserPresets.json case depends on the wait: for CMakePresets.json the first event already comes
    // with the file read. The case is kept so that the change does not break it.
    for (const fileName of ['CMakePresets.json', 'CMakeUserPresets.json']) {
        test(`Restores the remembered configure preset when only ${fileName} is created in a folder that uses kits`, async () => {
            const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cmake-presets-change-'));
            const selected: string[] = [];
            // The test runs the reload that the file watcher would start, so the watchers must not start another one.
            sinon.stub(vscode.workspace, 'createFileSystemWatcher').returns({
                onDidChange: () => ({ dispose: () => {} }),
                onDidCreate: () => ({ dispose: () => {} }),
                onDidDelete: () => ({ dispose: () => {} }),
                dispose: () => {}
            } as any);
            // The members the presets controller and the presets mode switch use; no CMake driver exists yet.
            const project: any = Object.create(CMakeProject.prototype, {
                folderPath: { value: folder },
                sourceDir: { value: folder },
                workspaceFolder: { value: { uri: vscode.Uri.file(folder) } },
                isMultiProjectFolder: { value: false },
                configurePreset: { value: undefined },
                minCMakeVersion: { value: undefined, writable: true },
                wasUsingCMakePresets: { value: false, writable: true },
                _useCMakePresets: { value: false, writable: true },
                _useCMakePresetsChangeInProgress: { value: Promise.resolve(), writable: true },
                cmakeDriver: { value: Promise.resolve(null), writable: true },
                onDidOpenTextDocumentListener: { value: undefined, writable: true },
                presetsController: { value: undefined, writable: true },
                onUseCMakePresetsChangedEmitter: { value: { fire: () => {} } },
                workspaceContext: { value: {
                    config: { useCMakePresets: 'auto', environment: {}, configureEnvironment: {}, allowCommentsInPresetsFile: false, allowUnsupportedPresetsVersions: false, onChange: () => ({ dispose: () => {} }) },
                    state: { getConfigurePresetName: () => 'p1' }
                } },
                setUseCMakePresets: { value: async function (this: any, value: boolean) {
                    this._useCMakePresets = value;
                } }
            });
            let controller: PresetsController | undefined;
            try {
                controller = await PresetsController.init(project, {} as KitsController, false);
                (controller as any).setConfigurePreset = async (name: string) => {
                    selected.push(name);
                };
                project.presetsController = controller;
                // Like the listeners that CMakeProject.init subscribes.
                project.onPresetsChanged(() => void project.doUseCMakePresetsChange());
                project.onUserPresetsChanged(() => void project.doUseCMakePresetsChange());

                fs.writeFileSync(path.join(folder, fileName), JSON.stringify({ version: 3, configurePresets: [{ name: 'p1', generator: 'Ninja', binaryDir: '${sourceDir}/build' }] }));
                // What the file watcher does when the file is created.
                await controller.reapplyPresets();
                await project.doUseCMakePresetsChange();

                expect(project.useCMakePresets).to.be.true;
                expect(selected).to.deep.equal(['p1']);
            } finally {
                project.onDidOpenTextDocumentListener?.dispose();
                controller?.dispose();
                sinon.restore();
                fs.rmSync(folder, { recursive: true, force: true });
            }
        });
    }

    test('Switches to kits when the only presets file is deleted in a folder that uses presets', async () => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cmake-presets-change-'));
        const presetsFile = path.join(folder, 'CMakePresets.json');
        fs.writeFileSync(presetsFile, JSON.stringify({ version: 3, configurePresets: [{ name: 'p1', generator: 'Ninja', binaryDir: '${sourceDir}/build' }] }));
        // The test runs the reload that the file watcher would start, so the watchers must not start another one.
        sinon.stub(vscode.workspace, 'createFileSystemWatcher').returns({
            onDidChange: () => ({ dispose: () => {} }),
            onDidCreate: () => ({ dispose: () => {} }),
            onDidDelete: () => ({ dispose: () => {} }),
            dispose: () => {}
        } as any);
        const project: any = Object.create(CMakeProject.prototype, {
            folderPath: { value: folder },
            folderName: { value: path.basename(folder) },
            sourceDir: { value: folder },
            workspaceFolder: { value: { uri: vscode.Uri.file(folder) } },
            isMultiProjectFolder: { value: false },
            configurePreset: { value: undefined },
            minCMakeVersion: { value: undefined, writable: true },
            wasUsingCMakePresets: { value: true, writable: true },
            _useCMakePresets: { value: true, writable: true },
            _useCMakePresetsChangeInProgress: { value: Promise.resolve(), writable: true },
            cmakeDriver: { value: Promise.resolve(null), writable: true },
            onDidOpenTextDocumentListener: { value: undefined, writable: true },
            presetsController: { value: undefined, writable: true },
            onUseCMakePresetsChangedEmitter: { value: { fire: () => {} } },
            workspaceContext: { value: {
                config: { useCMakePresets: 'auto', environment: {}, configureEnvironment: {}, allowCommentsInPresetsFile: false, allowUnsupportedPresetsVersions: false, onChange: () => ({ dispose: () => {} }) },
                state: { getActiveKitName: () => undefined }
            } },
            setUseCMakePresets: { value: async function (this: any, value: boolean) {
                this._useCMakePresets = value;
            } }
        });
        let controller: PresetsController | undefined;
        try {
            controller = await PresetsController.init(project, {} as KitsController, false);
            project.presetsController = controller;
            // Like the listeners that CMakeProject.init subscribes.
            project.onPresetsChanged(() => void project.doUseCMakePresetsChange());
            project.onUserPresetsChanged(() => void project.doUseCMakePresetsChange());

            fs.rmSync(presetsFile);
            // What the file watcher does when the file is deleted; then wait for the switches the listeners started.
            await controller.reapplyPresets();
            await project._useCMakePresetsChangeInProgress;

            expect(project.useCMakePresets).to.be.false;
        } finally {
            controller?.dispose();
            sinon.restore();
            fs.rmSync(folder, { recursive: true, force: true });
        }
    });

    suite('Loading the projects of a folder', () => {
        const folder = { uri: vscode.Uri.file(os.tmpdir()), name: 'folder', index: 0 };
        let config: any;
        let projectController: any;
        let settingChanged: (value: string) => Promise<void>;

        setup(() => {
            config = {
                useCMakePresets: 'always',
                onChange: (setting: string, listener: (value: string) => Promise<void>) => {
                    if (setting === 'useCMakePresets') {
                        settingChanged = listener;
                    }
                    return { dispose: () => {} };
                }
            };
            projectController = Object.create(ProjectController.prototype, {
                beforeAcknowledgeFolderEmitter: { value: { fire: () => {} } },
                folderToProjectsMap: { value: new Map() },
                sourceDirectorySub: { value: new Map() },
                buildDirectorySub: { value: new Map() },
                installPrefixSub: { value: new Map() },
                useCMakePresetsSub: { value: new Map() },
                hideDebugButtonSub: { value: new Map() }
            });
        });

        teardown(() => {
            sinon.restore();
        });

        // "Use kits and variants" for a version 1 presets file changes the setting while the projects are being loaded.
        function loadProjects(projects: any[], settingAfterLoading: string) {
            sinon.stub(ProjectController, 'createCMakeProjectsForWorkspaceFolder').callsFake(async () => {
                config.useCMakePresets = settingAfterLoading;
                return projects;
            });
            return projectController.acknowledgeFolder(folder, { config });
        }

        test('Switches loaded projects to kits when the setting changes meanwhile, even if one switch fails', async () => {
            const switched: boolean[] = [];
            const project = switchingProject('always', () => Promise.resolve(), switched);
            (project as any).wasUsingCMakePresets = true;
            (project as any).workspaceContext.config = config;
            const error = new Error('switch failed');
            const reported = sinon.stub(rollbar, 'exception');

            await loadProjects([{ doUseCMakePresetsChange: () => Promise.reject(error) }, project], 'never');

            expect(switched).to.deep.equal([false]);
            expect(reported.calledOnce).to.be.true;
            expect(reported.firstCall.args[1]).to.equal(error);
        });

        test('A further change during that switch reaches the projects that were already switched', async () => {
            const first = { doUseCMakePresetsChange: sinon.stub().resolves() };
            const second = { doUseCMakePresetsChange: sinon.stub().resolves() };
            second.doUseCMakePresetsChange.onFirstCall().callsFake(() => settingChanged('always'));

            await loadProjects([first, second], 'never');

            expect(first.doUseCMakePresetsChange.lastCall.args).to.deep.equal(['always']);
        });

        test('Does not decide again when the setting did not change', async () => {
            const project = { doUseCMakePresetsChange: sinon.stub().resolves() };

            await loadProjects([project], 'always');

            expect(project.doUseCMakePresetsChange.called).to.be.false;
        });
    });

    test('A failed switch does not stop the next one', async () => {
        const switched: boolean[] = [];
        let calls = 0;
        const project = switchingProject('always', () => Promise.resolve(), switched, async (value: boolean) => {
            calls++;
            if (calls === 1) {
                throw new Error('switch failed');
            }
            switched.push(value);
        });

        try {
            const failing = project.doUseCMakePresetsChange();
            await failing.catch(() => undefined);
            await project.doUseCMakePresetsChange('never');

            expect(switched).to.deep.equal([false]);
        } finally {
            (project as any).onDidOpenTextDocumentListener?.dispose();
        }
    });

    // For CMakeUserPresets.json the switch decides before the version question is answered, for CMakePresets.json after it.
    for (const fileName of ['CMakePresets.json', 'CMakeUserPresets.json']) {
        test(`Stays with kits when "Use kits and variants" is chosen for a version 1 ${fileName}`, async () => {
            const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cmake-presets-change-'));
            const switched: boolean[] = [];
            // The test runs the reload that the file watcher would start, so the watchers must not start another one.
            sinon.stub(vscode.workspace, 'createFileSystemWatcher').returns({
                onDidChange: () => ({ dispose: () => {} }),
                onDidCreate: () => ({ dispose: () => {} }),
                onDidDelete: () => ({ dispose: () => {} }),
                dispose: () => {}
            } as any);
            sinon.stub(vscode.window, 'showErrorMessage').resolves('Use kits and variants' as any);
            const config: any = { useCMakePresets: 'auto', environment: {}, configureEnvironment: {}, allowCommentsInPresetsFile: false, allowUnsupportedPresetsVersions: false, onChange: () => ({ dispose: () => {} }) };
            const project: any = Object.create(CMakeProject.prototype, {
                folderPath: { value: folder },
                sourceDir: { value: folder },
                workspaceFolder: { value: { uri: vscode.Uri.file(folder) } },
                isMultiProjectFolder: { value: false },
                configurePreset: { value: undefined },
                minCMakeVersion: { value: undefined, writable: true },
                wasUsingCMakePresets: { value: false, writable: true },
                _useCMakePresetsChangeInProgress: { value: Promise.resolve(), writable: true },
                cmakeDriver: { value: Promise.resolve(null), writable: true },
                onDidOpenTextDocumentListener: { value: undefined, writable: true },
                presetsController: { value: undefined, writable: true },
                initializeKitOrPresets: { value: async () => {} },
                onUseCMakePresetsChangedEmitter: { value: { fire: () => {} } },
                workspaceContext: { value: { config } },
                setUseCMakePresets: { value: async (value: boolean) => {
                    switched.push(value);
                } }
            });
            let controller: PresetsController | undefined;
            try {
                controller = await PresetsController.init(project, {} as KitsController, false);
                project.presetsController = controller;
                // Like the listeners that CMakeProject.init subscribes.
                project.onPresetsChanged(() => void project.doUseCMakePresetsChange());
                project.onUserPresetsChanged(() => void project.doUseCMakePresetsChange());
                // Writing the setting takes a moment; the project then reacts to the changed setting.
                sinon.stub(vscode.workspace, 'getConfiguration').returns({
                    get: (_section: string, defaultValue?: unknown) => defaultValue,
                    update: async (_key: string, value: string) => {
                        await new Promise(resolve => setTimeout(resolve, 50));
                        config.useCMakePresets = value;
                        void project.doUseCMakePresetsChange(value);
                    }
                } as any);

                fs.writeFileSync(path.join(folder, fileName), JSON.stringify({ version: 1, configurePresets: [] }));
                // What the file watcher does when the file is created.
                await controller.reapplyPresets();
                await new Promise(resolve => setTimeout(resolve, 100));
                await project._useCMakePresetsChangeInProgress;

                expect(config.useCMakePresets).to.equal('never');
                expect(switched).to.deep.equal([]);
            } finally {
                project.onDidOpenTextDocumentListener?.dispose();
                controller?.dispose();
                sinon.restore();
                fs.rmSync(folder, { recursive: true, force: true });
            }
        });
    }

    test('A disposed project no longer switches when a presets file is created', async () => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cmake-presets-change-'));
        const switched: boolean[] = [];
        // The test runs the reload that the file watcher would start, so the watchers must not start another one.
        sinon.stub(vscode.workspace, 'createFileSystemWatcher').returns({
            onDidChange: () => ({ dispose: () => {} }),
            onDidCreate: () => ({ dispose: () => {} }),
            onDidDelete: () => ({ dispose: () => {} }),
            dispose: () => {}
        } as any);
        const sub = { dispose: () => {} };
        // A folder that uses kits, with the members dispose() uses.
        const project: any = Object.create(CMakeProject.prototype, {
            folderPath: { value: folder },
            folderName: { value: path.basename(folder) },
            sourceDir: { value: folder },
            workspaceFolder: { value: { uri: vscode.Uri.file(folder) } },
            isMultiProjectFolder: { value: false },
            configurePreset: { value: undefined },
            minCMakeVersion: { value: undefined, writable: true },
            wasUsingCMakePresets: { value: false, writable: true },
            _useCMakePresets: { value: false, writable: true },
            _useCMakePresetsChangeInProgress: { value: Promise.resolve(), writable: true },
            cmakeDriver: { value: Promise.resolve(null), writable: true },
            onDidOpenTextDocumentListener: { value: undefined, writable: true },
            presetsController: { value: undefined, writable: true },
            onUseCMakePresetsChangedEmitter: { value: { fire: () => {} } },
            workspaceContext: { value: {
                config: { useCMakePresets: 'auto', environment: {}, configureEnvironment: {}, allowCommentsInPresetsFile: false, allowUnsupportedPresetsVersions: false, onChange: () => ({ dispose: () => {} }) },
                state: { getConfigurePresetName: () => undefined }
            } },
            setUseCMakePresets: { value: async (value: boolean) => {
                switched.push(value);
            } },
            disposeEmitter: { value: { fire: () => {} } },
            termCloseSub: { value: sub },
            launchTerminals: { value: new Map() },
            generatorSub: { value: sub },
            preferredGeneratorsSub: { value: sub },
            communicationModeSub: { value: sub },
            cmakePathSub: { value: sub },
            languageServerOnlyModeSub: { value: sub },
            shellSub: { value: sub },
            kitsController: { value: sub },
            asyncDispose: { value: async () => {} },
            cancelAutomaticReconfigure: { value: () => {} }
        });
        let controller: PresetsController | undefined;
        try {
            controller = await PresetsController.init(project, {} as KitsController, false);
            project.presetsController = controller;
            // Like the listeners that CMakeProject.init subscribes.
            project.disposables = [
                project.onPresetsChanged(() => rollbar.invokeAsync('Updating use of CMake Presets', () => project.doUseCMakePresetsChange())),
                project.onUserPresetsChanged(() => rollbar.invokeAsync('Updating use of CMake Presets', () => project.doUseCMakePresetsChange()))
            ];
            project.dispose();

            fs.writeFileSync(path.join(folder, 'CMakePresets.json'), JSON.stringify({ version: 3, configurePresets: [{ name: 'p1', generator: 'Ninja', binaryDir: '${sourceDir}/build' }] }));
            // What the file watcher does when the file is created.
            await controller.reapplyPresets();
            await project._useCMakePresetsChangeInProgress;

            expect(switched).to.deep.equal([]);
        } finally {
            controller?.dispose();
            sinon.restore();
            fs.rmSync(folder, { recursive: true, force: true });
        }
    });
});

suite('CMakeProject useCMakePresets change while the CMake driver is in use', () => {
    // A configure or build calls the editor a few times before it starts the driver, so wait for some calls, too.
    const nextTasks = async () => {
        for (let i = 0; i < 10; i++) {
            await vscode.commands.executeCommand('setContext', 'cmake:nextTasks', i);
        }
        await new Promise(resolve => setTimeout(resolve, 20));
    };

    function deferred() {
        let resolve!: () => void;
        const promise = new Promise<void>(r => resolve = r);
        return { promise, resolve };
    }

    // A driver whose configure and build run until the test ends them, or until the process is stopped.
    function runningDriver(events: string[], useCMakePresets: boolean) {
        const operation = deferred();
        const run = async (name: string) => {
            events.push(`${name} started`);
            await operation.promise;
            events.push(`${name} finished`);
        };
        return {
            finish: operation.resolve,
            useCMakePresets,
            config: { parseBuildDiagnostics: false, testExplorerIntegrationEnabled: false },
            shouldUseCachedConfiguration: () => false,
            configOrBuildInProgress: () => false,
            onProgress: () => ({ dispose: () => {} }),
            configure: async () => {
                await run('configure');
                return { exitCode: -1, resultType: 0 };
            },
            build: async () => {
                await run('build');
                return 0;
            },
            stopCurrentProcess: async () => {
                events.push('stopped');
                operation.resolve();
            },
            asyncDispose: async () => {
                events.push('driver disposed');
            }
        };
    }

    // A project with the members that configure, build and the switch between presets and kits use.
    function projectWithDriver(driver: any, useCMakePresets: string, events: string[], members: PropertyDescriptorMap = {}): any {
        return Object.create(CMakeProject.prototype, {
            folderPath: { value: os.tmpdir() },
            folderName: { value: 'folder' },
            binaryDir: { value: Promise.resolve('') },
            workspaceFolder: { value: { uri: vscode.Uri.file(os.tmpdir()) } },
            workspaceContext: { value: { config: { useCMakePresets }, folder: { uri: vscode.Uri.file(os.tmpdir()) } } },
            _useCMakePresets: { value: useCMakePresets !== 'always', writable: true },
            wasUsingCMakePresets: { value: useCMakePresets !== 'always', writable: true },
            _useCMakePresetsChangeInProgress: { value: Promise.resolve(), writable: true },
            driverOperations: { value: new Set() },
            replacedDrivers: { value: new WeakSet() },
            onDidOpenTextDocumentListener: { value: undefined, writable: true },
            _cmakeDriver: { value: Promise.resolve(driver), writable: true },
            getCMakeDriverInstance: { value: async () => driver },
            presetsController: { value: { waitForReapply: async () => {}, updateSourceDir: async () => {} }, writable: true },
            initializeKitOrPresets: { value: async () => {} },
            onUseCMakePresetsChangedEmitter: { value: { fire: (value: boolean) => events.push(`switched to ${value ? 'presets' : 'kits'}`) } },
            targetName: { value: { value: 'all', set: () => {} } },
            activeBuild: { value: Promise.resolve({ exitCode: 0 }), writable: true },
            buildPreset: { value: null },
            statusMessage: { value: { set: () => {} } },
            isBusy: { value: { set: () => {} } },
            cancelAutomaticReconfigure: { value: () => {} },
            doConfigure: { value: async (_type: any, _progress: any, cb: (consumer: any) => Promise<any>) => cb({}) },
            executePreConfigureTask: { value: async () => ({ exitCode: 0 }) },
            getCMakeExecutable: { value: async () => ({ isDebuggerSupported: false }) },
            ensureConfigured: { value: async () => ({ exitCode: 0 }) },
            getDefaultBuildTargets: { value: async () => ['all'] },
            cTestController: { value: { refreshTests: async () => {} } },
            refreshCompileDatabase: { value: async () => {} },
            onReconfiguredEmitter: { value: { fire: () => {} } },
            _onConfigureResultEmitter: { value: { fire: () => {} } },
            ...members
        });
    }

    teardown(() => sinon.restore());

    for (const [setting, mode] of [['always', 'presets'], ['never', 'kits']]) {
        for (const [operation, name] of [['configure', 'configure'], ['configure', 'cached configure'], ['build', 'build']]) {
            test(`The switch to ${mode} waits for a running ${name}, which can still be canceled`, async () => {
                const events: string[] = [];
                const driver = runningDriver(events, setting !== 'always');
                driver.shouldUseCachedConfiguration = () => name === 'cached configure';
                const project = projectWithDriver(driver, setting, events);
                try {
                    const running = operation === 'configure' ? project.configureInternal() : project.runBuild([], false);
                    await nextTasks();
                    const change = project.doUseCMakePresetsChange();
                    await nextTasks();
                    expect(events).to.deep.equal([`${operation} started`]);

                    expect(await project.cancelConfiguration()).to.be.true;
                    await running;
                    await change;
                    expect(events).to.deep.equal([`${operation} started`, 'stopped', `${operation} finished`, 'driver disposed', `switched to ${mode}`]);
                } finally {
                    project.onDidOpenTextDocumentListener?.dispose();
                }
            });
        }
    }

    for (const switchStart of ['no', 'while asking', 'before asking']) {
        test(`A configure that changes the source directory does not wait for itself (other switch: ${switchStart})`, async () => {
            const ask = deferred();
            const events: string[] = [];
            const sourceDirectoryPicked = deferred();
            const driver = runningDriver(events, false);
            const project: any = projectWithDriver(driver, 'always', events, {
                setSourceDir: { value: async () => {} },
                cmakePreConditionProblemHandler: { value: async () => {
                    await sourceDirectoryPicked.promise;
                    await project.applyDetectedSourceDirectory(path.join(os.tmpdir(), 'CMakeLists.txt'), undefined, true, undefined, {});
                    return true;
                } }
            });
            sinon.stub(vscode.workspace, 'getConfiguration').returns({ get: () => undefined, update: async () => {} } as any);
            // Like the driver when CMakeLists.txt is missing: the precondition handler runs inside the configure.
            driver.configure = async () => {
                await ask.promise;
                await project.driverPreConditionProblemHandler(driver, CMakePreconditionProblems.MissingCMakeListsFile);
                events.push('configure finished');
                return { exitCode: -2, resultType: 0 };
            };
            try {
                const running = project.configureInternal();
                await nextTasks();
                let change: Promise<void> | undefined;
                if (switchStart === 'before asking') {
                    change = project.doUseCMakePresetsChange();
                    await nextTasks();
                    expect(events).to.deep.equal([]);
                }
                ask.resolve();
                await nextTasks();
                if (switchStart !== 'no') {
                    // The switch does not wait for the user either.
                    await (change ?? project.doUseCMakePresetsChange());
                    expect(events).to.deep.equal(['driver disposed', 'switched to presets']);
                }

                sourceDirectoryPicked.resolve();
                await Promise.race([running, new Promise((_, reject) => setTimeout(() => reject(new Error('The configure waits for itself')), 1000))]);
                expect(events).to.deep.equal(['driver disposed', 'switched to presets', 'configure finished']);
                expect(project.driverOperations.size).to.equal(0);
            } finally {
                project.onDidOpenTextDocumentListener?.dispose();
            }
        });
    }

    test('Decides again after waiting for a running configure', async () => {
        const events: string[] = [];
        const driver = runningDriver(events, true);
        const project = projectWithDriver(driver, 'never', events);

        const running = project.configureInternal();
        await nextTasks();
        const change = project.doUseCMakePresetsChange('never');
        await nextTasks();
        project.workspaceContext.config.useCMakePresets = 'always';
        driver.finish();
        await running;
        await change;

        expect(events).to.deep.equal(['configure started', 'configure finished']);
    });

    test('Also waits for a configure that starts during the presets reload', async () => {
        const events: string[] = [];
        const driver = runningDriver(events, false);
        const reload = deferred();
        const project = projectWithDriver(driver, 'always', events, { presetsController: { value: { waitForReapply: () => reload.promise } } });
        try {
            const change = project.doUseCMakePresetsChange();
            await nextTasks();
            const running = project.configureInternal();
            await nextTasks();
            reload.resolve();
            await nextTasks();
            expect(events).to.deep.equal(['configure started']);

            driver.finish();
            await running;
            await change;
            expect(events).to.deep.equal(['configure started', 'configure finished', 'driver disposed', 'switched to presets']);
        } finally {
            project.onDidOpenTextDocumentListener?.dispose();
        }
    });

    test('Switches after a build that failed with an error', async () => {
        const events: string[] = [];
        const driver = runningDriver(events, true);
        const failure = deferred();
        driver.build = async () => {
            await failure.promise;
            events.push('build failed');
            throw new Error('build failed');
        };
        const project = projectWithDriver(driver, 'never', events);

        const running = project.runBuild([], false).catch(() => {});
        await nextTasks();
        const change = project.doUseCMakePresetsChange();
        await nextTasks();
        failure.resolve();
        await running;
        await change;

        expect(events).to.deep.equal(['build failed', 'driver disposed', 'switched to kits']);
    });

    for (const name of ['configure', 'cached configure']) {
        for (const switchBack of [false, true]) {
            test(`Does not wait for the pre-configure task, and the ${name} then does not use the disposed driver${switchBack ? ' after switching back' : ''}`, async () => {
                const events: string[] = [];
                const debuggerMessages: string[] = [];
                const results: any[] = [];
                const task = deferred();
                const driver = runningDriver(events, false);
                driver.shouldUseCachedConfiguration = () => name === 'cached configure';
                const project = projectWithDriver(driver, 'always', events, { executePreConfigureTask: { value: async () => {
                    await task.promise;
                    return { exitCode: 0 };
                } }, _onConfigureResultEmitter: { value: { fire: (result: any) => results.push(result) } } });
                try {
                    const running = project.configureInternal(undefined, undefined, undefined, { debuggerStoppedDueToPreconditions: (message: string) => debuggerMessages.push(message) });
                    await nextTasks();
                    await project.doUseCMakePresetsChange();
                    if (switchBack) {
                        await project.doUseCMakePresetsChange('never');
                    }
                    task.resolve();

                    expect((await running).exitCode).to.equal(-1);
                    expect(events).to.deep.equal(['driver disposed', 'switched to presets', ...(switchBack ? ['switched to kits'] : [])]);
                    // Otherwise the debug session waits for the configure forever.
                    expect(debuggerMessages).to.have.lengthOf(1);
                    expect(results.map(result => result.exitCode)).to.deep.equal([-1]);
                } finally {
                    project.onDidOpenTextDocumentListener?.dispose();
                }
            });
        }
    }

    for (const name of ['configure', 'cached configure']) {
        test(`Does not wait for the post-configure task of a ${name}, which then does not list the tests with the disposed driver`, async () => {
            const events: string[] = [];
            const task = deferred();
            const driver = runningDriver(events, true);
            driver.shouldUseCachedConfiguration = () => name === 'cached configure';
            driver.configure = async () => ({ exitCode: 0, resultType: 0 });
            const project = projectWithDriver(driver, 'never', events, {
                refreshCompileDatabase: { value: async () => {} },
                executePostConfigureTask: { value: () => task.promise },
                cTestController: { value: { refreshTests: async () => events.push('tests listed') } }
            });

            const running = project.configureInternal();
            await nextTasks();
            await project.doUseCMakePresetsChange();
            task.resolve();

            expect((await running).exitCode).to.equal(0);
            expect(events).to.deep.equal(['driver disposed', 'switched to kits']);
        });
    }

    for (const name of ['configure', 'cached configure']) {
        test(`Waits while the tests are listed after a ${name}`, async () => {
            const events: string[] = [];
            const listing = deferred();
            const driver = runningDriver(events, true);
            driver.shouldUseCachedConfiguration = () => name === 'cached configure';
            driver.configure = async () => ({ exitCode: 0, resultType: 0 });
            const project = projectWithDriver(driver, 'never', events, {
                executePostConfigureTask: { value: async () => {} },
                cTestController: { value: { refreshTests: async () => {
                    await listing.promise;
                    events.push('tests listed');
                } } }
            });

            const running = project.configureInternal();
            await nextTasks();
            const change = project.doUseCMakePresetsChange();
            await nextTasks();
            listing.resolve();
            await running;
            await change;

            expect(events).to.deep.equal(['tests listed', 'driver disposed', 'switched to kits']);
        });
    }

    for (const replace of ['shutDownCMakeDriver', 'reloadCMakeDriver']) {
        test(`Does not wait for a configure that can no longer be canceled after ${replace}`, async () => {
            const events: string[] = [];
            const driver = runningDriver(events, true);
            const project = projectWithDriver(driver, 'never', events, { getCMakeExecutable: { value: async () => ({ isPresent: false }) } });

            const running = project.configureInternal();
            await nextTasks();
            const change = project.doUseCMakePresetsChange();
            await nextTasks();
            expect(events).to.deep.equal(['configure started']);
            await project[replace]();
            await change;
            expect(events).to.deep.equal(['configure started', 'driver disposed', 'switched to kits']);

            driver.finish();
            await running;
        });
    }

    test('Does not wait for a build of a driver that was replaced', async () => {
        const events: string[] = [];
        const oldDriver = runningDriver(events, true);
        const project = projectWithDriver(oldDriver, 'never', events);

        const build = project.startDriverOperation(oldDriver);
        project.cmakeDriver = Promise.resolve(runningDriver(events, true));
        await project.doUseCMakePresetsChange();
        expect(events).to.deep.equal(['driver disposed', 'switched to kits']);
        build.dispose();
    });

    test('Does not wait for a build of a driver that is replaced while the switch reads it', async () => {
        const events: string[] = [];
        const oldDriver = runningDriver(events, true);
        const project = projectWithDriver(oldDriver, 'never', events);
        const getCurrentDriver = project.getCurrentDriver;
        project.getCurrentDriver = async () => {
            project.getCurrentDriver = getCurrentDriver;
            const drv = await project.getCurrentDriver();
            project.cmakeDriver = Promise.resolve(runningDriver(events, true));
            return drv;
        };

        const build = project.startDriverOperation(oldDriver);
        await project.doUseCMakePresetsChange();
        expect(events).to.deep.equal(['driver disposed', 'switched to kits']);
        build.dispose();
    });

    test('Does not wait for a configure that can no longer be canceled after a failed kit change', async () => {
        const events: string[] = [];
        const driver: any = runningDriver(events, true);
        driver.setKit = async () => {
            throw new Error('kit failed');
        };
        const project = projectWithDriver(driver, 'never', events, {
            getCMakePathofProject: { value: async () => 'cmake' },
            getPreferredGenerators: { value: () => [] }
        });
        sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);

        const running = project.configureInternal();
        await nextTasks();
        const change = project.doUseCMakePresetsChange();
        await nextTasks();
        await project.setKit({ name: 'kit' });
        await change;
        expect(events).to.deep.equal(['configure started', 'switched to kits']);

        driver.finish();
        await running;
    });

    test('A build that starts while a configure waits for the user delays the switch', async () => {
        const events: string[] = [];
        const driver = runningDriver(events, true);
        const asked = deferred();
        const answer = deferred();
        const project: any = projectWithDriver(driver, 'never', events, { cmakePreConditionProblemHandler: { value: async () => {
            asked.resolve();
            await answer.promise;
            return false;
        } } });

        const configure = project.startDriverOperation(driver);
        const question = project.driverPreConditionProblemHandler(driver, CMakePreconditionProblems.MissingCMakeListsFile);
        await asked.promise;
        const build = project.startDriverOperation(driver);
        const change = project.doUseCMakePresetsChange();
        await nextTasks();
        expect(events).to.deep.equal([]);

        build.dispose();
        await change;
        expect(events).to.deep.equal(['driver disposed', 'switched to kits']);

        answer.resolve();
        await question;
        configure.dispose();
        expect(project.driverOperations.size).to.equal(0);
    });

    for (const command of ['stop', 'cancelConfiguration']) {
        test(`Does not wait long for a configure that does not end after ${command}`, async () => {
            const events: string[] = [];
            const driver = runningDriver(events, true);
            driver.stopCurrentProcess = async () => {};
            const project = projectWithDriver(driver, 'never', events);

            const running = project.configureInternal();
            await nextTasks();
            const change = project.doUseCMakePresetsChange();
            await nextTasks();
            const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
            try {
                await project[command]();
                clock.tick(5000);
            } finally {
                clock.restore();
            }
            await change;
            expect(events).to.deep.equal(['configure started', 'driver disposed', 'switched to kits']);

            driver.finish();
            await running;
            expect(project.driverOperations.size).to.equal(0);
        });
    }

    test('Shows in the status bar that it waits', async () => {
        const driver = runningDriver([], true);
        const project = projectWithDriver(driver, 'never', []);
        const status = { dispose: sinon.spy() };
        const show = sinon.stub(vscode.window, 'setStatusBarMessage').returns(status);

        const running = project.configureInternal();
        await nextTasks();
        const change = project.doUseCMakePresetsChange();
        await nextTasks();
        expect(show.calledOnce).to.be.true;
        expect(status.dispose.called).to.be.false;

        driver.finish();
        await running;
        await change;
        expect(status.dispose.calledOnce).to.be.true;
    });

    test('Other precondition problems of the CMake driver are still reported', async () => {
        const driver = runningDriver([], true);
        const problems: any[] = [];
        const project = projectWithDriver(driver, 'never', [], { cmakePreConditionProblemHandler: { value: async (problem: CMakePreconditionProblems) => {
            problems.push(problem);
            return false;
        } } });

        expect(await project.driverPreConditionProblemHandler(driver, CMakePreconditionProblems.ConfigureIsAlreadyRunning)).to.be.false;

        expect(problems).to.deep.equal([CMakePreconditionProblems.ConfigureIsAlreadyRunning]);
    });

    test('A driver that was created for the other mode is not used', () => {
        const driver = runningDriver([], true);
        const project = projectWithDriver(driver, 'never', []);

        expect(project.startDriverOperation(driver)).to.not.be.undefined;
        project._useCMakePresets = false;
        expect(project.startDriverOperation(driver)).to.be.undefined;
    });

    test('The end of a configure removes the listener for its debug session', async () => {
        const listener = { dispose: sinon.spy() };
        sinon.stub(vscode.debug, 'registerDebugAdapterTrackerFactory').returns(listener);
        const driver = runningDriver([], false);
        driver.finish();
        const project = projectWithDriver(driver, 'never', []);

        await project.configureInternal(undefined, undefined, undefined, { debuggerStoppedDueToPreconditions: () => {} });

        expect(listener.dispose.called).to.be.true;
    });

    for (const command of ['stop', 'cancelConfiguration']) {
        test(`${command} works after a build that failed with an error`, async () => {
            const events: string[] = [];
            const project = projectWithDriver(runningDriver(events, true), 'never', events, { runBuild: { value: async () => {
                throw new Error('build failed');
            } } });
            await project.build().catch(() => {});

            expect(await project[command]()).to.be.true;
            expect(events).to.deep.equal(['stopped']);
        });
    }

    test('A driver that fails to shut down is not used again', async () => {
        const events: string[] = [];
        const driver = runningDriver(events, true);
        driver.asyncDispose = async () => {
            throw new Error('shutdown failed');
        };
        const project = projectWithDriver(driver, 'never', events);

        await project.doUseCMakePresetsChange();

        expect(await project.cmakeDriver).to.be.null;
        expect(events).to.deep.equal(['switched to kits']);
    });

    test('The CMake driver calls the precondition handler that lets a switch continue', async () => {
        const created = new Error('created');
        const create = sinon.stub(CMakeFileApiDriver, 'create').rejects(created);
        const problems: any[] = [];
        const project = projectWithDriver(null, 'never', [], {
            workspaceContext: { value: { config: { cmakeCommunicationMode: 'fileApi' } } },
            getPreferredGenerators: { value: () => [] },
            sourceDir: { value: '' },
            isMultiProjectFolder: { value: false },
            activeKit: { value: null },
            configurePreset: { value: null },
            testPreset: { value: null },
            packagePreset: { value: null },
            workflowPreset: { value: null },
            driverPreConditionProblemHandler: { value: async (_drv: any, problem: CMakePreconditionProblems) => problems.push(problem) }
        });

        const error = await project.startNewCMakeDriver({ isPresent: true, path: 'cmake', isFileApiModeSupported: true }).catch((e: Error) => e);
        expect(error).to.equal(created);
        const handler: any = create.firstCall.args.find(arg => typeof arg === 'function');
        await handler(CMakePreconditionProblems.MissingCMakeListsFile);

        expect(problems).to.deep.equal([CMakePreconditionProblems.MissingCMakeListsFile]);
    });

    for (const configured of [false, true]) {
        test(`A build after a switch ${configured ? 'runs if the new driver is configured' : 'stops if the new driver is not configured'}`, async () => {
            const events: string[] = [];
            const newDriver = runningDriver(events, false);
            newDriver.finish();
            const project: any = projectWithDriver(runningDriver(events, true), 'never', events, {
                ensureConfigured: { value: async () => {
                    await project.doUseCMakePresetsChange();
                    return { exitCode: 0 };
                } },
                getCMakeDriverInstance: { value: async () => newDriver },
                needsReconfigure: { value: async () => !configured }
            });

            expect((await project.runBuild([], false)).exitCode).to.equal(configured ? 0 : -1);
            expect(events).to.deep.equal(['driver disposed', 'switched to kits', ...(configured ? ['build started', 'build finished'] : [])]);
        });
    }

    for (const taskConsumer of [undefined, { output: () => {}, error: () => {} }]) {
        test(`A build passes its cancellation token to the driver (${taskConsumer ? 'build task' : 'build command'})`, async () => {
            const events: string[] = [];
            const driver: any = runningDriver(events, true);
            const tokens: (vscode.CancellationToken | undefined)[] = [];
            driver.build = async (_targets?: string[], _consumer?: any, _isBuildCommand?: boolean, _configuration?: string, token?: vscode.CancellationToken) => {
                tokens.push(token);
                return 0;
            };
            const project = projectWithDriver(driver, 'never', events);
            const cancellation = new vscode.CancellationTokenSource();

            expect((await project.runBuild([], false, taskConsumer, false, cancellation.token)).exitCode).to.equal(0);
            expect(tokens).to.have.lengthOf(1);
            expect(tokens[0]).to.equal(cancellation.token);
        });
    }

    test('One cancel during Run CPack stops the running build once', async () => {
        const events: string[] = [];
        const project = projectWithDriver(runningDriver(events, true), 'never', events, {
            cPackageController: {
                value: {
                    runCPack: async () => {
                        events.push('cpack');
                        return 0;
                    }
                }
            }
        });

        const packaging = project.cpack();
        await nextTasks();
        expect(events).to.deep.equal(['build started']);
        // The cancel reaches the running build, which stops the project as for the build progress Cancel.
        expect(await project.stop()).to.be.true;

        expect(await packaging).to.equal(-1);
        expect(events).to.deep.equal(['build started', 'stopped', 'build finished']);
    });

    test('One cancel during the configure before Run CPack stops the configure once, and the configure counts as canceled', async () => {
        const events: string[] = [];
        // After a failed configure that wasn't canceled, the project offers to configure again with the CMake debugger.
        const showErrorMessage = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        const project = projectWithDriver(runningDriver(events, true), 'never', events, {
            ensureConfigured: { value: CMakeProject.prototype.ensureConfigured },
            maybeAutoSaveAll: { value: async () => true },
            needsReconfigure: { value: async () => true },
            getCMakeExecutable: { value: async () => ({ isDebuggerSupported: true }) },
            cPackageController: {
                value: {
                    runCPack: async () => {
                        events.push('cpack');
                        return 0;
                    }
                }
            }
        });

        const packaging = project.cpack();
        await nextTasks();
        expect(events).to.deep.equal(['configure started']);
        expect(await project.stop()).to.be.true;

        // The stopped configure fails, so nothing is built or packaged.
        expect(await packaging.then(() => undefined, (error: Error) => error.message)).to.equal('Build failed.');
        expect(events).to.deep.equal(['configure started', 'stopped', 'configure finished']);
        expect(showErrorMessage.getCalls().map(call => call.args[0]).filter(message => String(message).includes('CMake Debugger'))).to.be.empty;
    });

    // A project whose builds run as build tasks, with the real stop of the project, the driver and the build runner.
    function projectWithBuildTasks(terminated: string[]) {
        const buildRunner = new CMakeBuildRunner();
        const driver = Object.create(CMakeFileApiDriver.prototype, { cmakeBuildRunner: { value: buildRunner } });
        const project: any = Object.create(CMakeProject.prototype, {
            _cmakeDriver: { value: Promise.resolve(driver) },
            driverOperations: { value: new Set() },
            isBusy: { value: { set: () => {} } },
            activeBuild: { value: Promise.resolve({ exitCode: 0 }), writable: true }
        });
        // Starts a build task like CMakeDriver.build does. The task ends only when the test ends it, even after a terminate.
        const startBuildTask = async (name: string) => {
            let end!: () => void;
            const exitCode = new Promise<number>(resolve => end = () => resolve(0));
            await buildRunner.setBuildProcessForTask({ terminate: () => terminated.push(name) } as any, exitCode);
            project.activeBuild = exitCode.then(code => ({ exitCode: code }));
            return end;
        };
        return { project, startBuildTask };
    }

    test('A second Cancel while the first one waits for a build task terminates the task again', async () => {
        const terminated: string[] = [];
        const { project, startBuildTask } = projectWithBuildTasks(terminated);
        const endTask = await startBuildTask('task');

        // The task keeps running after the first terminate, so the first Cancel keeps waiting for it.
        const firstCancel = project.stop();
        await nextTasks();
        const secondCancel = project.stop();
        await nextTasks();
        const terminatedBeforeEnd = [...terminated];
        endTask();

        expect(await firstCancel).to.be.true;
        expect(await secondCancel).to.be.true;
        expect(terminatedBeforeEnd).to.deep.equal(['task', 'task']);
    });

    test('A second Cancel while the first one waits stops a build that started meanwhile', async () => {
        const terminated: string[] = [];
        const { project, startBuildTask } = projectWithBuildTasks(terminated);
        const endFirstBuild = await startBuildTask('first build');

        const firstCancel = project.stop();
        await nextTasks();
        const endSecondBuild = await startBuildTask('second build');
        const secondCancel = project.stop();
        await nextTasks();
        const terminatedBeforeEnd = [...terminated];
        endFirstBuild();
        endSecondBuild();

        expect(await firstCancel).to.be.true;
        expect(await secondCancel).to.be.true;
        expect(terminatedBeforeEnd).to.deep.equal(['first build', 'second build']);
    });

    for (const source of ['its caller', 'its progress notification']) {
        test(`A build canceled by ${source} stops while a Cancel waits for another build`, async () => {
            const events: string[] = [];
            const driver: any = runningDriver(events, true);
            const builds: { name: string; end(): void }[] = [];
            driver.build = async () => {
                const name = builds.length === 0 ? 'first build' : 'second build';
                events.push(`${name} started`);
                await new Promise<void>(resolve => builds.push({ name, end: resolve }));
                return 0;
            };
            // The first build is a task that keeps running after it is terminated, so the Cancel keeps waiting for it.
            driver.stopCurrentProcess = async () => {
                const current = builds[builds.length - 1];
                events.push(`${current.name} stopped`);
                if (current.name !== 'first build') {
                    current.end();
                }
            };
            const cancellation = new vscode.CancellationTokenSource();
            if (source === 'its progress notification') {
                // The Cancel of the progress notification of the second build.
                const progressCancellations = [new vscode.CancellationTokenSource().token, cancellation.token];
                sinon.stub(vscode.window, 'withProgress').callsFake((_options: any, task: any) => task({ report: () => {} }, progressCancellations.shift()));
            }
            const project = projectWithDriver(driver, 'never', events);
            const firstBuild = project.build([], false, false);
            await nextTasks();
            const cancel = project.stop();
            await nextTasks();

            const secondBuild = project.build([], false, false, source === 'its caller' ? cancellation.token : undefined);
            await nextTasks();
            cancellation.cancel();
            await nextTasks();
            const eventsBeforeEnd = [...events];
            builds.forEach(build => build.end());
            await Promise.all([firstBuild, secondBuild, cancel]);

            expect(eventsBeforeEnd).to.deep.equal(['first build started', 'first build stopped', 'second build started', 'second build stopped']);
        });
    }

    test('A switch that waited for the configure before a build comes before the build', async () => {
        const events: string[] = [];
        const driver = runningDriver(events, true);
        const project: any = projectWithDriver(driver, 'never', events, {
            ensureConfigured: { value: async () => {
                await project.configureInternal();
                await nextTasks();
                return { exitCode: 0 };
            } },
            needsReconfigure: { value: async () => true }
        });

        const running = project.runBuild([], false);
        await nextTasks();
        const change = project.doUseCMakePresetsChange();
        await nextTasks();
        driver.finish();
        await change;

        expect((await running).exitCode).to.equal(-1);
        expect(events).to.deep.equal(['configure started', 'configure finished', 'driver disposed', 'switched to kits']);
    });

    function configureTask(project: any, exitCodes: number[] = []): any {
        return Object.create(CustomBuildTaskTerminal.prototype, {
            writeEmitter: { value: { fire: () => {} } },
            closeEmitter: { value: { fire: (exitCode: number) => exitCodes.push(exitCode) } },
            getProject: { value: async () => project },
            isTaskCompatibleWithPresets: { value: async () => true },
            correctTargets: { value: async () => [] },
            resolvePresetName: { value: async () => undefined },
            preset: { value: undefined, writable: true }
        });
    }

    test('A task does not configure with a driver that a switch disposed', async () => {
        const events: string[] = [];
        const exitCodes: number[] = [];
        const project: any = projectWithDriver(runningDriver(events, true), 'never', events, {
            expandConfigPresetbyName: { value: () => project.doUseCMakePresetsChange() }
        });

        await configureTask(project, exitCodes).runConfigTask();

        expect(events).to.deep.equal(['driver disposed', 'switched to kits']);
        expect(exitCodes).to.deep.equal([-1]);
    });

    test('Waits for a configure that a task runs', async () => {
        const events: string[] = [];
        const driver = runningDriver(events, true);
        const project = projectWithDriver(driver, 'never', events, { expandConfigPresetbyName: { value: async () => undefined } });
        const terminal = configureTask(project);

        const running = terminal.runConfigTask();
        await nextTasks();
        const change = project.doUseCMakePresetsChange();
        await nextTasks();
        expect(events).to.deep.equal(['configure started']);

        driver.finish();
        await running;
        await change;
        expect(events).to.deep.equal(['configure started', 'configure finished', 'driver disposed', 'switched to kits']);
    });

    test('A project of a folder does not wait for the configure of another one', async () => {
        const events: string[] = [];
        const busyEvents: string[] = [];
        let stateUpdates = 0;
        const driver = runningDriver(busyEvents, true);
        const busyProject = projectWithDriver(driver, 'never', busyEvents);
        const controller: any = Object.create(ProjectController.prototype, {
            getProjectsForWorkspaceFolder: { value: () => [busyProject, projectWithDriver(runningDriver(events, true), 'never', events)] },
            activeProject: { value: busyProject },
            updateUsePresetsState: { value: async () => stateUpdates++ }
        });

        const running = busyProject.configureInternal();
        await nextTasks();
        const change = controller.doUseCMakePresetsChange({}, 'never');
        await nextTasks();
        expect(busyEvents).to.deep.equal(['configure started']);
        expect(events).to.deep.equal(['driver disposed', 'switched to kits']);
        expect(stateUpdates).to.equal(1);

        driver.finish();
        await running;
        await change;
        expect(busyEvents).to.deep.equal(['configure started', 'configure finished', 'driver disposed', 'switched to kits']);
        expect(stateUpdates).to.equal(2);
    });

    test('Does not wait for a configure that has no driver', async () => {
        const events: string[] = [];
        const errorDismissed = deferred();
        // Without a kit, the configure waits until the user dismisses the error.
        const project = projectWithDriver(null, 'always', events, { doConfigure: { value: async () => {
            await errorDismissed.promise;
            return { exitCode: -1, resultType: 0 };
        } } });
        try {
            const running = project.configureInternal();
            await nextTasks();
            await project.doUseCMakePresetsChange();
            expect(events).to.deep.equal(['switched to presets']);

            errorDismissed.resolve();
            await running;
        } finally {
            project.onDidOpenTextDocumentListener?.dispose();
        }
    });

    test('A project that is disposed while the switch waits no longer switches', async () => {
        const events: string[] = [];
        const driver = runningDriver(events, true);
        const sub = { dispose: () => {} };
        const project = projectWithDriver(driver, 'never', events, {
            disposed: { value: false, writable: true },
            disposeEmitter: { value: { fire: () => {} } },
            launchTerminals: { value: new Map() },
            disposables: { value: [] },
            asyncDispose: { value: async () => {} },
            ...Object.fromEntries(['termCloseSub', 'generatorSub', 'preferredGeneratorsSub', 'communicationModeSub', 'cmakePathSub', 'languageServerOnlyModeSub', 'shellSub', 'kitsController'].map(name => [name, { value: sub }]))
        });

        const running = project.configureInternal();
        await nextTasks();
        const change = project.doUseCMakePresetsChange();
        await nextTasks();
        project.dispose();
        await change;
        driver.finish();
        await running;

        expect(events).to.deep.equal(['configure started', 'configure finished']);
    });

    test('cmake.stop stops a running configure without asking for a kit or preset', async () => {
        const events: string[] = [];
        const driver = runningDriver(events, false);
        const project = projectWithDriver(driver, 'always', events);
        const manager: ExtensionManager = Object.create(ExtensionManager.prototype, {
            getProjectFromFolder: { value: () => project },
            // Deleting the only presets file during a configure leaves no configure preset selected.
            ensureActiveConfigurePresetOrKit: { value: async () => {
                events.push('asked');
                return false;
            } }
        });

        const running = project.configureInternal();
        await nextTasks();
        expect(await manager.stop()).to.be.true;
        await running;

        expect(events).to.deep.equal(['configure started', 'stopped', 'configure finished']);
    });

    test('cmake.stopAll stops all running configures without asking for a kit or preset', async () => {
        const events: string[] = [];
        const projects = [1, 2].map(() => projectWithDriver(runningDriver(events, false), 'always', events));
        const manager: ExtensionManager = Object.create(ExtensionManager.prototype, {
            projectController: { value: { getAllCMakeProjects: () => projects } },
            ensureActiveConfigurePresetOrKit: { value: async () => {
                events.push('asked');
                return false;
            } }
        });

        const running = projects.map(project => project.configureInternal());
        await nextTasks();
        expect(await manager.stopAll()).to.be.true;
        await Promise.all(running);

        expect(events).to.have.members(['configure started', 'configure started', 'stopped', 'stopped', 'configure finished', 'configure finished']);
    });

    test('cmake.stopAll leaves idle projects alone, but still stops a configure that did not end after it was stopped', async () => {
        const idleEvents: string[] = [];
        const hangingEvents: string[] = [];
        const hangingDriver = runningDriver(hangingEvents, false);
        hangingDriver.configOrBuildInProgress = () => true;
        const idle = projectWithDriver(runningDriver(idleEvents, false), 'always', idleEvents);
        const hanging = projectWithDriver(hangingDriver, 'always', hangingEvents);
        const stopAll = (projects: any[]) => Object.create(ExtensionManager.prototype, {
            projectController: { value: { getAllCMakeProjects: () => projects } }
        }).stopAll();

        expect(await stopAll([idle])).to.be.false;
        expect(await stopAll([idle, hanging])).to.be.true;

        expect(idleEvents).to.deep.equal([]);
        expect(hangingEvents).to.deep.equal(['stopped']);
    });

    for (const waitsForDebugger of [false, true]) {
        test(`A configure with the CMake debugger ${waitsForDebugger ? 'starts the debug session' : 'ends if CMake ends before it waits for the debugger'}`, async () => {
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cmake-debugger-'));
            try {
                const session: string[] = [];
                const ended = deferred();
                const driver: any = Object.create(CMakeFileApiDriver.prototype, {
                    binaryDir: { value: directory },
                    sourceDir: { value: directory },
                    generator: { value: { name: 'Unknown' } },
                    cmake: { value: { path: 'cmake' } },
                    isMultiConfig: { value: false },
                    useCMakePresets: { value: false },
                    configureProcess: { value: null, writable: true },
                    getConfigureEnvironment: { value: async () => ({}) },
                    executeCommand: { value: (_command: string, _args: string[], consumer: CMakeOutputConsumer) => {
                        if (waitsForDebugger) {
                            consumer.output('Waiting for debugger client to connect...');
                        } else {
                            ended.resolve();
                        }
                        return { result: ended.promise.then(() => ({ retc: 1 })) };
                    } }
                });
                const configure = driver.doConfigure([], undefined, new CMakeOutputConsumer('', undefined), false, undefined, null, undefined, {
                    pipeName: 'pipe',
                    debuggerIsReady: () => {
                        session.push('ready');
                        ended.resolve();
                    },
                    debuggerStoppedDueToPreconditions: () => session.push('stopped')
                });

                const result = await Promise.race([configure, new Promise(resolve => setTimeout(() => resolve('still running'), 1000))]);
                expect(result).to.equal(1);
                expect(session).to.deep.equal([waitsForDebugger ? 'ready' : 'stopped']);
            } finally {
                fs.rmSync(directory, { recursive: true, force: true });
            }
        });
    }
});

suite('PresetsController add the first configure preset in a folder that uses kits', () => {
    const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

    interface WatcherHandlers {
        onChange?(): any;
        onCreate?(): any;
    }

    // Adds a configure preset named "new-preset" through addConfigurePreset, with the quick picks and input box answered: a
    // custom preset, or with a kit generator one created from compilers. A multi-config generator also adds a build preset.
    async function addFirstPreset(remembered: string | undefined, options: { generator?: string; listen?: boolean; doUseCMakePresetsChange?(): Promise<void> } = {}) {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cmake-add-preset-'));
        const events: string[] = [];
        // The watchers report each write of a presets file to the handlers of PresetsController, like VS Code does.
        const watchers = new Map<string, WatcherHandlers>();
        sinon.stub(vscode.workspace, 'createFileSystemWatcher').callsFake((pattern: any) => {
            const watcher: WatcherHandlers = {};
            watchers.set(pattern.pattern, watcher);
            return {
                onDidChange: (handler: () => any) => {
                    watcher.onChange = handler;
                    return { dispose: () => {} };
                },
                onDidCreate: (handler: () => any) => {
                    watcher.onCreate = handler;
                    return { dispose: () => {} };
                },
                onDidDelete: () => ({ dispose: () => {} }),
                dispose: () => {}
            } as any;
        });
        const kit = { name: 'Clang', compilers: { C: '/usr/bin/clang', CXX: '/usr/bin/clang++' }, preferredGenerator: { name: options.generator } };
        sinon.stub(vscode.window, 'showQuickPick').callsFake(async (items: any) => {
            const choices = await items;
            return options.generator
                ? choices.find((item: any) => item.name === '__createFromCompilers__') ?? choices.find((item: any) => item.kit === kit)
                : choices.find((item: any) => item.name === '__custom__');
        });
        sinon.stub(vscode.window, 'showInputBox').resolves('new-preset');
        sinon.stub(vscode.window, 'showTextDocument').resolves(undefined as any);
        // The CMake driver of the kits folder; switching to presets disposes it.
        const driver = {
            asyncDispose: async () => {
                events.push('dispose-start');
                await delay(20);
                events.push('dispose-end');
            },
            setConfigurePreset: async () => {
                events.push('driver-load-start');
                await delay(20);
                events.push('driver-load-end');
            }
        };
        const project: any = Object.create(CMakeProject.prototype, {
            folderPath: { value: folder },
            folderName: { value: path.basename(folder) },
            sourceDir: { value: folder },
            workspaceFolder: { value: { uri: vscode.Uri.file(folder) } },
            isMultiProjectFolder: { value: false },
            configurePreset: { value: undefined, writable: true },
            minCMakeVersion: { value: undefined, writable: true },
            wasUsingCMakePresets: { value: false, writable: true },
            _useCMakePresets: { value: false, writable: true },
            replacedDrivers: { value: new WeakSet() },
            driverOperations: { value: new Set() },
            _useCMakePresetsChangeInProgress: { value: Promise.resolve(), writable: true },
            onDidOpenTextDocumentListener: { value: undefined, writable: true },
            presetsController: { value: undefined, writable: true },
            onUseCMakePresetsChangedEmitter: { value: { fire: () => {} } },
            initTargetName: { value: '__init__' },
            targetsInPresetName: { value: '[Targets In Preset]' },
            targetName: { value: { value: 'all', set(this: any, value: string) {
                this.value = value;
            } } },
            cmakeDriver: { value: Promise.resolve(driver), writable: true },
            workspaceContext: { value: {
                config: { useCMakePresets: 'auto', environment: {}, configureEnvironment: {}, allowCommentsInPresetsFile: false, allowUnsupportedPresetsVersions: false, onChange: () => ({ dispose: () => {} }) },
                state: {
                    getConfigurePresetName: () => remembered,
                    getBuildPresetName: () => undefined,
                    getTestPresetName: () => undefined,
                    getPackagePresetName: () => undefined,
                    getWorkflowPresetName: () => undefined
                }
            } },
            // Like CMakeProject.setConfigurePreset, which loads the preset into the existing driver only.
            setConfigurePreset: { value: async function (this: any, name: string) {
                const drv = await this.cmakeDriver;
                events.push(`load-start:${name}`);
                if (drv) {
                    await drv.setConfigurePreset();
                }
                this.configurePreset = { name };
                events.push(`load-end:${name}`);
            } }
        });
        if (options.doUseCMakePresetsChange) {
            project.doUseCMakePresetsChange = options.doUseCMakePresetsChange;
        }
        let controller: PresetsController | undefined;
        let guardHits = 0;
        try {
            controller = await PresetsController.init(project, { checkHaveKits: async () => true, availableKits: [kit] } as any, false);
            const presetsController: any = controller;
            const updatePresetsFile = presetsController.updatePresetsFile.bind(controller);
            presetsController.updatePresetsFile = async (file: any, isUserPresets = false, showInEditor = true) => {
                const filePath = isUserPresets ? presetsController.userPresetsPath : presetsController.presetsPath;
                const existed = fs.existsSync(filePath);
                const result = await updatePresetsFile(file, isUserPresets, showInEditor);
                const watcher = watchers.get(path.basename(filePath));
                setTimeout(() => (existed ? watcher?.onChange?.() : watcher?.onCreate?.()), 0);
                return result;
            };
            // The build, test, package and workflow presets are not part of this test.
            for (const guess of ['guessBuildPreset', 'guessTestPreset', 'guessPackagePreset', 'guessWorkflowPreset']) {
                presetsController[guess] = async () => {};
            }
            const setConfigurePreset = presetsController.setConfigurePreset.bind(controller);
            presetsController.setConfigurePreset = async (name: string) => {
                if (presetsController._isChangingPresets) {
                    guardHits++;
                }
                return setConfigurePreset(name);
            };
            project.presetsController = controller;
            if (options.listen !== false) {
                // Like the listeners that CMakeProject.init subscribes.
                project.onPresetsChanged(() => rollbar.invokeAsync('Updating use of CMake Presets', () => project.doUseCMakePresetsChange()));
                project.onUserPresetsChanged(() => rollbar.invokeAsync('Updating use of CMake Presets', () => project.doUseCMakePresetsChange()));
            }

            await controller.addConfigurePreset();
            // The watchers report the writes on the next turn. Wait for the reloads they start, then for the switches.
            await delay(0);
            await controller.waitForReapply().catch(() => undefined);
            await CMakeProject.prototype.doUseCMakePresetsChange.call(project);
            const buildPresets = JSON.parse(fs.readFileSync(path.join(folder, 'CMakePresets.json'), 'utf8')).buildPresets?.map((buildPreset: any) => buildPreset.name);
            return { events, guardHits, project, buildPresets };
        } finally {
            project.onDidOpenTextDocumentListener?.dispose();
            controller?.dispose();
            sinon.restore();
            fs.rmSync(folder, { recursive: true, force: true });
        }
    }

    for (const generator of [undefined, 'Ninja Multi-Config']) {
        for (const remembered of [undefined, 'other-preset', 'new-preset']) {
            test(`Loads the new preset after the switch to presets has disposed the driver (generator: ${generator ?? 'custom preset'}, remembered preset: ${remembered})`, async () => {
                const { events, guardHits, project, buildPresets } = await addFirstPreset(remembered, { generator });

                const disposeEnd = events.indexOf('dispose-end');
                expect(disposeEnd).to.be.greaterThan(-1);
                expect(events.slice(0, disposeEnd).filter(event => event.startsWith('load-start'))).to.deep.equal([]);
                expect(guardHits).to.equal(0);
                expect(project.useCMakePresets).to.be.true;
                expect(project.configurePreset?.name).to.equal('new-preset');
                expect(buildPresets).to.deep.equal(generator ? ['new-preset-debug'] : undefined);
            });
        }
    }

    test('Still selects the new preset and reports the error when the switch to presets fails', async () => {
        const exception = sinon.spy(rollbar, 'exception');
        // Without the listeners, only addConfigurePreset calls the failing switch, so the report can only come from there.
        const { events } = await addFirstPreset(undefined, {
            listen: false,
            doUseCMakePresetsChange: async () => {
                throw new Error('switch failed');
            }
        });

        expect(events).to.include('load-end:new-preset');
        expect(exception.calledOnceWith(sinon.match.string, sinon.match.has('message', 'switch failed'))).to.be.true;
    });
});
