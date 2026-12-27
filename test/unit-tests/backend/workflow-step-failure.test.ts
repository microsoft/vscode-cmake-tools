import { expect } from 'chai';
import * as path from 'path';
import { WorkflowDriver } from '@cmt/workflow';
import { CMakeDriver } from '@cmt/drivers/drivers';
import { ProjectController } from '@cmt/projectController';
import { DirectoryContext } from '@cmt/workspace';
import { BuildPreset, ConfigurePreset, PackagePreset, PresetsFile, TestPreset, WorkflowPreset, setExpandedPresets } from '@cmt/presets/preset';

type StepType = 'configure' | 'build' | 'test' | 'package';
const workspaceFolder = path.join(path.sep, 'cmake-tools-tests', 'workflow-step-failure');
const configurePreset: ConfigurePreset = { name: 'default', generator: 'Unix Makefiles' };
const presets = ['first', 'second'].map(name => ({ name, configurePreset: 'default' }));

class FakeProject {
    configurePreset = configurePreset;
    buildPreset: BuildPreset | null = presets[0];
    testPreset: TestPreset | null = presets[0];
    packagePreset: PackagePreset | null = presets[0];
    readonly runs: string[] = [];

    constructor(private readonly results: Partial<Record<StepType, number>>) {}

    async setBuildPreset(name: string | null) {
        this.buildPreset = presets.find(p => p.name === name) ?? null;
    }
    async setTestPreset(name: string | null) {
        this.testPreset = presets.find(p => p.name === name) ?? null;
    }
    async setPackagePreset(name: string | null) {
        this.packagePreset = presets.find(p => p.name === name) ?? null;
    }
    async configureInternal() {
        this.runs.push('configure');
        return { exitCode: this.results.configure ?? 0 };
    }
    async runBuild() {
        this.runs.push(`build:${this.buildPreset?.name}`);
        return { exitCode: this.results.build ?? 0 };
    }
    async ctest() {
        this.runs.push(`test:${this.testPreset?.name}`);
        return { exitCode: this.results.test ?? 0 };
    }
    async cpack() {
        this.runs.push(`package:${this.packagePreset?.name}`);
        return this.results.package ?? 0;
    }
}

async function runWorkflow(project: FakeProject, steps: { type: StepType; name: string }[]) {
    const workflowPreset: WorkflowPreset = { name: 'workflow', steps };
    const file: PresetsFile = {
        version: 6,
        configurePresets: [configurePreset], buildPresets: presets,
        testPresets: presets, packagePresets: presets, workflowPresets: [workflowPreset]
    };
    setExpandedPresets(workspaceFolder, file);
    const controller = { getProjectForFolder: async () => project } as unknown as ProjectController;
    const driver = { useCMakePresets: true, workflowPreset, workspaceFolder } as unknown as CMakeDriver;
    try {
        return await new WorkflowDriver({} as DirectoryContext, controller).runWorkflow(
            driver, workflowPreset, project.configurePreset, project.buildPreset, project.testPreset, project.packagePreset
        );
    } finally {
        setExpandedPresets(workspaceFolder, undefined);
    }
}

const configure = { type: 'configure' as StepType, name: 'default' };

suite('Workflow step failures', () => {
    for (const [type, code] of [['build', 2], ['test', 8], ['package', 1]] as [StepType, number][]) {
        test(`stops after a failing ${type} step and returns its result`, async () => {
            const project = new FakeProject({ [type]: code });
            const result = await runWorkflow(project, [configure, { type, name: 'first' }, { type, name: 'second' }]);
            expect(result).to.equal(code);
            expect(project.runs).to.deep.equal(['configure', `${type}:first`]);
        });
    }

    test('stops after a failing configure step and returns its result', async () => {
        const project = new FakeProject({ configure: 1 });
        const result = await runWorkflow(project, [configure, { type: 'build', name: 'first' }]);
        expect(result).to.equal(1);
        expect(project.runs).to.deep.equal(['configure']);
    });

    test('restores the initial build preset after a failing step', async () => {
        const project = new FakeProject({ build: 2 });
        project.buildPreset = presets[1];
        const result = await runWorkflow(project, [configure, { type: 'build', name: 'first' }, { type: 'build', name: 'second' }]);
        expect(result).to.equal(2);
        expect(project.buildPreset?.name).to.equal('second');
    });

    test('runs every step and returns 0 when all steps succeed', async () => {
        const project = new FakeProject({});
        const result = await runWorkflow(project, [
            configure, { type: 'build', name: 'first' }, { type: 'test', name: 'first' }, { type: 'package', name: 'first' }
        ]);
        expect(result).to.equal(0);
        expect(project.runs).to.deep.equal(['configure', 'build:first', 'test:first', 'package:first']);
    });
});
