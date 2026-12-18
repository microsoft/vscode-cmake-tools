import { expect } from 'chai';
import * as os from 'os';
import * as vscode from 'vscode';
import { CMakeProject } from '@cmt/cmakeProject';
import { CPackDriver } from '@cmt/cpack';
import { CMakePreconditionProblems } from '@cmt/drivers/cmakeDriver';

suite('CMake: Run CPack with the configurations of a package preset', () => {
    // A project with the members that cpack and stop use, which records the configuration of each build. Without a driver,
    // like right after the folder was opened, stop() finds no driver to stop.
    function packagingProject(driver: any, buildPresetConfiguration: string | undefined, builds: (string | undefined)[], runCPack: (...args: any[]) => Promise<number> = async () => 0,
        afterBuild?: (project: CMakeProject, configuration?: string) => Promise<void>, hasDriver: boolean = true): CMakeProject {
        return Object.create(CMakeProject.prototype, {
            isBusy: { value: { set: () => {} } },
            buildPreset: { value: { name: 'build', configuration: buildPresetConfiguration } },
            getCMakeDriverInstance: { value: async () => driver },
            _cmakeDriver: { value: Promise.resolve(hasDriver ? driver : null) },
            driverOperations: { value: new Set() },
            stopRequests: { value: 0, writable: true },
            activeBuild: { value: Promise.resolve({ exitCode: 0 }), writable: true },
            build: {
                value: async function (this: CMakeProject, _targets?: string[], _showCommandOnly?: boolean, _isBuildCommand?: boolean, _token?: vscode.CancellationToken, _isAutomatic?: boolean, configuration?: string) {
                    builds.push(configuration);
                    await afterBuild?.(this, configuration);
                    return { exitCode: configuration === 'Fails' ? 1 : 0 };
                }
            },
            cPackageController: { value: { runCPack } }
        });
    }

    // A driver with a multi-config generator, with no process to stop between builds.
    const multiConfigDriver = (configurations: string[]) => ({
        useCMakePresets: true,
        isMultiConfig: false,
        isMultiConfFast: true,
        packagePreset: { name: 'package', configurations },
        configOrBuildInProgress: () => false,
        stopCurrentProcess: async () => {}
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

    // Cancels like `CMake: Cancel Build for All Projects` while the build of the given configuration runs (undefined: the
    // build with the build preset), which stops the project only if it has something to stop.
    async function cancelDuringBuildOf(canceledConfiguration: string | undefined) {
        const builds: (string | undefined)[] = [];
        let packaged = false;
        let stopped: boolean | undefined;
        const project = packagingProject(multiConfigDriver(['Debug', 'Release', 'RelWithDebInfo']), 'Debug', builds, async (_driver, _preset, _consumer, canceled?: () => boolean) => {
            packaged = !canceled?.();
            return packaged ? 0 : -1;
        }, async (p, configuration) => {
            if (configuration === canceledConfiguration) {
                stopped = await p.isConfigureOrBuildRunning() && await p.stop();
            }
        });
        return { result: await project.cpack(), builds, packaged, stopped };
    }

    test('A cancel during a build keeps the next build from starting', async () => {
        expect(await cancelDuringBuildOf(undefined)).to.deep.equal({ result: -1, builds: [undefined], packaged: false, stopped: true });
    });

    test('A cancel during the last build keeps CPack from starting', async () => {
        expect(await cancelDuringBuildOf('RelWithDebInfo')).to.deep.equal({ result: -1, builds: [undefined, 'Release', 'RelWithDebInfo'], packaged: false, stopped: true });
    });

    const kitsDriver = { ...multiConfigDriver([]), useCMakePresets: false, packagePreset: undefined };
    for (const [mode, driver] of [['presets', multiConfigDriver(['Debug', 'Release'])], ['kits', kitsDriver]] as const) {
        test(`A cancel before the project has a driver keeps the other builds and CPack from starting (${mode})`, async () => {
            const builds: (string | undefined)[] = [];
            let packaged = false;
            const project = packagingProject(driver, 'Debug', builds, async (_driver, _preset, _consumer, canceled?: () => boolean) => {
                packaged = !canceled?.();
                return packaged ? 0 : -1;
            }, async (p, configuration) => {
                if (configuration === undefined) {
                    // Like `CMake: Cancel Build for All Projects` while the first build hasn't found the driver yet.
                    await p.isConfigureOrBuildRunning() && await p.stop();
                }
            }, false);

            expect({ result: await project.cpack(), builds, packaged }).to.deep.equal({ result: -1, builds: [undefined], packaged: false });
        });
    }

    test('A second Run CPack while the first one runs is rejected, and a cancel still stops the first one', async () => {
        const problems: CMakePreconditionProblems[] = [];
        let second: number | undefined;
        let stopped: boolean | undefined;
        let overlapped = false;
        const builds: (string | undefined)[] = [];
        const project = packagingProject(multiConfigDriver(['Debug', 'Release']), 'Debug', builds, async (_driver, _preset, _consumer, canceled?: () => boolean) => canceled?.() ? -1 : 0, async p => {
            // During the first build of the first Run CPack.
            if (!overlapped) {
                overlapped = true;
                second = await p.cpack();
                stopped = await p.isConfigureOrBuildRunning() && await p.stop();
            }
        });
        Object.defineProperty(project, 'cmakePreConditionProblemHandler', {
            value: async (problem: CMakePreconditionProblems) => {
                problems.push(problem);
                return false;
            }
        });

        expect({ first: await project.cpack(), second, problems, stopped, builds }).to.deep.equal({
            first: -1, second: -1, problems: [CMakePreconditionProblems.BuildIsAlreadyRunning], stopped: true, builds: [undefined]
        });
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

    test('A CPack run canceled while its command is prepared does not start', async () => {
        const commands: string[][] = [];
        let canceled = false;
        const driver = {
            ...cpackDriver({ name: 'package', configurations: ['Debug', 'Release'] }, commands),
            // Like a cancel while the environment of the command is prepared.
            getCPackCommandEnvironment: async () => {
                canceled = true;
                return {};
            }
        };
        const cpack = new CPackDriver({ getCPackPath: async () => 'cpack', config: { cpackArgs: [] } } as any);

        expect(await cpack.runCPack(driver as any, undefined, undefined, () => canceled)).to.equal(-1);
        expect(commands).to.deep.equal([]);
    });

    test('Passes the configurations of the package preset to CPack once, or else the current build type', async () => {
        const cpack = new CPackDriver({ getCPackPath: async () => 'cpack', config: { cpackArgs: [] } } as any);
        const commands: string[][] = [];

        expect(await cpack.runCPack(cpackDriver({ name: 'package', configurations: ['Debug', 'Release'] }, commands) as any)).to.equal(0);
        expect(await cpack.runCPack(cpackDriver({ name: 'package' }, commands) as any)).to.equal(0);
        expect(commands).to.deep.equal([['-C', 'Debug;Release'], ['-C', 'Debug']]);
    });
});
