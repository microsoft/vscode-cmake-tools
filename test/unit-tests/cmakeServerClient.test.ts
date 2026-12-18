import { expect } from 'chai';
import * as childProcess from 'child_process';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { CMakeServerClient, ServerError } from '@cmt/drivers/cmakeServerClient';
import { CMakeServerDriver } from '@cmt/drivers/cmakeServerDriver';
import { CMakeExecutable } from '@cmt/cmakeExecutable';
import { ConfigureTrigger } from '@cmt/cmakeProject';
import { ConfigurationReader } from '@cmt/config';
import { SpecialKits } from '@cmt/kits/kit';
import { parseVersion } from '@cmt/util';
import { getTestResourceFilePath } from '@test/util';

suite('CMakeServerClient', () => {
    teardown(() => sinon.restore());

    function startClient(params: any = {}) {
        const server: any = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
        sinon.stub(childProcess, 'spawn').returns(server);
        // The constructor connects to the server later. There is none in this test.
        const clock = sinon.useFakeTimers();
        const client: any = new (CMakeServerClient as any)({ tmpdir: os.tmpdir(), environment: {}, onCrash: async () => {}, ...params });
        clock.restore();
        client.pipe = { write: () => {} };

        return { client, server };
    }

    test('A running configure ends when cmake-server exits, even if a child process keeps its output open', async () => {
        const onCrash = sinon.stub().resolves();
        const { client, server } = startClient({ onCrash });

        const configure = client.configure({ cacheArguments: [] }).catch((e: Error) => e);
        server.emit('exit', 1, null);

        expect(await configure).to.be.instanceOf(ServerError);
        expect(await client.compute().catch((e: Error) => e)).to.be.instanceOf(ServerError);
        expect(onCrash.called).to.be.false;
        server.emit('close', 1, null);
        expect(onCrash.calledOnce).to.be.true;
    });

    for (const output of ['stdout', 'stderr']) {
        test(`The ${output} of a child process that outlives cmake-server is ignored`, () => {
            const onOtherOutput = sinon.stub().resolves();
            const { server } = startClient({ onOtherOutput });

            server[output].emit('data', 'before');
            server.emit('exit', 1, null);
            server[output].emit('data', 'after');

            expect(onOtherOutput.args).to.deep.equal([['before']]);
        });
    }

    test('A request after the end of cmake-server fails', async () => {
        const { client, server } = startClient();
        server.emit('exit', 1, null);

        expect(await client.configure({ cacheArguments: [] }).catch((e: Error) => e)).to.be.instanceOf(ServerError);
    });

    const sourceDir = getTestResourceFilePath(path.join('driver', 'workspace', 'test_project'));

    async function createDriver(config: ConfigurationReader, binaryDir: string, generator: string, platform: string | null = null): Promise<CMakeServerDriver> {
        const cmake: CMakeExecutable = {
            path: 'cmake', version: parseVersion('3.19.8'), isPresent: true, isServerModeSupported: true,
            minimalServerModeVersion: parseVersion('3.7.1'),
            minimalFileApiModeVersion: parseVersion('3.14.0'),
            minimalDefaultGeneratorVersion: parseVersion('3.15.0')
        };
        config.updatePartial({ generator, platform, toolset: null, buildDirectory: binaryDir, deleteBuildDirOnCleanConfigure: false });
        const driver = await CMakeServerDriver.create(cmake, config, sourceDir, false, false, { name: SpecialKits.Unspecified, isTrusted: true },
            null, null, null, null, null, sourceDir, async () => true, []);
        sinon.stub(driver, '_refreshPostConfigure').resolves();
        return driver;
    }

    for (const [command, label] of [['cleanConfigure', 'Clean configure'], ['fullCleanConfigure', 'Full clean configure']] as const) {
        test(`${label} restarts cmake-server with the edited generator options`, async () => {
            const binaryDir = path.join(sourceDir, `build-server-${randomUUID()}`);
            const cache = path.join(binaryDir, 'CMakeCache.txt');
            const marker = path.join(binaryDir, 'keep-on-cache-clean.txt');
            const generatorName = 'Visual Studio 16 2019';
            const config = ConfigurationReader.create();
            const events: { operation: string; platform?: string; toolset?: string; hasCache: boolean; hasMarker: boolean }[] = [];
            sinon.stub(CMakeServerClient, 'start').callsFake(async ({ generator }) => {
                const { platform, toolset } = generator;
                const record = (operation: string) => {
                    events.push({ operation, platform, toolset, hasCache: fs.existsSync(cache), hasMarker: fs.existsSync(marker) });
                };
                record('start');
                return {
                    ended: false,
                    getGlobalSettings: async () => ({ generator: generator.name }),
                    configure: async () => record('configure'),
                    compute: async () => {},
                    shutdownAsync: async () => record('shutdown')
                } as unknown as CMakeServerClient;
            });
            let driver: CMakeServerDriver | undefined;
            try {
                driver = await createDriver(config, binaryDir, generatorName, 'x64');
                expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.equal(0);

                fs.mkdirSync(binaryDir, { recursive: true });
                fs.writeFileSync(cache, `CMAKE_GENERATOR:INTERNAL=${generatorName}\n`);
                fs.writeFileSync(marker, '');
                events.length = 0;
                config.updatePartial({ platform: 'Win32', toolset: 'host=x64' });

                expect((await driver[command](ConfigureTrigger.runTests, [])).exitCode).to.equal(0);
                const hasMarker = command === 'cleanConfigure';
                expect([...events]).to.deep.equal([
                    { operation: 'shutdown', platform: 'x64', toolset: undefined, hasCache: true, hasMarker: true },
                    { operation: 'start', platform: 'Win32', toolset: 'host=x64', hasCache: false, hasMarker },
                    { operation: 'configure', platform: 'Win32', toolset: 'host=x64', hasCache: false, hasMarker }
                ]);
            } finally {
                await driver?.asyncDispose();
                config.dispose();
                fs.rmSync(binaryDir, { recursive: true, force: true });
            }
        });
    }

    test('Clean configure can be retried after cmake-server rejects the edited platform', async () => {
        const config = ConfigurationReader.create();
        const binaryDir = path.join(sourceDir, `build-server-${randomUUID()}`);
        const configure = sinon.stub().resolves();
        const start = sinon.stub(CMakeServerClient, 'start').callsFake(async ({ generator }) => {
            if (generator.platform) {
                throw new ServerError({ type: 'error', errorMessage: 'Platform is not supported', cookie: '', inReplyTo: 'handshake' });
            }
            return {
                ended: false, getGlobalSettings: async () => ({ generator: generator.name }),
                configure, compute: async () => {}, shutdownAsync: async () => {}
            } as unknown as CMakeServerClient;
        });
        let driver: CMakeServerDriver | undefined;
        let disposalError: unknown;
        let results: unknown[];
        try {
            driver = await createDriver(config, binaryDir, 'Ninja');
            expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.equal(0);
            start.resetHistory();
            const clean = async () => {
                try {
                    return (await driver!.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode;
                } catch (error) {
                    return error;
                }
            };
            results = [];
            config.updatePartial({ platform: 'x64' });
            for (let attempt = 0; attempt < 2; ++attempt) {
                results.push(await clean(), driver.configInProgress());
            }
            config.updatePartial({ platform: null });
            results.push(await clean(), driver.configInProgress());
        } finally {
            disposalError = await driver?.asyncDispose().catch((error: unknown) => error);
            config.dispose();
            fs.rmSync(binaryDir, { recursive: true, force: true });
        }
        expect(results).to.deep.equal([-1, false, -1, false, 0, false]);
        expect(start.args.map(([params]) => params.generator.platform)).to.deep.equal(['x64', 'x64', undefined]);
        expect(configure.callCount).to.equal(2);
        expect(disposalError).to.be.undefined;
    });

    test('Full clean failure deleting the build directory does not block the next configure', async () => {
        const config = ConfigurationReader.create();
        const binaryDir = path.join(sourceDir, `build-server-${randomUUID()}`);
        const configure = sinon.stub().resolves();
        const start = sinon.stub(CMakeServerClient, 'start').callsFake(async ({ generator }) => ({
            ended: false, getGlobalSettings: async () => ({ generator: generator.name }),
            configure, compute: async () => {}, shutdownAsync: async () => {}
        } as unknown as CMakeServerClient));
        const deletionError = new Error('Build directory is locked');
        let driver: CMakeServerDriver | undefined;
        let disposalError: unknown;
        let results: unknown[];
        try {
            driver = await createDriver(config, binaryDir, 'Ninja');
            expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.equal(0);

            const remove = sinon.stub(driver as any, '_cleanBuildDirectory').rejects(deletionError);
            const failure = await driver.fullCleanConfigure(ConfigureTrigger.runTests, []).catch((error: unknown) => error);
            remove.restore();
            const inProgressAfterFailure = driver.configInProgress();
            const next = await driver.configure(ConfigureTrigger.runTests, []);
            results = [failure, inProgressAfterFailure, next.exitCode];
        } finally {
            disposalError = await driver?.asyncDispose().catch((error: unknown) => error);
            config.dispose();
            fs.rmSync(binaryDir, { recursive: true, force: true });
        }
        expect(results).to.deep.equal([deletionError, false, 0]);
        expect(start.callCount).to.equal(3);
        expect(configure.callCount).to.equal(2);
        expect(disposalError).to.be.undefined;
    });

    function deferred() {
        let resolve!: () => void;
        const promise = new Promise<void>(r => resolve = r);
        return { promise, resolve };
    }

    for (const [command, step, timing] of [
        ['cleanConfigure', '_cleanPriorConfiguration', 'during deletion'],
        ['fullCleanConfigure', '_cleanBuildDirectory', 'during deletion'],
        ['fullCleanConfigure', '_startNewClient', 'before the successor starts']
    ] as const) {
        test(`${command} canceled ${timing} does not start another server`, async () => {
            const config = ConfigurationReader.create();
            const binaryDir = path.join(sourceDir, `build-server-${randomUUID()}`);
            const configure = sinon.stub().resolves();
            const kill = sinon.spy();
            const start = sinon.stub(CMakeServerClient, 'start').callsFake(async ({ generator }) => {
                let killed = false;
                let ended = false;
                return {
                    get ended() {
                        return ended;
                    },
                    getGlobalSettings: async () => ({ generator: generator.name }),
                    configure: async () => {
                        if (killed) {
                            ended = true;
                            throw new ServerError({ type: 'error', errorMessage: 'cmake-server ended', cookie: '', inReplyTo: 'configure' });
                        }
                        await configure();
                    },
                    compute: async () => {},
                    shutdownServer: () => {
                        kill();
                        killed = true;
                    },
                    shutdownAsync: async () => {}
                } as unknown as CMakeServerClient;
            });
            let driver: CMakeServerDriver | undefined;
            try {
                driver = await createDriver(config, binaryDir, 'Ninja');
                expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.equal(0);
                start.resetHistory();
                configure.resetHistory();

                const entered = deferred();
                const release = deferred();
                const runStep = (driver as any)[step].bind(driver);
                const pause = sinon.stub(driver as any, step).callsFake(async () => {
                    entered.resolve();
                    await release.promise;
                    return runStep();
                });
                const running = driver[command](ConfigureTrigger.runTests, []);
                await entered.promise;
                const stopping = driver.onStop();
                release.resolve();
                const [result] = await Promise.all([running, stopping]);
                pause.restore();

                expect({ exitCode: result.exitCode, starts: start.callCount, configures: configure.callCount, stops: kill.callCount })
                    .to.deep.equal({ exitCode: -1, starts: 0, configures: 0, stops: 0 });
                expect(driver.configInProgress()).to.equal(false);
                expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.equal(0);
                expect(start.callCount).to.equal(1);
                expect(configure.callCount).to.equal(1);
            } finally {
                await driver?.asyncDispose();
                config.dispose();
                fs.rmSync(binaryDir, { recursive: true, force: true });
            }
        });
    }

    test('Canceling after the new clean-configure server starts still stops it', async () => {
        const config = ConfigurationReader.create();
        const binaryDir = path.join(sourceDir, `build-server-${randomUUID()}`);
        const requestStarted = deferred();
        const requestStopped = deferred();
        const kill = sinon.spy(() => requestStopped.resolve());
        let blockConfigure = false;
        sinon.stub(CMakeServerClient, 'start').callsFake(async ({ generator }) => ({
            get ended() {
                return kill.called;
            },
            getGlobalSettings: async () => ({ generator: generator.name }),
            configure: async () => {
                if (blockConfigure) {
                    requestStarted.resolve();
                    await requestStopped.promise;
                    throw new ServerError({ type: 'error', errorMessage: 'cmake-server ended', cookie: '', inReplyTo: 'configure' });
                }
            },
            compute: async () => {}, shutdownServer: kill, shutdownAsync: async () => {}
        } as unknown as CMakeServerClient));
        let driver: CMakeServerDriver | undefined;
        try {
            driver = await createDriver(config, binaryDir, 'Ninja');
            expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.equal(0);
            blockConfigure = true;
            const running = driver.fullCleanConfigure(ConfigureTrigger.runTests, []);
            await requestStarted.promise;
            await driver.onStop();
            expect((await running).exitCode).not.to.equal(0);
            expect(kill.calledOnce).to.equal(true);
            expect(driver.configInProgress()).to.equal(false);
        } finally {
            await driver?.asyncDispose();
            config.dispose();
            fs.rmSync(binaryDir, { recursive: true, force: true });
        }
    });

    function driverWith(client: any, newClient: any): any {
        return Object.create(CMakeServerDriver.prototype, {
            _cmsClient: { value: Promise.resolve(client), writable: true },
            _disposed: { value: false, writable: true },
            _codeModelChanged: { value: { dispose: () => {} } },
            _progressEmitter: { value: { dispose: () => {} } },
            _startNewClient: { value: async () => newClient, writable: true },
            _clientChangeInProgress: { value: Promise.resolve() },
            _hadConfigurationChanged: { value: true, writable: true },
            binaryDir: { value: os.tmpdir() },
            failedConfigureBinaryDirs: { value: new Map() },
            onMessage: { value: () => ({ dispose: () => {} }) }
        });
    }

    // Lets the driver send its request before the test ends cmake-server.
    const requestSent = () => new Promise(resolve => setTimeout(resolve, 20));

    test('The driver starts a new cmake-server after the old one ended', async () => {
        const { client, server } = startClient();
        const newClient = {};
        const driver = driverWith(client, newClient);

        expect(await driver.getClient()).to.equal(client);
        server.emit('exit', 1, null);
        expect(await driver.getClient()).to.equal(newClient);
    });

    test('A disposed driver does not start a new cmake-server', async () => {
        const { client, server } = startClient();
        const driver = driverWith(client, {});
        client.shutdownAsync = async () => server.emit('exit', 0, null);

        await driver.asyncDispose();
        expect(await driver.getClient()).to.equal(client);

        driver._cmsClient = Promise.resolve(null);
        expect(await driver.getClient().catch((e: Error) => e)).to.be.instanceOf(Error);
    });

    for (const request of ['configure', 'compute', 'cmakeInputs']) {
        test(`The next build configures again after cmake-server ended during the ${request} request of a configure`, async () => {
            const { client, server } = startClient();
            const driver = driverWith(client, {});
            for (const answered of ['configure', 'compute', 'cmakeInputs']) {
                if (answered === request) {
                    break;
                }
                client[answered] = async () => ({});
            }

            const configure = driver.doConfigure([]);
            await requestSent();
            server.emit('exit', 1, null);

            expect(await configure).to.equal(1);
            expect(await driver.checkNeedsReconfigure()).to.be.true;
        });
    }

    test('The driver tries again after a new cmake-server failed to start', async () => {
        const { client, server } = startClient();
        const newClient = {};
        const driver = driverWith(client, newClient);
        const start = driver._startNewClient;
        driver._startNewClient = async () => {
            throw new Error('failed to start');
        };
        server.emit('exit', 1, null);

        expect(await driver.getClient().catch((e: Error) => e)).to.be.instanceOf(Error);
        driver._startNewClient = start;
        expect(await driver.getClient()).to.equal(newClient);
    });

    for (const restarted of [true, false]) {
        test(`Stopping cmake-server ${restarted ? 'keeps a new one that the next configure already started' : 'lets the next configure start a new one'}`, async () => {
            const { client } = startClient();
            const newClient = {};
            const driver = driverWith(client, newClient);
            driver.configInProgress = () => true;
            client.shutdownServer = () => {};
            const next = { ended: false };
            client.shutdownAsync = async () => {
                if (restarted) {
                    driver._cmsClient = Promise.resolve(next);
                }
            };

            await driver.onStop();
            expect(await driver.getClient()).to.equal(restarted ? next : newClient);
        });
    }

    test('A build succeeds if cmake-server ends right after it', async () => {
        const { client, server } = startClient();
        const driver = driverWith(client, {});

        const postBuild = driver.doPostBuild();
        await requestSent();
        server.emit('exit', 1, null);

        expect(await postBuild).to.be.true;
    });

    test('A build after the end of cmake-server does not ask a new one for the inputs of the last configure', async () => {
        const { client, server } = startClient();
        const cmakeInputs = sinon.stub().rejects(new Error('This instance was not yet configured.'));
        const driver = driverWith(client, { cmakeInputs });
        server.emit('exit', 1, null);

        expect(await driver.doPostBuild()).to.be.true;
        expect(cmakeInputs.called).to.be.false;
    });

    test('An answer that arrives after the end of cmake-server is ignored', async () => {
        const { client, server } = startClient();
        let request = '';
        client.pipe = { write: (text: string) => request += text };

        const configure = client.configure({ cacheArguments: [] }).catch((e: Error) => e);
        const cookie = /"cookie":"([^"]+)"/.exec(request)![1];
        server.emit('exit', 1, null);
        const answer = JSON.stringify({ type: 'reply', cookie, inReplyTo: 'configure' });

        expect(() => client.onMoreData(Buffer.from(`\n[== "CMake Server" ==[\n${answer}\n]== "CMake Server" ==]\n`))).to.not.throw();
        expect(await configure).to.be.instanceOf(ServerError);
    });
});
