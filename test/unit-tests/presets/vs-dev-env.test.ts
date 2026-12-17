import { expect } from 'chai';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import * as visualStudio from '@cmt/installs/visualStudio';
import paths from '@cmt/paths';
import { ConfigurePreset, tryApplyVsDevEnv } from '@cmt/presets/preset';
import * as proc from '@cmt/proc';
import { fixPaths } from '@cmt/util';

suite('Visual Studio developer environment in always mode', () => {
    const sandbox = sinon.createSandbox();
    const workspace = path.join(__dirname, 'workspace');
    const customNinja = path.join(workspace, 'custom', 'bin', 'ninja.exe');
    const bundledNinja = path.join(workspace, 'VS', 'Ninja', 'ninja.exe');
    const vsPath = path.join(workspace, 'VS', 'MSVC');
    const where = path.join(workspace, 'Windows', 'where.exe');
    let execute: sinon.SinonStub;

    setup(() => {
        sandbox.stub(process, 'platform').value('win32');
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({ get: () => 'always' } as unknown as vscode.WorkspaceConfiguration);
        sandbox.stub(visualStudio, 'vsInstallations').resolves([{
            installationPath: path.join(workspace, 'VS'),
            installationVersion: '17.0.0',
            instanceId: 'vs',
            description: 'Visual Studio',
            isPrerelease: false
        }]);
        sandbox.stub(visualStudio, 'getVcVarsBatScript').resolves('vcvarsall.bat');
        sandbox.stub(visualStudio, 'varsForVSInstallation').resolves({ PATH: vsPath, CC: 'cl.exe' });
        sandbox.stub(paths, 'vsCMakePaths').resolves({ ninja: bundledNinja });
        execute = sandbox.stub(proc, 'execute').returns(searchResult(''));
        execute.withArgs('where.exe', ['where.exe']).returns(searchResult(`${where}\r\n`));
    });

    teardown(() => sandbox.restore());

    function searchResult(stdout: string): proc.Subprocess {
        return { child: undefined, result: Promise.resolve({ retc: stdout ? 0 : 1, stdout, stderr: '' }) };
    }

    test('loads the VS environment without adding Ninja when expanded PATH already provides it', async () => {
        const preset: ConfigurePreset = {
            name: 'custom',
            generator: 'Ninja',
            environment: { PATH: `${path.dirname(customNinja)};$penv{PATH}` }
        };
        execute.withArgs(where, ['ninja']).returns(searchResult(`${customNinja}\r\n`));

        await tryApplyVsDevEnv(preset, workspace, workspace);

        expect(preset.__parentEnvironment).to.include({ PATH: vsPath, CC: 'cl.exe' });
        expect(execute.withArgs(where, ['ninja']).firstCall.args[3]?.environment.PATH).to.equal(`${path.dirname(customNinja)};${fixPaths(process.env.PATH) ?? ''}`);
        expect(preset.environment?.PATH).to.equal(`${path.dirname(customNinja)};$penv{PATH}`);
    });

    test('appends bundled Ninja when a Ninja Multi-Config preset has no Ninja on PATH', async () => {
        const preset: ConfigurePreset = { name: 'missing', generator: 'Ninja Multi-Config' };

        await tryApplyVsDevEnv(preset, workspace, workspace);

        expect(preset.__parentEnvironment).to.include({ PATH: `${vsPath};${path.dirname(bundledNinja)}`, CC: 'cl.exe' });
        expect(execute.calledWith(where, ['ninja'])).to.equal(true);
    });

    test('appends bundled Ninja when the PATH probe is unavailable', async () => {
        const preset: ConfigurePreset = { name: 'no-probe', generator: 'Ninja' };
        execute.withArgs('where.exe', ['where.exe']).returns(searchResult(''));

        await tryApplyVsDevEnv(preset, workspace, workspace);

        expect(preset.__parentEnvironment).to.include({ PATH: `${vsPath};${path.dirname(bundledNinja)}`, CC: 'cl.exe' });
    });

    test('keeps the existing environment when the preset pins the build program', async () => {
        const preset: ConfigurePreset = {
            name: 'pinned',
            generator: 'Ninja',
            cacheVariables: { CMAKE_MAKE_PROGRAM: { type: 'FILEPATH', value: customNinja } }
        };

        await tryApplyVsDevEnv(preset, workspace, workspace);

        expect(preset.__parentEnvironment).to.include({ PATH: `${path.dirname(bundledNinja)};${vsPath}`, CC: 'cl.exe' });
        expect(execute.calledWith('where.exe', ['where.exe'])).to.equal(false);
    });

    for (const generator of ['NMake Makefiles', undefined]) {
        test(`keeps the existing environment for ${generator ?? 'a preset without a generator'}`, async () => {
            const preset: ConfigurePreset = { name: 'legacy', generator };

            await tryApplyVsDevEnv(preset, workspace, workspace);

            expect(preset.__parentEnvironment).to.include({ PATH: `${path.dirname(bundledNinja)};${vsPath}`, CC: 'cl.exe' });
            expect(execute.calledWith(where, ['ninja'])).to.equal(false);
        });
    }
});
