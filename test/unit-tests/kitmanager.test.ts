/* eslint-disable no-unused-expressions */
import { readKitsFile, getShellScriptEnvironment, effectiveKitEnvironment } from '@cmt/kits/kit';
import { expect } from '@test/util';
import * as path from 'path';
import paths from '@cmt/paths';
import { fs } from '@cmt/pr';
import { EnvironmentUtils } from '@cmt/environmentVariables';
import * as visualStudio from '@cmt/installs/visualStudio';
import * as sinon from 'sinon';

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

    test('Preserve setup script PATH alongside Visual Studio tool paths', async function () {
        if (process.platform !== 'win32') {
            this.skip();
        }

        const root = path.join(paths.tmpDir, `cmake-vs-kit-${Math.random()}`);
        const devBat = path.join(root, 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat');
        const setupBat = path.join(root, 'setup.bat');
        const developerPath = path.join(root, 'tools');
        const inheritedPath = path.join(root, 'inherited');
        const retainedPath = path.join(root, 'retained');
        const setupPath = path.join(root, 'Script & Tools');
        const secondSetupPath = path.join(root, 'runtime');
        const explicitPath = path.join(root, 'extra');
        const kit = { name: 'Test VS kit', visualStudio: 'test-vs', visualStudioArchitecture: 'x64', isTrusted: true };
        const pathEntries = (value?: string) => value?.split(path.delimiter).map(entry => path.normalize(entry)) ?? [];
        const sandbox = sinon.createSandbox();
        const originalPath = process.env.PATH;
        try {
            process.env.PATH = [path.join(paths.windows.SystemRoot!, 'System32'), inheritedPath, retainedPath].join(path.delimiter);
            await fs.mkdir_p(path.dirname(devBat));
            await fs.writeFile(devBat, `set "PATH=${developerPath};${retainedPath}"\r\nset "INCLUDE=developer"\r\n`);
            const scriptPaths = [setupPath, '', developerPath.toUpperCase(), '   ', secondSetupPath, setupPath.toUpperCase(), '%PATH%'];
            await fs.writeFile(setupBat, `set "PATH=${scriptPaths.join(path.delimiter)}"\r\nset "INCLUDE=setup"\r\n`);
            sandbox.stub(visualStudio, 'vsInstallations').resolves([{
                instanceId: kit.visualStudio,
                installationPath: root,
                installationVersion: '17.0',
                description: '',
                isPrerelease: false
            }]);

            const withoutSetup = await effectiveKitEnvironment(kit);
            const vsPaths = pathEntries(withoutSetup.PATH);
            expect(vsPaths[0]).to.eq(developerPath);

            const withSetup = await effectiveKitEnvironment({
                ...kit,
                environmentSetupScript: setupBat,
                environmentVariables: { PATH: `\${env:PATH}${path.delimiter}${explicitPath}` }
            });
            expect(pathEntries(withSetup.PATH)).to.deep.eq([...vsPaths, setupPath, secondSetupPath, explicitPath]);
            expect(withSetup.INCLUDE).to.eq('developer');
        } finally {
            if (originalPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = originalPath;
            }
            sandbox.restore();
            await fs.rmdir(root);
        }
    });
});
