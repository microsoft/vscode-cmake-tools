import { expect } from 'chai';
import * as childProcess from 'child_process';
import { EventEmitter } from 'events';
import * as os from 'os';
import * as sinon from 'sinon';
import { CMakeServerClient, ServerError } from '@cmt/drivers/cmakeServerClient';
import { CMakeServerDriver } from '@cmt/drivers/cmakeServerDriver';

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
