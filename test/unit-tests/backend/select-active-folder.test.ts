import { expect } from 'chai';
import * as path from 'path';
import { Uri } from 'vscode';
import { findProjectByFolder, findProjectForFile } from '@cmt/util';

/**
 * Tests for findProjectByFolder() from src/util.ts, which resolves the argument
 * of `cmake.selectActiveFolder`.
 *
 * Folder names are not unique: two workspace folders, or two source directories,
 * can both be called `armgcc`. The folder path tells them apart (issue #3538).
 */

function projectStub(folderPath: string, workspaceFolderPath: string = folderPath) {
    return { folderName: path.basename(folderPath), folderPath, workspaceFolder: { uri: { fsPath: workspaceFolderPath } } };
}

const root = process.platform === 'win32' ? 'C:\\ws' : '/ws';

suite('findProjectByFolder', () => {
    test('selects a project by path when another project has the same folder name', () => {
        const first = projectStub(path.join(root, 'projectC', 'armgcc'));
        const second = projectStub(path.join(root, 'projectD', 'armgcc'));

        expect(findProjectByFolder([first, second], second.folderPath)).to.equal(second);
    });

    test('still selects a project by folder name', () => {
        const first = projectStub(path.join(root, 'app'));
        const second = projectStub(path.join(root, 'lib'));

        expect(findProjectByFolder([first, second], 'lib')).to.equal(second);
    });

    test('selects the first project when several have the same folder name', () => {
        const first = projectStub(path.join(root, 'projectC', 'armgcc'));
        const second = projectStub(path.join(root, 'projectD', 'armgcc'));

        expect(findProjectByFolder([first, second], 'armgcc')).to.equal(first);
    });

    test('matches a path that differs only by normalization', () => {
        const first = projectStub(path.join(root, 'projectC', 'armgcc'));
        const second = projectStub(path.join(root, 'projectD', 'armgcc') + path.sep);

        expect(findProjectByFolder([first, second], path.join(root, 'projectD', 'armgcc', 'sub') + path.sep + '..')).to.equal(second);
    });

    test('compares the path case-insensitively only on Windows', () => {
        const project = projectStub(path.join(root, 'projectD', 'armgcc'));

        expect(findProjectByFolder([project], path.join(root, 'PROJECTD', 'armgcc'))).to.equal(process.platform === 'win32' ? project : undefined);
    });

    // A cmake.sourceDirectory array in a .code-workspace file is read by every
    // workspace folder. An entry that resolves to the same path in each folder,
    // such as an absolute path, then exists once per workspace folder.
    test('selects the copy owned by the workspace folder that contains the path', () => {
        const projectC = path.join(root, 'projectC');
        const projectD = path.join(root, 'projectD');
        const sourceDirs = [path.join(projectC, 'armgcc'), path.join(projectD, 'armgcc')];
        const copiesOfC = sourceDirs.map(dir => projectStub(dir, projectC));
        const copiesOfD = sourceDirs.map(dir => projectStub(dir, projectD));
        const projects = [...copiesOfC, ...copiesOfD];

        expect(findProjectByFolder(projects, sourceDirs[1])).to.equal(copiesOfD[1]);
        expect(findProjectByFolder(projects, sourceDirs[0])).to.equal(copiesOfC[0]);
    });

    test('selects the copy of the innermost workspace folder when workspace folders are nested', () => {
        const outer = root;
        const inner = path.join(root, 'projectD');
        const sourceDir = path.join(inner, 'armgcc');
        const outerCopy = projectStub(sourceDir, outer);
        const innerCopy = projectStub(sourceDir, inner);

        expect(findProjectByFolder([outerCopy, innerCopy], sourceDir)).to.equal(innerCopy);
        expect(findProjectByFolder([innerCopy, outerCopy], sourceDir)).to.equal(innerCopy);
    });

    test('does not treat a workspace folder as containing a sibling that starts with its name', () => {
        const app = path.join(root, 'app');
        const app2 = path.join(root, 'app2');
        const sourceDir = path.join(app2, 'armgcc');
        const appCopy = projectStub(sourceDir, app);
        const app2Copy = projectStub(sourceDir, app2);
        const otherCopy = projectStub(sourceDir, path.join(root, 'other'));

        expect(findProjectByFolder([appCopy, app2Copy], sourceDir)).to.equal(app2Copy);
        expect(findProjectByFolder([otherCopy, appCopy], sourceDir)).to.equal(otherCopy);
    });

    test('selects the copy of the workspace folder that is the path itself', () => {
        const sourceDir = path.join(root, 'b');
        const aCopy = projectStub(sourceDir, path.join(root, 'a'));
        const bCopy = projectStub(sourceDir, sourceDir);

        expect(findProjectByFolder([aCopy, bCopy], sourceDir)).to.equal(bCopy);
    });

    test('selects the copy of a workspace folder at the file system root', () => {
        const sourceDir = path.join(root, 'armgcc');
        const otherCopy = projectStub(sourceDir, path.join(root, 'other'));
        const rootCopy = projectStub(sourceDir, path.parse(root).root);

        expect(findProjectByFolder([otherCopy, rootCopy], sourceDir)).to.equal(rootCopy);
    });

    test('selects the first copy when no workspace folder contains the path', () => {
        const sourceDir = path.join(root, 'shared', 'armgcc');
        const first = projectStub(sourceDir, path.join(root, 'projectC'));
        const second = projectStub(sourceDir, path.join(root, 'projectD'));

        expect(findProjectByFolder([first, second], sourceDir)).to.equal(first);
    });

    test('still selects the first copy by folder name', () => {
        const projectC = path.join(root, 'projectC');
        const projectD = path.join(root, 'projectD');
        const sourceDir = path.join(projectD, 'armgcc');
        const first = projectStub(sourceDir, projectC);
        const second = projectStub(sourceDir, projectD);

        expect(findProjectByFolder([first, second], 'armgcc')).to.equal(first);
    });

    test('returns undefined when no project matches', () => {
        const project = projectStub(path.join(root, 'app'));

        expect(findProjectByFolder([project], path.join(root, 'other'))).to.be.undefined;
    });
});

suite('findProjectForFile', () => {
    const outer = projectStub(root);
    const child = projectStub(path.join(root, 'app'), root);
    const nested = projectStub(path.join(root, 'app', 'lib'), root);

    test('selects the innermost source directory regardless of configuration order', () => {
        const file = Uri.file(path.join(nested.folderPath, 'CMakeLists.txt'));
        expect(findProjectForFile([outer, child, nested], file)).to.equal(nested);
        expect(findProjectForFile([nested, outer, child], file)).to.equal(nested);
    });

    test('switches back to the parent for a file outside the nested source directory', () => {
        const file = Uri.file(path.join(child.folderPath, 'main.cpp'));
        expect(findProjectForFile([outer, child, nested], file)).to.equal(child);
    });

    test('does not match a sibling with the same name prefix', () => {
        const file = Uri.file(path.join(root, 'app2', 'main.cpp'));
        expect(findProjectForFile([outer, child], file)).to.equal(outer);
        expect(findProjectForFile([child, nested], file)).to.equal(undefined);
    });
});
