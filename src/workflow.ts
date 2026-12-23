import { DirectoryContext } from '@cmt/workspace';
import * as vscode from 'vscode';
import { BuildDirectoryDeletionError, CMakeDriver, ConfigureResultType, isBuildDirectoryDeletionRefusal } from '@cmt/drivers/drivers';
import * as nls from 'vscode-nls';
import { ConfigureType } from '@cmt/cmakeProject';
import { WorkflowPreset, ConfigurePreset, BuildPreset, TestPreset, PackagePreset, getPresetByName, allConfigurePresets, allBuildPresets, allTestPresets, allPackagePresets } from '@cmt/presets/preset';
import * as proc from '@cmt/proc';
import { ProjectController } from '@cmt/projectController';

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();

import * as logging from '@cmt/logging';
import { ConfigureTrigger } from '@cmt/cmakeProject';
const log = logging.createLogger('workflow');

async function didImplicitBuildRefuseCleanup(run: () => Promise<unknown>): Promise<boolean> {
    try {
        await run();
        return false;
    } catch (error) {
        if (error instanceof BuildDirectoryDeletionError && error.resultType === ConfigureResultType.BuildDirectoryDeletionRefused) {
            return true;
        }
        throw error;
    }
}

/**
 * The WorkflowDriver class is responsible for managing and executing workflows
 * in the CMake Tools extension.
 * A workflow preset is defined in a Presets file and involves a sequence of steps
 * such as configuring, building, testing, and packaging a CMake project.
 */
export class WorkflowDriver implements vscode.Disposable {
    static readonly cleanupRefused = -1;
    /** Result of a workflow that stopped because the project switched from presets to kits while it ran. */
    static readonly switchedToKits = -4;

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
        let cleanupRefused = false;
        let switchedToKits = false;
        // Like cmake --workflow, return the first failing step's result.
        let stepResult = 0;
        for (const step of workflowSteps) {
            switch (step.type) {
                case "configure":
                    newConfigurePreset = getPresetByName(
                        allConfigurePresets(driver.workspaceFolder),
                        step.name
                    );
                    if (newConfigurePreset?.name !== oldConfigurePreset?.name) {
                        const switchResult = await prj.setConfigurePreset(
                            newConfigurePreset?.name || null
                        );
                        if (switchResult?.resultType === ConfigureResultType.BuildDirectoryDeletionRefused) {
                            cleanupRefused = true;
                            break;
                        }
                        // A change still queued when the project switches to kits is dropped, so the workflow's
                        // preset was never applied. Stop rather than configure the kit in its place.
                        if (!prj.useCMakePresets) {
                            switchedToKits = true;
                            break;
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
                    const configureResult = cleanWorkflowConfigure
                        ? await prj.configureInternal(ConfigureTrigger.workflow, [], ConfigureType.Clean)
                        : await prj.configureInternal(ConfigureTrigger.workflow);
                    stepResult = configureResult.exitCode;
                    cleanupRefused = configureResult.resultType === ConfigureResultType.BuildDirectoryDeletionRefused;
                    break;

                case "build":
                    newBuildPreset = getPresetByName(
                        allBuildPresets(driver.workspaceFolder),
                        step.name
                    );
                    if (newBuildPreset?.name !== prj.buildPreset?.name) {
                        await prj.setBuildPreset(step.name);
                    }

                    log.info(
                        localize(
                            "workflow.building",
                            "Building project with the {0} build preset of the workflow step.",
                            step.name
                        )
                    );
                    const buildResult = await prj.runBuild();
                    stepResult = buildResult.exitCode;
                    cleanupRefused = isBuildDirectoryDeletionRefusal(buildResult);

                    break;

                case "test":
                    newTestPreset = getPresetByName(
                        allTestPresets(driver.workspaceFolder),
                        step.name
                    );
                    if (newTestPreset?.name !== prj.testPreset?.name) {
                        await prj.setTestPreset(step.name);
                    }

                    log.info(
                        localize(
                            "workflow.running.ctest",
                            "Running ctest for the {0} test preset of the workflow step.",
                            step.name
                        )
                    );
                    cleanupRefused = await didImplicitBuildRefuseCleanup(async () => {
                        stepResult = (await prj.ctest(true /*fromWorkflow*/)).exitCode;
                    });

                    break;

                case "package":
                    newPackagePreset = getPresetByName(
                        allPackagePresets(driver.workspaceFolder),
                        step.name
                    );
                    if (newPackagePreset?.name !== prj.packagePreset?.name) {
                        await prj.setPackagePreset(step.name);
                    }

                    log.info(
                        localize(
                            "workflow.packaging",
                            "Packaging the project with the {0} package preset of the workflow step.",
                            step.name
                        )
                    );
                    cleanupRefused = await didImplicitBuildRefuseCleanup(async () => {
                        stepResult = await prj.cpack(true /*fromWorkflow*/);
                    });

                    break;
            }
            if (cleanupRefused || switchedToKits || stepResult !== 0) {
                break;
            }
        }

        if (switchedToKits) {
            // Restoring the original presets would apply them while the project uses kits.
            log.error(localize('workflow.switched.to.kits', 'Workflow stopped because the project switched to kits before its {0} configure preset was applied.', newConfigurePreset?.name));
            return WorkflowDriver.switchedToKits;
        }

        if (
            (newConfigurePreset?.name !== oldConfigurePreset?.name ||
                (cleanupRefused && prj.configurePreset?.name !== oldConfigurePreset?.name)) &&
            oldConfigurePreset
        ) {
            const restoreResult = await prj.setConfigurePreset(oldConfigurePreset.name);
            cleanupRefused ||= restoreResult?.resultType === ConfigureResultType.BuildDirectoryDeletionRefused;
            if (!cleanupRefused) {
                log.info(
                    localize(
                        "workflow.restore.configuring",
                        "Workflow finished. Restore the original {0} configure preset and reconfigure.",
                        oldConfigurePreset.name
                    )
                );
                const configureResult = cleanWorkflowConfigure
                    ? await prj.configureInternal(ConfigureTrigger.workflow, [], ConfigureType.Clean)
                    : await prj.configureInternal(ConfigureTrigger.workflow);
                cleanupRefused = configureResult.resultType === ConfigureResultType.BuildDirectoryDeletionRefused;
            }
        }

        if (prj.buildPreset?.name !== oldBuildPreset?.name && oldBuildPreset) {
            await prj.setBuildPreset(oldBuildPreset.name);
        }

        if (prj.testPreset?.name !== oldTestPreset?.name && oldTestPreset) {
            await prj.setTestPreset(oldTestPreset.name);
        }

        if (
            prj.packagePreset?.name !== oldPackagePreset?.name &&
            oldPackagePreset
        ) {
            await prj.setPackagePreset(oldPackagePreset.name);
        }

        if (cleanupRefused) {
            log.error(localize('workflow.cleanup.refused', 'Workflow stopped because build directory cleanup was refused.'));
            return WorkflowDriver.cleanupRefused;
        }
        return stepResult;
    }
}

