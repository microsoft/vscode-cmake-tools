import { DirectoryContext } from '@cmt/workspace';
import * as vscode from 'vscode';
import { CMakeDriver } from '@cmt/drivers/drivers';
import * as nls from 'vscode-nls';
import { CMakeProject, ConfigureType } from '@cmt/cmakeProject';
import { WorkflowPreset, ConfigurePreset, BuildPreset, TestPreset, PackagePreset, getPresetByName, allConfigurePresets, allBuildPresets, allTestPresets, allPackagePresets } from '@cmt/presets/preset';
import * as proc from '@cmt/proc';
import { ProjectController } from '@cmt/projectController';

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();

import * as logging from '@cmt/logging';
import { ConfigureTrigger } from '@cmt/cmakeProject';
const log = logging.createLogger('workflow');

/**
 * The WorkflowDriver class is responsible for managing and executing workflows
 * in the CMake Tools extension.
 * A workflow preset is defined in a Presets file and involves a sequence of steps
 * such as configuring, building, testing, and packaging a CMake project.
 */
export class WorkflowDriver implements vscode.Disposable {
    /**
     * Creates an instance of WorkflowDriver.
     * @param ws The directory context for the workspace.
     * @param projectController Optional project controller for managing projects.
     */
    constructor(
        readonly ws: DirectoryContext,
        private readonly projectController?: ProjectController
    ) {}

    dispose() {}

    /**
     * Runs the specified workflow using the provided CMake driver and presets.
     * The validatePresetsFile function in presetsController ensures that the workflow
     * presets are correct in structure, so no validation is needed here.
     * @param driver The CMake driver to use for running the workflow.
     * @param workflowPreset Optional workflow preset to use.
     * @param configurePreset Optional configure preset to use.
     * @param buildPreset Optional build preset to use.
     * @param testPreset Optional test preset to use.
     * @param packagePreset Optional package preset to use.
     */
    public async runWorkflow(
        driver: CMakeDriver,
        workflowPreset?: WorkflowPreset | null,
        configurePreset?: ConfigurePreset | null,
        buildPreset?: BuildPreset | null,
        testPreset?: TestPreset | null,
        packagePreset?: PackagePreset | null,
        _consumer?: proc.OutputConsumer
    ): Promise<number> {
        if (driver.useCMakePresets && !driver.workflowPreset) {
            log.error(
                localize(
                    "workflow.preset.not.set",
                    "Workflow preset is not set"
                )
            );
            return -3;
        }
        const oldConfigurePreset = configurePreset;
        const oldBuildPreset = buildPreset;
        const oldTestPreset = testPreset;
        const oldPackagePreset = packagePreset;

        const prj = await this.projectController?.getProjectForFolder(
            driver.workspaceFolder
        );
        if (!prj) {
            log.error(
                localize(
                    "no.project.found",
                    "No project found for folder {0}",
                    driver.workspaceFolder
                )
            );
            return -2;
        }

        let newConfigurePreset: ConfigurePreset | null = null;
        let newBuildPreset: BuildPreset | null = null;
        let newTestPreset: TestPreset | null = null;
        let newPackagePreset: PackagePreset | null = null;
        const workflowSteps = workflowPreset?.steps || [];
        let cleanWorkflowConfigure: boolean = false;
        for (const step of workflowSteps) {
            switch (step.type) {
                case "configure":
                    newConfigurePreset = getPresetByName(
                        allConfigurePresets(driver.workspaceFolder),
                        step.name
                    );
                    if (newConfigurePreset?.name !== oldConfigurePreset?.name) {
                        await prj.setConfigurePreset(
                            newConfigurePreset?.name || null
                        );
                        if (!newConfigurePreset || prj.configurePreset?.name !== newConfigurePreset.name) {
                            log.error(localize('workflow.configure.preset.failed', 'Workflow stopped: unable to switch to configure preset "{0}".', step.name));
                            return -1;
                        }
                        // If the workflow configure preset is different than the current project configure preset
                        // it is better to re-configure clean.
                        cleanWorkflowConfigure = true;
                    }

                    if (cleanWorkflowConfigure) {
                        log.info(
                            localize(
                                "workflow.configuring.clean",
                                "Configuring clean project with the {0} configure preset of the workflow.",
                                newConfigurePreset?.name
                            )
                        );
                    } else {
                        log.info(
                            localize(
                                "workflow.configuring",
                                "Configuring project with the {0} configure preset of the workflow.",
                                newConfigurePreset?.name
                            )
                        );
                    }
                    const configureExit = await this.configureProject(prj, cleanWorkflowConfigure);
                    if (configureExit !== 0) {
                        return configureExit;
                    }
                    break;

                case "build":
                    newBuildPreset = getPresetByName(
                        allBuildPresets(driver.workspaceFolder),
                        step.name
                    );
                    if (newBuildPreset?.name !== oldBuildPreset?.name) {
                        await prj.setBuildPreset(step.name);
                    }

                    log.info(
                        localize(
                            "workflow.building",
                            "Building project with the {0} build preset of the workflow step.",
                            step.name
                        )
                    );
                    await prj.runBuild();

                    break;

                case "test":
                    newTestPreset = getPresetByName(
                        allTestPresets(driver.workspaceFolder),
                        step.name
                    );
                    if (newTestPreset?.name !== oldTestPreset?.name) {
                        await prj.setTestPreset(step.name);
                    }

                    log.info(
                        localize(
                            "workflow.running.ctest",
                            "Running ctest for the {0} test preset of the workflow step.",
                            step.name
                        )
                    );
                    await prj.ctest(/*fromWorkflow = */ true);

                    break;

                case "package":
                    newPackagePreset = getPresetByName(
                        allPackagePresets(driver.workspaceFolder),
                        step.name
                    );
                    if (newPackagePreset?.name !== oldPackagePreset?.name) {
                        await prj.setPackagePreset(step.name);
                    }

                    log.info(
                        localize(
                            "workflow.packaging",
                            "Packaging the project with the {0} package preset of the workflow step.",
                            step.name
                        )
                    );
                    await prj.cpack(true /*fromWorkflow*/);

                    break;
            }
        }

        if (
            newConfigurePreset?.name !== oldConfigurePreset?.name &&
            oldConfigurePreset
        ) {
            await prj.setConfigurePreset(oldConfigurePreset?.name);
            if (prj.configurePreset?.name !== oldConfigurePreset.name) {
                log.error(localize('workflow.restore.preset.failed', 'Unable to restore workflow configure preset "{0}".', oldConfigurePreset.name));
                return -1;
            }
            log.info(
                localize(
                    "workflow.restore.configuring",
                    "Workflow finished. Restore the original {0} configure preset and reconfigure.",
                    oldConfigurePreset?.name ?? ""
                )
            );
            const configureExit = await this.configureProject(prj, cleanWorkflowConfigure);
            if (configureExit !== 0) {
                return configureExit;
            }
        }

        if (newBuildPreset?.name !== oldBuildPreset?.name && oldBuildPreset) {
            await prj.setBuildPreset(oldBuildPreset.name);
        }

        if (newTestPreset?.name !== oldTestPreset?.name && oldTestPreset) {
            await prj.setTestPreset(oldTestPreset.name);
        }

        if (
            newPackagePreset?.name !== oldPackagePreset?.name &&
            oldPackagePreset
        ) {
            await prj.setPackagePreset(oldPackagePreset.name);
        }

        return 0;
    }

    private async configureProject(project: CMakeProject, clean: boolean): Promise<number> {
        const result = await project.configureInternal(ConfigureTrigger.workflow, [], clean ? ConfigureType.Clean : ConfigureType.Normal);
        if (result.exitCode !== 0) {
            log.error(localize('workflow.configure.failed', 'Workflow stopped: configure failed with exit code {0}.', result.exitCode));
            if (result.stderr) {
                log.error(result.stderr);
            }
        }
        return result.exitCode;
    }
}

