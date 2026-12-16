import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { stub, SinonStub } from 'sinon';
import * as vscode from 'vscode';
import { ExtensionManager } from '@cmt/extension';
import { CMakeProject, ConfigureTrigger } from '@cmt/cmakeProject';

/**
 * Regression tests for the workspace-open prompt flow (#5000).
 *
 * On workspace open, CMake Tools may need a kit, configure preset, or
 * CMakeLists.txt. Popping a modal quick pick during activation cancels any
 * quick pick the user or another extension already has on screen, so the
 * automatic flow must show a non-modal notification instead and only open
 * the picker when the user clicks its button. The prompt state is per
 * project (PR #5066 review): one folder clearing it must never affect
 * another folder, and it never applies to explicit user actions like
 * CMake: Configure.
 */

interface ProjectOverrides {
    configureOnOpen: boolean;
    useCMakePresets: boolean;
    configurePreset?: unknown;
}

function makeProject(folderPath: string, overrides: ProjectOverrides): CMakeProject {
    return Object.create(CMakeProject.prototype, {
        folderPath: { value: folderPath },
        // Overrides for getters the prompt logic reads.
        useCMakePresets: { get: () => overrides.useCMakePresets },
        configurePreset: { get: () => overrides.configurePreset },
        // Per-project startup prompt state is a class field; define it explicitly
        // because class field initializers never run for Object.create instances.
        _startupPromptSuppressed: { value: false, writable: true },
        workspaceContext: { value: {
            folder: { uri: vscode.Uri.file(folderPath) },
            config: { configureOnOpen: overrides.configureOnOpen }
        } }
    }) as CMakeProject;
}

function makeExtensionManager(): ExtensionManager {
    return Object.create(ExtensionManager.prototype, {}) as ExtensionManager;
}

suite('Workspace-open notification instead of quick pick (#5000)', () => {
    let tmpRoot: string;
    let notifyStub: SinonStub;

    setup(() => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cmake-startup-prompt-'));
        // Default: notifications dismissed. Individual tests override via restore + re-stub.
        notifyStub = stub(vscode.window, 'showInformationMessage');
        notifyStub.resolves(undefined);
    });

    teardown(() => {
        notifyStub.restore();
        try {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        } catch {
            // best effort cleanup
        }
    });

    test('startup prompt state is per project and applies to automatic prompts only', () => {
        const folderA = path.join(tmpRoot, 'a');
        const folderB = path.join(tmpRoot, 'b');
        fs.mkdirSync(folderA);
        fs.mkdirSync(folderB);
        const projectA = makeProject(folderA, { configureOnOpen: true, useCMakePresets: true });
        const projectB = makeProject(folderB, { configureOnOpen: true, useCMakePresets: true });
        const ext = makeExtensionManager();

        expect(projectA.isStartupPromptSuppressed()).to.equal(false);
        expect(projectB.isStartupPromptSuppressed()).to.equal(false);
        expect((ext as any).shouldNotifyInsteadOfPrompt(projectA)).to.equal(false);

        // Only A's startup flow suppresses and clears its own state.
        projectA.suppressStartupPrompt();
        expect((ext as any).shouldNotifyInsteadOfPrompt(projectA)).to.equal(true);
        expect((ext as any).shouldNotifyInsteadOfPrompt(projectB)).to.equal(false);

        projectA.clearStartupPromptSuppression();
        expect((ext as any).shouldNotifyInsteadOfPrompt(projectA)).to.equal(false);
        expect((ext as any).shouldNotifyInsteadOfPrompt(projectB)).to.equal(false);
    });

    test('automatic prompt during workspace open shows a notification and does not pop the picker', async () => {
        const project = makeProject(tmpRoot, { configureOnOpen: true, useCMakePresets: true, configurePreset: undefined });
        const ext = makeExtensionManager();
        // The startup flow marks this project's automatic prompts.
        project.suppressStartupPrompt();

        // The manual picker must not be invoked by the automatic flow.
        const selectPresetSpy = stub().resolves('');
        (ext as any).selectConfigurePreset = selectPresetSpy;

        const ensured = await (ext as any).ensureActiveConfigurePresetOrKit(project, false);

        expect(ensured).to.equal(false);
        expect(notifyStub.callCount).to.equal(1);
        // The notification offers a button to open the picker later.
        expect(notifyStub.firstCall.args[1]).to.equal('Select Configure Preset');
        expect(selectPresetSpy.callCount).to.equal(0);
    });

    test('clicking the notification button opens the picker and clears only that project\'s state', async () => {
        const folderA = path.join(tmpRoot, 'btn-a');
        const folderB = path.join(tmpRoot, 'btn-b');
        fs.mkdirSync(folderA);
        fs.mkdirSync(folderB);
        const projectA = makeProject(folderA, { configureOnOpen: true, useCMakePresets: true, configurePreset: undefined });
        const projectB = makeProject(folderB, { configureOnOpen: true, useCMakePresets: true });
        projectA.suppressStartupPrompt();
        projectB.suppressStartupPrompt();

        const ext = makeExtensionManager();
        let buttonPressed = false;
        notifyStub.restore();
        notifyStub = stub(vscode.window, 'showInformationMessage').callsFake(
            // The production code passes the button as a plain localized string:
            // showInformationMessage(message, ...button: string[]). Return the
            // first button string when the user clicks it.
            (async (...args: any[]) => buttonPressed ? args[1] : undefined) as any
        );
        const selectPresetSpy = stub().resolves('');
        (ext as any).selectConfigurePreset = selectPresetSpy;
        (ext as any).configureExtensionInternal = async () => ({ exitCode: 0 } as any);

        // First: dismissed notification means no picker.
        await (ext as any).ensureActiveConfigurePresetOrKit(projectA, false);
        expect(selectPresetSpy.callCount).to.equal(0);

        // Then: the user clicks the button of the pending notification.
        buttonPressed = true;
        await (ext as any).notifyMissingConfigurePreset(projectA);
        expect(selectPresetSpy.callCount).to.equal(1);
        expect(selectPresetSpy.firstCall.args[0]).to.deep.equal(projectA.workspaceFolder);

        // Clicking the button cleared only project A's automatic-prompt state.
        expect(projectA.isStartupPromptSuppressed()).to.equal(false);
        expect(projectB.isStartupPromptSuppressed()).to.equal(true);
    });

    test('kit picked from the notification configures the folder when configureOnOpen is on and automaticReconfigure is off', async () => {
        const project = makeProject(tmpRoot, { configureOnOpen: true, useCMakePresets: false });
        project.suppressStartupPrompt();
        const ext = makeExtensionManager();

        notifyStub.restore();
        notifyStub = stub(vscode.window, 'showInformationMessage').resolves('Select Kit' as any);
        const selectKitSpy = stub().resolves('My Kit');
        const configureTriggers: ConfigureTrigger[] = [];
        (ext as any).selectKit = selectKitSpy;
        (ext as any).configureExtensionInternal = async (trigger: ConfigureTrigger) => {
            configureTriggers.push(trigger);
            return { exitCode: 0 } as any;
        };

        // automaticReconfigure is off for this project; the kit pick must still configure.
        (ext as any).configureAfterStartupKitSelection = (ext as any).configureAfterStartupKitSelection;

        await (ext as any).notifyMissingKit(project);

        expect(selectKitSpy.callCount).to.equal(1);
        expect(selectKitSpy.firstCall.args[2]).to.equal(false);
        expect(configureTriggers).to.deep.equal([ConfigureTrigger.selectKit]);
    });

    test('picking [Unspecified] from the notification still configures when configureOnOpen is on', async () => {
        const project = makeProject(tmpRoot, { configureOnOpen: true, useCMakePresets: false });
        project.suppressStartupPrompt();
        const ext = makeExtensionManager();

        notifyStub.restore();
        notifyStub = stub(vscode.window, 'showInformationMessage').resolves('Select Kit' as any);
        const selectKitSpy = stub().resolves('__unspec__');
        const configureTriggers: ConfigureTrigger[] = [];
        (ext as any).selectKit = selectKitSpy;
        (ext as any).configureExtensionInternal = async (trigger: ConfigureTrigger) => {
            configureTriggers.push(trigger);
            return { exitCode: 0 } as any;
        };

        await (ext as any).notifyMissingKit(project);

        // [Unspecified] is not an actual kit, but the user opted into
        // configure-on-open, so the folder must still be configured.
        expect(selectKitSpy.callCount).to.equal(1);
        expect(configureTriggers).to.deep.equal([ConfigureTrigger.selectKit]);
    });

    test('preset picked from the notification configures the folder when configureOnOpen is on', async () => {
        const project = makeProject(tmpRoot, { configureOnOpen: true, useCMakePresets: true, configurePreset: undefined });
        project.suppressStartupPrompt();
        const ext = makeExtensionManager();

        notifyStub.restore();
        notifyStub = stub(vscode.window, 'showInformationMessage').resolves('Select Configure Preset' as any);
        const selectPresetSpy = stub().resolves('');
        const configureTriggers: ConfigureTrigger[] = [];
        (ext as any).selectConfigurePreset = selectPresetSpy;
        (ext as any).configureExtensionInternal = async (trigger: ConfigureTrigger) => {
            configureTriggers.push(trigger);
            return { exitCode: 0 } as any;
        };

        await (ext as any).notifyMissingConfigurePreset(project);

        expect(selectPresetSpy.callCount).to.equal(1);
        expect(selectPresetSpy.firstCall.args[1]).to.equal(false);
        expect(configureTriggers).to.deep.equal([ConfigureTrigger.selectConfigurePreset]);
    });

    test('no configure after a notification kit pick when configureOnOpen is off', async () => {
        const project = makeProject(tmpRoot, { configureOnOpen: false, useCMakePresets: false });
        project.suppressStartupPrompt();
        const ext = makeExtensionManager();

        notifyStub.restore();
        notifyStub = stub(vscode.window, 'showInformationMessage').resolves('Select Kit' as any);
        const selectKitSpy = stub().resolves('My Kit');
        const configureTriggers: ConfigureTrigger[] = [];
        (ext as any).selectKit = selectKitSpy;
        (ext as any).configureExtensionInternal = async (trigger: ConfigureTrigger) => {
            configureTriggers.push(trigger);
            return { exitCode: 0 } as any;
        };

        await (ext as any).notifyMissingKit(project);

        expect(selectKitSpy.callCount).to.equal(1);
        expect(configureTriggers).to.deep.equal([]);
    });

    test('prompts not suppressed when the startup flow is not running (explicit configure path)', async () => {
        const project = makeProject(tmpRoot, { configureOnOpen: true, useCMakePresets: true, configurePreset: undefined });
        const ext = makeExtensionManager();
        // No suppressStartupPrompt: an explicit CMake: Configure takes the modal path.

        const selectPresetSpy = stub().resolves('');
        (ext as any).selectConfigurePreset = selectPresetSpy;

        await (ext as any).ensureActiveConfigurePresetOrKit(project, false);

        // No notification: the modal picker was invoked directly instead.
        expect(notifyStub.callCount).to.equal(0);
        expect(selectPresetSpy.callCount).to.equal(1);
    });
});
