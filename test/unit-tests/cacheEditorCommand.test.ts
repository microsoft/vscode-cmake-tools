import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { CMakeToolsExtensionExports, Version } from 'vscode-cmake-tools';
import { CMakeProject } from '@cmt/cmakeProject';
import { CMakeDriver } from '@cmt/drivers/cmakeDriver';

suite('Cache Editor save command', () => {
    test('persists a dirty cache entry only when its editor is active', async () => {
        const extension = vscode.extensions.getExtension<CMakeToolsExtensionExports>('ms-vscode.cmake-tools')!;
        const api = (await extension.activate()).getApi(Version.v5);
        const wrapper = await api.getProject(vscode.workspace.workspaceFolders![0].uri);
        const { project } = wrapper as unknown as { project: CMakeProject };

        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-cache-command-'));
        const cachePath = path.join(directory, 'CMakeCache.txt');
        const didDispose = new vscode.EventEmitter<void>();
        const messages = new vscode.EventEmitter<{ key: string; type: string; value: string }>();
        const panel = {
            active: false,
            title: 'CMake Cache Editor',
            webview: { html: '', onDidReceiveMessage: messages.event },
            onDidChangeViewState: () => new vscode.Disposable(() => {}),
            onDidDispose: didDispose.event
        };
        const sandbox = sinon.createSandbox();
        try {
            fs.writeFileSync(cachePath, 'MESSAGE:STRING=initial\n');
            sandbox.stub(project, 'getCMakeDriverInstance').resolves({ cachePath } as CMakeDriver);
            sandbox.stub(project, 'configureInternal').resolves();
            sandbox.stub(vscode.window, 'createWebviewPanel').returns(panel as unknown as vscode.WebviewPanel);
            sandbox.stub(vscode.window, 'showWarningMessage').resolves();

            expect(await project.editCacheUI()).to.equal(0);
            messages.fire({ key: 'MESSAGE', type: 'String', value: 'edited' });

            await vscode.commands.executeCommand('cmake.saveCacheUI');
            expect(fs.readFileSync(cachePath, 'utf8')).to.contain('MESSAGE:STRING=initial');

            panel.active = true;
            await vscode.commands.executeCommand('cmake.saveCacheUI');
            expect(fs.readFileSync(cachePath, 'utf8')).to.contain('MESSAGE:STRING=edited');
        } finally {
            didDispose.fire();
            didDispose.dispose();
            messages.dispose();
            sandbox.restore();
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});
