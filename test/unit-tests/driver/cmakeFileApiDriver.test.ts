import { CMakeExecutable, getCMakeExecutableInformation } from '@cmt/cmakeExecutable';
import { CMakeProject } from '@cmt/cmakeProject';
import { ConfigurationReader } from '@cmt/config';
import * as fileApi from '@cmt/drivers/cmakeFileApi';
import { CMakeFileApiDriver, CMakePreconditionProblemSolver } from '@cmt/drivers/drivers';
import { CMakeGenerator, Kit, SpecialKits } from '@cmt/kits/kit';
import { ExecutionResult } from '@cmt/proc';
import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';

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

suite('CMake FileAPI driver code model updates', () => {
    teardown(() => sinon.restore());

    test('A code model is published with the build directory it was read from, even if the active one changed meanwhile', async () => {
        let resumeRead!: (content: any) => void;
        const readStarted = new Promise<void>(started => {
            sinon.stub(fileApi, 'loadExtCodeModelContent').callsFake(() => {
                started();
                return new Promise(resolve => resumeRead = resolve);
            });
        });
        sinon.stub(fileApi, 'loadIndexFile').resolves({
            cmake: { generator: { name: 'Ninja' } },
            objects: [{ kind: 'cache', jsonFile: 'cache.json' }, { kind: 'codemodel', jsonFile: 'codemodel.json' }]
        } as any);
        sinon.stub(fileApi, 'loadCacheContent').resolves(new Map());
        sinon.stub(fileApi, 'loadConfigurationTargetMap').resolves(new Map());
        const buildB = path.join(os.tmpdir(), 'build-b');
        const buildA = path.join(os.tmpdir(), 'build-a');
        // Only the members that reading the code model uses.
        const driver: CMakeFileApiDriver = Object.create(CMakeFileApiDriver.prototype, {
            _binaryDir: { value: buildB, writable: true },
            _codeModelChanged: { value: new vscode.EventEmitter() },
            toolchainWarningProvided: { value: true, writable: true }
        });
        const published: string[] = [];
        driver.onCodeModelChanged(() => published.push(driver.codeModelBinaryDir));

        const update = (driver as any).updateCodeModel();
        await readStarted;
        // Like selecting a configure preset with another build directory while the reply of build-b is read.
        (driver as any)._binaryDir = buildA;
        resumeRead({ configurations: [] });
        await update;

        expect(published).to.deep.equal([buildB]);
    });
});

suite('Clearing a default build target that a configure removed', () => {
    let root: string;
    let replyTargets: Map<string, string[]>;
    let driver: CMakeFileApiDriver;
    let indexFiles: sinon.SinonStub;
    setup(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-replies-'));
        replyTargets = new Map();
    });
    teardown(() => {
        sinon.restore();
        driver?.dispose();
        fs.rmSync(root, { recursive: true, force: true });
    });

    const replyOf = (file: string) => path.basename(file).replace(/^[A-Za-z]+-/, '').replace(/\.json$/, '');
    const modelOf = (reply: string) => ({ configurations: [{ name: 'Debug', projects: [{ name: 'project', targets: replyTargets.get(reply)!.map(name => ({ name, type: 'EXECUTABLE' })) }] }] }) as any;

    // The File API reply of a build directory, which CMake replaces with a new index file on each configure.
    function writeReply(replyDir: string, targets: string[]) {
        const reply = `2026-01-01T10-00-${String(replyTargets.size).padStart(2, '0')}-0000`;
        replyTargets.set(reply, targets);
        fs.readdirSync(replyDir).forEach(file => fs.rmSync(path.join(replyDir, file)));
        fs.writeFileSync(path.join(replyDir, `index-${reply}.json`), JSON.stringify({
            cmake: { generator: { name: 'Ninja' } },
            objects: ['cache', 'codemodel'].map(kind => ({ kind, jsonFile: `${kind}-${reply}.json` }))
        }));
    }

    // Pauses a call at the point where the test calls wait() until the test calls open().
    function pause() {
        let reached!: () => void;
        let open!: () => void;
        const isReached = new Promise<void>(resolve => reached = resolve);
        const isOpen = new Promise<void>(resolve => open = resolve);
        return { reached: isReached, open, wait: async () => {
            reached();
            await isOpen;
        } };
    }

    // A project with the members that start its driver and clear its default build target, which is the selected one.
    async function projectWithSelection(selected: { target: string | null }) {
        const binaryDir = path.join(root, 'build');
        const replyDir = path.join(binaryDir, '.cmake', 'api', 'v1', 'reply');
        fs.mkdirSync(replyDir, { recursive: true });
        indexFiles = sinon.stub(fileApi, 'loadIndexFile').callThrough();
        sinon.stub(fileApi, 'loadCacheContent').resolves(new Map());
        sinon.stub(fileApi, 'loadConfigurationTargetMap').resolves(new Map());
        const codeModel = sinon.stub(fileApi, 'loadExtCodeModelContent').callsFake(async (_replyPath: string, file: string) => modelOf(replyOf(file)));
        driver = new (CMakeFileApiDriver as any)({}, ConfigurationReader.create(), root, false, root, async () => false);
        (driver as any)._binaryDir = binaryDir;
        sinon.stub(CMakeFileApiDriver, 'create').resolves(driver);
        const project: any = Object.create(CMakeProject.prototype, {
            workspaceFolder: { value: { uri: vscode.Uri.file(root) } },
            workspaceContext: {
                value: {
                    config: { cmakeCommunicationMode: 'fileApi' },
                    state: {
                        getDefaultBuildTarget: () => selected.target,
                        setDefaultBuildTarget: async (_folder: string, target: string | null) => {
                            selected.target = target;
                        }
                    }
                }
            },
            getPreferredGenerators: { value: () => [] },
            statusMessage: { value: { set: () => {} } },
            sourceDir: { value: root },
            folderName: { value: 'folder' },
            isMultiProjectFolder: { value: false },
            useCMakePresets: { value: true },
            activeKit: { value: null },
            configurePreset: { value: null },
            buildPreset: { value: null },
            testPreset: { value: null },
            packagePreset: { value: null },
            workflowPreset: { value: null },
            targetsInPresetName: { value: '[Targets In Preset]' },
            targetName: { value: { value: '', set: () => {} } },
            cTestController: { value: { clearTests: () => {} } },
            codeModelDriverSub: { value: undefined, writable: true },
            _codeModelContent: { value: { set: () => {} } },
            _cmakeDriver: { value: Promise.resolve(driver), writable: true },
            replacedDrivers: { value: new WeakSet() },
            retiredDrivers: { value: new WeakSet() }
        });
        await project.startNewCMakeDriver({ isPresent: true, path: 'cmake', isFileApiModeSupported: true });
        return { project, replyDir, codeModel, read: (): Promise<boolean> => (driver as any).updateCodeModel() };
    }

    // Waits until the reads and the checks of the replies have ended.
    async function settled() {
        await Promise.all(indexFiles.returnValues);
        await new Promise(resolve => setImmediate(resolve));
    }

    test('A configure that removes the default build target clears it', async () => {
        const selected = { target: 'extra' as string | null };
        const { replyDir, read } = await projectWithSelection(selected);

        writeReply(replyDir, ['app', 'extra']);
        await read();
        writeReply(replyDir, ['app']);
        await read();
        await settled();

        expect(selected.target).to.equal(null);
    });

    test('A read of an older reply that ends last does not clear a target that the newer reply has', async () => {
        const selected = { target: 'extra' as string | null };
        const { replyDir, codeModel, read } = await projectWithSelection(selected);
        const older = pause();
        codeModel.onFirstCall().callsFake(async (_replyPath: string, file: string) => {
            await older.wait();
            return modelOf(replyOf(file));
        });

        writeReply(replyDir, ['app']);
        const olderRead = read();
        await older.reached;
        writeReply(replyDir, ['app', 'extra']);
        await read();
        older.open();
        await olderRead;
        await settled();

        expect(selected.target).to.equal('extra');
    });

    test('A target selected while the reply is checked is not cleared', async () => {
        const selected = { target: 'extra' as string | null };
        const { replyDir, read } = await projectWithSelection(selected);
        const checking = pause();
        // The two reads load the index first, then the check of the second reply loads it again.
        indexFiles.onThirdCall().callsFake(async (replyPath: string) => {
            await checking.wait();
            return indexFiles.wrappedMethod(replyPath);
        });

        writeReply(replyDir, ['app', 'extra']);
        await read();
        writeReply(replyDir, ['app']);
        await read();
        await checking.reached;
        selected.target = 'app';
        checking.open();
        await settled();

        expect(selected.target).to.equal('app');
    });

    // Selects 'extra' and configures it away, pauses the check of that reply while change() runs, and returns the
    // selection once the check has ended.
    async function selectionAfterCheckDuring(change: (project: any) => Promise<void>) {
        const selected = { target: 'extra' as string | null };
        const { project, replyDir, read } = await projectWithSelection(selected);
        const checking = pause();
        indexFiles.onThirdCall().callsFake(async (replyPath: string) => {
            await checking.wait();
            return indexFiles.wrappedMethod(replyPath);
        });

        writeReply(replyDir, ['app', 'extra']);
        await read();
        writeReply(replyDir, ['app']);
        await read();
        await checking.reached;
        await change(project);
        checking.open();
        await settled();
        return selected.target;
    }

    // Lets the check end while replace() holds the project's old driver at the replacing pause.
    async function selectionAfterCheckWhileReplacing(replacing: ReturnType<typeof pause>, replace: (project: any) => Promise<unknown>) {
        let replaced!: Promise<unknown>;
        const target = await selectionAfterCheckDuring(async project => {
            replaced = replace(project);
            await replacing.reached;
        });
        replacing.open();
        await replaced;
        return target;
    }

    test('A check that ends after the project got another driver does not clear the target', async () => {
        // Like selecting a configure preset with another generator, which starts a new driver.
        expect(await selectionAfterCheckDuring(async project => {
            project._cmakeDriver = Promise.resolve({});
        })).to.equal('extra');
    });

    test('A check that ends while the project reloads its driver does not clear the target', async () => {
        // Like a change of `cmake.generator`. The project holds the old driver until it has found CMake again.
        const findingCMake = pause();
        expect(await selectionAfterCheckWhileReplacing(findingCMake, project => {
            project.getCMakeExecutable = async () => {
                await findingCMake.wait();
                return { isPresent: false };
            };
            return project.reloadCMakeDriver();
        })).to.equal('extra');
    });

    for (const [change, replace] of [
        ['shuts down its driver', (project: any) => project.shutDownCMakeDriver()],
        ['switches between presets and kits', (project: any) => project.setUseCMakePresets(false)]
    ] as const) {
        test(`A check that ends while the project ${change} does not clear the target`, async () => {
            // The project holds the old driver until it has disposed it.
            const disposing = pause();
            expect(await selectionAfterCheckWhileReplacing(disposing, project => {
                sinon.stub(driver, 'asyncDispose').callsFake(() => disposing.wait());
                return replace(project);
            })).to.equal('extra');
        });
    }

    // Changes that come right after the check confirmed that the driver is the project's, before the target is cleared.
    for (const [change, act] of [
        // Like a change of `cmake.generator`. The reload holds the old driver until it has found CMake again.
        ['starts to reload its driver', (project: any, findingCMake: ReturnType<typeof pause>) => {
            project.getCMakeExecutable = async () => {
                await findingCMake.wait();
                return { isPresent: false };
            };
            return project.reloadCMakeDriver();
        }],
        // Like a preset change that fails.
        ['drops its driver', (project: any) => {
            project._cmakeDriver = Promise.resolve(null);
        }]
    ] as const) {
        test(`A project that ${change} right after the check confirmed the driver keeps the target`, async () => {
            const findingCMake = pause();
            let acting: Promise<unknown> | undefined;
            expect(await selectionAfterCheckDuring(async project => {
                const isDriverReplaced = project.isDriverReplaced;
                // The last part of the check of the driver.
                project.isDriverReplaced = function (this: any, drv: any) {
                    if (!acting) {
                        acting = Promise.resolve(act(this, findingCMake));
                    }
                    return isDriverReplaced.call(this, drv);
                };
            })).to.equal('extra');
            findingCMake.open();
            await acting;
        });
    }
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
