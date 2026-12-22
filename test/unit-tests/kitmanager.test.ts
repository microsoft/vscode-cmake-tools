/* eslint-disable no-unused-expressions */
import { readKitsFile, getShellScriptEnvironment, effectiveKitEnvironment } from '@cmt/kits/kit';
import { expect } from '@test/util';
import * as path from 'path';
import paths from '@cmt/paths';
import { fs } from '@cmt/pr';
import { EnvironmentUtils } from '@cmt/environmentVariables';
import { CMakeProject } from '@cmt/cmakeProject';
import { ConfigurationReader } from '@cmt/config';
import { KitsController } from '@cmt/kits/kitsController';
import rollbar from '@cmt/rollbar';
import * as sinon from 'sinon';
import * as vscode from 'vscode';

const here = __dirname;
function getTestResourceFilePath(filename: string): string {
    return path.normalize(path.join(here, '../../../test/unit-tests', filename));
}

// for safety, ensure we reset the state of the process.env after every test since we're manipulating it in this suite.
const env = EnvironmentUtils.create(process.env);

suite('Kits test', () => {
    teardown(() => {
        process.env = env;
    });

    suite('Additional kit files', () => {
        const kitFile = getTestResourceFilePath('test_kit.json');
        let config: ConfigurationReader;
        let controller: KitsController;
        let watch: sinon.SinonStub;
        let expandFiles: sinon.SinonStub;
        let takePromise: sinon.SinonSpy;

        setup(async () => {
            const folder = vscode.workspace.workspaceFolders![0];
            config = ConfigurationReader.create(folder);
            config.updatePartial({ additionalKits: [] }, false);
            expandFiles = sinon.stub().callsFake(async () => config.additionalKits);
            watch = sinon.stub(vscode.workspace, 'createFileSystemWatcher').callsFake(() => ({
                onDidChange: sinon.spy(),
                onDidCreate: sinon.spy(),
                onDidDelete: sinon.spy(),
                dispose: sinon.spy()
            }) as any);
            takePromise = sinon.spy(rollbar, 'takePromise');
            sinon.stub(KitsController, 'readUserKits').resolves();
            controller = await KitsController.init({
                workspaceFolder: folder,
                workspaceContext: { folder, config },
                getExpansionOptions: async () => ({ vars: {} }),
                getExpandedAdditionalKitFiles: expandFiles as CMakeProject['getExpandedAdditionalKitFiles']
            } as CMakeProject);
        });

        teardown(() => {
            controller.dispose();
            config.dispose();
            sinon.restore();
        });

        async function setAdditionalKits(files: string[]) {
            config.updatePartial({ additionalKits: files });
            await config.getSettingsChangePromise();
        }

        function watcherOf(file: string) {
            return watch.getCalls().find(call => call.args[0].pattern === path.basename(file))!.returnValue;
        }

        // Reports an edit of the file and returns the promise of the reread.
        function edit(file: string): Promise<void> {
            watcherOf(file).onDidChange.firstCall.args[0]();
            return takePromise.lastCall.args[2];
        }

        // Makes the next lookup of the additional kit files wait until it is released.
        function holdNextLookup() {
            let release!: (files: string[]) => void;
            const files = new Promise<string[]>(resolve => release = resolve);
            const started = new Promise<void>(resolve => expandFiles.onCall(expandFiles.callCount).callsFake(() => {
                resolve();
                return files;
            }));
            return { started, release };
        }

        test('Watches a file added after startup until it is removed', async () => {
            await setAdditionalKits([kitFile]);
            expect(controller.additionalKits).to.not.be.empty;

            const readKits = sinon.spy(controller, 'readKits');
            await edit(kitFile);
            expect(readKits.calledOnce).to.be.true;

            await setAdditionalKits([]);
            expect(watcherOf(kitFile).dispose.calledOnce).to.be.true;
            expect(watch.firstCall.returnValue.dispose.calledOnce).to.be.true;
        });

        test('Applies a settings change after a file event that is still being read', async () => {
            await setAdditionalKits([kitFile]);
            const lookup = holdNextLookup();
            const reread = edit(kitFile);
            await lookup.started;

            const change = setAdditionalKits([]);
            await Promise.race([change, new Promise(resolve => setTimeout(resolve, 100))]);
            lookup.release([kitFile]);
            await Promise.all([reread, change]);
            expect(controller.additionalKits).to.be.empty;
        });

        test('Stops watching and reading files once disposed', async () => {
            const readKits = sinon.spy(controller, 'readKits');
            const lookup = holdNextLookup();
            const change = setAdditionalKits([kitFile]);
            await lookup.started;
            const reread = edit('cmake-kits.json');

            controller.dispose();
            lookup.release([kitFile]);
            await Promise.all([reread, change]);
            expect(watch.calledOnce).to.be.true;
            expect(readKits.called).to.be.false;

            expandFiles.resetHistory();
            await setAdditionalKits([]);
            expect(expandFiles.called).to.be.false;
        });
    });

    test('Test load of kit from test file', async () => {
        const kits = await readKitsFile(getTestResourceFilePath('test_kit.json'));
        expect(kits).to.not.be.undefined;
        const names = kits!.map(k => k.name);
        expect(names).to.deep.eq([
            'CompilerKit 1',
            'CompilerKit 2',
            'CompilerKit 3 with PreferredGenerator',
            'ToolchainKit 1',
            'ToolchainKit 2',
            'ToolchainKit 3',
            'ToolchainKit 4',
            'VSCode Kit 1',
            'VSCode Kit 2'
        ]);
    });

    test('Test use of env var in toolchain kit specified from test file', async () => {
        process.env.CMAKE_TOOLS_TEST_SOME_ENV_VAR = "Test";
        const kits = await readKitsFile(getTestResourceFilePath('test_kit.json'));
        expect(kits).to.not.be.undefined;

        expect(kits!.filter(k => k.name === "ToolchainKit 2")[0].toolchainFile).to.eq("Test/toolchain.cmake");
        expect(kits!.filter(k => k.name === "ToolchainKit 3")[0].toolchainFile).to.eq("test-project-without-cmakelists/toolchain.cmake");
        expect(kits!.filter(k => k.name === "ToolchainKit 4")[0].toolchainFile).to.eq("test-project-without-cmakelists/Test/toolchain.cmake");
    });

    test('Test load env vars from shell script with spaces and shell metacharacters in its path', async () => {
        const fname_extension = process.platform === 'win32' ? 'bat' : 'sh';
        const fname = `cmake kit & test-${Math.random().toString()}.${fname_extension}`;
        const script_path = path.join(paths.tmpDir, fname);
        // generate a file with test batch / shell script that sets two env vars
        if (process.platform === 'win32') {
            await fs.writeFile(script_path, `set "TESTVAR12=abc"\r\nset "TESTVAR13=cde"`);
        } else {
            await fs.writeFile(script_path, `export "TESTVAR12=abc"\nexport "TESTVAR13=cde"`);
        }

        const kit = { name: "Test Kit 1", environmentSetupScript: script_path, isTrusted: true };
        const env_vars = await getShellScriptEnvironment(kit);
        await fs.unlink(script_path);
        expect(env_vars).to.not.be.undefined;

        if (env_vars) {
            const env_vars_arr = Array.from(Object.entries(env_vars));
            // must contain all env vars, not only the ones we defined!
            expect(env_vars_arr.length).to.be.greaterThan(2);
            expect(env_vars_arr).to.deep.include(['TESTVAR12', 'abc']);
            expect(env_vars_arr).to.deep.include(['TESTVAR13', 'cde']);
        }
    });

    test('Test load env vars from shell script with arguments', async () => {
        const fname_extension = process.platform === 'win32' ? 'bat' : 'sh';
        const fname = `cmake-kit-test-${Math.random().toString()}.${fname_extension}`;
        const script_path = path.join(paths.tmpDir, fname);
        // generate a file with test batch / shell script that sets two env vars
        if (process.platform === 'win32') {
            await fs.writeFile(script_path, `set "TESTVAR12=%~1"\r\nset "TESTVAR13=%~2"`);
        } else {
            await fs.writeFile(script_path, `export "TESTVAR12=$1"\nexport "TESTVAR13=$2"`);
        }

        const kit = { name: "Test Kit 2", environmentSetupScript: `"${script_path}" abc cde`, isTrusted: true };
        const env_vars = await getShellScriptEnvironment(kit);
        await fs.unlink(script_path);
        expect(env_vars).to.not.be.undefined;

        if (env_vars) {
            const env_vars_arr = Array.from(Object.entries(env_vars));
            // must contain all env vars, not only the ones we defined!
            expect(env_vars_arr.length).to.be.greaterThan(2);
            expect(env_vars_arr).to.deep.include(['TESTVAR12', 'abc']);
            expect(env_vars_arr).to.deep.include(['TESTVAR13', 'cde']);
        }
    });

    test('Test environmentVariables expand using environmentSetupScript output', async () => {
        const fname_extension = process.platform === 'win32' ? 'bat' : 'sh';
        const fname = `cmake-kit-test-${Math.random().toString()}.${fname_extension}`;
        const script_path = path.join(paths.tmpDir, fname);
        const pathSeparator = process.platform === 'win32' ? ';' : ':';
        const basePath = process.platform === 'win32' ? 'C:\\base-path' : '/base-path';
        const scriptPath = process.platform === 'win32' ? 'C:\\script-path' : '/script-path';
        const appendedPath = process.platform === 'win32' ? 'C:\\env-var-path' : '/env-var-path';

        process.env.PATH = basePath;

        if (process.platform === 'win32') {
            await fs.writeFile(script_path, `set "PATH=${scriptPath};%PATH%"`);
        } else {
            await fs.writeFile(script_path, `export PATH="${scriptPath}:$PATH"`);
        }

        const kit = {
            name: 'Test Kit 3',
            environmentSetupScript: script_path,
            environmentVariables: {
                PATH: `\${env:PATH}${pathSeparator}${appendedPath}`
            },
            isTrusted: true
        };

        const setupOnlyKit = {
            name: 'Test Kit 3 setup-only',
            environmentSetupScript: script_path,
            isTrusted: true
        };

        const setup_env_vars = await getShellScriptEnvironment(setupOnlyKit);
        expect(setup_env_vars).to.not.be.undefined;

        const env_vars = await effectiveKitEnvironment(kit);
        await fs.unlink(script_path);

        const normalizePathList = (value: string | undefined): string[] => {
            expect(value).to.not.eq(undefined);
            const parts = (value ?? '').split(pathSeparator);
            if (process.platform !== 'win32') {
                return parts;
            }

            // cmd/set can emit PATH entries with different slash and drive-letter casing.
            return parts.map(part => path.win32.normalize(part).toLowerCase());
        };

        expect(normalizePathList(setup_env_vars?.PATH)).to.deep.eq(normalizePathList(`${scriptPath}${pathSeparator}${basePath}`));
        expect(normalizePathList(env_vars.PATH)).to.deep.eq(normalizePathList(`${scriptPath}${pathSeparator}${basePath}${pathSeparator}${appendedPath}`));
    });
});
