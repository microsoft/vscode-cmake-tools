import { CMakeExecutable, getCMakeExecutableInformation } from '@cmt/cmakeExecutable';
import { ConfigureTrigger } from '@cmt/cmakeProject';
import { ConfigurationReader } from '@cmt/config';
import { CMakeFileApiDriver, CMakePreconditionProblemSolver } from '@cmt/drivers/drivers';
import { CMakeGenerator, Kit, SpecialKits } from '@cmt/kits/kit';
import { ConfigurePreset } from '@cmt/presets/preset';
import { ExecutionResult } from '@cmt/proc';
import { versionLess } from '@cmt/util';
import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import * as sinon from 'sinon';

import { makeCodeModelDriverTestsuite } from '@test/unit-tests/driver/driver-codemodel-tests';
import { makeDriverTestsuite } from '@test/unit-tests/driver/driver-test';

async function cmakeFileApiDriverFactory(cmake: CMakeExecutable, config: ConfigurationReader, kit: Kit | null, workspaceFolder: string, preconditionHandler: CMakePreconditionProblemSolver, preferredGenerators: CMakeGenerator[]) {
    const d: CMakeFileApiDriver = await CMakeFileApiDriver.create(cmake, config, workspaceFolder || "", false, false, kit, null, null, null, null, null, workspaceFolder, preconditionHandler, preferredGenerators);
    return d;
}

function driverSupportsCMake(cmake: CMakeExecutable) {
    return cmake.isFileApiModeSupported ?? false;
}

makeDriverTestsuite('FileAPI', cmakeFileApiDriverFactory, driverSupportsCMake);
makeCodeModelDriverTestsuite('FileAPI', cmakeFileApiDriverFactory, driverSupportsCMake);

suite('CMake File API toolchain snapshots', () => {
    test('only returns toolchains for the configured build directory and restores them after reload', async function () {
        const cmake = await getCMakeExecutableInformation(process.env.CMAKE_EXECUTABLE || 'cmake');
        if (!cmake.version || versionLess(cmake.version, '3.20')) {
            this.skip();
        }

        const compiler = path.resolve(__dirname, '../../../..', 'test', 'fakebin', `cross-compile-gcc${process.platform === 'win32' ? '.exe' : ''}`);
        expect(compiler).to.satisfy(fs.existsSync, `${compiler} not found. Run 'yarn pretest-buildfakebin'.`);
        const root = fs.mkdtempSync(path.join(__dirname, 'file-api-toolchains-'));
        const config = ConfigurationReader.create();
        const firstPreset: ConfigurePreset = {
            name: 'first',
            generator: 'Ninja',
            binaryDir: path.join(root, 'first'),
            cacheVariables: { CMAKE_CXX_COMPILER: { type: 'FILEPATH', value: compiler } }
        };
        const secondPreset: ConfigurePreset = { ...firstPreset, name: 'second', binaryDir: path.join(root, 'second') };
        let driver: CMakeFileApiDriver | undefined;

        try {
            fs.writeFileSync(path.join(root, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.20)\nproject(Toolchains LANGUAGES CXX)\n');
            const fileApi = await CMakeFileApiDriver.create(cmake, config, root, false, true, null, firstPreset, null, null, null, null, root, async () => true, []);
            driver = fileApi;
            const configure = async (label: string) => {
                expect((await fileApi.configure(ConfigureTrigger.runTests, [])).exitCode, label).to.equal(0);
                const compilerPath = fileApi.currentToolchains?.get('CXX')?.path;
                expect(compilerPath && path.normalize(compilerPath), label).to.equal(compiler);
            };

            await configure('initial configure');
            await fileApi.setConfigurePreset(secondPreset);
            expect(fileApi.currentToolchains, 'after switching build directories').to.equal(undefined);
            await configure('configure in the second build directory');

            // Changing generators in the same directory cleans the existing configuration.
            await fileApi.setConfigurePreset({ ...secondPreset, generator: 'Ninja Multi-Config' });
            expect(fileApi.currentToolchains, 'after cleaning the same build directory').to.equal(undefined);
            await configure('configure after cleaning');

            fs.rmSync(path.join(fileApi.binaryDir, '.cmake', 'api', 'v1', 'reply'), { recursive: true });
            await fileApi.doCacheConfigure();
            expect(fileApi.currentToolchains, 'after reloading without a File API reply').to.equal(undefined);
            await configure('configure after a missing reply');
        } finally {
            await driver?.asyncDispose();
            config.dispose();
            fs.rmSync(root, { recursive: true, force: true });
        }
    }).timeout(90000);
});

suite('CMake FileAPI build cancellation', () => {
    test('Runs post-build steps again after cancelling a build', async function () {
        const cmake = await getCMakeExecutableInformation(process.env.CMAKE_EXECUTABLE || 'cmake');
        if (!driverSupportsCMake(cmake)) {
            this.skip();
        }

        const config = ConfigurationReader.create();
        const workspaceFolder = path.resolve(__dirname, '../../../../test/unit-tests/driver/workspace/test_project');
        const kit: Kit = { name: SpecialKits.Unspecified, isTrusted: true };
        const driver = await cmakeFileApiDriverFactory(cmake, config, kit, workspaceFolder, async () => true, [{ name: 'Ninja' }]);
        try {
            let markStarted!: () => void;
            const started = new Promise<void>(resolve => markStarted = resolve);
            let finishCancelledBuild!: (result: ExecutionResult) => void;
            const cancelledResult = new Promise<ExecutionResult>(resolve => finishCancelledBuild = resolve);
            const runBuild = sinon.stub(driver, 'executeCommand');
            runBuild.onFirstCall().callsFake(() => {
                markStarted();
                return { child: undefined, result: cancelledResult };
            });
            runBuild.onSecondCall().returns({
                child: undefined,
                result: Promise.resolve({ retc: 0, stdout: '', stderr: '' })
            });
            const postBuild = sinon.stub(driver, 'doPostBuild').resolves(true);

            const cancelledBuild = driver.build([driver.allTargetName]);
            await started;
            await driver.stopCurrentProcess();
            finishCancelledBuild({ retc: null, stdout: '', stderr: '' });
            expect(await cancelledBuild).to.equal(null);
            sinon.assert.notCalled(postBuild);

            expect(await driver.build([driver.allTargetName])).to.equal(0);
            sinon.assert.calledOnce(postBuild);
        } finally {
            await driver.asyncDispose();
            config.dispose();
        }
    });
});
