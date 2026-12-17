import { expect } from 'chai';
import * as os from 'os';
import { CMakeProject } from '@cmt/cmakeProject';
import { CPackDriver } from '@cmt/cpack';

suite('CMake: Run CPack with the configurations of a package preset', () => {
    // A project with the members that cpack uses, which records the configuration of each build.
    function packagingProject(driver: any, buildPresetConfiguration: string | undefined, builds: (string | undefined)[], runCPack = async () => 0,
        afterBuild?: (project: CMakeProject, configuration?: string) => Promise<void>): CMakeProject {
        return Object.create(CMakeProject.prototype, {
            isBusy: { value: { set: () => {} } },
            buildPreset: { value: { name: 'build', configuration: buildPresetConfiguration } },
            getCMakeDriverInstance: { value: async () => driver },
            // No driver process to stop or wait for.
            _cmakeDriver: { value: Promise.resolve(null) },
            driverOperations: { value: new Set() },
            build: {
                value: async function (this: CMakeProject, _targets?: string[], _showCommandOnly?: boolean, _isBuildCommand?: boolean, _token?: any, _isAutomatic?: boolean, configuration?: string) {
                    builds.push(configuration);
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
