import { platformNormalizePath } from '@cmt/util';
import { expect } from '@test/util';
import * as path from 'path';
import * as vscode from 'vscode';

suite('Select active folder', () => {
    let initialFolderName: string;

    suiteSetup(async function (this: Mocha.Context) {
        this.timeout(100000);

        initialFolderName = await vscode.commands.executeCommand('cmake.activeFolderName') as string;
    });

    suiteTeardown(async function (this: Mocha.Context) {
        this.timeout(30000);

        await vscode.commands.executeCommand('cmake.selectActiveFolder', [initialFolderName]);
    });

    test('Select a project in a multi-project folder by its path', async () => {
        const folder = vscode.workspace.workspaceFolders![0].uri.fsPath;
        const subroot1 = path.join(folder, 'subroot1');
        const subroot2 = path.join(folder, 'subroot2');
        await vscode.commands.executeCommand('cmake.selectActiveFolder', ['subroot1']);
        expect(platformNormalizePath(await vscode.commands.executeCommand('cmake.activeFolderPath') as string)).to.eq(platformNormalizePath(subroot1));

        await vscode.commands.executeCommand('cmake.selectActiveFolder', [subroot2]);

        expect(platformNormalizePath(await vscode.commands.executeCommand('cmake.activeFolderPath') as string)).to.eq(platformNormalizePath(subroot2));
    }).timeout(100000);
});
