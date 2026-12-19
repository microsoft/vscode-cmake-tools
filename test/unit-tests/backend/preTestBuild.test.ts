import * as chai from 'chai';
import { expect } from 'chai';
import * as chaiAsPromised from 'chai-as-promised';
import { CMakeProject } from '@cmt/cmakeProject';
import { shouldBuildBeforeTestOperation } from '@cmt/preTestBuild';

chai.use(chaiAsPromised);

suite('Build before test operations', () => {
    test('running tests builds first when cmake.buildBeforeRun is on', () => {
        expect(shouldBuildBeforeTestOperation('ctest', true)).to.equal(true);
    });

    test('running tests skips the build when cmake.buildBeforeRun is off', () => {
        expect(shouldBuildBeforeTestOperation('ctest', false)).to.equal(false);
    });

    test('packaging always builds first', () => {
        expect(shouldBuildBeforeTestOperation('cpack', true)).to.equal(true);
        expect(shouldBuildBeforeTestOperation('cpack', false)).to.equal(true);
    });

    test('refreshing the test list always builds first', () => {
        expect(shouldBuildBeforeTestOperation('refreshTests', true)).to.equal(true);
        expect(shouldBuildBeforeTestOperation('refreshTests', false)).to.equal(true);
    });
});

suite('Build before CMakeProject test operations', () => {
    // Only the members ctest, cpack, refreshTests and preTest use. Each step is recorded instead of running CMake.
    function stubbedProject(buildBeforeRun: boolean, steps: string[], configureExitCode: number = 0): CMakeProject {
        return Object.create(CMakeProject.prototype, {
            workspaceContext: { value: { config: { buildBeforeRun } } },
            isBusy: { value: { set: () => {} } },
            ensureConfigured: {
                value: async () => {
                    steps.push('configure');
                    return { exitCode: configureExitCode };
                }
            },
            build: {
                value: async () => {
                    steps.push('build');
                    return { exitCode: 0 };
                }
            },
            getCMakeDriverInstance: { value: async () => ({}) },
            cTestController: {
                value: {
                    runCTest: async () => {
                        steps.push('ctest');
                        return { exitCode: 0 };
                    },
                    refreshTests: async () => {
                        steps.push('refreshTests');
                        return 0;
                    }
                }
            },
            cPackageController: {
                value: {
                    runCPack: async () => {
                        steps.push('cpack');
                        return 0;
                    }
                }
            }
        });
    }

    test('running tests builds first when cmake.buildBeforeRun is on', async () => {
        const steps: string[] = [];
        await stubbedProject(true, steps).ctest();
        expect(steps).to.deep.equal(['build', 'ctest']);
    });

    test('running tests only configures when cmake.buildBeforeRun is off', async () => {
        const steps: string[] = [];
        await stubbedProject(false, steps).ctest();
        expect(steps).to.deep.equal(['configure', 'ctest']);
    });

    test('running tests stops before CTest when the configure fails and cmake.buildBeforeRun is off', async () => {
        const steps: string[] = [];
        await expect(stubbedProject(false, steps, 1).ctest()).to.be.rejectedWith('Failed to configure project');
        expect(steps).to.deep.equal(['configure']);
    });

    test('packaging builds first when cmake.buildBeforeRun is off', async () => {
        const steps: string[] = [];
        await stubbedProject(false, steps).cpack();
        expect(steps).to.deep.equal(['build', 'cpack']);
    });

    test('refreshing the test list builds first when cmake.buildBeforeRun is off', async () => {
        const steps: string[] = [];
        await stubbedProject(false, steps).refreshTests();
        expect(steps).to.deep.equal(['build', 'refreshTests']);
    });
});
