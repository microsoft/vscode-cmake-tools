import { expect } from 'chai';
import * as path from 'path';
import { WorkflowDriver } from '@cmt/workflow';
import { CMakeDriver } from '@cmt/drivers/drivers';
import { ProjectController } from '@cmt/projectController';
import { DirectoryContext } from '@cmt/workspace';
import { ConfigurePreset, PresetsFile, WorkflowPreset, setExpandedPresets } from '@cmt/presets/preset';

/**
 * A workflow that switches configure presets waits for CMakeProject.setConfigurePreset. If the
 * project switches to kits while that change waits its turn, the change is dropped, and the
 * workflow must not go on to configure the kit as if its preset had been applied.
 */

const workspaceFolder = path.join(path.sep, 'cmake-tools-tests', 'workflow-kits-switch');
const initial: ConfigurePreset = { name: 'initial', generator: 'Ninja' };
const requested: ConfigurePreset = { name: 'requested', generator: 'Ninja' };

class FakeProject {
    configurePreset: ConfigurePreset | null = initial;
    buildPreset = null;
    testPreset = null;
    packagePreset = null;
    useCMakePresets = true;
    readonly calls: string[] = [];

    constructor(private readonly switchToKitsWhileWaiting: boolean) {}

    async setConfigurePreset(name: string | null) {
        this.calls.push(`setConfigurePreset:${name}`);
        if (this.switchToKitsWhileWaiting) {
            // The project switches to kits before the queued change runs, so the change is dropped.
            this.useCMakePresets = false;
            return undefined;
        }
        this.configurePreset = [initial, requested].find(p => p.name === name) ?? null;
        return undefined;
    }
    async configureInternal(_trigger: unknown, _args?: unknown, type?: unknown) {
        this.calls.push(type === undefined ? 'configure' : 'configure:clean');
        return { exitCode: 0 };
    }
}

async function runWorkflow(project: FakeProject) {
    const workflowPreset: WorkflowPreset = { name: 'workflow', steps: [{ type: 'configure', name: requested.name }] };
    const file: PresetsFile = { version: 6, configurePresets: [initial, requested], workflowPresets: [workflowPreset] };
    setExpandedPresets(workspaceFolder, file);
    const controller = { getProjectForFolder: async () => project } as unknown as ProjectController;
    const driver = { useCMakePresets: true, workflowPreset, workspaceFolder } as unknown as CMakeDriver;
    try {
        return await new WorkflowDriver({} as DirectoryContext, controller).runWorkflow(
            driver, workflowPreset, project.configurePreset, null, null, null
        );
    } finally {
        setExpandedPresets(workspaceFolder, undefined);
    }
}

suite('Workflow when the project switches to kits', () => {
    test('stops with a nonzero result when the project switches to kits while the preset change waits', async () => {
        const project = new FakeProject(true);
        const result = await runWorkflow(project);

        expect(result).to.equal(WorkflowDriver.switchedToKits);
        // No configure in kits mode, and no restore of the original preset.
        expect(project.calls).to.deep.equal(['setConfigurePreset:requested']);
    });

    test('configures and restores as before when the project keeps using presets', async () => {
        const project = new FakeProject(false);
        const result = await runWorkflow(project);

        expect(result).to.equal(0);
        expect(project.calls).to.deep.equal([
            'setConfigurePreset:requested',
            'configure:clean',
            'setConfigurePreset:initial',
            'configure:clean'
        ]);
    });
});
