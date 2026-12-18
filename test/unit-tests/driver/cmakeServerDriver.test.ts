import { CMakeExecutable, getCMakeExecutableInformation } from '@cmt/cmakeExecutable';
import { ConfigurationReader } from '@cmt/config';
import { ClientInit, CMakePreconditionProblemSolver, CMakeServerClient, CMakeServerDriver, ConfigureFailure, ServerError } from '@cmt/drivers/drivers';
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
    const configureError = () => new ServerError({ type: 'error', cookie: '', inReplyTo: 'configure', errorMessage: 'CMake Error' });
    const notConfigured = () => new ServerError({ type: 'error', cookie: '', inReplyTo: 'cmakeInputs', errorMessage: 'This instance was not yet configured.' });
    let sandbox: sinon.SinonSandbox;
    let config: ConfigurationReader;
    let configure: sinon.SinonStub;
    let start: sinon.SinonStub;
    let driver: CMakeServerDriver | null = null;

    /** A cmake-server for a build directory. All of them share the configure request stub. */
    function fakeClient(binaryDir: string) {
        return {
            binaryDir,
            ended: false,
            configure,
            compute: sandbox.stub().resolves(),
            cmakeInputs: sandbox.stub().resolves({ buildFiles: [] }),
            getGlobalSettings: sandbox.stub().resolves({ generator: 'Ninja' }),
            getCMakeCacheContent: sandbox.stub().resolves({ cache: [] }),
            codemodel: sandbox.stub().resolves({ configurations: [] }),
            shutdownAsync: async () => {}
        };
    }
    const startClient = async (params: ClientInit) => fakeClient(params.binaryDir) as unknown as CMakeServerClient;
    type FakeServer = ReturnType<typeof fakeClient>;

    setup(() => {
        sandbox = sinon.createSandbox();
        configure = sandbox.stub();
        start = sandbox.stub(CMakeServerClient, 'start').callsFake(startClient);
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

    /** Fails the last configures of the Debug and the Release build directories. */
    async function failBothBuildDirectories(drv: CMakeServerDriver) {
        configure.rejects(configureError());
        expect(await drv['doConfigure']([])).to.equal(1);
        await drv.setVariant(release, null);
        expect(await drv['doConfigure']([])).to.equal(1);
        await drv.setVariant(debug, null);
    }

    /** Lets other work run until the condition holds. */
    async function until(condition: () => boolean) {
        for (let turn = 0; turn < 1000 && !condition(); turn++) {
            await new Promise(resolve => setImmediate(resolve));
        }
        expect(condition()).to.be.true;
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
        await failBothBuildDirectories(driver);

        expect(await configureWhileTheBuildTypeChanges(driver, true)).to.equal(0);
        expect(await driver.checkLastConfigureFailed(), 'Release').to.be.true;
        await driver.setVariant(debug, null);
        expect(await driver.checkLastConfigureFailed(), 'Debug').to.be.false;
    });

    for (const outcome of ['succeeds', 'fails', 'is canceled'] as const) {
        test(`A configure that ${outcome} after a build type change during the cmake-server handshake is recorded for the build directory of that cmake-server`, async () => {
            driver = await startDriver();
            const drv = driver;
            if (outcome === 'succeeds') {
                await failBothBuildDirectories(drv);
            }
            // After a stop, the next configure starts a new cmake-server for the Debug build directory. Its handshake waits
            // for the test, and shutting it down ends a configure request that is still running, as when cmake-server exits.
            await drv.stopCurrentProcess();
            let markHandshake!: () => void;
            const handshaking = new Promise<void>(resolve => markHandshake = resolve);
            let finishHandshake!: () => void;
            let markShutdown!: () => void;
            const shuttingDown = new Promise<void>(resolve => markShutdown = resolve);
            let finishShutdown!: () => void;
            let endConfigure!: (error?: Error) => void;
            let markSent!: () => void;
            const sent = new Promise<void>(resolve => markSent = resolve);
            start.callsFake((params: ClientInit) => {
                start.callsFake(startClient);
                markHandshake();
                const client = fakeClient(params.binaryDir);
                client.shutdownAsync = () => new Promise<void>(resolve => {
                    markShutdown();
                    finishShutdown = () => {
                        client.ended = true;
                        endConfigure(serverEnded());
                        resolve();
                    };
                });
                return new Promise<CMakeServerClient>(resolve => finishHandshake = () => resolve(client as unknown as CMakeServerClient));
            });
            configure.callsFake(() => {
                markSent();
                return new Promise<void>((resolve, reject) => endConfigure = error => error ? reject(error) : resolve());
            });

            const configuring: Promise<number> = drv['doConfigure']([]);
            await handshaking;
            const debugDirectory = drv.binaryDir;
            const switching = drv.setVariant(release, null);
            await until(() => drv.binaryDir !== debugDirectory);
            finishHandshake();
            await sent;
            if (outcome === 'succeeds') {
                endConfigure();
            } else if (outcome === 'fails') {
                endConfigure(configureError());
            }
            await shuttingDown;
            finishShutdown();
            await switching;
            expect(await configuring).to.equal(outcome === 'succeeds' ? 0 : 1);

            expect(await drv.checkLastConfigureFailed(), 'Release').to.equal(outcome === 'succeeds');
            await drv.setVariant(debug, null);
            expect(await drv.checkLastConfigureFailed(), 'Debug').to.equal(outcome !== 'succeeds');
        });
    }

    test('A configure that generated its build directory is not recorded as failed when the refresh after it fails on a new cmake-server', async () => {
        driver = await startDriver();
        const drv = driver;
        configure.rejects(configureError());
        expect(await drv['doConfigure']([])).to.equal(1);

        // The Debug cmake-server generates, and the build type changes before the refresh that follows. Shutting the
        // cmake-server down waits for the test, which lets the generate step finish first.
        const debugServer = await start.lastCall.returnValue as FakeServer;
        let markGenerating!: () => void;
        const generating = new Promise<void>(resolve => markGenerating = resolve);
        let finishGenerate!: () => void;
        debugServer.compute = sandbox.stub().callsFake(() => {
            markGenerating();
            return new Promise<void>(resolve => finishGenerate = resolve);
        });
        let markShutdown!: () => void;
        const shuttingDown = new Promise<void>(resolve => markShutdown = resolve);
        let finishShutdown!: () => void;
        debugServer.shutdownAsync = () => new Promise<void>(resolve => {
            markShutdown();
            finishShutdown = () => {
                debugServer.ended = true;
                resolve();
            };
        });
        // The new cmake-server for Release has not configured its build directory, so it rejects the refresh.
        start.callsFake(async (params: ClientInit) => {
            start.callsFake(startClient);
            const server = fakeClient(params.binaryDir);
            server.cmakeInputs = sandbox.stub().rejects(notConfigured());
            return server as unknown as CMakeServerClient;
        });
        configure.resolves();

        const configuring: Promise<number> = drv['doConfigure']([]);
        await generating;
        const switching = drv.setVariant(release, null);
        await shuttingDown;
        finishGenerate();
        finishShutdown();
        await switching;
        await configuring;

        await drv.setVariant(debug, null);
        expect(await drv.checkLastConfigureFailed(), 'Debug').to.be.false;
    });
});
