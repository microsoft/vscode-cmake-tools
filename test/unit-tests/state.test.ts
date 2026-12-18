import { StateManager } from '@cmt/state';
import { DefaultExtensionContext } from '@test/helpers/vscodefake/extensioncontext';
import { expect } from '@test/util';
import * as sinon from 'sinon';
import * as vscode from 'vscode';

suite('State manager', () => {
    const folder: vscode.WorkspaceFolder = { uri: vscode.Uri.file('/code'), name: 'code', index: 0 };
    const key = (name: string) => folder.uri.fsPath + name;
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    test('Local windows keep folder selections in globalState under the folder path', async () => {
        sandbox.stub(vscode.env, 'remoteName').value(undefined);
        const context = new DefaultExtensionContext();
        await context.globalState.update(key('activeKitName'), 'Saved kit');
        const state = new StateManager(context, folder);

        expect(state.getActiveKitName('code', false)).to.eq('Saved kit');
        await state.setDefaultBuildTarget('code', 'example', false);
        await state.setLaunchTargetName('lib', 'tool', true);
        expect(context.globalState.get(key('activeBuildTarget'))).to.eq('example');
        expect(context.globalState.get(key('lib launchTargetName'))).to.eq('tool');
        expect(context.workspaceState.keys()).to.be.empty;
    });

    test('A remote window starts without the folder selections saved under the same path', async () => {
        sandbox.stub(vscode.env, 'remoteName').value('dev-container');
        const container1 = new DefaultExtensionContext();
        // Saved by an earlier version, a local window, or another remote with a folder at the same path
        await container1.globalState.update(key('activeBuildTarget'), 'example_2');
        await container1.globalState.update(key('launchTargetName'), 'example_2');
        await container1.globalState.update(key('activeKitName'), 'Other kit');
        await container1.globalState.update(key('activeVariantSettings'), [['buildType', 'release']]);
        await container1.globalState.update(key('configurePresetName'), 'other-preset');
        await container1.globalState.update(key('buildPreset for other-preset'), 'other-build');
        const state1 = new StateManager(container1, folder);

        expect(state1.getDefaultBuildTarget('code', false)).to.be.null;
        expect(state1.getLaunchTargetName('code', false)).to.be.null;
        expect(state1.getActiveKitName('code', false)).to.be.null;
        expect(state1.getActiveVariantSettings('code', false)).to.be.null;
        expect(state1.getConfigurePresetName('code', false)).to.be.null;
        expect(state1.getBuildPresetName('code', 'other-preset', false)).to.be.null;

        const container2 = new DefaultExtensionContext();
        container2.globalState = container1.globalState;
        const state2 = new StateManager(container2, folder);
        await state1.setDefaultBuildTarget('code', 'example', false);
        await state2.setDefaultBuildTarget('code', 'example_3', false);
        expect(state1.getDefaultBuildTarget('code', false)).to.eq('example');
        expect(state2.getDefaultBuildTarget('code', false)).to.eq('example_3');
        expect(container1.globalState.get(key('activeBuildTarget'))).to.eq('example_2');
    });
});
