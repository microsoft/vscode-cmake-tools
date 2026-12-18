import { CMakeExecutable, getCMakeExecutableInformation } from '@cmt/cmakeExecutable';
import { ConfigurationReader } from '@cmt/config';
import { CMakePreconditionProblemSolver, CMakeServerClient, CMakeServerDriver, ConfigureFailure, ServerError } from '@cmt/drivers/drivers';
import { CMakeGenerator, Kit, SpecialKits } from '@cmt/kits/kit';
import { VariantOption } from '@cmt/kits/variant';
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

suite('CMake Server driver configure results', () => {
    const workspaceFolder = path.resolve(__dirname, '../../../../test/unit-tests/driver/workspace/test_project');
    const debug: VariantOption = { key: 'debug', short: 'Debug', buildType: 'Debug' };
    const release: VariantOption = { key: 'release', short: 'Release', buildType: 'Release' };
    const serverEnded = () => new ServerError({ type: 'error', cookie: '', inReplyTo: '', errorMessage: 'cmake-server ended' });
    let sandbox: sinon.SinonSandbox;
    let config: ConfigurationReader;
    let configure: sinon.SinonStub;
    let driver: CMakeServerDriver | null = null;

    setup(() => {
        sandbox = sinon.createSandbox();
        configure = sandbox.stub();
        const client = {
            ended: false,
            configure,
            compute: sandbox.stub().resolves(),
            cmakeInputs: sandbox.stub().resolves({ buildFiles: [] }),
            getGlobalSettings: sandbox.stub().resolves({ generator: 'Ninja' }),
            getCMakeCacheContent: sandbox.stub().resolves({ cache: [] }),
            codemodel: sandbox.stub().resolves({ configurations: [] }),
            shutdownAsync: sandbox.stub().resolves()
        } as unknown as CMakeServerClient;
        sandbox.stub(CMakeServerClient, 'start').resolves(client);
        config = ConfigurationReader.create();
        // A variant change moves this build directory, and the driver starts a new cmake-server for it.
        config.updatePartial({ generator: 'Ninja', buildDirectory: '${workspaceFolder}/build/${buildType}' }, false);
    });

    teardown(async () => {
        if (driver) {
            await driver.asyncDispose();
            driver = null;
        }
        config.dispose();
        sandbox.restore();
    });

    async function startDriver(): Promise<CMakeServerDriver> {
        const kit: Kit = { name: SpecialKits.Unspecified, isTrusted: true };
        return CMakeServerDriver.create(await getCMakeExecutableInformation(''), config, workspaceFolder, false, false, kit,
            null, null, null, null, null, workspaceFolder, async () => true, []);
    }

    /** Configures the Debug build directory and switches to the Release one while cmake-server configures. */
    async function configureWhileTheBuildTypeChanges(drv: CMakeServerDriver, succeeds: boolean): Promise<number> {
        let markStarted!: () => void;
        const started = new Promise<void>(resolve => markStarted = resolve);
        let finish!: () => void;
        configure.callsFake(() => {
            markStarted();
            return new Promise<void>((resolve, reject) => finish = succeeds ? resolve : () => reject(serverEnded()));
        });
        const configuring: Promise<number> = drv['doConfigure']([]);
        await started;
        await drv.setVariant(release, null);
        finish();
        return configuring;
    }

    test('A configure that fails while the build type changes is recorded for the build directory it configured', async () => {
        driver = await startDriver();
        expect(await configureWhileTheBuildTypeChanges(driver, false)).to.equal(1);
        expect(await driver.checkLastConfigureFailed(), 'Release').to.be.false;
        await driver.setVariant(debug, null);
        expect(await driver.checkLastConfigureFailed(), 'Debug').to.be.true;
    });

    test('A configure that succeeds while the build type changes is recorded for the build directory it configured', async () => {
        driver = await startDriver();
        // The last configures of both build directories failed.
        configure.rejects(serverEnded());
        expect(await driver['doConfigure']([])).to.equal(1);
        await driver.setVariant(release, null);
        expect(await driver['doConfigure']([])).to.equal(1);
        await driver.setVariant(debug, null);

        expect(await configureWhileTheBuildTypeChanges(driver, true)).to.equal(0);
        expect(await driver.checkLastConfigureFailed(), 'Release').to.be.true;
        await driver.setVariant(debug, null);
        expect(await driver.checkLastConfigureFailed(), 'Debug').to.be.false;
    });
});
