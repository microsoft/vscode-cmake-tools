import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { CMakeProject } from '@cmt/cmakeProject';
import { KitsController } from '@cmt/kits/kitsController';
import { PresetsController } from '@cmt/presets/presetsController';

/**
 * Tests that the only configure preset is selected automatically when a project is initialized (#2711).
 * The selection itself is tested in backend/autoSelectConfigurePreset.test.ts.
 */
suite('Select the only configure preset on initialization', () => {
    test('Initialization asks to select the only configure preset', async () => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cmake-init-'));
        // Stops init right after the presets mode switch, so the test does not depend on what init does later.
        const stop = new Error('stop after doUseCMakePresetsChange');
        const calls: any[][] = [];
        sinon.stub(KitsController, 'init').resolves({} as KitsController);
        sinon.stub(PresetsController, 'init').resolves({} as PresetsController);
        // Only the members init uses before the presets mode switch.
        const project: CMakeProject = Object.create(CMakeProject.prototype, {
            folderPath: { value: folder },
            isMultiProjectFolder: { value: false },
            workspaceContext: { value: {
                folder: { uri: vscode.Uri.file(folder) },
                config: { options: {} },
                state: { getLaunchTargetName: () => null }
            } },
            setSourceDir: { value: async () => {} },
            doStatusChange: { value: () => {} },
            _launchTargetName: { value: { set: () => {} } },
            cTestController: { value: { onTestingEnabledChanged: () => {} } },
            cPackageController: { value: { onPackagingEnabledChanged: () => {} } },
            statusMessage: { value: { set: () => {} } },
            kitsController: { value: undefined, writable: true },
            presetsController: { value: undefined, writable: true },
            doUseCMakePresetsChange: { value: async (...args: any[]) => {
                calls.push(args);
                throw stop;
            } }
        });

        try {
            const error = await (project as any).init(folder).catch((e: Error) => e);

            expect(error).to.equal(stop);
            expect(calls).to.deep.equal([[undefined, true]]);
        } finally {
            sinon.restore();
            fs.rmSync(folder, { recursive: true, force: true });
        }
    });

    // Switches a folder that has only a CMakePresets.json with the given presets to presets and returns the configure
    // presets that were selected. Nothing is remembered and language-server-only mode is off unless options say so.
    async function switchToPresets(presetNames: string[], autoSelectSinglePreset?: boolean,
        options: { remembered?: string; languageServerOnlyMode?: boolean } = {}): Promise<string[]> {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cmake-auto-select-'));
        const selected: string[] = [];
        // No file watcher is needed, the presets file is written before the presets are read.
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
            _useCMakePresetsChangeInProgress: { value: Promise.resolve(), writable: true },
            driverOperations: { value: new Set() },
            _useCMakePresets: { value: false, writable: true },
            onDidOpenTextDocumentListener: { value: undefined, writable: true },
            presetsController: { value: undefined, writable: true },
            onUseCMakePresetsChangedEmitter: { value: { fire: () => {} } },
            workspaceContext: { value: {
                config: { useCMakePresets: 'auto', environment: {}, configureEnvironment: {}, allowCommentsInPresetsFile: false, allowUnsupportedPresetsVersions: false, languageServerOnlyMode: !!options.languageServerOnlyMode, onChange: () => ({ dispose: () => {} }) },
                state: { getConfigurePresetName: () => options.remembered ?? null }
            } },
            setUseCMakePresets: { value: async function (this: any, value: boolean) {
                this._useCMakePresets = value;
            } }
        });
        let controller: PresetsController | undefined;
        try {
            fs.writeFileSync(path.join(folder, 'CMakePresets.json'), JSON.stringify({
                version: 3,
                configurePresets: presetNames.map(name => ({ name, generator: 'Ninja', binaryDir: '${sourceDir}/build' }))
            }));
            controller = await PresetsController.init(project, {} as KitsController, false);
            (controller as any).setConfigurePreset = async (name: string) => {
                selected.push(name);
            };
            project.presetsController = controller;
            // Otherwise a missing selection could come from presets that were not read.
            expect(await controller.getAllConfigurePresets()).to.have.lengthOf(presetNames.length);

            await project.doUseCMakePresetsChange(undefined, autoSelectSinglePreset);

            // Otherwise nothing would be selected because the switch did not happen.
            expect(project.useCMakePresets).to.be.true;
            return selected;
        } finally {
            project.onDidOpenTextDocumentListener?.dispose();
            controller?.dispose();
            sinon.restore();
            fs.rmSync(folder, { recursive: true, force: true });
        }
    }

    test('Selects the only configure preset when asked to', async () => {
        expect(await switchToPresets(['p1'], true)).to.deep.equal(['p1']);
    });

    test('Does not select a configure preset when there are several', async () => {
        expect(await switchToPresets(['p1', 'p2'], true)).to.deep.equal([]);
    });

    test('Does not select the only configure preset when not asked to', async () => {
        expect(await switchToPresets(['p1'])).to.deep.equal([]);
    });

    test('Selects the remembered configure preset when asked to select the only one', async () => {
        expect(await switchToPresets(['p1', 'p2'], true, { remembered: 'p2' })).to.deep.equal(['p2']);
    });

    test('Selects the remembered configure preset when not asked to select the only one', async () => {
        expect(await switchToPresets(['p1', 'p2'], undefined, { remembered: 'p2' })).to.deep.equal(['p2']);
    });

    test('Does not select the only configure preset in language-server-only mode', async () => {
        expect(await switchToPresets(['p1'], true, { languageServerOnlyMode: true })).to.deep.equal([]);
    });
});
