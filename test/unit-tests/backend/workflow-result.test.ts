import { expect } from 'chai';
import { CMakeProject } from '@cmt/cmakeProject';
import { ExtensionManager } from '@cmt/extension';

suite('Workflow command exit codes', () => {
    function projectWithResult(exitCode: number) {
        const driver = {};
        const workflowPreset = { name: 'workflow' };
        const configurePreset = { name: 'configure' };
        const buildPreset = { name: 'build' };
        const testPreset = { name: 'test' };
        const packagePreset = { name: 'package' };
        const calls: unknown[][] = [];
        const receiver = {
            getCMakeDriverInstance: async () => driver,
            workflowController: {
                runWorkflow: async (...args: unknown[]) => {
                    calls.push(args);
                    return exitCode;
                }
            },
            workflowPreset, configurePreset, buildPreset, testPreset, packagePreset
        } as unknown as CMakeProject;
        return {
            workflow: () => CMakeProject.prototype.workflow.call(receiver),
            calls,
            expectedArguments: [driver, workflowPreset, configurePreset, buildPreset, testPreset, packagePreset]
        };
    }

    for (const code of [0, -2, -3]) {
        test(`preserves workflow controller exit code ${code}`, async () => {
            const project = projectWithResult(code);
            expect(await project.workflow()).to.equal(code);
            expect(project.calls).to.deep.equal([project.expectedArguments]);
        });
    }

    test('still rejects when the CMake driver is unavailable', async () => {
        const receiver = { getCMakeDriverInstance: async () => null } as unknown as CMakeProject;
        let error: unknown;
        try {
            await CMakeProject.prototype.workflow.call(receiver);
        } catch (e) {
            error = e;
        }
        expect(error).to.be.instanceOf(Error);
        expect((error as Error).message).to.contain('CMake driver died before starting workflow.');
    });

    async function workflowAll(projects: ReturnType<typeof projectWithResult>[]) {
        const manager = {
            projectController: { getAllCMakeProjects: () => projects },
            ensureActiveConfigurePresetOrKit: async () => true
        } as unknown as ExtensionManager;
        return ExtensionManager.prototype.runCMakeCommandForAll.call(manager, project => project.workflow());
    }

    test('runs every project when their workflows succeed', async () => {
        const projects = [projectWithResult(0), projectWithResult(0)];
        expect(await workflowAll(projects)).to.equal(0);
        for (const project of projects) {
            expect(project.calls).to.have.lengthOf(1);
        }
    });

    test('stops at the failing project and returns its failure', async () => {
        const projects = [projectWithResult(0), projectWithResult(-2), projectWithResult(0)];
        expect(await workflowAll(projects)).to.equal(-2);
        expect(projects.map(project => project.calls.length)).to.deep.equal([1, 1, 0]);
    });
});
