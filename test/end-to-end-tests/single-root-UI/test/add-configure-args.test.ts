import { expect } from 'chai';
import * as sinon from 'sinon';
import * as vscode from 'vscode';

suite('Add configure arguments', () => {
    const sandbox = sinon.createSandbox();
    const folder = vscode.workspace.workspaceFolders![0];
    const config = () => vscode.workspace.getConfiguration('cmake', folder.uri);
    const original = config().inspect<string[]>('configureArgs')?.workspaceValue;

    setup(async () => {
        await config().update('configureArgs', ['--trace'], vscode.ConfigurationTarget.Workspace);
    });

    teardown(async () => {
        sandbox.restore();
        await config().update('configureArgs', original, vscode.ConfigurationTarget.Workspace);
    });

    test('appends arguments in order and keeps quoted paths together', async () => {
        sandbox.stub(vscode.window, 'showInputBox').resolves('--debug-output -C "my files/cache.cmake"');
        await vscode.commands.executeCommand('cmake.addConfigureArgs');
        expect(config().get('configureArgs')).to.deep.equal(['--trace', '--debug-output', '-C', 'my files/cache.cmake']);
    });

    test('leaves the setting alone on cancel or whitespace', async () => {
        const input = sandbox.stub(vscode.window, 'showInputBox');
        input.onFirstCall().resolves(undefined);
        input.onSecondCall().resolves('   ');
        await vscode.commands.executeCommand('cmake.addConfigureArgs');
        await vscode.commands.executeCommand('cmake.addConfigureArgs');
        expect(config().get('configureArgs')).to.deep.equal(['--trace']);
    });
});
