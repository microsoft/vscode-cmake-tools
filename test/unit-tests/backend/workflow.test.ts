import { expect } from 'chai';
import * as path from 'path';
import { WorkflowDriver } from '@cmt/workflow';
import {
    type BuildPreset,
    type PresetsFile,
    type WorkflowPreset,
    setExpandedPresets
} from '@cmt/presets/preset';

const workspaceFolder = path.join(path.sep, 'cmake-tools-tests', 'workflow');

/**
 * A stand-in for CMakeProject that records the targets of every build the
 * workflow starts. The side bar build target is not visible to the workflow:
 * runBuild() resolves it only when it is called without targets.
 */
class FakeProject {
    buildPreset: BuildPreset | null = null;
    readonly builds: (string[] | undefined)[] = [];

    constructor(private readonly presets: BuildPreset[]) {}

    async setBuildPreset(name: string | null) {
        this.buildPreset = this.presets.find(p => p.name === name) ?? null;
    }

    async runBuild(targets?: string[]) {
        this.builds.push(targets);
        return { exitCode: 0 };
    }
}

async function runBuildStep(buildPreset: BuildPreset): Promise<(string[] | undefined)[]> {
    const workflowPreset: WorkflowPreset = {
        name: 'workflow',
        steps: [{ type: 'build', name: buildPreset.name }]
    };
    const presetsFile: PresetsFile = { version: 6, buildPresets: [buildPreset], workflowPresets: [workflowPreset] };
    setExpandedPresets(workspaceFolder, presetsFile);

    const project = new FakeProject([buildPreset]);
    const projectController: any = { getProjectForFolder: async () => project };
    const driver: any = { useCMakePresets: true, workflowPreset, workspaceFolder };

    const workflowDriver = new WorkflowDriver({} as any, projectController);
    await workflowDriver.runWorkflow(driver, workflowPreset, null, null, null, null);
    return project.builds;
}

suite('WorkflowDriver build step', () => {
    teardown(() => {
        setExpandedPresets(workspaceFolder, undefined);
    });

    test('builds the targets listed in the build preset', async () => {
        const builds = await runBuildStep({ name: 'build', configurePreset: 'configure', targets: ['client', 'server'] });
        expect(builds).to.deep.equal([['client', 'server']]);
    });

    test('builds a single target given as a string in the build preset', async () => {
        const builds = await runBuildStep({ name: 'build', configurePreset: 'configure', targets: 'client' });
        expect(builds).to.deep.equal([['client']]);
    });

    test('falls back to the default build target when the build preset has no targets', async () => {
        const builds = await runBuildStep({ name: 'build', configurePreset: 'configure' });
        expect(builds).to.deep.equal([undefined]);
    });

    test('falls back to the default build target when the build preset targets is an empty string', async () => {
        const builds = await runBuildStep({ name: 'build', configurePreset: 'configure', targets: '' });
        expect(builds).to.deep.equal([undefined]);
    });
});
