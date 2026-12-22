/* eslint-disable no-unused-expressions */
import { CMakeProject } from '@cmt/cmakeProject';
import { DefaultEnvironment, expect, getFirstSystemKit } from '@test/util';
//import sinon = require('sinon');
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

suite('Debug/Launch interface', () => {
    let cmakeProject: CMakeProject;
    let testEnv: DefaultEnvironment;

    setup(async function (this: Mocha.Context) {
        this.timeout(100000);

        testEnv = new DefaultEnvironment('test/end-to-end-tests/successful-build/project-folder', 'build', 'output.txt');
        cmakeProject = await CMakeProject.create(testEnv.wsContext, "${workspaceFolder}/");
        await cmakeProject.setKit(await getFirstSystemKit());
        testEnv.projectFolder.buildDirectory.clear();
        expect((await cmakeProject.build()).exitCode).to.be.eq(0);
    });

    teardown(async function (this: Mocha.Context) {
        this.timeout(30000);
        await cmakeProject.asyncDispose();
        testEnv.teardown();
    });

    test('Test buildTargetName for use in other extensions or launch.json', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        expect(await cmakeProject.buildTargetName()).to.be.eq(await cmakeProject.allTargetName);

        await cmakeProject.setDefaultTarget(executablesTargets[0].name);
        expect(await cmakeProject.buildTargetName()).to.be.eq(executablesTargets[0].name);
    });

    test('Test launchTargetPath for use in other extensions or launch.json', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        expect(await cmakeProject.launchTargetPath()).to.be.eq(executablesTargets[0].path);
    });

    test('Test launchTargetDirectory for use in other extensions or launch.json', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        expect(await cmakeProject.launchTargetDirectory()).to.be.eq(path.dirname(executablesTargets[0].path));
    });

    test('Test launchTargetFilename for use in other extensions or launch.json', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        expect(await cmakeProject.launchTargetFilename()).to.be.eq(path.basename(executablesTargets[0].path));
    });

    test('Test launchTargetNameForSubstitution for use in other extensions or launch.json', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        expect(await cmakeProject.launchTargetNameForSubstitution()).to.be.eq(path.parse(executablesTargets[0].path).name);
    });

    test('Test getLaunchTargetPath for use in other extensions or launch.json', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        expect(await cmakeProject.getLaunchTargetPath()).to.be.eq(executablesTargets[0].path);
    });

    test('Test getLaunchTargetDirectory for use in other extensions or launch.json', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        expect(await cmakeProject.getLaunchTargetDirectory()).to.be.eq(path.dirname(executablesTargets[0].path));
    });

    test('Test getLaunchTargetFilename for use in other extensions or launch.json', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        expect(await cmakeProject.getLaunchTargetFilename()).to.be.eq(path.basename(executablesTargets[0].path));
    });

    test('Test getLaunchTargetName for use in other extensions or launch.json', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        expect(await cmakeProject.getLaunchTargetName()).to.be.eq(path.parse(executablesTargets[0].path).name);
    });

    test('Test launchTargetPath with explicit targetName resolves correct path', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        const targetName = executablesTargets[0].name;
        expect(await cmakeProject.launchTargetPath(targetName)).to.be.eq(executablesTargets[0].path);
    });

    test('Test launchTargetPath with explicit targetName does NOT change active target', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        // Clear any existing launch target by not setting one
        const beforeTarget = await cmakeProject.getCurrentLaunchTarget();

        // Resolve a named target
        await cmakeProject.launchTargetPath(executablesTargets[0].name);

        // Active target should remain unchanged
        const afterTarget = await cmakeProject.getCurrentLaunchTarget();
        expect(afterTarget).to.deep.eq(beforeTarget);
    });

    test('Test getLaunchTargetPath with explicit targetName resolves correct path', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        const targetName = executablesTargets[0].name;
        expect(await cmakeProject.getLaunchTargetPath(targetName)).to.be.eq(executablesTargets[0].path);
    });

    test('Test launchTargetPath with invalid targetName returns null', async () => {
        expect(await cmakeProject.launchTargetPath('nonexistent_target')).to.be.null;
    });

    test('Test getLaunchTargetPath with invalid targetName returns null', async () => {
        expect(await cmakeProject.getLaunchTargetPath('nonexistent_target')).to.be.null;
    });

    test('Test launchTargetDirectory with explicit targetName', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        const targetName = executablesTargets[0].name;
        expect(await cmakeProject.launchTargetDirectory(targetName)).to.be.eq(path.dirname(executablesTargets[0].path));
    });

    test('Test launchTargetFilename with explicit targetName', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        const targetName = executablesTargets[0].name;
        expect(await cmakeProject.launchTargetFilename(targetName)).to.be.eq(path.basename(executablesTargets[0].path));
    });

    test('Test launchTargetNameForSubstitution with explicit targetName', async () => {
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        const targetName = executablesTargets[0].name;
        expect(await cmakeProject.launchTargetNameForSubstitution(targetName)).to.be.eq(path.parse(executablesTargets[0].path).name);
    });

    test('Test build on launch with explicit targetName honors buildBeforeRun', async () => {
        testEnv.config.updatePartial({ buildBeforeRun: true });

        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        const targetName = executablesTargets[0].name;
        const launchProgramPath = await cmakeProject.launchTargetPath(targetName);
        expect(launchProgramPath).to.be.not.null;
        const validPath: string = launchProgramPath!;

        // Remove the binary
        fs.unlinkSync(validPath);
        expect(fs.existsSync(validPath)).to.be.false;

        // buildBeforeRun should rebuild it
        await cmakeProject.launchTargetPath(targetName);
        expect(fs.existsSync(validPath)).to.be.true;
    }).timeout(60000);

    test('Test build on launch with explicit targetName skips build when disabled', async () => {
        testEnv.config.updatePartial({ buildBeforeRun: false });

        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);

        const targetName = executablesTargets[0].name;
        const launchProgramPath = await cmakeProject.launchTargetPath(targetName);
        expect(launchProgramPath).to.be.not.null;
        const validPath: string = launchProgramPath!;

        // Remove the binary
        fs.unlinkSync(validPath);
        expect(fs.existsSync(validPath)).to.be.false;

        // buildBeforeRun is off, so it should NOT rebuild
        await cmakeProject.launchTargetPath(targetName);
        expect(fs.existsSync(validPath)).to.be.false;
    }).timeout(60000);

    test('Test build on launch (default)', async () => {
        testEnv.config.updatePartial({ buildBeforeRun: undefined });

        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);
        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        const launchProgramPath = await cmakeProject.launchTargetPath();
        expect(launchProgramPath).to.be.not.null;
        const validPath: string = launchProgramPath!;

        // Check that the compiled files does not exist
        fs.unlinkSync(validPath);
        expect(fs.existsSync(validPath)).to.be.false;

        // Check that the 'get' version does not rebuild the target
        await cmakeProject.getLaunchTargetPath();
        expect(fs.existsSync(validPath)).to.be.false;

        // Check that the original version does rebuild the target
        await cmakeProject.launchTargetPath();
        expect(fs.existsSync(validPath)).to.be.false;
    }).timeout(60000);

    test('Test build on launch on by config', async () => {
        testEnv.config.updatePartial({ buildBeforeRun: true });

        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);
        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        const launchProgramPath = await cmakeProject.launchTargetPath();
        expect(launchProgramPath).to.be.not.null;
        const validPath: string = launchProgramPath!;

        // Check that the compiled files does not exist
        fs.unlinkSync(validPath);
        expect(fs.existsSync(validPath)).to.be.false;

        await cmakeProject.launchTargetPath();

        // Check that it is compiled as a new file
        expect(fs.existsSync(validPath)).to.be.true;
    }).timeout(60000);

    test('Test build on launch off by config', async () => {
        testEnv.config.updatePartial({ buildBeforeRun: false });

        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);
        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        const launchProgramPath = await cmakeProject.launchTargetPath();
        expect(launchProgramPath).to.be.not.null;
        const validPath: string = launchProgramPath!;

        // Check that the compiled files does not exist
        fs.unlinkSync(validPath);
        expect(fs.existsSync(validPath)).to.be.false;

        await cmakeProject.launchTargetPath();

        // Check that it is compiled as a new file
        expect(fs.existsSync(validPath)).to.be.false;
    }).timeout(60000);

    test('Test launch target substitutions of a single launch share one build', async () => {
        testEnv.config.updatePartial({ buildBeforeRun: true });

        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);
        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        const buildSpy = testEnv.sandbox.spy(cmakeProject, 'build');

        // VS Code resolves each substitution of a launch.json configuration separately.
        expect(await cmakeProject.launchTargetPath()).to.be.not.null;
        expect(await cmakeProject.launchTargetDirectory()).to.be.not.null;
        expect(await cmakeProject.launchTargetFilename()).to.be.not.null;

        expect(buildSpy.callCount).to.be.eq(1);
    }).timeout(60000);

    test('Test launching the target again right away builds again', async () => {
        testEnv.config.updatePartial({ buildBeforeRun: true });

        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);
        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        const buildSpy = testEnv.sandbox.spy(cmakeProject, 'build');
        const terminals: (vscode.Terminal | null)[] = [];

        try {
            // Every launch has to build, however soon it follows the previous one (#5132).
            terminals.push(await cmakeProject.launchTarget());
            expect(terminals[0]).to.be.not.null;
            expect(buildSpy.callCount).to.be.eq(1);

            terminals.push(await cmakeProject.launchTarget());
            expect(terminals[1]).to.be.not.null;
            expect(buildSpy.callCount).to.be.eq(2);
        } finally {
            terminals.forEach(terminal => terminal?.dispose());

            // Needed to ensure things get disposed
            await new Promise((resolve) => setTimeout(resolve, 3000));
        }
    }).timeout(60000);

    test('Test launch target substitution builds again right after launching the target', async () => {
        testEnv.config.updatePartial({ buildBeforeRun: true });

        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);
        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        const buildSpy = testEnv.sandbox.spy(cmakeProject, 'build');
        let terminal: vscode.Terminal | null = null;

        try {
            terminal = await cmakeProject.launchTarget();
            expect(terminal).to.be.not.null;
            expect(buildSpy.callCount).to.be.eq(1);

            // A launch through the substitutions must not reuse what a previous launch command
            // prepared: the build preset or the sources may have changed since then.
            expect(await cmakeProject.launchTargetPath()).to.be.not.null;
            expect(buildSpy.callCount).to.be.eq(2);
        } finally {
            terminal?.dispose();

            // Needed to ensure things get disposed
            await new Promise((resolve) => setTimeout(resolve, 3000));
        }
    }).timeout(60000);

    test('Test launch target substitution builds again after a document is saved', async () => {
        testEnv.config.updatePartial({ buildBeforeRun: true });

        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);
        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        const buildSpy = testEnv.sandbox.spy(cmakeProject, 'build');

        const launchProgramPath = await cmakeProject.launchTargetPath();
        expect(launchProgramPath).to.be.not.null;
        expect(buildSpy.callCount).to.be.eq(1);

        // Save an edit. The file lives in the build directory so the project sources stay untouched.
        const savedFile = path.join(path.dirname(launchProgramPath!), 'saved-document.txt');
        fs.writeFileSync(savedFile, '');
        const document = await vscode.workspace.openTextDocument(savedFile);
        const edit = new vscode.WorkspaceEdit();
        edit.insert(document.uri, new vscode.Position(0, 0), 'edited');
        expect(await vscode.workspace.applyEdit(edit)).to.be.true;
        expect(await document.save()).to.be.true;

        // The saved edit must not be ignored, even though the previous launch was moments ago.
        expect(await cmakeProject.launchTargetPath()).to.be.eq(launchProgramPath);
        expect(buildSpy.callCount).to.be.eq(2);
    }).timeout(60000);

    test('Test launch target', async () => {
        testEnv.config.updatePartial({ buildBeforeRun: false });

        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.not.eq(0);
        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        const launchProgramPath = await cmakeProject.launchTargetPath();
        expect(launchProgramPath).to.be.not.null;

        // Remove file if exists
        const createdFileOnExecution = path.join(path.dirname(launchProgramPath!), 'test.txt');
        if (fs.existsSync(createdFileOnExecution)) {
            fs.unlinkSync(createdFileOnExecution);
        }

        const terminal = await cmakeProject.launchTarget();
        expect(terminal).to.be.not.null;

        try {
            // Use creationOptions.name — terminal.name may be dynamically
            // overridden by the shell process title in newer VS Code versions.
            expect(terminal!.creationOptions.name).to.eq(`CMake/Launch - ${executablesTargets[0].name}`);

            const start = new Date();
            // Poll for the launched executable's output file rather than waiting a single fixed
            // interval: on loaded CI runners the launch terminal and process startup can take
            // longer than a few seconds, which made the previous fixed 3s wait racy and flaky on
            // Windows. We still assert the file must appear, just within a more tolerant window.
            let exists = false;
            const timeoutMs = 15000;
            while ((new Date().getTime() - start.getTime()) < timeoutMs) {
                if (fs.existsSync(createdFileOnExecution)) {
                    exists = true;
                    break;
                }
                await new Promise(resolve => setTimeout(resolve, 250));
            }

            const elapsed = (new Date().getTime() - start.getTime()) / 1000;
            console.log(`Waited ${elapsed} seconds for output file to appear`);

            // Check that it is compiled as a new file
            expect(exists).to.be.true;
        } finally {
            terminal?.dispose();

            // Needed to ensure things get disposed
            await new Promise((resolve) => setTimeout(resolve, 3000));
        }
    }).timeout(60000);

    test('Test launch same target multiple times when newTerminal run is enabled', async () => {
        testEnv.config.updatePartial({
            buildBeforeRun: false,
            launchBehavior: "newTerminal"
        });

        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);
        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        const launchProgramPath = await cmakeProject.launchTargetPath();
        expect(launchProgramPath).to.be.not.null;

        // Remove file if exists
        const createdFileOnExecution = path.join(
            path.dirname(launchProgramPath!),
            "test.txt"
        );
        if (fs.existsSync(createdFileOnExecution)) {
            fs.unlinkSync(createdFileOnExecution);
        }

        const term1 = await cmakeProject.launchTarget();
        expect(term1).to.be.not.null;
        const term1Pid = await term1?.processId;

        const term2 = await cmakeProject.launchTarget();
        expect(term2).to.be.not.null;

        try {
            // Use creationOptions.name — terminal.name may be dynamically
            // overridden by the shell process title in newer VS Code versions.
            expect(term2!.creationOptions.name).to.eq(
                `CMake/Launch - ${executablesTargets[0].name}`
            );

            const term2Pid = await term2?.processId;
            expect(term1Pid).to.not.eq(term2Pid);
        } finally {
            term1?.dispose();
            term2?.dispose();

            // Needed to ensure things get disposed
            await new Promise((resolve) => setTimeout(resolve, 3000));
        }
    }).timeout(60000);

    test('Test launch same target multiple times when newTerminal run is disabled', async () => {
        testEnv.config.updatePartial({
            buildBeforeRun: false,
            launchBehavior: "reuseTerminal"
        });

        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.be.not.eq(0);
        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        const launchProgramPath = await cmakeProject.launchTargetPath();
        expect(launchProgramPath).to.be.not.null;

        // Remove file if exists
        const createdFileOnExecution = path.join(
            path.dirname(launchProgramPath!),
            "test.txt"
        );
        if (fs.existsSync(createdFileOnExecution)) {
            fs.unlinkSync(createdFileOnExecution);
        }

        const term1 = await cmakeProject.launchTarget();
        expect(term1).to.be.not.null;
        const term1Pid = await term1?.processId;

        const term2 = await cmakeProject.launchTarget();
        expect(term2).to.be.not.null;

        const term2Pid = await term2?.processId;
        expect(term1Pid).to.eq(term2Pid);
        term1?.dispose();
        term2?.dispose();

        // Needed to ensure things get disposed
        await new Promise((resolve) => setTimeout(resolve, 3000));
    }).timeout(60000);

    // --- cmake.launchConfig regression / new-feature coverage (issue #4904) ---

    test('launchConfig empty object falls through to legacy launch path', async () => {
        // Regression: VS Code materializes object settings as `{}`. The launch
        // path must gate on `task` / `program` field presence, NOT on object
        // truthiness, otherwise a stray `"cmake.launchConfig": {}` would break
        // every user's launch button.
        testEnv.config.updatePartial({ buildBeforeRun: false, launchConfig: {} });

        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.not.eq(0);
        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        const terminal = await cmakeProject.launchTarget();
        try {
            expect(terminal).to.be.not.null;
            expect(terminal!.creationOptions.name).to.eq(`CMake/Launch - ${executablesTargets[0].name}`);
        } finally {
            terminal?.dispose();
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
    }).timeout(60000);

    test('launchConfig.program routes through createTerminal lifecycle', async () => {
        // When `program` is set, we still need a `Terminal` back (so callers
        // and `cmake.launchBehavior` keep working) and the terminal name should
        // follow the existing `CMake/Launch - <target>` convention because we
        // reuse the createTerminal lifecycle.
        const executablesTargets = await cmakeProject.executableTargets;
        expect(executablesTargets.length).to.not.eq(0);
        await cmakeProject.setLaunchTargetByName(executablesTargets[0].name);

        testEnv.config.updatePartial({
            buildBeforeRun: false,
            launchConfig: { program: executablesTargets[0].path }
        });

        const terminal = await cmakeProject.launchTarget();
        try {
            expect(terminal).to.be.not.null;
            expect(terminal!.creationOptions.name).to.eq(`CMake/Launch - ${executablesTargets[0].name}`);
        } finally {
            terminal?.dispose();
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
    }).timeout(60000);
});
