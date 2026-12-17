import { expect } from 'chai';
import * as os from 'os';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { CMakeBuildRunner } from '@cmt/cmakeBuildRunner';
import { CMakeProject } from '@cmt/cmakeProject';
import { CMakeTaskProvider } from '@cmt/cmakeTaskProvider';
import { CPackDriver } from '@cmt/cpack';
import { CMakePreconditionProblems } from '@cmt/drivers/cmakeDriver';
import { CMakeFileApiDriver } from '@cmt/drivers/drivers';

suite('CMake: Run CPack with the configurations of a package preset', () => {
    teardown(() => sinon.restore());

    // A project with the members that cpack uses, which records the configuration and cancellation token of each build.
    function packagingProject(driver: any, buildPresetConfiguration: string | undefined, builds: (string | undefined)[], runCPack: (...args: any[]) => Promise<number> = async () => 0,
        afterBuild?: (project: CMakeProject, configuration?: string) => Promise<void>, buildTokens: (vscode.CancellationToken | undefined)[] = []): CMakeProject {
        return Object.create(CMakeProject.prototype, {
            isBusy: { value: { set: () => {} } },
            buildPreset: { value: { name: 'build', configuration: buildPresetConfiguration } },
            getCMakeDriverInstance: { value: async () => driver },
            // No driver process to stop or wait for.
            _cmakeDriver: { value: Promise.resolve(null) },
            driverOperations: { value: new Set() },
            build: {
                value: async function (this: CMakeProject, _targets?: string[], _showCommandOnly?: boolean, _isBuildCommand?: boolean, token?: vscode.CancellationToken, _isAutomatic?: boolean, configuration?: string) {
                    builds.push(configuration);
                    buildTokens.push(token);
                    await afterBuild?.(this, configuration);
                    return { exitCode: configuration === 'Fails' ? 1 : 0 };
                }
            },
            cPackageController: { value: { runCPack } }
        });
    }

    const multiConfigDriver = (configurations: string[]) => ({
        useCMakePresets: true,
        isMultiConfig: false,
        isMultiConfFast: true,
        packagePreset: { name: 'package', configurations }
    });

    test('Builds the configurations of the package preset that the build preset does not build', async () => {
        const builds: (string | undefined)[] = [];
        const project = packagingProject(multiConfigDriver(['Debug', 'Release', 'RelWithDebInfo']), 'Debug', builds);

        expect(await project.cpack()).to.equal(0);
        // The first build is the usual one with the build preset.
        expect(builds).to.deep.equal([undefined, 'Release', 'RelWithDebInfo']);
    });

    test('Builds only with the build preset for a single-config generator or in a workflow', async () => {
        const singleConfigDriver = { ...multiConfigDriver(['Debug', 'Release']), isMultiConfFast: false };
        for (const [driver, fromWorkflow] of [[singleConfigDriver, false], [multiConfigDriver(['Debug', 'Release']), true]] as const) {
            const builds: (string | undefined)[] = [];
            expect(await packagingProject(driver, 'Debug', builds).cpack(fromWorkflow)).to.equal(0);
            expect(builds).to.deep.equal([undefined]);
        }
    });

    test('Does not package when a configuration fails to build', async () => {
        const builds: (string | undefined)[] = [];
        let packaged = false;
        const project = packagingProject(multiConfigDriver(['Debug', 'Fails', 'Release']), 'Debug', builds, async () => {
            packaged = true;
            return 0;
        });

        let error: Error | undefined;
        try {
            await project.cpack();
        } catch (e) {
            error = e as Error;
        }
        expect(error?.message).to.equal('Build failed.');
        expect(builds).to.deep.equal([undefined, 'Fails']);
        expect(packaged).to.be.false;
    });

    // Cancels like `CMake: Cancel Build` once the build of the given configuration ended (undefined: the build preset's).
    async function cancelAfterBuildOf(canceledConfiguration: string | undefined) {
        const builds: (string | undefined)[] = [];
        let packaged = false;
        let stopFindsWork: boolean | undefined;
        const project = packagingProject(multiConfigDriver(['Debug', 'Release', 'RelWithDebInfo']), 'Debug', builds, async () => {
            packaged = true;
            return 0;
        }, async (p, configuration) => {
            if (configuration === canceledConfiguration) {
                // `CMake: Cancel Build for All Projects` only stops the projects that have something to stop.
                stopFindsWork = await p.isConfigureOrBuildRunning();
                await p.stop();
            }
        });
        return { result: await project.cpack(), builds, packaged, stopFindsWork };
    }

    test('A cancel after a build stops the next build from starting', async () => {
        expect(await cancelAfterBuildOf(undefined)).to.deep.equal({ result: -1, builds: [undefined], packaged: false, stopFindsWork: true });
    });

    test('A cancel after the last build stops CPack from starting', async () => {
        expect(await cancelAfterBuildOf('RelWithDebInfo')).to.deep.equal({ result: -1, builds: [undefined, 'Release', 'RelWithDebInfo'], packaged: false, stopFindsWork: true });
    });

    test('A second Run CPack while the first one prepares its build is rejected, and a cancel still stops the first one', async () => {
        const events: string[] = [];
        const problems: CMakePreconditionProblems[] = [];
        let building = false;
        let resumeFirstBuild: (() => void) | undefined;
        let firstBuildPaused!: () => void;
        const firstBuildStarted = new Promise<void>(resolve => firstBuildPaused = resolve);
        const project: CMakeProject = Object.create(CMakeProject.prototype, {
            isBusy: { value: { set: () => {} } },
            buildPreset: { value: { name: 'build', configuration: 'Debug' } },
            getCMakeDriverInstance: { value: async () => multiConfigDriver(['Debug', 'Release']) },
            _cmakeDriver: { value: Promise.resolve(null) },
            driverOperations: { value: new Set() },
            cmakePreConditionProblemHandler: {
                value: async (problem: CMakePreconditionProblems) => {
                    problems.push(problem);
                    return false;
                }
            },
            build: {
                value: async (_targets?: string[], _showCommandOnly?: boolean, _isBuildCommand?: boolean, _token?: vscode.CancellationToken, _isAutomatic?: boolean, configuration?: string) => {
                    const name = configuration ?? 'Debug';
                    if (building) {
                        // Like the driver when another build runs.
                        events.push(`${name} rejected`);
                        return { exitCode: -1 };
                    }
                    building = true;
                    events.push(name);
                    if (!resumeFirstBuild) {
                        // The first invocation waits here, after it took its cancellation and before its build ends.
                        await new Promise<void>(resolve => {
                            resumeFirstBuild = resolve;
                            firstBuildPaused();
                        });
                    }
                    building = false;
                    return { exitCode: 0 };
                }
            },
            cPackageController: {
                value: {
                    runCPack: async () => {
                        events.push('cpack');
                        return 0;
                    }
                }
            }
        });

        const first = project.cpack();
        await firstBuildStarted;
        const second = await project.cpack().catch((e: Error) => e.message);
        // `CMake: Cancel Build for All Projects` only stops the projects that have something to stop.
        const stopFindsWork = await project.isConfigureOrBuildRunning();
        await project.stop();
        resumeFirstBuild!();

        expect({ second, problems, stopFindsWork, first: await first, events }).to.deep.equal({
            second: -1, problems: [CMakePreconditionProblems.BuildIsAlreadyRunning], stopFindsWork: true, first: -1, events: ['Debug']
        });
    });

    test('Passes one cancellation token to the build with the build preset, the other builds and CPack', async () => {
        const builds: (string | undefined)[] = [];
        const tokens: (vscode.CancellationToken | undefined)[] = [];
        const project = packagingProject(multiConfigDriver(['Debug', 'Release']), 'Debug', builds, async (...args: any[]) => {
            tokens.push(args[3]);
            return 0;
        }, undefined, tokens);

        expect(await project.cpack()).to.equal(0);
        expect(builds).to.deep.equal([undefined, 'Release']);
        expect(tokens).to.have.lengthOf(3);
        expect(tokens[0]).to.not.be.undefined;
        expect(tokens.every(token => token === tokens[0])).to.be.true;
    });

    // A promise that the test resolves, to pause the preparation of a build or of CPack.
    function pausedPreparation<T>() {
        let resume!: (value: T) => void;
        let started!: () => void;
        const startedPromise = new Promise<void>(resolve => started = resolve);
        const prepare = () => {
            started();
            return new Promise<T>(resolve => resume = resolve);
        };
        return { prepare, started: startedPromise, resume: (value: T) => resume(value) };
    }

    for (const buildTask of [false, true]) {
        test(`A build canceled while its command is prepared does not start (${buildTask ? 'build task' : 'build process'})`, async () => {
            const preparation = pausedPreparation<any>();
            const started: string[] = [];
            const buildRunner = new CMakeBuildRunner();
            // Only the members that a build uses.
            const driver: CMakeFileApiDriver = Object.create(CMakeFileApiDriver.prototype, {
                isConfigInProgress: { value: false },
                cmakeBuildRunner: { value: buildRunner },
                m_stop_process: { value: false, writable: true },
                useCMakePresets: { value: true },
                sourceDir: { value: os.tmpdir() },
                expansionOptions: { value: { vars: {} } },
                config: { value: { outputLogEncoding: 'utf8', buildTask } },
                getCMakeBuildCommand: { value: preparation.prepare },
                executeCommand: {
                    value: () => {
                        started.push('process');
                        return { child: undefined, result: Promise.resolve({ retc: 0, stdout: '', stderr: '' }) };
                    }
                },
                doPostBuild: { value: async () => true },
                _refreshExpansions: { value: async () => {} }
            });
            sinon.stub(CMakeTaskProvider, 'findBuildTask').resolves({} as any);
            sinon.stub(CMakeTaskProvider, 'resolveInternalTask').resolves({ task: {} as any, exitCodePromise: Promise.resolve(0) });
            sinon.stub(vscode.tasks, 'executeTask').callsFake(async () => {
                started.push('task');
                return {} as any;
            });
            const cancellation = new vscode.CancellationTokenSource();

            // The build task only runs for the build command with the configuration of the build preset.
            const building = buildTask ? driver.build(['all'], undefined, true, undefined, cancellation.token) : driver.build(['all'], undefined, false, 'Release', cancellation.token);
            await preparation.started;
            // Like `CMake: Cancel Build for All Projects` while the build command is prepared.
            cancellation.cancel();
            preparation.resume({ command: 'cmake', args: ['--build', os.tmpdir()], build_env: {} });

            // Like a build that was stopped, and the next build can start.
            expect(await building).to.equal(null);
            expect(started).to.deep.equal([]);
            expect(buildRunner.isBuildInProgress()).to.be.false;
        });
    }

    test('CPack canceled while its command is prepared does not start', async () => {
        const preparation = pausedPreparation<any>();
        const commands: string[][] = [];
        const driver = { ...cpackDriver({ name: 'package', configurations: ['Debug', 'Release'] }, commands), getCPackCommandEnvironment: preparation.prepare };
        const cpack = new CPackDriver({ getCPackPath: async () => 'cpack', config: { cpackArgs: [] } } as any);
        const cancellation = new vscode.CancellationTokenSource();

        const packaging = cpack.runCPack(driver as any, undefined, undefined, cancellation.token);
        await preparation.started;
        cancellation.cancel();
        preparation.resume({});

        expect(await packaging).to.equal(-1);
        expect(commands).to.deep.equal([]);
    });

    // A driver with the members that runCPack uses, which records the CPack arguments.
    function cpackDriver(packagePreset: any, commands: string[][]) {
        return {
            useCMakePresets: true,
            packagePreset,
            currentBuildType: 'Debug',
            expansionOptions: { vars: {} },
            binaryDir: os.tmpdir(),
            getCPackCommandEnvironment: async () => ({}),
            executeCommand: (_command: string, args: string[]) => {
                commands.push(args);
                return { result: Promise.resolve({ retc: 0, stdout: '', stderr: '' }) };
            }
        };
    }

    test('Passes the configurations of the package preset to CPack once, or else the current build type', async () => {
        const cpack = new CPackDriver({ getCPackPath: async () => 'cpack', config: { cpackArgs: [] } } as any);
        const commands: string[][] = [];

        expect(await cpack.runCPack(cpackDriver({ name: 'package', configurations: ['Debug', 'Release'] }, commands) as any)).to.equal(0);
        expect(await cpack.runCPack(cpackDriver({ name: 'package' }, commands) as any)).to.equal(0);
        expect(commands).to.deep.equal([['-C', 'Debug;Release'], ['-C', 'Debug']]);
    });
});
