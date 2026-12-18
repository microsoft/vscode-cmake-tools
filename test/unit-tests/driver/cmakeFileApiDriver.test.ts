import { CMakeExecutable, getCMakeExecutableInformation } from '@cmt/cmakeExecutable';
import { ConfigurationReader } from '@cmt/config';
import { CMakeFileApiDriver, CMakePreconditionProblemSolver, ConfigureFailure } from '@cmt/drivers/drivers';
import { CMakeGenerator, Kit, SpecialKits } from '@cmt/kits/kit';
import { ExecutionResult } from '@cmt/proc';
import { expect } from 'chai';
import * as path from 'path';
import * as sinon from 'sinon';

import { makeCodeModelDriverTestsuite } from '@test/unit-tests/driver/driver-codemodel-tests';
import { makeDriverTestsuite } from '@test/unit-tests/driver/driver-test';

async function cmakeFileApiDriverFactory(cmake: CMakeExecutable, config: ConfigurationReader, kit: Kit | null, workspaceFolder: string, preconditionHandler: CMakePreconditionProblemSolver, preferredGenerators: CMakeGenerator[], failedConfigureBinaryDirs?: Map<string, ConfigureFailure>) {
    const d: CMakeFileApiDriver = await CMakeFileApiDriver.create(cmake, config, workspaceFolder || "", false, false, kit, null, null, null, null, null, workspaceFolder, preconditionHandler, preferredGenerators, failedConfigureBinaryDirs);
    return d;
}

function driverSupportsCMake(cmake: CMakeExecutable) {
    return cmake.isFileApiModeSupported ?? false;
}

makeDriverTestsuite('FileAPI', cmakeFileApiDriverFactory, driverSupportsCMake);
makeCodeModelDriverTestsuite('FileAPI', cmakeFileApiDriverFactory, driverSupportsCMake);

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
