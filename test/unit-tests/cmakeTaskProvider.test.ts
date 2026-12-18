import { expect } from '@test/util';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { activeProjectBelongsToFolder, CMakeTaskProvider, CommandType, CustomBuildTaskTerminal } from '@cmt/cmakeTaskProvider';

function projectStub(workspaceFolderPath: string): any {
    return {
        workspaceFolder: {
            uri: vscode.Uri.file(workspaceFolderPath)
        }
    };
}

function workspaceFolderStub(workspaceFolderPath: string): vscode.WorkspaceFolder {
    return { uri: vscode.Uri.file(workspaceFolderPath) } as any as vscode.WorkspaceFolder;
}

// Regression tests for #4512: a `cmake` task must honor the active project, not always fall back
// to the folder's first project.
suite('CMake task provider active-project selection (#4512)', () => {
    test('prefers the active project when it belongs to the task workspace folder', () => {
        const folder = process.platform === 'win32' ? 'C:\\ws' : '/ws';
        const activeProject = projectStub(folder);

        expect(activeProjectBelongsToFolder(activeProject, workspaceFolderStub(folder))).to.be.true;
    });

    suite('Refresh Tests task provider', () => {
        test('leaves preset out of the generated template in presets mode', async () => {
            const folder = vscode.workspace.workspaceFolders![0];
            const task = await CMakeTaskProvider.provideTask('refreshTests' as CommandType, folder, true, undefined, 'unused');
            expect(task.definition).not.to.have.own.property('preset');
        });

        test('closing the terminal reports failure, not a later discovery success', async () => {
            const terminal = new CustomBuildTaskTerminal('refreshTests', []);
            let started!: () => void;
            let finish!: (code: number) => void;
            const discoveryStarted = new Promise<void>(resolve => {
                started = resolve;
            });
            const discovery = new Promise<number>(resolve => {
                finish = resolve;
            });
            sinon.stub(terminal as any, 'getProject').resolves({
                useCMakePresets: false,
                refreshTests: () => {
                    started();
                    return discovery;
                }
            });
            const codes: number[] = [];
            const listener = terminal.onDidClose(code => codes.push(code));
            try {
                const run = terminal.open(undefined);
                expect(await Promise.race([discoveryStarted.then(() => true), run.then(() => false)])).to.eq(true);
                await terminal.close();
                finish(0);
                await run;
                expect(codes).to.deep.equal([-1]);
            } finally {
                listener.dispose();
            }
        });
    });

    test('falls back when the active project belongs to a different workspace folder', () => {
        const activeFolder = process.platform === 'win32' ? 'C:\\ws-a' : '/ws-a';
        const taskFolder = process.platform === 'win32' ? 'C:\\ws-b' : '/ws-b';
        const activeProject = projectStub(activeFolder);

        expect(activeProjectBelongsToFolder(activeProject, workspaceFolderStub(taskFolder))).to.be.false;
    });

    test('falls back when there is no active project', () => {
        const folder = process.platform === 'win32' ? 'C:\\ws' : '/ws';

        expect(activeProjectBelongsToFolder(undefined, workspaceFolderStub(folder))).to.be.false;
    });

    test('matches folders that differ only by path normalization', () => {
        // Same folder expressed with a different separator / drive-letter casing should still match.
        const projectFolder = process.platform === 'win32' ? 'c:/ws/proj/..' : '/ws/proj/..';
        const taskFolder = process.platform === 'win32' ? 'C:\\ws' : '/ws';
        const activeProject = projectStub(projectFolder);

        expect(activeProjectBelongsToFolder(activeProject, workspaceFolderStub(taskFolder))).to.be.true;
    });
});
