import { expect } from 'chai';
import * as path from 'path';
import { WorkflowDriver } from '@cmt/workflow';
import { CMakeDriver } from '@cmt/drivers/drivers';
import { ProjectController } from '@cmt/projectController';
import { DirectoryContext } from '@cmt/workspace';
import { BuildPreset, ConfigurePreset, PackagePreset, PresetsFile, TestPreset, WorkflowPreset, setExpandedPresets } from '@cmt/presets/preset';

type StepType = 'build' | 'test' | 'package';
const workspaceFolder = path.join(path.sep, 'cmake-tools-tests', 'workflow-preset-state');
const configurePreset: ConfigurePreset = { name: 'default', generator: 'Unix Makefiles' };
const presets = ['client', 'server'].map(name => ({ name, configurePreset: 'default' }));

class FakeProject {
    configurePreset = configurePreset;
    buildPreset: BuildPreset | null = presets[1];
    testPreset: TestPreset | null = presets[1];
    packagePreset: PackagePreset | null = presets[1];
    readonly runs: string[] = [];
    readonly selections: string[] = [];

    async setBuildPreset(name: string | null) {
        this.selections.push(`build:${name}`);
        this.buildPreset = presets.find(p => p.name === name) ?? null;
    }
    async setTestPreset(name: string | null) {
        this.selections.push(`test:${name}`);
        this.testPreset = presets.find(p => p.name === name) ?? null;
    }
    async setPackagePreset(name: string | null) {
        this.selections.push(`package:${name}`);
        this.packagePreset = presets.find(p => p.name === name) ?? null;
    }
    async configureInternal() {
        return { exitCode: 0 };
    }
    async runBuild() {
        this.runs.push(`build:${this.buildPreset?.name}`);
        return { exitCode: 0 };
    }
    async ctest() {
        this.runs.push(`test:${this.testPreset?.name}`);
        return { exitCode: 0 };
    }
    async cpack() {
        this.runs.push(`package:${this.packagePreset?.name}`);
        return 0;
    }
}

async function runSteps(project: FakeProject, type: StepType, names: string[]) {
    const workflowPreset: WorkflowPreset = {
        name: 'workflow',
        steps: [{ type: 'configure', name: 'default' }, ...names.map(name => ({ type, name }))]
    };
    const file: PresetsFile = {
        version: 6,
        configurePresets: [configurePreset], buildPresets: presets,
        testPresets: presets, packagePresets: presets, workflowPresets: [workflowPreset]
    };
    setExpandedPresets(workspaceFolder, file);
    const controller = { getProjectForFolder: async () => project } as unknown as ProjectController;
    const driver = { useCMakePresets: true, workflowPreset, workspaceFolder } as unknown as CMakeDriver;
    try {
        const result = await new WorkflowDriver({} as DirectoryContext, controller).runWorkflow(
            driver, workflowPreset, project.configurePreset, project.buildPreset, project.testPreset, project.packagePreset
        );
        expect(result).to.equal(0);
    } finally {
        setExpandedPresets(workspaceFolder, undefined);
    }
}

suite('Workflow preset selection state', () => {
    for (const type of ['build', 'test', 'package'] as StepType[]) {
        test(`${type} switches back when a later step uses the initially selected preset`, async () => {
            const project = new FakeProject();
            await runSteps(project, type, ['client', 'server']);
            expect(project.runs).to.deep.equal([`${type}:client`, `${type}:server`]);
            expect(project[`${type}Preset`]?.name).to.equal('server');
            expect(project.selections.filter(selection => selection.startsWith(`${type}:`))).to.deep.equal([`${type}:client`, `${type}:server`]);
        });

        test(`${type} restores the initial preset when the workflow ends on another preset`, async () => {
            const project = new FakeProject();
            await runSteps(project, type, ['client']);
            expect(project.runs).to.deep.equal([`${type}:client`]);
            expect(project[`${type}Preset`]?.name).to.equal('server');
            expect(project.selections.filter(selection => selection.startsWith(`${type}:`))).to.deep.equal([`${type}:client`, `${type}:server`]);
        });

        test(`${type} avoids reselecting the preset for repeated steps`, async () => {
            const project = new FakeProject();
            await runSteps(project, type, ['client', 'client']);
            expect(project.runs).to.deep.equal([`${type}:client`, `${type}:client`]);
            expect(project[`${type}Preset`]?.name).to.equal('server');
            expect(project.selections.filter(selection => selection.startsWith(`${type}:`))).to.deep.equal([`${type}:client`, `${type}:server`]);
        });
    }
});
