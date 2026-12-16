import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { CMakeProject } from '@cmt/cmakeProject';
import { KitsController } from '@cmt/kits/kitsController';
import { PresetsController } from '@cmt/presets/presetsController';
import { ProjectController } from '@cmt/projectController';
import rollbar from '@cmt/rollbar';

suite('CMakeProject build target picker', () => {
    const presetLabel = '[Targets In Preset]';
    const manualEntry = 'Enter a target name';
    const target = { type: 'named', name: 'my-lib' };
    const sandbox = sinon.createSandbox();

    teardown(() => sandbox.restore());

    function pickerProject(hasTargets: boolean, presetTargets?: string[], useCMakePresets = true) {
        const targets = hasTargets ? [target] : [];
        let persisted: string | null = null;
        const updateTargetName = sandbox.spy();
        const project: CMakeProject = Object.create(CMakeProject.prototype, {
            folderName: { value: 'project' },
            isMultiProjectFolder: { value: false },
            useCMakePresets: { value: useCMakePresets },
            buildPreset: { value: { name: 'default', targets: presetTargets } },
            targetsInPresetName: { value: presetLabel },
            targetName: { value: { set: updateTargetName } },
            workspaceContext: {
                value: {
                    config: {},
                    state: {
                        getDefaultBuildTarget: () => persisted,
                        setDefaultBuildTarget: async (_name: string, value: string | null) => {
                            persisted = value;
                        }
                    }
                }
            },
            getCMakeDriverInstance: { value: async () => ({ targets, uniqueTargets: targets }) }
        });
        return { project, updateTargetName };
    }

    function pick(label: string) {
        return sandbox.stub(vscode.window, 'showQuickPick').callsFake(async items =>
            (await items).find(item => (item as vscode.QuickPickItem).label === label));
    }

    test('clears the pinned build target when reselecting Targets In Preset without preset targets', async () => {
        const { project, updateTargetName } = pickerProject(true);
        pick(presetLabel);
        await project.setDefaultTarget(target.name);
        expect(await project.getDefaultBuildTargets()).to.deep.eq([target.name]);

        await project.setDefaultTarget();

        expect(project.defaultBuildTarget).to.eq(null);
        expect(updateTargetName.lastCall.args[0]).to.eq(presetLabel);
        expect(await project.getDefaultBuildTargets()).to.eq(undefined);
    });

    test('clears the pinned build target when no targets have been discovered', async () => {
        const { project } = pickerProject(false);
        pick(presetLabel);
        const input = sandbox.stub(vscode.window, 'showInputBox').resolves(undefined);
        await project.setDefaultTarget(target.name);

        await project.setDefaultTarget();

        expect(project.defaultBuildTarget).to.eq(null);
        expect(input.called).to.eq(false);
    });

    test('lets the user enter a target name when no targets have been discovered', async () => {
        const { project } = pickerProject(false);
        const picker = pick(manualEntry);
        const input = sandbox.stub(vscode.window, 'showInputBox').resolves('entered-target');

        expect(await project.showTargetSelector(true)).to.eq('entered-target');
        expect(picker.calledOnce).to.eq(true);
        expect(input.args).to.deep.eq([[{ prompt: manualEntry }]]);
    });

    test('keeps the direct input box for a one-shot build with no discovered targets', async () => {
        const { project } = pickerProject(false, ['preset-target']);
        const picker = sandbox.stub(vscode.window, 'showQuickPick').resolves(undefined);
        const input = sandbox.stub(vscode.window, 'showInputBox').resolves('entered-target');
        const build = sandbox.stub(project, 'build').resolves({ exitCode: 0 });
        await project.setDefaultTarget(target.name);

        expect(await project.buildWithTarget()).to.eq(0);
        expect(build.firstCall.args[0]).to.deep.eq(['entered-target']);
        expect(project.defaultBuildTarget).to.eq(target.name);
        expect(picker.called).to.eq(false);
        expect(input.args).to.deep.eq([[{ prompt: manualEntry }]]);
    });

    test('keeps the direct input box in kits mode with no discovered targets', async () => {
        const { project } = pickerProject(false, undefined, false);
        const picker = sandbox.stub(vscode.window, 'showQuickPick').resolves(undefined);
        const input = sandbox.stub(vscode.window, 'showInputBox').resolves('entered-target');

        expect(await project.showTargetSelector(true)).to.eq('entered-target');
        expect(picker.called).to.eq(false);
        expect(input.args).to.deep.eq([[{ prompt: manualEntry }]]);
    });
});

suite('CMakeProject useCMakePresets change', () => {
    test('An awaited doUseCMakePresetsChange returns only after a change already in progress has finished', async () => {
        let changeFinished = false;
        // Only the members doUseCMakePresetsChange uses when switching to kits, plus the fields the constructor would set.
        const project: CMakeProject = Object.create(CMakeProject.prototype, {
            workspaceContext: { value: { config: { useCMakePresets: 'never' } } },
            wasUsingCMakePresets: { value: true, writable: true },
            _useCMakePresetsChangeInProgress: { value: Promise.resolve(), writable: true },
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
