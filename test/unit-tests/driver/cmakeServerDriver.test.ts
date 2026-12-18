import { CMakeExecutable, getCMakeExecutableInformation } from '@cmt/cmakeExecutable';
import { ConfigurationReader } from '@cmt/config';
import { CMakePreconditionProblemSolver, CMakeServerClient, CMakeServerDriver, ConfigureFailure } from '@cmt/drivers/drivers';
import { CMakeGenerator, Kit } from '@cmt/kits/kit';
import { makeCodeModelDriverTestsuite } from '@test/unit-tests/driver/driver-codemodel-tests';
import { makeDriverTestsuite } from '@test/unit-tests/driver/driver-test';
import { expect } from 'chai';
import * as path from 'path';
import * as sinon from 'sinon';

async function cmakeServerDriverFactory(cmake: CMakeExecutable, config: ConfigurationReader, kit: Kit | null, workspaceFolder: string, preconditionHandler: CMakePreconditionProblemSolver, preferredGenerators: CMakeGenerator[], failedConfigureBinaryDirs?: Map<string, ConfigureFailure>) {
    const d: CMakeServerDriver = await CMakeServerDriver.create(cmake, config, workspaceFolder || "", false, false, kit, null, null, null, null, null, workspaceFolder, preconditionHandler, preferredGenerators, failedConfigureBinaryDirs);
    return d;
}

function driverSupportsCMake(cmake: CMakeExecutable) {
    return cmake.isServerModeSupported ?? false;
}

// CMake 3.18.3 has problems on macOS, but we don't have an action to install 3.18.2 right now.
// CMake Server is deprecated and unavailable after 3.20 so we will just skip the tests on macOS.
// We still have coverage on other platforms.
// Also removing support for CMake Server on Windows as we switch to windows-2022 and beyond. CMake version 3.20 and below
// don't have VS 2022 support, and CMake 3.20 and beyond don't have server support, so we will disable the tests on Windows as well.
if (process.platform !== 'darwin' && process.platform !== 'win32') {
    makeDriverTestsuite('Server', cmakeServerDriverFactory, driverSupportsCMake);
    makeCodeModelDriverTestsuite('Server', cmakeServerDriverFactory, driverSupportsCMake);
}

suite('CMake Server driver post-build', () => {
    test('Does not restart the server to refresh after a stop', async () => {
        const sandbox = sinon.createSandbox();
        const config = ConfigurationReader.create();
        const workspaceFolder = path.resolve(__dirname, '../../../../test/unit-tests/driver/workspace/test_project');
        const cmakeInputs = sandbox.stub().resolves({ buildFiles: [] });
        const client = {
            cmakeInputs,
            getGlobalSettings: sandbox.stub().resolves({ generator: 'Ninja' }),
            getCMakeCacheContent: sandbox.stub().resolves({ cache: [] }),
            codemodel: sandbox.stub().resolves({ configurations: [] }),
            shutdownAsync: sandbox.stub().resolves()
        } as unknown as CMakeServerClient;
        const startServer = sandbox.stub(CMakeServerClient, 'start').resolves(client);
        let driver: CMakeServerDriver | undefined;
        try {
            const cmake = await getCMakeExecutableInformation('');
            const configurePreset = { name: 'test', generator: 'Ninja', binaryDir: path.join(workspaceFolder, 'build') };
            driver = await CMakeServerDriver.create(cmake, config, workspaceFolder, false, true, null,
                configurePreset, null, null, null, null, workspaceFolder, async () => true, []);

            expect(await driver['doPostBuild']()).to.equal(true);
            sinon.assert.calledOnce(cmakeInputs);

            await driver.stopCurrentProcess();
            startServer.resetHistory();
            expect(await driver['doPostBuild']()).to.equal(true);
            expect(startServer.callCount, 'starts a new server during post-build').to.equal(0);
            sinon.assert.calledOnce(cmakeInputs);
        } finally {
            await driver?.asyncDispose();
            config.dispose();
            sandbox.restore();
        }
    });
});
