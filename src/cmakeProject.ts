import { CMakeCache } from '@cmt/cache';
import { CMakeExecutable, getCMakeExecutableInformation } from '@cmt/cmakeExecutable';
import { CompilationDatabase } from '@cmt/compilationDatabase';
import * as debuggerModule from '@cmt/debug/debugger';
import collections from '@cmt/diagnostics/collections';
import * as shlex from '@cmt/shlex';
import { Strand } from '@cmt/strand';
import { ProgressHandle, versionToString, lightNormalizePath, Version, versionLess } from '@cmt/util';
import { DirectoryContext } from '@cmt/workspace';
import * as path from 'path';
import * as vscode from 'vscode';
import * as proc from '@cmt/proc';
import { CodeModelContent } from '@cmt/drivers/codeModel';
import { isAbsoluteHostPath } from '@cmt/drivers/buildDirectoryGuard';
import {
    BadHomeDirectoryError,
    CMakeDriver,
    CMakeFileApiDriver,
    CMakeLegacyDriver,
    CMakePreconditionProblems,
    CMakeServerDriver,
    ConfigureResult,
    ConfigureResultType,
    ExecutableTarget,
    NoGeneratorError
} from '@cmt/drivers/drivers';
import { CTestDriver } from '@cmt/ctest';
import { CPackDriver } from '@cmt/cpack';
import { WorkflowDriver } from '@cmt/workflow';
import { CMakeBuildConsumer } from '@cmt/diagnostics/build';
import { CMakeOutputConsumer } from '@cmt/diagnostics/cmake';
import { addDiagnosticToCollection, diagnosticSeverity, populateCollection } from '@cmt/diagnostics/util';
import { resolveBuildCompletionLogMethod } from '@cmt/buildLogLevel';
import { expandStrings, expandString, ExpansionOptions } from '@cmt/expand';
import { CMakeGenerator, Kit, SpecialKits, effectiveKitEnvironment } from '@cmt/kits/kit';
import * as logging from '@cmt/logging';
import { fs } from '@cmt/pr';
import { buildCmdStr, DebuggerEnvironmentVariable, ExecutionResult, ExecutionOptions } from './proc';
import { FireLate, Property } from '@cmt/prop';
import rollbar from '@cmt/rollbar';
import * as telemetry from '@cmt/telemetry';
import { VariantManager } from '@cmt/kits/variant';
import * as nls from 'vscode-nls';
import { ConfigurationWebview, IOption } from '@cmt/ui/cacheView';
import { enableFullFeatureSet, extensionManager, updateFullFeatureSet, setContextAndStore } from '@cmt/extension';
import { CMakeCommunicationMode, ConfigurationReader, OptionConfig, UseCMakePresets, checkConfigureOverridesPresent } from '@cmt/config';
import { LaunchConfig, selectMode as selectLaunchMode } from '@cmt/launchConfig';
import * as preset from '@cmt/presets/preset';
import * as util from '@cmt/util';
import { Environment, EnvironmentUtils } from '@cmt/environmentVariables';
import { KitsController } from '@cmt/kits/kitsController';
import { PresetsController } from '@cmt/presets/presetsController';
import paths from '@cmt/paths';
import { shouldUsePinnedVsInstanceCMake, vsBundledCMakePath } from '@cmt/vsInstanceCMake';
import { ProjectController } from '@cmt/projectController';
import { MessageItem } from 'vscode';
import { DebugTrackerFactory, DebuggerInformation, getDebuggerPipeName } from '@cmt/debug/cmakeDebugger/debuggerConfigureDriver';
import { BuildDirectoryDeletionError, isBuildDirectoryDeletionRefusal, NamedTarget, RichTarget, FolderTarget } from '@cmt/drivers/cmakeDriver';

import { CommandResult, ConfigurationType } from 'vscode-cmake-tools';

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();

const open = require('open') as ((url: string, appName?: string, callback?: Function) => void);

const log = logging.createLogger('main');
const buildLogger = logging.createLogger('build');
const cmakeLogger = logging.createLogger('cmake');

export enum ConfigureType {
    Normal,
    Clean,
    Cache,
    ShowCommandOnly,
    NormalWithDebugger,
    CleanWithDebugger,
    FullClean
}

export enum ConfigureTrigger {
    api = "api",
    runTests = "runTests",
    package = "package",
    workflow = "workflow",
    badHomeDir = "badHomeDir",
    configureOnOpen = "configureOnOpen",
    configureWithCache = "configureWithCache",
    quickStart = "quickStart",
    setVariant = "setVariant",
    cmakeListsChange = "cmakeListsChange",
    sourceDirectoryChange = "sourceDirectoryChange",
    buttonNewKitsDefinition = "buttonNewKitsDefinition",
    compilation = "compilation",
    launch = "launch",
    commandEditCacheUI = "commandEditCacheUI",
    commandConfigure = "commandConfigure",
    commandConfigureWithDebugger = "commandConfigureWithDebugger",
    projectOutlineConfigureWithDebugger = "projectOutlineConfigureWithDebugger",
    commandCleanConfigure = "commandCleanConfigure",
    commandCleanConfigureWithDebugger = "commandCleanConfigureWithDebugger",
    commandConfigureAll = "commandConfigureAll",
    commandConfigureAllWithDebugger = "commandConfigureAllWithDebugger",
    projectOutlineConfigureAllWithDebugger = "projectOutlineConfigureAllWithDebugger",
    commandCleanConfigureAll = "commandCleanConfigureAll",
    commandCleanConfigureAllWithDebugger = "commandConfigureAllWithDebugger",
    projectOutlineCleanConfigureAllWithDebugger = "projectOutlineCleanConfigureAllWithDebugger",
    commandFullCleanConfigure = "commandFullCleanConfigure",
    commandFullCleanConfigureAll = "commandFullCleanConfigureAll",
    configureFailedConfigureWithDebuggerButton = "configureFailedConfigureWithDebuggerButton",
    taskProvider = "taskProvider",
    selectConfigurePreset = "selectConfigurePreset",
    selectKit = "selectKit"
}

/**
 * Classifies a {@link ConfigureTrigger} as automatic/programmatic (vs. an explicit user
 * action). Automatic configures (configure-on-open, reconfigure on file change, build-induced
 * reconfigure, API-driven configures, etc.) should not proactively reveal the output panel and
 * steal it away from a terminal the user is working in, while user-initiated configures
 * (command palette, kit/preset selection, Quick Start, launch) keep revealing as before.
 */
export function isAutomaticConfigureTrigger(trigger: ConfigureTrigger): boolean {
    switch (trigger) {
        case ConfigureTrigger.configureOnOpen:
        case ConfigureTrigger.configureWithCache:
        case ConfigureTrigger.cmakeListsChange:
        case ConfigureTrigger.sourceDirectoryChange:
        case ConfigureTrigger.compilation:
        case ConfigureTrigger.api:
        case ConfigureTrigger.taskProvider:
        case ConfigureTrigger.workflow:
        case ConfigureTrigger.runTests:
        case ConfigureTrigger.package:
        case ConfigureTrigger.badHomeDir:
            return true;
        default:
            return false;
    }
}

export interface DiagnosticsConfiguration {
    folder: string;
    cmakeVersion: string;
    compilers: { C?: string; CXX?: string };
    usesPresets: boolean;
    generator: string;
    configured: boolean;
}

export interface DiagnosticsSettings {
    communicationMode: CMakeCommunicationMode;
    useCMakePresets: UseCMakePresets;
    configureOnOpen: boolean;
}

export interface ConfigureCancelInformation {
    canceled: boolean;
}

/**
 * Class implementing the extension. It's all here!
 *
 * The class internally uses a two-phase initialization, since proper startup
 * requires asynchrony. To ensure proper initialization. The class must be
 * created via the `create` static method. This will run the two phases
 * internally and return a promise to the new instance. This ensures that the
 * class invariants are maintained at all times.
 *
 * Some fields also require two-phase init. Their first phase is in the first
 * phase of the CMakeProject init, ie. the constructor.
 *
 * The second phases of fields will be called by the second phase of the parent
 * class. See the `init` private method for this initialization.
 */
export class CMakeProject {
    private wasUsingCMakePresets: boolean | undefined;
    private onDidOpenTextDocumentListener: vscode.Disposable | undefined;
    private _useCMakePresetsChangeInProgress: Promise<void> = Promise.resolve();
    // The configures and builds that are using a CMake driver. A change between presets and kits waits for those of the
    // current driver, which are the ones that stop() can cancel.
    private readonly driverOperations = new Set<{ drv: CMakeDriver }>();
    private recheckDriverOperations?: () => void;
    private readonly replacedDrivers = new WeakSet<CMakeDriver>();
    private disposed = false;
    private disposables: vscode.Disposable[] = [];
    private readonly onUseCMakePresetsChangedEmitter = new vscode.EventEmitter<boolean>();
    public projectController: ProjectController | undefined;
    public readonly cTestController: CTestDriver;
    public readonly cPackageController: CPackDriver;
    public readonly workflowController: WorkflowDriver;
    public kitsController!: KitsController;
    public presetsController!: PresetsController;

    /**
     * Construct a new instance. The instance isn't ready, and must be initalized.
     * @param projectController Required for test explorer to work properly. Setting as optional to avoid breaking tests.
     *
     * This is private. You must call `create` to get an instance.
     */
    private constructor(readonly workspaceContext: DirectoryContext, projectController?: ProjectController, readonly isMultiProjectFolder: boolean = false) {
        // Handle the active kit changing. We want to do some updates and teardown
        log.debug(localize('constructing.cmakeproject', 'Constructing new CMakeProject instance'));
        this.projectController = projectController;
        this.cTestController = new CTestDriver(workspaceContext, projectController);
        this.cPackageController = new CPackDriver(workspaceContext);
        this.workflowController = new WorkflowDriver(workspaceContext, projectController);
        this.onCodeModelChanged(FireLate, (_) => this._codeModelChangedApiEventEmitter.fire());
        // Drop the launch target cache once the launch that populated it is under way (its debug
        // session has started) or when its result may be out of date (a document was saved).
        this.disposables.push(
            vscode.debug.onDidStartDebugSession(() => this._prepareCache.clear()),
            vscode.workspace.onDidSaveTextDocument(() => this._prepareCache.clear())
        );
    }

    /**
     * The Workspace folder associated with this CMakeProject instance.
     * This is where we search for the variants and workspace-local kits.
     */
    get workspaceFolder(): vscode.WorkspaceFolder {
        return this.workspaceContext.folder;
    }

    /**
     * The folder associated with this CMakeProject.
     * For single-project folders, this is the WorkspaceFolder for historical reasons.
     * For multi-project folders, this is the directory where the CMakeProject lives (this.sourceDir)
     */
    get folderPath(): string {
        return this.isMultiProjectFolder ? this.sourceDir : this.workspaceContext.folder.uri.fsPath;
    }

    /**
     * The name of the folder for this CMakeProject instance
     */
    get folderName(): string {
        return path.basename(this.folderPath);
    }

    /**
     * Whether we use presets
     */
    private _useCMakePresets = false; // The default value doesn't matter, value is set when folder is loaded

    // When a command (build, test, launch, etc.) triggers `maybeAutoSaveAll()`, the resulting
    // `saveAll()` fires the save watcher, which would otherwise start a redundant automatic
    // reconfigure for any dirty CMake file (CMakeLists.txt or an included `.cmake`). That racing
    // reconfigure conflicts with the command's own configure and surfaces as
    // "Configuration is already in progress" (see #4794). This flag suppresses the
    // watcher-triggered reconfigure during command-initiated saves; the command performs its own
    // configure when needed, so nothing is lost. Manual user saves are unaffected.
    private _suppressCMakeFileReconfigure = false;

    // The save-watcher's automatic reconfigure is debounced so that a build/test/configure command
    // started by the same user action can take ownership of the configure instead of racing it.
    // This is what covers the Test Explorer's "Run Test": VS Code's `testing.saveBeforeStart` saves
    // the dirty CMakeLists.txt itself — before invoking our test-run handler — so the save happens
    // outside `maybeAutoSaveAll()` and the flag above can't see it. Deferring the reconfigure lets
    // the imminent build/test configure grab the lock first, after which this reconfigure is skipped
    // because a configure/build is already in progress (see #4794).
    private static readonly automaticReconfigureDebounceMs = 500;
    private automaticReconfigureTimer?: NodeJS.Timeout;
    get useCMakePresets(): boolean {
        return this._useCMakePresets;
    }
    async setUseCMakePresets(useCMakePresets: boolean) {
        if (this.targetName.value === this.initTargetName) {
            if (useCMakePresets) {
                this.targetName.set(this.targetsInPresetName);
            } else {
                this.targetName.set('all');
            }
        }
        if (!useCMakePresets && this.targetName.value === this.targetsInPresetName) {
            this.targetName.set('all');
        }
        const oldValue = this.useCMakePresets;
        if (oldValue !== useCMakePresets) {
            this._useCMakePresets = useCMakePresets;
            const drv = await this.cmakeDriver;
            if (drv) {
                log.debug(localize('disposing.driver', 'Disposing CMake driver'));
                this.replacedDrivers.add(drv);
                try {
                    await drv.asyncDispose();
                } catch (e: any) {
                    log.error(localize('failed.to.dispose.driver', 'Failed to shut down the CMake driver'), e);
                }
                this.cmakeDriver = Promise.resolve(null);
            }
        }
    }

    // Events that effect the user-interface
    /**
     * The status of this backend
     */
    get onStatusMessageChanged() {
        return this.statusMessage.changeEvent;
    }
    private readonly statusMessage = new Property<string>(localize('initializing', 'Initializing'));

    /**
     * Minimum cmake version supported. Currently only used for presets
     */
    public minCMakeVersion?: Version;

    /**
     * Currently selected configure preset
     */
    get configurePreset() {
        return this._configurePreset.value;
    }

    get onActiveConfigurePresetChanged() {
        return this._configurePreset.changeEvent;
    }
    private readonly _configurePreset = new Property<preset.ConfigurePreset | null>(null);

    private async resetPresets(driver: CMakeDriver | null) {
        // NOTE: don't delete from workspaceContext the association between this.folderName-this.configurePreset.name
        // and all the previously selected build/test/package/workflow presets.
        // If we set the configure preset back to the value before this "reset", all should be restored fine.
        await this.workspaceContext.state.setConfigurePresetName(this.folderName, null, this.isMultiProjectFolder);

        this._configurePreset.set(null);
        this._buildPreset.set(null);
        this._testPreset.set(null);
        this._packagePreset.set(null);
        this._workflowPreset.set(null);

        await driver?.setConfigurePreset(null);
        await driver?.setBuildPreset(null);
        await driver?.setTestPreset(null);
        await driver?.setPackagePreset(null);
        await driver?.setWorkflowPreset(null);
    }

    async expandConfigPresetbyName(configurePreset: string | null | undefined): Promise<preset.ConfigurePreset | undefined> {
        if (!configurePreset) {
            return undefined;
        }
        log.debug(localize('resolving.config.preset', 'Resolving the selected configure preset'));

        // Need to double check this preset is valid - We want to use the original unexpanded preset file to apply the dev env in expandConfigurePreset,
        // so we have to first check if the preset is valid in expandedPresets since we won't be expanding the whole file here, only the path up for this preset
        if (!preset.getPresetByName(preset.configurePresets(this.folderPath), configurePreset) && !preset.getPresetByName(preset.userConfigurePresets(this.folderPath), configurePreset)) {
            return undefined;
        }

        const workspaceFolder = lightNormalizePath(this.folderPath || '.');
        let expandedConfigurePreset: preset.ConfigurePreset | undefined;

        const presetInherits = await preset.getConfigurePresetInherits(this.folderPath, configurePreset, true, true);
        if (presetInherits) {
            // Modify the preset parent environment, in certain cases, to apply the Vs Dev Env on top of process.env.
            await preset.tryApplyVsDevEnv(presetInherits, workspaceFolder, this._sourceDir);

            expandedConfigurePreset = await preset.expandConfigurePresetVariables(
                presetInherits,
                this.folderPath,
                presetInherits.name,
                workspaceFolder,
                this.sourceDir,
                true,
                true
            );
        }

        if (!expandedConfigurePreset) {
            log.error(localize('failed.resolve.config.preset', 'Failed to resolve configure preset: {0}', configurePreset));
            return undefined;
        }
        if (expandedConfigurePreset.__file && expandedConfigurePreset.__file.version <= 2) {
            if (!expandedConfigurePreset.binaryDir) {
                log.error(localize('binaryDir.not.set.config.preset', '{0} is not set in configure preset: {1}', "\"binaryDir\"", configurePreset));
                return undefined;
            }
            if (!expandedConfigurePreset.generator) {
                log.error(localize('generator.not.set.config.preset', '{0} is not set in configure preset: {1}', "\"generator\"", configurePreset));
                return undefined;
            }
        }

        preset.updateCachedExpandedPreset(this.folderPath, expandedConfigurePreset, "configurePresets");

        // Make sure we pass CMakeDriver the preset defined env as well as the parent env
        expandedConfigurePreset.environment = EnvironmentUtils.mergePreserveNull([expandedConfigurePreset.__parentEnvironment, expandedConfigurePreset.environment]);

        return expandedConfigurePreset;
    }

    /**
     * Presets are loaded by PresetsController, so this function should only be called by PresetsController.
     */
    async setConfigurePreset(configurePreset: string | null): Promise<ConfigureResult | undefined> {
        const previousGenerator = this.configurePreset?.generator;
        const drv = await this.cmakeDriver;  // Use only an existing driver, do not create one

        if (configurePreset) {
            const expandedConfigurePreset: preset.ConfigurePreset | undefined = await this.expandConfigPresetbyName(configurePreset);

            if (!expandedConfigurePreset) {
                await this.resetPresets(drv);
                return;
            }
            const priorCMakePath = await this.getCMakePathofProject(); // used for later comparison to determine if we need to update the driver's cmake.
            this._configurePreset.set(expandedConfigurePreset);
            if (previousGenerator && previousGenerator !== expandedConfigurePreset?.generator) {
                await this.shutDownCMakeDriver();
            }
            log.debug(localize('loading.new.config.preset', 'Loading new configure preset into CMake driver'));
            if (drv) {
                try {
                    this.statusMessage.set(localize('reloading.status', 'Reloading...'));
                    await drv.setConfigurePreset(expandedConfigurePreset);
                    const updatedCMakePath = await this.getCMakePathofProject();

                    // check if we need to update the driver's cmake, if so, update.
                    if (priorCMakePath !== updatedCMakePath) {
                        drv.cmake = await this.getCMakeExecutable();
                    }

                    await this.workspaceContext.state.setConfigurePresetName(this.folderName, configurePreset, this.isMultiProjectFolder);
                    this.statusMessage.set(localize('ready.status', 'Ready'));
                } catch (error: any) {
                    if (error instanceof BuildDirectoryDeletionError) {
                        log.error(error.message);
                    }
                    void vscode.window.showErrorMessage(localize('unable.to.set.config.preset', 'Unable to set configure preset {0}.', `"${error}"`));
                    this.statusMessage.set(localize('error.on.switch.config.preset', 'Error on switch of configure preset ({0})', error.message));
                    this.cmakeDriver = Promise.resolve(null);
                    if (error instanceof BuildDirectoryDeletionError && error.resultType === ConfigureResultType.BuildDirectoryDeletionRefused) {
                        await this.resetPresets(null);
                        return { exitCode: -1, resultType: error.resultType, stderr: error.message };
                    }
                    await this.resetPresets(drv);
                }
            } else {
                // Remember the selected configure preset for the next session.
                await this.workspaceContext.state.setConfigurePresetName(this.folderName, configurePreset, this.isMultiProjectFolder);
            }
        } else {
            await this.resetPresets(drv);
        }
    }

    /**
     * Currently selected build preset
     */
    get buildPreset() {
        return this._buildPreset.value;
    }
    get onActiveBuildPresetChanged() {
        return this._buildPreset.changeEvent;
    }
    private readonly _buildPreset = new Property<preset.BuildPreset | null>(null);

    async expandBuildPresetbyName(buildPreset: string | null): Promise<preset.BuildPreset | undefined> {
        if (!buildPreset) {
            return undefined;
        }
        log.debug(localize('resolving.build.preset', 'Resolving the selected build preset'));
        let expandedBuildPreset: preset.BuildPreset | undefined;
        const presetInherits = await preset.getBuildPresetInherits(
            this.folderPath,
            buildPreset,
            lightNormalizePath(this.folderPath || '.'),
            this.sourceDir,
            this.workspaceContext.config.numJobs,
            this.getPreferredGeneratorName(),
            true,
            this.configurePreset?.name);
        if (presetInherits) {
            expandedBuildPreset = await preset.expandBuildPresetVariables(
                presetInherits,
                buildPreset,
                lightNormalizePath(this.folderPath || '.'),
                this.sourceDir);
        }

        if (!expandedBuildPreset) {
            log.error(localize('failed.resolve.build.preset', 'Failed to resolve build preset: {0}', buildPreset));
            return undefined;
        }

        if (expandedBuildPreset.name !== preset.defaultBuildPreset.name) {
            preset.updateCachedExpandedPreset(this.folderPath, expandedBuildPreset, "buildPresets");
        }

        // Make sure we pass CMakeDriver the preset defined env as well as the parent env
        expandedBuildPreset.environment = EnvironmentUtils.mergePreserveNull([expandedBuildPreset.__parentEnvironment, expandedBuildPreset.environment]);

        return expandedBuildPreset;
    }

    /**
     * Presets are loaded by PresetsController, so this function should only be called by PresetsController.
     */
    async setBuildPreset(buildPreset: string | null) {
        const drv = await this.cmakeDriver;  // Use only an existing driver, do not create one
        if (buildPreset) {
            const expandedBuildPreset = await this.expandBuildPresetbyName(buildPreset);
            if (!expandedBuildPreset) {
                this._buildPreset.set(null);
                return;
            }
            this._buildPreset.set(expandedBuildPreset);
            if (!expandedBuildPreset.configurePreset) {
                log.error(localize('configurePreset.not.set.build.preset', '{0} is not set in build preset: {1}', "\"configurePreset\"", buildPreset));
                this._buildPreset.set(null);
                return;
            }
            log.debug(localize('loading.new.build.preset', 'Loading new build preset into CMake driver'));
            if (drv) {
                try {
                    this.statusMessage.set(localize('reloading.status', 'Reloading...'));
                    await drv.setBuildPreset(expandedBuildPreset);
                    await this.workspaceContext.state.setBuildPresetName(this.folderName, expandedBuildPreset.configurePreset, buildPreset, this.isMultiProjectFolder);
                    this.statusMessage.set(localize('ready.status', 'Ready'));
                } catch (error: any) {
                    void vscode.window.showErrorMessage(localize('unable.to.set.build.preset', 'Unable to set build preset {0}.', `"${error}"`));
                    this.statusMessage.set(localize('error.on.switch.build.preset', 'Error on switch of build preset ({0})', error.message));
                    this.cmakeDriver = Promise.resolve(null);
                    this._buildPreset.set(null);
                }
            } else {
                // Remember the selected build preset for the next session.
                await this.workspaceContext.state.setBuildPresetName(this.folderName, expandedBuildPreset.configurePreset, buildPreset, this.isMultiProjectFolder);
            }
        } else {
            this._buildPreset.set(null);
            await drv?.setBuildPreset(null);
            if (this.configurePreset) {
                await this.workspaceContext.state.setBuildPresetName(this.folderName, this.configurePreset.name, null, this.isMultiProjectFolder);
            }
        }
    }

    /**
     * Currently selected test preset
     */
    get testPreset() {
        return this._testPreset.value;
    }
    get onActiveTestPresetChanged() {
        return this._testPreset.changeEvent;
    }
    private readonly _testPreset = new Property<preset.TestPreset | null>(null);

    async expandTestPresetbyName(testPreset: string | null): Promise<preset.TestPreset | undefined> {
        if (!testPreset) {
            return undefined;
        }
        log.debug(localize('resolving.test.preset', 'Resolving the selected test preset'));
        let expandedTestPreset: preset.TestPreset | undefined;
        const presetInherits = await preset.getTestPresetInherits(
            this.folderPath,
            testPreset,
            lightNormalizePath(this.folderPath || '.'),
            this.sourceDir,
            this.getPreferredGeneratorName(),
            true,
            this.configurePreset?.name);
        if (presetInherits) {
            expandedTestPreset = await preset.expandTestPresetVariables(
                presetInherits,
                testPreset,
                lightNormalizePath(this.folderPath || '.'),
                this.sourceDir);
        }
        if (!expandedTestPreset) {
            log.error(localize('failed.resolve.test.preset', 'Failed to resolve test preset: {0}', testPreset));
            return undefined;
        }
        if (!expandedTestPreset.configurePreset) {
            log.error(localize('configurePreset.not.set.test.preset', '{0} is not set in test preset: {1}', "\"configurePreset\"", testPreset));
            return undefined;
        }

        if (expandedTestPreset.name !== preset.defaultTestPreset.name) {
            preset.updateCachedExpandedPreset(this.folderPath, expandedTestPreset, "testPresets");
        }

        // Make sure we pass CMakeDriver the preset defined env as well as the parent env
        expandedTestPreset.environment = EnvironmentUtils.mergePreserveNull([expandedTestPreset.__parentEnvironment, expandedTestPreset.environment]);

        return expandedTestPreset;
    }

    /**
     * Presets are loaded by PresetsController, so this function should only be called by PresetsController.
     */
    async setTestPreset(testPreset: string | null) {
        const drv = await this.cmakeDriver;  // Use only an existing driver, do not create one
        if (testPreset) {
            log.debug(localize('resolving.test.preset', 'Resolving the selected test preset'));
            const expandedTestPreset = await this.expandTestPresetbyName(testPreset);
            if (!expandedTestPreset) {
                this._testPreset.set(null);
                return;
            }
            this._testPreset.set(expandedTestPreset);
            log.debug(localize('loading.new.test.preset', 'Loading new test preset into CMake driver'));
            if (drv) {
                try {
                    this.statusMessage.set(localize('reloading.status', 'Reloading...'));
                    await drv.setTestPreset(expandedTestPreset);
                    if (expandedTestPreset.configurePreset) {
                        await this.workspaceContext.state.setTestPresetName(this.folderName, expandedTestPreset.configurePreset, testPreset, this.isMultiProjectFolder);
                    }
                    this.statusMessage.set(localize('ready.status', 'Ready'));
                } catch (error: any) {
                    void vscode.window.showErrorMessage(localize('unable.to.set.test.preset', 'Unable to set test preset {0}.', `"${error}"`));
                    this.statusMessage.set(localize('error.on.switch.test.preset', 'Error on switch of test preset ({0})', error.message));
                    this.cmakeDriver = Promise.resolve(null);
                    this._testPreset.set(null);
                }
            } else {
                if (expandedTestPreset.configurePreset) {
                    // Remember the selected test preset for the next session.
                    await this.workspaceContext.state.setTestPresetName(this.folderName, expandedTestPreset.configurePreset, testPreset, this.isMultiProjectFolder);
                }
            }
        } else {
            this._testPreset.set(null);
            await drv?.setTestPreset(null);
            if (this.configurePreset) {
                await this.workspaceContext.state.setTestPresetName(this.folderName, this.configurePreset.name, null, this.isMultiProjectFolder);
            }
        }
    }

    /**
     * Currently selected package preset
     */
    get packagePreset() {
        return this._packagePreset.value;
    }
    get onActivePackagePresetChanged() {
        return this._packagePreset.changeEvent;
    }
    private readonly _packagePreset = new Property<preset.PackagePreset | null>(null);

    async expandPackagePresetbyName(packagePreset: string | null): Promise<preset.PackagePreset | undefined> {
        if (!packagePreset) {
            return undefined;
        }
        log.debug(localize('resolving.package.preset', 'Resolving the selected package preset'));
        let expandedPackagePreset: preset.TestPreset | undefined;
        const presetInherits = await preset.getPackagePresetInherits(
            this.folderPath,
            packagePreset,
            lightNormalizePath(this.folderPath || '.'),
            this.sourceDir,
            this.getPreferredGeneratorName(),
            true,
            this.configurePreset?.name);
        if (presetInherits) {
            expandedPackagePreset = await preset.expandPackagePresetVariables(
                presetInherits,
                packagePreset,
                lightNormalizePath(this.folderPath || '.'),
                this.sourceDir);
        }
        if (!expandedPackagePreset) {
            log.error(localize('failed.resolve.package.preset', 'Failed to resolve package preset: {0}', packagePreset));
            return undefined;
        }
        if (!expandedPackagePreset.configurePreset) {
            log.error(localize('configurePreset.not.set.package.preset', '{0} is not set in package preset: {1}', "\"configurePreset\"", packagePreset));
            return undefined;
        }

        if (expandedPackagePreset.name !== preset.defaultPackagePreset.name) {
            preset.updateCachedExpandedPreset(this.folderPath, expandedPackagePreset, "packagePresets");
        }

        // Make sure we pass CMakeDriver the preset defined env as well as the parent env
        expandedPackagePreset.environment = EnvironmentUtils.mergePreserveNull([expandedPackagePreset.__parentEnvironment, expandedPackagePreset.environment]);

        return expandedPackagePreset;
    }

    /**
     * Presets are loaded by PresetsController, so this function should only be called by PresetsController.
     */
    async setPackagePreset(packagePreset: string | null) {
        const drv = await this.cmakeDriver;  // Use only an existing driver, do not create one
        if (packagePreset) {
            log.debug(localize('resolving.package.preset', 'Resolving the selected package preset'));
            const expandedPackagePreset = await this.expandPackagePresetbyName(packagePreset);
            if (!expandedPackagePreset) {
                this._packagePreset.set(null);
                return;
            }
            this._packagePreset.set(expandedPackagePreset);
            log.debug(localize('loading.new.package.preset', 'Loading new package preset into CMake driver'));
            if (drv) {
                try {
                    this.statusMessage.set(localize('reloading.status', 'Reloading...'));
                    await drv.setPackagePreset(expandedPackagePreset);
                    if (expandedPackagePreset.configurePreset) {
                        await this.workspaceContext.state.setPackagePresetName(this.folderName, expandedPackagePreset.configurePreset, packagePreset, this.isMultiProjectFolder);
                    }
                    this.statusMessage.set(localize('ready.status', 'Ready'));
                } catch (error: any) {
                    void vscode.window.showErrorMessage(localize('unable.to.set.package.preset', 'Unable to set package preset {0}.', `"${error}"`));
                    this.statusMessage.set(localize('error.on.switch.package.preset', 'Error on switch of package preset ({0})', error.message));
                    this.cmakeDriver = Promise.resolve(null);
                    this._packagePreset.set(null);
                }
            } else {
                if (expandedPackagePreset.configurePreset) {
                    // Remember the selected package preset for the next session.
                    await this.workspaceContext.state.setPackagePresetName(this.folderName, expandedPackagePreset.configurePreset, packagePreset, this.isMultiProjectFolder);
                }
            }
        } else {
            this._packagePreset.set(null);
            await drv?.setPackagePreset(null);
            if (this.configurePreset) {
                await this.workspaceContext.state.setPackagePresetName(this.folderName, this.configurePreset.name, null, this.isMultiProjectFolder);
            }
        }
    }

    /**
     * Currently selected workflow preset
     */
    get workflowPreset() {
        return this._workflowPreset.value;
    }
    get onActiveWorkflowPresetChanged() {
        return this._workflowPreset.changeEvent;
    }
    private readonly _workflowPreset = new Property<preset.WorkflowPreset | null>(null);

    async expandWorkflowPresetbyName(workflowPreset: string | null): Promise<preset.WorkflowPreset | undefined> {
        if (!workflowPreset) {
            return undefined;
        }
        log.debug(localize('resolving.workflow.preset', 'Resolving the selected workflow preset'));
        const expandedWorkflowPreset = await preset.getWorkflowPresetInherits(this.folderPath,
            workflowPreset,
            lightNormalizePath(this.folderPath || '.'),
            this.sourceDir,
            true,
            this.configurePreset?.name);
        if (!expandedWorkflowPreset) {
            log.error(localize('failed.resolve.workflow.preset', 'Failed to resolve workflow preset: {0}', workflowPreset));
            return undefined;
        }
        if (!expandedWorkflowPreset.steps[0].name) {
            log.error(localize('configurePreset.not.set.workflow.preset', '{0} is not set in workflow preset: {1}', "\"configurePreset\"", workflowPreset));
            return undefined;
        }
        return expandedWorkflowPreset;
    }

    /**
     * Presets are loaded by PresetsController, so this function should only be called by PresetsController.
     */
    async setWorkflowPreset(workflowPreset: string | null) {
        const drv = await this.cmakeDriver;  // Use only an existing driver, do not create one
        if (workflowPreset) {
            log.debug(localize('resolving.workflow.preset', 'Resolving the selected workflow preset'));
            const expandedWorkflowPreset = await this.expandWorkflowPresetbyName(workflowPreset);
            if (!expandedWorkflowPreset) {
                this._workflowPreset.set(null);
                return;
            }
            this._workflowPreset.set(expandedWorkflowPreset);
            log.debug(localize('loading.new.workflow.preset', 'Loading new workflow preset into CMake driver'));
            if (drv) {
                try {
                    this.statusMessage.set(localize('reloading.status', 'Reloading...'));
                    await drv.setWorkflowPreset(expandedWorkflowPreset);
                    // We need to associate this workflow preset with the current configure preset of the project,
                    // not the configure preset of step0 (which may even differ).
                    if (this.configurePreset) {
                        await this.workspaceContext.state.setWorkflowPresetName(this.folderName, this.configurePreset.name, workflowPreset, this.isMultiProjectFolder);
                    }
                    this.statusMessage.set(localize('ready.status', 'Ready'));
                } catch (error: any) {
                    void vscode.window.showErrorMessage(localize('unable.to.set.workflow.preset', 'Unable to set workflow preset {0}.', `"${error}"`));
                    this.statusMessage.set(localize('error.on.switch.workflow.preset', 'Error on switch of workflow preset ({0})', error.message));
                    this.cmakeDriver = Promise.resolve(null);
                    this._workflowPreset.set(null);
                }
            } else {
                if (this.configurePreset) {
                    // Remember the selected workflow preset for the next session.
                    await this.workspaceContext.state.setWorkflowPresetName(this.folderName, this.configurePreset.name, workflowPreset, this.isMultiProjectFolder);
                }
            }
        } else {
            this._workflowPreset.set(null);
            await drv?.setWorkflowPreset(null);
            if (this.configurePreset) {
                await this.workspaceContext.state.setWorkflowPresetName(this.folderName, this.configurePreset.name, null, this.isMultiProjectFolder);
            }
        }
    }

    /**
     * The current target to build.
     */
    get onTargetNameChanged() {
        return this.targetName.changeEvent;
    }
    private readonly initTargetName = '__init__';
    private readonly targetName = new Property<string>(this.initTargetName);

    /**
     * The current variant name for displaying to the UI (not the buildType)
     */
    get activeVariantName() {
        return this.activeVariant.value;
    }
    get onActiveVariantNameChanged() {
        return this.activeVariant.changeEvent;
    }
    private readonly activeVariant = new Property<string>('Unconfigured');

    /**
     * The "launch target" (the target that will be run by debugging)
     */
    get launchTargetName() {
        return this._launchTargetName.value;
    }
    get onLaunchTargetNameChanged() {
        return this._launchTargetName.changeEvent;
    }
    private readonly _launchTargetName = new Property<string | null>(null);

    /**
     * Short-lived cache for `prepareLaunchTargetExecutable` results keyed by target name.
     * Prevents duplicate builds when multiple `${command:cmake.launchTarget*}` or `${input:...}`
     * variables resolve the same target within a single launch.json evaluation (typically < 1 s apart).
     *
     * The cache must not outlive the launch it was populated for, otherwise a later launch runs a
     * stale executable (see #5132). VS Code doesn't tell us which substitutions belong to the same
     * launch, so on top of the TTL the cache is only read and written by the substitution commands
     * (see `prepareLaunchTargetExecutable`) and is dropped when a debug session starts or a document
     * is saved (see the constructor).
     */
    private readonly _prepareCache = new Map<string, { timestamp: number; result: ExecutableTarget }>();
    private static readonly PREPARE_CACHE_TTL_MS = 10_000;

    /**
     * Whether CTest is enabled
     */
    get ctestEnabled() {
        return this._ctestEnabled.value;
    }
    get onCTestEnabledChanged() {
        return this._ctestEnabled.changeEvent;
    }
    private readonly _ctestEnabled = new Property<boolean>(false);

    /**
     * Whether CPack is enabled
     */
    get cpackEnabled() {
        return this._cpackEnabled.value;
    }
    get onCPackEnabledChanged() {
        return this._cpackEnabled.changeEvent;
    }
    private readonly _cpackEnabled = new Property<boolean>(false);

    /**
     * Whether the backend is busy running some task
     */
    get onIsBusyChanged() {
        return this.isBusy.changeEvent;
    }
    private readonly isBusy = new Property<boolean>(false);

    /**
     * Event fired when the code model from CMake is updated
     */
    get codeModelContent() {
        return this._codeModelContent.value;
    }
    get onCodeModelChanged() {
        return this._codeModelContent.changeEvent;
    }
    private readonly _codeModelContent = new Property<CodeModelContent | null>(null);
    private codeModelDriverSub: vscode.Disposable | null = null;

    get onCodeModelChangedApiEvent() {
        return this._codeModelChangedApiEventEmitter.event;
    }
    private readonly _codeModelChangedApiEventEmitter = new vscode.EventEmitter<void>();

    public notifyOnSelectedConfigurationChanged(configurationType: ConfigurationType) {
        this._onSelectedConfigurationChangedApiEvent.fire(configurationType);
    }
    get onSelectedConfigurationChangedApiEvent() {
        return this._onSelectedConfigurationChangedApiEvent.event;
    }
    private readonly _onSelectedConfigurationChangedApiEvent = new vscode.EventEmitter<ConfigurationType>();

    private readonly communicationModeSub = this.workspaceContext.config.onChange('cmakeCommunicationMode', () => {
        log.info(localize('communication.changed.restart.driver', "Restarting the CMake driver after a communication mode change."));
        return this.shutDownCMakeDriver();
    });

    private readonly generatorSub = this.workspaceContext.config.onChange('generator', async () => {
        log.info(localize('generator.changed.restart.driver', "Restarting the CMake driver after a generator change."));
        await this.reloadCMakeDriver();
    });

    private readonly preferredGeneratorsSub = this.workspaceContext.config.onChange('preferredGenerators', async () => {
        log.info(localize('preferredGenerator.changed.restart.driver', "Restarting the CMake driver after a preferredGenerators change."));
        await this.reloadCMakeDriver();
    });

    private readonly cmakePathSub = this.workspaceContext.config.onChange('cmakePath', async () => {
        // Force re-reading of cmake exe, this will ensure that the debugger capabilities are updated.
        const cmakeInfo = await this.getCMakeExecutable();
        if (!cmakeInfo.isPresent) {
            if (!this.workspaceContext.config.languageServerOnlyMode) {
                telemetry.logEvent('CMakeExecutableNotFound');
            } else {
                log.debug(localize('bad.executable.suppressed.language.server.only', 'Skipping bad CMake executable notification because language-server-only mode is enabled.'));
            }
        }

        if (!this.workspaceContext.config.languageServerOnlyMode) {
            await this.reloadCMakeDriver();
        }
    });

    private readonly languageServerOnlyModeSub = this.workspaceContext.config.onChange('languageServerOnlyMode', async enabled => {
        if (enabled) {
            log.info(localize('language.server.only.shutdown.driver', 'Shutting down the CMake driver because language-server-only mode was enabled.'));
            await this.shutDownCMakeDriver();
        } else {
            log.info(localize('language.server.only.reload.driver', 'Reloading the CMake driver because language-server-only mode was disabled.'));
            await this.reloadCMakeDriver();
        }
    });

    private readonly shellSub = this.workspaceContext.config.onChange('shell', async () => {
        log.info(localize('shell.changed.restart.driver', "Restarting the CMake driver after a shell change."));
        await this.reloadCMakeDriver();
    });

    /**
     * The variant manager keeps track of build variants. Has two-phase init.
     */
    private readonly variantManager = new VariantManager(this.workspaceFolder, this.workspaceContext.state, this.workspaceContext.config, this.isMultiProjectFolder);

    /**
     * A strand to serialize operations with the CMake driver
     */
    private readonly driverStrand = new Strand();

    /**
     * The object in charge of talking to CMake. It starts empty (null) because
     * we don't know what driver to use at the current time. The driver also has
     * two-phase init and a private constructor. The driver may be replaced at
     * any time by the user making changes to the workspace configuration.
     */
    private get cmakeDriver(): Promise<CMakeDriver | null> {
        return this._cmakeDriver;
    }
    private set cmakeDriver(driver: Promise<CMakeDriver | null>) {
        this._cmakeDriver = driver;
        // A change between presets and kits only waits for the current driver.
        this.recheckDriverOperations?.();
    }
    private _cmakeDriver: Promise<CMakeDriver | null> = Promise.resolve(null);
    // An active recovery has no generation a new prompt can claim.
    private cacheRecoveryGeneration: object | undefined = {};

    /**
     * This object manages the CMake Cache Editor GUI
     */
    private cacheEditorWebview: ConfigurationWebview | undefined;

    /**
     * Event fired just as CMakeProject is about to be disposed
     */
    get onDispose() {
        return this.disposeEmitter.event;
    }
    private readonly disposeEmitter = new vscode.EventEmitter<void>();
    private isDisposed = false;

    /**
     * Dispose the instance
     */
    dispose() {
        this.isDisposed = true;
        log.debug(localize({key: 'disposing.extension', comment: ["'CMake Tools' shouldn't be localized"]}, 'Disposing CMake Tools extension'));
        this.disposed = true;
        this.recheckDriverOperations?.();
        this.disposeEmitter.fire();
        this.termCloseSub.dispose();
        this.launchTaskEndSub.dispose();
        this.launchTerminals.forEach(term => term.dispose());
        this.launchTerminals.clear();
        this.launchTaskExecutions.forEach(exec => exec.terminate());
        this.launchTaskExecutions.clear();
        for (const sub of [
            this.generatorSub,
            this.preferredGeneratorsSub,
            this.communicationModeSub,
            this.cmakePathSub,
            this.languageServerOnlyModeSub,
            this.shellSub,
            ...this.disposables
        ]) {
            sub.dispose();
        }
        this.kitsController.dispose();
        rollbar.invokeAsync(localize('extension.dispose', 'Extension dispose'), () => this.asyncDispose());
        if (this.onDidOpenTextDocumentListener) {
            this.onDidOpenTextDocumentListener.dispose();
        }
        this.cancelAutomaticReconfigure();
    }

    /**
     * Dispose of the extension asynchronously.
     */
    async asyncDispose() {
        this.isDisposed = true;
        collections.reset();
        const drv = await this.cmakeDriver;
        if (drv) {
            await drv.asyncDispose();
        }
        for (const disp of [this.statusMessage, this.targetName, this.activeVariant, this._ctestEnabled, this.isBusy, this.variantManager, this.cTestController, this.cPackageController]) {
            disp.dispose();
        }
    }

    private getPreferredGenerators(): CMakeGenerator[] {
        const userPreferred: CMakeGenerator[] = this.workspaceContext.config.preferredGenerators
            .map(g => ({ name: g }));

        // The generator setting is placed at the front of user preferred generators
        const userGenerator = this.workspaceContext.config.generator;
        if (userGenerator) {
            log.debug(localize('using.user.generator', 'Using generator from user configuration: {0}', userGenerator));
            userPreferred.unshift({
                name: userGenerator,
                platform: this.workspaceContext.config.platform || undefined,
                toolset: this.workspaceContext.config.toolset || undefined
            });
        }

        return userPreferred;
    }

    private getPreferredGeneratorName(): string | undefined {
        const generators = this.getPreferredGenerators();
        return generators[0]?.name;
    }

    /**
     * Execute pre-configure/build tasks to check if we are ready to run a full
     * configure. This should be called by a derived driver before any
     * configuration tasks are run
     */
    public async cmakePreConditionProblemHandler(e: CMakePreconditionProblems, isConfiguring: boolean, config?: ConfigurationReader): Promise<boolean> {
        let telemetryEvent: string | undefined;
        const telemetryProperties: telemetry.Properties = {};

        switch (e) {
            case CMakePreconditionProblems.ConfigureIsAlreadyRunning:
                void vscode.window.showErrorMessage(localize('configuration.already.in.progress', 'Configuration is already in progress.'));
                break;
            case CMakePreconditionProblems.BuildIsAlreadyRunning:
                void vscode.window.showErrorMessage(localize('task.already.running', 'A CMake task is already running. Stop it before trying to run a new CMake task.'));
                break;
            case CMakePreconditionProblems.NoSourceDirectoryFound:
                void vscode.window.showErrorMessage(localize('no.source.directory.found', 'You do not have a source directory open'));
                break;
            case CMakePreconditionProblems.MissingCMakeListsFile:
                telemetryEvent = "partialActivation";

                telemetry.logEvent('missingCMakeListsFile');  // Fire this event in case the notification is dismissed with the `ESC` key.

                const ignoreCMakeListsMissing: boolean = this.workspaceContext.state.getIgnoreCMakeListsMissing(this.folderName, this.isMultiProjectFolder) || this.workspaceContext.config.ignoreCMakeListsMissing;
                telemetryProperties["ignoreCMakeListsMissing"] = ignoreCMakeListsMissing.toString();

                if (!ignoreCMakeListsMissing && !this.isMultiProjectFolder) {
                    // When the user has not set a custom source directory, try to auto-detect a single
                    // unambiguous nested CMakeLists.txt (e.g. source/CMakeLists.txt) and adopt it without a
                    // modal prompt, so the CMake Tools UI appears immediately instead of staying hidden.
                    if (this.workspaceContext.config.autoDetectSourceDirectory &&
                        this.workspaceContext.config.isDefaultValue('sourceDirectory', this.workspaceFolder.uri)) {
                        const candidateDirs: string[] = await util.getNestedCMakeListsDirs(this.folderPath);
                        if (candidateDirs.length > 0) {
                            const shallowestDepth: number = candidateDirs[0].split(path.sep).length;
                            const topMostDirs: string[] = candidateDirs.filter(dir => dir.split(path.sep).length === shallowestDepth);
                            if (topMostDirs.length === 1) {
                                telemetryProperties["missingCMakeListsUserAction"] = "autoDetect";
                                await this.applyDetectedSourceDirectory(path.join(topMostDirs[0], "CMakeLists.txt"), config, isConfiguring, telemetryEvent, telemetryProperties);
                                this.showAutoDetectedSourceDirectoryNotification(topMostDirs[0], config, isConfiguring);
                                return true;
                            }
                        }
                    }

                    // Otherwise fall back to manual selection. Don't pop a modal picker on open when the
                    // user opted out of configure-on-open; an explicit configure always prompts.
                    if (isConfiguring || (config?.configureOnOpen ?? true)) {
                        if (await this.promptToSelectCMakeListsFile(config, isConfiguring, telemetryEvent, telemetryProperties)) {
                            return true;
                        }
                    }
                }

                break;
        }

        if (telemetryEvent) {
            telemetry.logEvent(telemetryEvent, telemetryProperties);
        }

        // This project folder can go through various changes while executing this function
        // that could be relevant to the partial/full feature set view.
        // This is a good place for an update.
        await updateFullFeatureSet();
        return false;
    }

    /**
     * The precondition handler that the CMake driver calls from inside a configure or build.
     */
    private async driverPreConditionProblemHandler(drv: CMakeDriver, e: CMakePreconditionProblems, config?: ConfigurationReader): Promise<boolean> {
        if (e === CMakePreconditionProblems.MissingCMakeListsFile) {
            // The configure ends after this without using the driver again. Until then it waits for the user or for a
            // change between presets and kits, so that change must not wait for the configure.
            this.endDriverOperations(this.getDriverOperations(drv));
        }
        return this.cmakePreConditionProblemHandler(e, true, config);
    }

    /**
     * Show the QuickPick that lets the user choose which CMakeLists.txt to use as the source
     * directory when the workspace root has none. Returns true if a source directory was applied.
     */
    private async promptToSelectCMakeListsFile(config: ConfigurationReader | undefined, isConfiguring: boolean, telemetryEvent: string | undefined, telemetryProperties: telemetry.Properties): Promise<boolean> {
        const existingCmakeListsFiles: string[] | undefined = await util.getAllCMakeListsPaths(this.folderPath);

        if (existingCmakeListsFiles !== undefined && existingCmakeListsFiles.length > 0) {
            telemetryProperties["hasCMakeLists"] = "true";
        } else {
            telemetryProperties["hasCMakeLists"] = "false";
        }
        interface FileItem extends vscode.QuickPickItem {
            fullPath: string;
        }
        const items: FileItem[] = existingCmakeListsFiles ? existingCmakeListsFiles.map<FileItem>(file => ({
            label: util.getRelativePath(file, this.folderPath) + "/CMakeLists.txt",
            fullPath: file
        })) : [];

        // Sort files by depth. In general the user may want to select the top-most CMakeLists.txt
        items.sort((a, b) => {
            const aDepth = a.fullPath.split(path.sep).length;
            const bDepth = b.fullPath.split(path.sep).length;

            return aDepth - bDepth;
        });

        const browse: string = localize("browse.for.cmakelists", "[Browse for CMakeLists.txt]");
        const dontAskAgain: string = localize("do.not.ask.again", "[Don't Show Again]");
        items.push({ label: browse, fullPath: "", description: localize("search.for.cmakelists", "Search for CMakeLists.txt on this computer") });
        items.push({ label: dontAskAgain, fullPath: "", description: localize("do.not.ask.again.description", "Do not ask for CMakeLists.txt again in this folder. This will enable the cmake.ignoreCMakeListsMissing setting.") });
        const selection: FileItem | undefined = await vscode.window.showQuickPick(items, {
            placeHolder: (items.length === 1 ? localize("cmakelists.not.found", "No CMakeLists.txt was found.") : localize("select.cmakelists", "Select CMakeLists.txt"))
        });
        telemetryProperties["missingCMakeListsUserAction"] = (selection === undefined) ? "cancel" : (selection.label === browse) ? "browse" : (selection.label === dontAskAgain) ? "dontAskAgain" : "pick";
        let selectedFile: string | undefined;
        if (!selection) {
            return false; // User canceled it.
        } else if (selection.label === browse) {
            const openOpts: vscode.OpenDialogOptions = {
                canSelectMany: false,
                defaultUri: vscode.Uri.file(this.folderPath),
                filters: { "CMake files": ["txt"], "All files": ["*"] },
                openLabel: localize("load", "Load")
            };
            const cmakeListsFile = await vscode.window.showOpenDialog(openOpts);
            if (cmakeListsFile) {
                // Keep the absolute path for CMakeLists.txt files that are located outside of the workspace folder.
                selectedFile = cmakeListsFile[0].fsPath;
            }
        } else if (selection.label === dontAskAgain) {
            await vscode.workspace.getConfiguration('cmake', this.workspaceFolder).update('ignoreCMakeListsMissing', true, vscode.ConfigurationTarget.WorkspaceFolder);
        } else {
            // Keep the relative path for CMakeLists.txt files that are located inside of the workspace folder.
            // selection.label is the relative path to the selected CMakeLists.txt.
            selectedFile = selection.label;
        }
        if (selectedFile) {
            await this.applyDetectedSourceDirectory(selectedFile, config, isConfiguring, telemetryEvent, telemetryProperties);
            return true;
        } else {
            telemetryProperties["missingCMakeListsUserAction"] = "cancel-browse";
        }
        return false;
    }

    /**
     * Adopt `selectedFile`'s directory as the CMake source directory: update the source dir, retarget
     * presets, persist the setting, and enable the full feature set so the UI appears. Auto-configures
     * only when the user has opted into configure-on-open.
     */
    private async applyDetectedSourceDirectory(selectedFile: string, config: ConfigurationReader | undefined, isConfiguring: boolean, telemetryEvent: string | undefined, telemetryProperties: telemetry.Properties): Promise<void> {
        const newSourceDirectory = path.dirname(selectedFile);
        await this.setSourceDir(await util.normalizeAndVerifySourceDir(newSourceDirectory, CMakeDriver.sourceDirExpansionOptions(this.workspaceContext.folder.uri.fsPath)));
        // Update the PresetsController so that CMakePresets.json is looked up relative to the new
        // source directory (fixes #4727), and settle presets-vs-kits mode before any configure.
        await this.presetsController.updateSourceDir(this._sourceDir);
        await this.doUseCMakePresetsChange();
        void vscode.workspace.getConfiguration('cmake', this.workspaceFolder.uri).update("sourceDirectory", this._sourceDir);

        // The source directory now points to a real CMakeLists.txt, so enable the full feature set
        // (status bar, activity-bar views and commands) even if we are not going to auto-configure.
        // This guarantees the UI appears instead of staying hidden in partial activation.
        await enableFullFeatureSet(true);

        if (config) {
            // Updating sourceDirectory here, at the beginning of the configure process,
            // doesn't need to fire the settings change event (which would trigger unnecessarily
            // another immediate configure, which will be blocked anyway).
            config.updatePartial({ sourceDirectory: newSourceDirectory }, false);

            if (!isConfiguring) {
                if (telemetryEvent) {
                    telemetry.logEvent(telemetryEvent, telemetryProperties);
                }
                // Only auto-configure when the user opted into configure-on-open.
                if (config.configureOnOpen) {
                    await vscode.commands.executeCommand('cmake.configure');
                }
            } else {
                await this.reloadCMakeDriver();
            }
        }
    }

    /**
     * Inform the user (non-modally) that a nested source directory was auto-detected and activated,
     * offering to choose a different CMakeLists.txt or to disable auto-detection for this folder.
     */
    private showAutoDetectedSourceDirectoryNotification(sourceDir: string, config: ConfigurationReader | undefined, isConfiguring: boolean): void {
        const relativeSourceDir: string = path.relative(this.workspaceContext.folder.uri.fsPath, sourceDir) || sourceDir;
        const changeAction: string = localize("change.source.directory", "Change...");
        const dontAutoDetectAction: string = localize("do.not.auto.detect.source.directory", "Don't auto-detect");
        void vscode.window.showInformationMessage(
            localize("auto.detected.source.directory", "CMake Tools detected and activated the project in '{0}'.", relativeSourceDir),
            changeAction,
            dontAutoDetectAction
        ).then(async (choice) => {
            if (choice === changeAction) {
                // User-initiated re-selection; don't re-emit the partialActivation telemetry event
                // (which is logged by the initial auto-detect) to avoid a duplicate, incomplete entry.
                await this.promptToSelectCMakeListsFile(config, isConfiguring, undefined, {});
            } else if (choice === dontAutoDetectAction) {
                await vscode.workspace.getConfiguration('cmake', this.workspaceFolder.uri).update('autoDetectSourceDirectory', false, vscode.ConfigurationTarget.WorkspaceFolder);
            }
        });
    }

    /**
     * Start up a new CMake driver and return it. This is so that the initialization
     * of the driver is atomic to those using it
     */
    private async startNewCMakeDriver(cmake: CMakeExecutable): Promise<CMakeDriver> {
        log.debug(localize('starting.cmake.driver', 'Starting CMake driver'));
        if (!cmake.isPresent) {
            throw new Error(localize('bad.cmake.executable', 'Bad CMake executable {0}.', `"${cmake.path}"`));
        }

        const workspace: string = this.workspaceFolder.uri.fsPath;
        let drv: CMakeDriver;
        const preferredGenerators = this.getPreferredGenerators();
        const preConditionHandler = async (e: CMakePreconditionProblems, config?: ConfigurationReader) => this.driverPreConditionProblemHandler(drv, e, config);
        let communicationMode = this.workspaceContext.config.cmakeCommunicationMode.toLowerCase();
        const fileApi = 'fileapi';
        const serverApi = 'serverapi';
        const legacy = 'legacy';

        if (communicationMode !== fileApi && communicationMode !== serverApi && communicationMode !== legacy) {
            if (cmake.isFileApiModeSupported) {
                communicationMode = fileApi;
            } else if (cmake.isServerModeSupported) {
                communicationMode = serverApi;
            } else {
                communicationMode = legacy;
            }
        } else if (communicationMode === fileApi) {
            if (!cmake.isFileApiModeSupported) {
                if (cmake.isServerModeSupported) {
                    communicationMode = serverApi;
                    log.warning(
                        localize('switch.to.serverapi',
                            'CMake file-api communication mode is not supported in versions earlier than {0}. Switching to CMake server communication mode.',
                            versionToString(cmake.minimalFileApiModeVersion)));
                } else {
                    communicationMode = legacy;
                }
            }
        }

        if (communicationMode !== fileApi && communicationMode !== serverApi) {
            log.warning(
                localize('please.upgrade.cmake',
                    'For the best experience, CMake server or file-api support is required. Please upgrade CMake to {0} or newer.',
                    versionToString(cmake.minimalServerModeVersion)));
        }

        try {
            if (communicationMode === serverApi) {
                this.statusMessage.set(localize('starting.cmake.driver.status', 'Starting CMake Server...'));
            }
            switch (communicationMode) {
                case fileApi:
                    drv = await CMakeFileApiDriver.create(cmake,
                        this.workspaceContext.config,
                        this.sourceDir,
                        this.isMultiProjectFolder,
                        this.useCMakePresets,
                        this.activeKit,
                        this.configurePreset,
                        this.buildPreset,
                        this.testPreset,
                        this.packagePreset,
                        this.workflowPreset,
                        workspace,
                        preConditionHandler,
                        preferredGenerators);
                    break;
                case serverApi:
                    drv = await CMakeServerDriver.create(cmake,
                        this.workspaceContext.config,
                        this.sourceDir,
                        this.isMultiProjectFolder,
                        this.useCMakePresets,
                        this.activeKit,
                        this.configurePreset,
                        this.buildPreset,
                        this.testPreset,
                        this.packagePreset,
                        this.workflowPreset,
                        workspace,
                        preConditionHandler,
                        preferredGenerators);
                    break;
                default:
                    drv = await CMakeLegacyDriver.create(cmake,
                        this.workspaceContext.config,
                        this.sourceDir,
                        this.isMultiProjectFolder,
                        this.useCMakePresets,
                        this.activeKit,
                        this.configurePreset,
                        this.buildPreset,
                        this.testPreset,
                        this.packagePreset,
                        this.workflowPreset,
                        workspace,
                        preConditionHandler,
                        preferredGenerators);
            }
        } finally {
            this.statusMessage.set(localize('ready.status', 'Ready'));
        }

        drv.getProjectSourceDirectories = () => this.getLoadedSourceDirectories();

        // Set variant in driver when not using presets
        if (!this.useCMakePresets) {
            // Make sure the variant manager is initialized first
            if (!this.variantManager.hasInitialized()) {
                await this.variantManager.initialize(this.folderName);
            }

            await drv.setVariant(this.variantManager.activeVariantOptions, this.variantManager.activeKeywordSetting);
        }

        const newTargetName = this.defaultBuildTarget || (this.useCMakePresets ? this.targetsInPresetName : drv.allTargetName);
        if (this.targetName.value !== newTargetName) {
            this.targetName.set(newTargetName);
        }
        this.cTestController.clearTests(drv);

        // Subscribe to code model changes so that updated presets
        // (e.g. a new CMAKE_MAKE_PROGRAM) are picked up immediately,
        // regardless of whether the driver was created via
        // getCMakeDriverInstance or reloadCMakeDriver.
        if (this.codeModelDriverSub) {
            this.codeModelDriverSub.dispose();
        }
        if (!(drv instanceof CMakeLegacyDriver)) {
            this.codeModelDriverSub = drv.onCodeModelChanged(cm => this._codeModelContent.set(cm));
        }

        // All set up. Fulfill the driver promise.
        return drv;
    }

    private getLoadedSourceDirectories(): string[] {
        return this.projectController?.getAllCMakeProjects()
            .filter(project => project.workspaceFolder.uri.scheme === 'file' || isAbsoluteHostPath(project.sourceDir))
            .map(project => project.sourceDir) ?? [];
    }

    public getConfigurationReader(): ConfigurationReader {
        return this.workspaceContext.config;
    }
    /**
     * Event fired after CMake configure runs
     */
    get onReconfigured() {
        return this.onReconfiguredEmitter.event;
    }
    private readonly onReconfiguredEmitter = new vscode.EventEmitter<void>();

    /**
     * Event fired after CMake configure completes (success or failure).
     * The event payload contains the configure result including exit code.
     */
    get onConfigureResult() {
        return this._onConfigureResultEmitter.event;
    }
    private readonly _onConfigureResultEmitter = new vscode.EventEmitter<ConfigureResult>();

    private readonly onTargetChangedEmitter = new vscode.EventEmitter<void>();
    get onTargetChanged() {
        return this.onTargetChangedEmitter.event;
    }

    async executeCMakeCommand(args: string[], options?: ExecutionOptions): Promise<ExecutionResult> {
        const drv = await this.getCMakeDriverInstance();
        if (drv) {
            return drv.executeCommand(drv.cmake.path, args, undefined, options).result;
        } else {
            throw new Error(localize('unable.to.execute.cmake.command', 'Unable to execute cmake command, there is no valid cmake driver instance.'));
        }
    }

    async execute(program: string, args: string[], options?: ExecutionOptions): Promise<ExecutionResult> {
        const drv = await this.getCMakeDriverInstance();
        if (drv) {
            return drv.executeCommand(program, args, undefined, options).result;
        } else {
            throw new Error(localize('unable.to.execute.program', 'Unable to execute program, there is no valid cmake driver instance.'));
        }
    }

    private async shutDownCMakeDriver() {
        const drv = await this.cmakeDriver;
        if (drv) {
            log.debug(localize('shutting.down.driver', 'Shutting down CMake driver'));
            await drv.asyncDispose();
            this.cmakeDriver = Promise.resolve(null);
        }
    }

    /**
     * Reload/restarts the CMake Driver
     */
    private async reloadCMakeDriver() {
        try {
            const drv = await this.cmakeDriver;
            log.debug(localize('reloading.driver', 'Reloading CMake driver'));
            await drv?.asyncDispose();
        } catch {
            // Driver was in a bad state — proceed to create a new one.
        }
        const cmake = await this.getCMakeExecutable();
        if (cmake.isPresent) {
            return this.cmakeDriver = this.startNewCMakeDriver(cmake);
        }
        // CMake is still not available — reset to null so getCMakeDriverInstance()
        // can surface the error when the user next triggers a command.
        return this.cmakeDriver = Promise.resolve(null);
    }

    /**
     * Second phase of two-phase init. Called by `create`.
     */
    private async init(sourceDirectory: string) {
        log.debug(localize({key: 'second.phase.init', comment: ["'CMake Tools' shouldn't be localized'"]}, 'Starting CMake Tools second-phase init'));
        await this.setSourceDir(await util.normalizeAndVerifySourceDir(sourceDirectory, CMakeDriver.sourceDirExpansionOptions(this.workspaceContext.folder.uri.fsPath)));
        this.doStatusChange(this.workspaceContext.config.options);
        // Restore the debug target
        this._launchTargetName.set(this.workspaceContext.state.getLaunchTargetName(this.folderName, this.isMultiProjectFolder) || '');

        // Hook up event handlers
        this.cTestController.onTestingEnabledChanged(enabled => this._ctestEnabled.set(enabled));
        this.cPackageController.onPackagingEnabledChanged(enabled => this._cpackEnabled.set(enabled));

        this.statusMessage.set(localize('ready.status', 'Ready'));

        this.kitsController = await KitsController.init(this);
        this.presetsController = await PresetsController.init(this, this.kitsController, this.isMultiProjectFolder);

        await this.doUseCMakePresetsChange(undefined, true);

        // Only initialize the variant manager when not using presets
        if (!this.useCMakePresets) {
            // Start up the variant manager
            await this.variantManager.initialize(this.folderName);
            // Set the status bar message
            this.activeVariant.set(this.variantManager.activeVariantOptions.short);
        }

        // Listen for the variant to change
        this.variantManager.onActiveVariantChanged(() => {
            log.debug(localize('active.build.variant.changed', 'Active build variant changed'));
            rollbar.invokeAsync(localize('changing.build.variant', 'Changing build variant'), async () => {
                const drv = await this.getCMakeDriverInstance();
                if (drv) {
                    await drv.setVariant(this.variantManager.activeVariantOptions, this.variantManager.activeKeywordSetting);
                    this.activeVariant.set(this.variantManager.activeVariantOptions.short);
                    // We don't configure yet, since someone else might be in the middle of a configure
                }
            });
        });

        this.disposables.push(this.onPresetsChanged(() => rollbar.invokeAsync(localize('updating.use.cmake.presets', 'Updating use of CMake Presets'), () => this.doUseCMakePresetsChange())));
        this.disposables.push(this.onUserPresetsChanged(() => rollbar.invokeAsync(localize('updating.use.cmake.presets', 'Updating use of CMake Presets'), () => this.doUseCMakePresetsChange())));
    }

    public async hasPresetsFiles(): Promise<boolean> {
        if (await fs.exists(this.presetsController.presetsPath) || await fs.exists(this.presetsController.userPresetsPath)) {
            return true;
        }
        return false;
    }

    // Concurrent calls are serialized so that an awaited call does not return while a change started by
    // the presets changed listeners is still running. Don't await this from inside a change or a presets reload,
    // since a change to presets waits for the reload. A change also waits for driver operations, see startDriverOperation().
    async doUseCMakePresetsChange(useCMakePresets?: string, autoSelectSinglePreset: boolean = false) {
        const doChange = async () => {
            const shouldUseCMakePresets = async (setting: string) => setting === 'always' ? true : setting === 'never' ? false : this.hasPresetsFiles();
            let usingCMakePresets = await shouldUseCMakePresets(useCMakePresets ?? this.workspaceContext.config.useCMakePresets);

            let driverInUse = true;
            while (driverInUse && usingCMakePresets !== this.wasUsingCMakePresets) {
                const waitedForDriver = await this.waitForDriverOperations();
                if (usingCMakePresets) {
                    // The presets changed events fire while the presets are being reloaded, before all presets files
                    // are read. Wait for the reload so that initializeKitOrPresets sees all presets.
                    try {
                        await this.presetsController.waitForReapply();
                    } catch {
                        // reapplyPresets() rejects for its caller (unhandled for the file watcher); switch with what was read.
                    }
                }
                if (usingCMakePresets || waitedForDriver) {
                    // The reload may have waited for the user, who can choose kits there, and the setting or the presets
                    // files may have changed during a configure or build. Decide again with the current state.
                    usingCMakePresets = await shouldUseCMakePresets(this.workspaceContext.config.useCMakePresets);
                }
                // Another configure or build may have started meanwhile.
                driverInUse = this.isDriverInUse(await this.getCurrentDriver());
            }

            if (!this.disposed && usingCMakePresets !== this.wasUsingCMakePresets) {
                this.wasUsingCMakePresets = usingCMakePresets;
                await this.setUseCMakePresets(usingCMakePresets);
                await this.initializeKitOrPresets(autoSelectSinglePreset);
                const config = this.workspaceContext.config;
                if (usingCMakePresets) {
                    const setPresetsFileLanguageMode = (document: vscode.TextDocument) => {
                        const fileName = path.basename(document.uri.fsPath);
                        if (util.isFileInsideFolder(document.uri, this.folderPath) && fileName === 'CMakePresets.json' || fileName === 'CMakeUserPresets.json') {
                            if (config.allowCommentsInPresetsFile && document.languageId !== 'jsonc') {
                                // setTextDocumentLanguage will trigger onDidOpenTextDocument
                                void vscode.languages.setTextDocumentLanguage(document, 'jsonc');
                            } else if (!config.allowCommentsInPresetsFile && document.languageId !== 'json') {
                                void vscode.languages.setTextDocumentLanguage(document, 'json');
                            }
                        }
                    };

                    this.onDidOpenTextDocumentListener = vscode.workspace.onDidOpenTextDocument(document =>
                        setPresetsFileLanguageMode(document)
                    );

                    vscode.workspace.textDocuments.forEach(document => setPresetsFileLanguageMode(document));
                } else {
                    if (this.onDidOpenTextDocumentListener) {
                        this.onDidOpenTextDocumentListener.dispose();
                        this.onDidOpenTextDocumentListener = undefined;
                    }
                }

                this.onUseCMakePresetsChangedEmitter.fire(usingCMakePresets);
            }
        };
        this._useCMakePresetsChangeInProgress = this._useCMakePresetsChangeInProgress.then(doChange, doChange);
        return this._useCMakePresetsChangeInProgress;
    }

    /**
     * Changes between presets and kits run one at a time, so there is at most one waiter.
     * @returns Whether it had to wait.
     */
    private async waitForDriverOperations(): Promise<boolean> {
        let status: vscode.Disposable | undefined;
        // Listen before reading the driver, so that a driver that is replaced meanwhile is not missed.
        const nextCheck = () => new Promise<void>(resolve => this.recheckDriverOperations = resolve);
        let recheck = nextCheck();
        while (this.isDriverInUse(await this.getCurrentDriver())) {
            if (!status) {
                const message = localize('waiting.to.switch.presets.kits', 'Waiting for the running configure or build to finish before switching between presets and kits.');
                log.info(message);
                status = vscode.window.setStatusBarMessage(message);
            }
            await recheck;
            recheck = nextCheck();
        }
        status?.dispose();
        return status !== undefined;
    }

    private async getCurrentDriver(): Promise<CMakeDriver | null> {
        try {
            return await this.cmakeDriver;
        } catch {
            return null;
        }
    }

    private isDriverInUse(drv: CMakeDriver | null): boolean {
        return !this.disposed && drv !== null && this.getDriverOperations(drv).length > 0;
    }

    /**
     * Whether stop() has something to stop. This includes a configure that did not end after it was stopped.
     */
    async isConfigureOrBuildRunning(): Promise<boolean> {
        const drv = await this.getCurrentDriver();
        return this.isDriverInUse(drv) || !!drv?.configOrBuildInProgress();
    }

    private getDriverOperations(drv: CMakeDriver): { drv: CMakeDriver }[] {
        return [...this.driverOperations].filter(operation => operation.drv === drv);
    }

    private endDriverOperations(operations: { drv: CMakeDriver }[]) {
        operations.forEach(operation => this.driverOperations.delete(operation));
        this.recheckDriverOperations?.();
    }

    /**
     * Call this right before running a configure or build with the CMake driver, and dispose the result when the driver
     * has finished. A change between presets and kits disposes the driver, so it waits until then. Don't wait for the
     * user or for a task in between.
     * @returns undefined if the project changed between presets and kits after it created the driver.
     */
    startDriverOperation(drv: CMakeDriver, debuggerInformation?: DebuggerInformation): vscode.Disposable | undefined {
        if (this.isDriverReplaced(drv)) {
            this.reportPresetsChange(debuggerInformation);
            return undefined;
        }
        const operation = { drv };
        this.driverOperations.add(operation);
        return new vscode.Disposable(() => this.endDriverOperations([operation]));
    }

    /**
     * Stops the running configure or build. If it does not end soon after that, a change between presets and kits no
     * longer waits for it. For example, a process that the build left in the background can keep it open.
     */
    private async stopDriver(drv: CMakeDriver): Promise<void> {
        const stopped = this.getDriverOperations(drv);
        await drv.stopCurrentProcess();
        setTimeout(() => this.endDriverOperations(stopped), 5000);
    }

    /**
     * Whether the project changed between presets and kits after it created the driver, even if it changed back since.
     */
    private isDriverReplaced(drv: CMakeDriver): boolean {
        return drv.useCMakePresets !== this.useCMakePresets || this.replacedDrivers.has(drv);
    }

    private async refreshTestsAfterConfigure(drv: CMakeDriver) {
        const driverOperation = this.isDriverReplaced(drv) ? undefined : this.startDriverOperation(drv);
        if (driverOperation) {
            try {
                await this.cTestController.refreshTests(drv);
            } finally {
                driverOperation.dispose();
            }
        }
    }

    private reportPresetsChange(debuggerInformation?: DebuggerInformation) {
        const message = localize('switched.presets.kits.before.operation', 'The configure or build was not started because the project switched between presets and kits.');
        log.error(message);
        log.showChannel(true);
        debuggerInformation?.debuggerStoppedDueToPreconditions(message);
    }

    /**
     * Call configurePresets, buildPresets, testPresets, packagePresets or workflowPresets to get the latest presets when the event is fired.
     */
    onPresetsChanged(listener: () => any) {
        return this.presetsController.onPresetsChanged(listener);
    }

    /**
     * Call configurePresets, buildPresets, testPresets, packagePresets or workflowPresets to get the latest presets when the event is fired.
     */
    onUserPresetsChanged(listener: () => any) {
        return this.presetsController.onUserPresetsChanged(listener);
    }

    /**
     * @param autoSelectSinglePreset When no configure preset is remembered, select the configure preset
     * automatically if it is the only one that can be selected. Only used when the project is initialized.
     */
    async initializeKitOrPresets(autoSelectSinglePreset: boolean = false) {
        if (this.useCMakePresets) {
            const latestConfigPresetName = this.workspaceContext.state.getConfigurePresetName(this.folderName, this.isMultiProjectFolder);
            if (latestConfigPresetName || autoSelectSinglePreset) {
                const presets = await this.presetsController.getAllConfigurePresets();
                const presetName = preset.getConfigurePresetToSelectOnInit(latestConfigPresetName ?? undefined, presets, this.presetsController.getOsName(), {
                    autoSelectSinglePreset,
                    languageServerOnlyMode: this.workspaceContext.config.languageServerOnlyMode
                });
                if (presetName) {
                    if (presetName !== latestConfigPresetName) {
                        log.info(localize('auto.select.only.config.preset', 'Automatically selecting configure preset {0} because it is the only one available.', presetName));
                    }
                    await this.presetsController.setConfigurePreset(presetName);
                }
            }
        } else {
            // Check if the CMakeProject remembers what kit it was last using in this dir:
            const kitName = this.workspaceContext.state.getActiveKitName(this.folderName, this.isMultiProjectFolder);
            if (kitName) {
                // It remembers a kit. Find it in the kits avail in this dir:
                const kit = this.kitsController.availableKits.find(k => k.name === kitName) || null;
                // Set the kit: (May do nothing if no kit was found)
                await this.setKit(kit);
            }
        }
    }

    async isNinjaInstalled(): Promise<boolean> {
        const drv = await this.cmakeDriver;

        if (drv) {
            return await drv.testHaveCommand('ninja') || drv.testHaveCommand('ninja-build');
        }

        return false;
    }

    async setKit(kit: Kit | null) {
        const priorCMakePath = await this.getCMakePathofProject(); // used for later comparison to determine if we need to update the driver's cmake.
        this._activeKit = kit;
        this.cachedCMakePathEnvironment = null;  // Invalidate cache on kit change
        this.cachedCMakePathEnvironmentKit = null;
        if (kit) {
            log.debug(localize('injecting.new.kit', 'Injecting new Kit into CMake driver'));
            const drv = await this.cmakeDriver;  // Use only an existing driver, do not create one
            if (drv) {
                try {
                    this.statusMessage.set(localize('reloading.status', 'Reloading...'));
                    await drv.setKit(kit, this.getPreferredGenerators());

                    const updatedCMakePath = await this.getCMakePathofProject();

                    // check if we need to update the driver's cmake, if so, update.
                    if (priorCMakePath !== updatedCMakePath) {
                        drv.cmake = await this.getCMakeExecutable();
                    }

                    await this.workspaceContext.state.setActiveKitName(this.folderName, kit.name, this.isMultiProjectFolder);
                    this.statusMessage.set(localize('ready.status', 'Ready'));
                } catch (error: any) {
                    if (error instanceof BuildDirectoryDeletionError) {
                        log.error(error.message);
                    }
                    void vscode.window.showErrorMessage(localize('unable.to.set.kit', 'Unable to set kit {0}.', `"${error.message}"`));
                    this.statusMessage.set(localize('error.on.switch.status', 'Error on switch of kit ({0})', error.message));
                    this.cmakeDriver = Promise.resolve(null);
                    this._activeKit = null;
                    this.cachedCMakePathEnvironment = null;  // Invalidate cache on error
                    this.cachedCMakePathEnvironmentKit = null;
                }
            } else {
                // Remember the selected kit for the next session.
                await this.workspaceContext.state.setActiveKitName(this.folderName, kit.name, this.isMultiProjectFolder);
            }
        }
    }

    private async getCMakePathEnvironment(): Promise<Environment | undefined> {
        if (this.useCMakePresets || !this.activeKit) {
            return undefined;
        }

        // Return cached result if kit hasn't changed
        if (this.cachedCMakePathEnvironmentKit === this.activeKit && this.cachedCMakePathEnvironment !== null) {
            return this.cachedCMakePathEnvironment === undefined ? undefined : this.cachedCMakePathEnvironment;
        }

        try {
            const expansionOptions = await this.getExpansionOptions();
            const result = await effectiveKitEnvironment(this.activeKit, expansionOptions);
            // Cache the result: store undefined as a marker to avoid re-computation
            this.cachedCMakePathEnvironment = result || undefined;
            this.cachedCMakePathEnvironmentKit = this.activeKit;
            return result;
        } catch (e: any) {
            log.warning(localize('failed.to.compute.kit.env.for.cmake.path', 'Unable to evaluate the active kit environment while resolving cmake.cmakePath: {0}', e?.message || e));
            // Cache the error result as undefined
            this.cachedCMakePathEnvironment = undefined;
            this.cachedCMakePathEnvironmentKit = this.activeKit;
            return undefined;
        }
    }

    async getCMakePathofProject(): Promise<string> {
        let overWriteCMakePathSetting = this.useCMakePresets ? this.configurePreset?.cmakeExecutable : undefined;
        // When the active configure preset pins a Visual Studio instance via the vsInstanceVersion
        // vendor field, prefer the CMake bundled with that same instance instead of the latest
        // installed VS. Only applies on Windows, in presets mode, and only when the user has not
        // pinned CMake themselves (neither the preset's cmakeExecutable nor the cmake.cmakePath
        // setting); if that instance ships no bundled CMake, fall back to the normal resolution.
        if (!overWriteCMakePathSetting && this.useCMakePresets && process.platform === 'win32') {
            const vsInstallPath = this.configurePreset?.__vsDevEnvInstallationPath;
            if (shouldUsePinnedVsInstanceCMake({
                platform: process.platform,
                useCMakePresets: this.useCMakePresets,
                presetCMakeExecutable: this.configurePreset?.cmakeExecutable,
                rawCMakePath: this.workspaceContext.config.rawCMakePath,
                vsInstallPath
            })) {
                const bundledCMake = vsBundledCMakePath(vsInstallPath!);
                if (await fs.exists(bundledCMake)) {
                    log.info(localize('using.vs.instance.cmake', 'Using the CMake bundled with the Visual Studio instance selected by vsInstanceVersion: {0}', bundledCMake));
                    overWriteCMakePathSetting = bundledCMake;
                }
            }
        }
        const envOverride = await this.getCMakePathEnvironment();
        return await this.workspaceContext.getCMakePath(overWriteCMakePathSetting, envOverride) || '';
    }

    async getCMakeExecutable() {
        const cmakePath: string = await this.getCMakePathofProject();
        const sourceDir = this.sourceDir || this.workspaceFolder.uri.fsPath;
        const cmakeExe = await getCMakeExecutableInformation(cmakePath, undefined, sourceDir);
        if (cmakeExe.version && this.minCMakeVersion && versionLess(cmakeExe.version, this.minCMakeVersion)) {
            rollbar.error(localize('cmake.version.not.supported',
                'CMake version {0} may not be supported. Minimum version required is {1}.',
                versionToString(cmakeExe.version),
                versionToString(this.minCMakeVersion)));
        }
        return cmakeExe;
    }

    /**
     * Returns, if possible a cmake driver instance. To creation the driver instance,
     * there are preconditions that should be fulfilled, such as an active kit is selected.
     * These preconditions are checked before it driver instance creation. When creating a
     * driver instance, this function waits until the driver is ready before returning.
     * This ensures that user commands can always be executed, because error criterials like
     * exceptions would assign a null driver and it is possible to create a new driver instance later again.
     */
    async getCMakeDriverInstance(): Promise<CMakeDriver | null> {
        return this.driverStrand.execute(async () => {
            if (this.workspaceContext.config.languageServerOnlyMode) {
                log.debug(localize('not.starting.language.server.only', 'Not starting CMake driver because language-server-only mode is enabled.'));
                return null;
            }
            if (!this.useCMakePresets && !this.activeKit) {
                log.debug(localize('not.starting.no.kits', 'Not starting CMake driver: no kit selected'));
                return null;
            }

            const cmake = await this.getCMakeExecutable();
            if (!cmake.isPresent) {
                void vscode.window.showErrorMessage(localize('bad.executable', 'Bad CMake executable: {0}. Check to make sure it is installed or the value of the {1} setting contains the correct path', `"${cmake.path}"`, '"cmake.cmakePath"'));
                telemetry.logEvent('CMakeExecutableNotFound');
                return null;
            }

            if ((await this.cmakeDriver) === null) {
                log.debug(localize('starting.new.cmake.driver', 'Starting new CMake driver'));
                this.cmakeDriver = this.startNewCMakeDriver(cmake);

                try {
                    await this.cmakeDriver;
                } catch (e: any) {
                    this.cmakeDriver = Promise.resolve(null);
                    if (e instanceof BadHomeDirectoryError) {
                        const recoveryGeneration = this.cacheRecoveryGeneration;
                        if (!recoveryGeneration) {
                            return null;
                        }
                        void vscode.window
                            .showErrorMessage(
                                localize('source.directory.does.not.match', 'The source directory {0} does not match the source directory in the CMake cache: {1}.  You will need to run a clean-configure to configure this project.', `"${e.expecting}"`, e.cached),
                                {},
                                { title: localize('clean.configure.title', 'Clean Configure') }
                            )
                            .then(chosen => {
                                if (chosen) {
                                    // There was only one choice: to clean-configure
                                    rollbar.invokeAsync(localize('clean.reconfigure.after.bad.home.dir', 'Clean reconfigure after bad home dir'), async () => {
                                        // A notification can outlive its project or an earlier recovery.
                                        if (this.isDisposed || recoveryGeneration !== this.cacheRecoveryGeneration) {
                                            return;
                                        }
                                        this.cacheRecoveryGeneration = undefined;
                                        try {
                                            await this.recoverFromBadHomeDirectory(e);
                                        } finally {
                                            this.cacheRecoveryGeneration = {};
                                        }
                                    });
                                }
                            });
                    } else if (e instanceof NoGeneratorError) {
                        const message = localize('generator.not.found', 'Unable to determine what CMake generator to use. Please install or configure a preferred generator, or update settings.json, your Kit configuration or PATH variable.');
                        log.error(message, e);
                        void vscode.window.showErrorMessage(message);
                    } else {
                        throw e;
                    }
                    return null;
                }

            }

            return this.cmakeDriver;
        });
    }

    private async recoverFromBadHomeDirectory(e: BadHomeDirectoryError) {
        const buildDirectory = path.dirname(e.badCachePath);
        if (this.workspaceContext.config.deleteBuildDirOnCleanConfigure) {
            const currentSourceDirectory = this.sourceDir;
            if (util.platformNormalizePath(currentSourceDirectory) !== util.platformNormalizePath(e.expecting)) {
                new BuildDirectoryDeletionError(localize(
                    'build.directory.deletion.source.changed', 'Cannot delete build directory "{0}" because the source directory changed. Run configure again for the current project.', buildDirectory
                )).report();
                return;
            }
            const protectedSources = this.getLoadedSourceDirectories();
            if (isAbsoluteHostPath(e.cached)) {
                protectedSources.push(e.cached);
            }
            try {
                await CMakeDriver.deleteBuildDirectory(buildDirectory, currentSourceDirectory, this.workspaceFolder.uri.fsPath, {
                    additionalProtectedDirectories: protectedSources,
                    isCancelled: () => this.isDisposed
                });
            } catch (error) {
                if (error instanceof BuildDirectoryDeletionError) {
                    if (!this.isDisposed) {
                        error.report();
                    }
                    return;
                }
                throw error;
            }
            if (!this.isDisposed) {
                await this.configureInternal(ConfigureTrigger.badHomeDir);
            }
            return;
        }
        try {
            await fs.unlink(e.badCachePath);
        } catch (error) {
            log.error(localize('failed.to.remove.bad.cache.file', 'Failed to remove bad cache file: {0} {1}', e.badCachePath, String(error)));
        }
        if (this.isDisposed) {
            return;
        }
        try {
            await fs.rmdir(path.join(buildDirectory, 'CMakeFiles'));
        } catch (error) {
            log.error(localize('failed.to.remove.cmakefiles.for.cache', 'Failed to remove CMakeFiles for cache: {0} {1}', e.badCachePath, String(error)));
        }
        if (!this.isDisposed) {
            await this.cleanConfigure(ConfigureTrigger.badHomeDir);
        }
    }

    /**
     * Create an instance asynchronously
     * @param extensionContext The extension context
     * @param projectController Required for test explorer to work properly. Setting as optional to avoid breaking tests.
     *
     * The purpose of making this the only way to create an instance is to prevent
     * us from creating uninitialized instances of the CMake Tools extension.
     */
    static async create(workspaceContext: DirectoryContext, sourceDirectory: string, projectController?: ProjectController, isMultiProjectFolder?: boolean): Promise<CMakeProject> {
        log.debug(localize('safely.constructing.cmakeproject', 'Safe constructing new CMakeProject instance'));
        const inst = new CMakeProject(workspaceContext, projectController, isMultiProjectFolder);
        await inst.init(sourceDirectory);
        log.debug(localize('initialization.complete', 'CMakeProject instance initialization complete.'));
        return inst;
    }

    private _activeKit: Kit | null = null;
    get activeKit(): Kit | null {
        return this._activeKit;
    }

    /**
     * Cache for CMake path environment to avoid redundant shell script executions
     */
    private cachedCMakePathEnvironment: Environment | undefined | null = null;
    private cachedCMakePathEnvironmentKit: Kit | null = null;

    /**
     * The compilation database for this driver.
     */
    private compilationDatabase: CompilationDatabase | null = null;

    private async refreshCompileDatabase(opts: ExpansionOptions): Promise<void> {
        const compdbPaths: string[] = [];
        if (this.workspaceContext.config.mergedCompileCommands && this.workspaceContext.config.copyCompileCommands) {
            log.warning(localize('merge.and.copy.compile.commands', "The {0} setting is ignored when {1} is defined.", 'cmake.copyCompileCommands', 'cmake.mergedCompileCommands'));
        }

        if (this.workspaceContext.config.mergedCompileCommands) {
            // recursively search the build directory for all
            const searchRoot = await this.binaryDir;
            if (await fs.exists(searchRoot)) {
                (await fs.walk(searchRoot)).forEach((e: { name: string; path: string }) => {
                    if (e.name === 'compile_commands.json') {
                        compdbPaths.push(e.path);
                    }
                });
            }
        } else {
            // single file with known path
            const compdbPath = util.platformNormalizePath(path.join(await this.binaryDir, 'compile_commands.json'));
            if (await fs.exists(compdbPath)) {
                compdbPaths.push(compdbPath);
                if (this.workspaceContext.config.copyCompileCommands) {
                    // Now try to copy the compdb to the user-requested path
                    const copyDest = this.workspaceContext.config.copyCompileCommands;
                    let expandedDest = util.platformNormalizePath(await expandString(copyDest, opts));
                    // If the destination is an existing directory, copy the file into it rather than
                    // treating the directory itself as the target file. Without this, copyFile() fails
                    // with "EISDIR: illegal operation on a directory" (see #4062). This mirrors the
                    // behavior of mergedCompileCommands below.
                    if (await fs.exists(expandedDest) && (await fs.stat(expandedDest)).isDirectory()) {
                        expandedDest = util.platformNormalizePath(path.join(expandedDest, 'compile_commands.json'));
                    }
                    // Skip when the destination resolves to the source file itself; copying a file
                    // onto itself truncates it, leaving an empty compile_commands.json (see #4062).
                    if (compdbPath !== expandedDest) {
                        const parentDir = path.dirname(expandedDest);
                        try {
                            log.debug(localize('copy.compile.commands', 'Copying {2} from {0} to {1}', compdbPath, expandedDest, 'compile_commands.json'));
                            await fs.mkdir_p(parentDir);
                            try {
                                await fs.copyFile(compdbPath, expandedDest);
                            } catch (e: any) {
                                // Just display the error. It's the best we can do.
                                void vscode.window.showErrorMessage(localize('failed.to.copy', 'Failed to copy {0} to {1}: {2}', `"${compdbPath}"`, `"${expandedDest}"`, e.toString()));
                            }
                        } catch (e: any) {
                            void vscode.window.showErrorMessage(localize('failed.to.create.parent.directory.1',
                                'Tried to copy {0} to {1}, but failed to create the parent directory {2}: {3}',
                                `"${compdbPath}"`, `"${expandedDest}"`, `"${parentDir}"`, e.toString()));
                        }
                    }
                }
            } else if (this.workspaceContext.config.copyCompileCommands) {
                log.debug(localize('cannot.copy.compile.commands', 'Cannot copy {1} because it does not exist at {0}', compdbPath, 'compile_commands.json'));
            }
        }
        if (!this.workspaceContext.config.loadCompileCommands) {
            this.compilationDatabase = null;
        } else if (compdbPaths.length > 0) {
            try {
                // Read the compilation database, and update our db property
                const newDB = await CompilationDatabase.fromFilePaths(compdbPaths);
                this.compilationDatabase = newDB;
                // Now try to dump the compdb to the user-requested path
                const mergeDest = this.workspaceContext.config.mergedCompileCommands;
                if (!mergeDest) {
                    return;
                }
                let expandedDest = await expandString(mergeDest, opts);
                const pardir = path.dirname(expandedDest);
                try {
                    await fs.mkdir_p(pardir);
                } catch (e: any) {
                    void vscode.window.showErrorMessage(localize('failed.to.create.parent.directory.2',
                        'Tried to copy compilation database to {0}, but failed to create the parent directory {1}: {2}',
                        `"${expandedDest}"`, `"${pardir}"`, e.toString()));
                    return;
                }
                if (await fs.exists(expandedDest) && (await fs.stat(expandedDest)).isDirectory()) {
                    // Emulate the behavior of copyFile() with writeFile() so that
                    // mergedCompileCommands works like copyCompileCommands for
                    // target paths which lead to existing directories.
                    expandedDest = path.join(expandedDest, "merged_compile_commands.json");
                }
                try {
                    await fs.writeFile(expandedDest, CompilationDatabase.toJson(newDB));
                } catch (e: any) {
                    // Just display the error. It's the best we can do.
                    void vscode.window.showErrorMessage(localize('failed.to.merge', 'Failed to write merged compilation database to {0}: {1}', `"${expandedDest}"`, e.toString()));
                    return;
                }
            } catch (e: any) {
                // Just display the error. It's the best we can do.
                void vscode.window.showErrorMessage(localize('load.compile.commands', 'Failed while trying to ingest the compile_commands.json: {0}', e.toString()));
                return;
            }
        }

    }

    /**
     * Execute the preConfigureTask if configured
     */
    private async executePreConfigureTask(configureType: ConfigureType): Promise<ConfigureResult> {
        const resultType = ConfigureResultType.NormalOperation;

        if (configureType === ConfigureType.ShowCommandOnly) {
            // only run for real configures
            return { exitCode: 0, stdout: '', stderr: '', resultType: resultType };
        }
        const preConfigureTask = this.workspaceContext.config.preConfigureTask;

        if (!preConfigureTask) {
            // no pre-configure task is configured
            return { exitCode: 0, stdout: '', stderr: '', resultType: resultType };
        }

        try {
            // Fetch all available tasks
            const tasks = await vscode.tasks.fetchTasks();

            // Find the task by label
            const task = tasks.find(t => t.name === preConfigureTask);

            if (!task) {
                const errorMsg = localize('task.not.found', 'Task "{0}" not found. Available tasks: {1}', preConfigureTask, tasks.map(t => t.name).join(', '));
                void vscode.window.showErrorMessage(errorMsg);
                log.error(errorMsg);
                return { exitCode: -1, stdout: '', stderr: errorMsg, resultType: resultType };
            }

            log.info(localize('executing.pre.configure.task', 'Executing pre-configure task: {0}', preConfigureTask));

            const taskExecution = await vscode.tasks.executeTask(task);

            const start = new Date();

            const endEvent = await new Promise<vscode.TaskProcessEndEvent>(resolve => {
                const disposable = vscode.tasks.onDidEndTaskProcess(e => {
                    if (e.execution === taskExecution) {
                        disposable.dispose();
                        resolve(e);
                    }
                });
            });

            const exitCode = endEvent.exitCode ?? -1;
            const elapsed = (new Date().getTime() - start.getTime()) / 1000;
            if (exitCode === 0) {
                log.info(localize('executed.pre.configure.task', 'Executed pre-configure task: {0} ({1}s)', preConfigureTask, elapsed));
                return { exitCode: exitCode, stdout: '', stderr: '', resultType: resultType };
            } else {
                const errorMsg = localize('pre.configure.task.failed', 'Pre-configure task: {0} failed: {1} ({2}s)', preConfigureTask, exitCode, elapsed);
                void vscode.window.showErrorMessage(errorMsg);
                log.error(errorMsg);
                return { exitCode: exitCode, stdout: '', stderr: errorMsg, resultType: resultType };
            }
        } catch (error: any) {
            const errorMsg = localize('failed.to.execute.pre.configure.task', 'Failed to execute pre-configure task: {0}', error.toString());
            void vscode.window.showErrorMessage(errorMsg);
            log.error(localize('pre.configure.task.error', 'Error executing pre configure task'), error);
            return { exitCode: -1, stdout: '', stderr: errorMsg, resultType: resultType };
        }
    }

    /**
     * Execute the postConfigureTask if configured
     */
    private async executePostConfigureTask(): Promise<void> {
        const postConfigureTask = this.workspaceContext.config.postConfigureTask;
        if (postConfigureTask) {
            try {
                log.debug(localize('executing.post.configure.task', 'Executing post configure task: {0}', postConfigureTask));

                // Fetch all available tasks
                const tasks = await vscode.tasks.fetchTasks();

                // Find the task by label
                const task = tasks.find(t => t.name === postConfigureTask);

                if (task) {
                    await vscode.tasks.executeTask(task);
                } else {
                    const errorMsg = localize('task.not.found', 'Task "{0}" not found. Available tasks: {1}', postConfigureTask, tasks.map(t => t.name).join(', '));
                    void vscode.window.showErrorMessage(errorMsg);
                    log.error(errorMsg);
                }
            } catch (error: any) {
                void vscode.window.showErrorMessage(localize('failed.to.execute.post.configure.task', 'Failed to execute post configure task: {0}', error.toString()));
                log.error(localize('post.configure.task.error', 'Error executing post configure task'), error);
            }
        }
    }

    /**
     * Implementation of `cmake.configure`
     * trigger: describes the circumstance that caused this configure to be run.
     *          In order to avoid a breaking change in the CMake Tools API,
     *          this parameter can default to that scenario.
     *          All other configure calls in this extension are able to provide
     *          proper trigger information.
     */
    configure(extraArgs: string[] = [], cancellationToken?: vscode.CancellationToken): Thenable<ConfigureResult> {
        return this.configureInternal(ConfigureTrigger.api, extraArgs, ConfigureType.Normal, undefined, cancellationToken);
    }

    async configureInternal(trigger: ConfigureTrigger = ConfigureTrigger.api, extraArgs: string[] = [], type: ConfigureType = ConfigureType.Normal, debuggerInformation?: DebuggerInformation, cancellationToken?: vscode.CancellationToken): Promise<ConfigureResult> {
        const drv: CMakeDriver | null = await this.getCMakeDriverInstance();

        // Don't show a progress bar when the extension is using Cache for configuration.
        // Using cache for configuration happens only one time.
        if (drv && drv.shouldUseCachedConfiguration(trigger)) {
            const preConfigureResult  = await this.executePreConfigureTask(type);
            if (preConfigureResult.exitCode !== 0) {
                return preConfigureResult;
            }

            const driverOperation = this.startDriverOperation(drv, debuggerInformation);
            if (!driverOperation) {
                const refused: ConfigureResult = { exitCode: -1, resultType: ConfigureResultType.Other };
                this._onConfigureResultEmitter.fire(refused);
                return refused;
            }
            const result: ConfigureResult = await drv.configure(trigger, []).finally(() => driverOperation.dispose());
            if (result.exitCode === 0) {
                await this.refreshCompileDatabase(drv.expansionOptions);
                await this.executePostConfigureTask();
            } else {
                log.showChannel(true);
            }
            await this.refreshTestsAfterConfigure(drv);
            this.onReconfiguredEmitter.fire();
            this._onConfigureResultEmitter.fire(result);
            debuggerInformation?.debuggerStoppedDueToPreconditions(localize('no.debug.configured.with.cache', "Configured CMake with cache. CMake debugger is not supported with cache."));
            return result;
        }

        if (trigger === ConfigureTrigger.configureWithCache) {
            const message = localize('no.cache.available', 'Unable to configure with existing cache');
            log.debug(message);
            debuggerInformation?.debuggerStoppedDueToPreconditions(message);
            const result: ConfigureResult = { exitCode: -1, resultType: ConfigureResultType.NoCache };
            this._onConfigureResultEmitter.fire(result);
            return result;
        }

        // A real configure is now committed (we're past the cache-only early returns), so any pending
        // save-triggered automatic reconfigure is redundant — this configure picks up the latest
        // CMakeLists.txt. Cancelling it here makes "the command takes ownership" deterministic rather
        // than a debounce-timing bet: e.g. the Test Explorer, where VS Code's testing.saveBeforeStart
        // schedules the reconfigure just before the test's own configure runs (#4794).
        this.cancelAutomaticReconfigure();
        const res = await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Window,
                title: localize('configuring.project', 'Configuring project'),
                cancellable: true
            },
            async (progress, cancel) => {
                progress.report({ message: localize('preparing.to.configure', 'Preparing to configure') });
                const cancelInformation: ConfigureCancelInformation = {
                    canceled: false
                };
                const combinedCancelToken = util.createCombinedCancellationToken(cancel, cancellationToken);
                combinedCancelToken.onCancellationRequested(() => {
                    // We need to update the canceled information by reference before starting the cancel to ensure it's updated before the process is cancelled.
                    cancelInformation.canceled = true;
                    rollbar.invokeAsync(localize('stop.on.cancellation', 'Stop on cancellation'), () => this.cancelConfiguration());
                });

                let forciblyCanceled: boolean = false;
                let trackerFactoryDisposable: vscode.Disposable | undefined;

                // if there is a debugger information, we are debugging. Set up a listener for stopping a cmake debug session.
                if (debuggerInformation) {
                    trackerFactoryDisposable = vscode.debug.registerDebugAdapterTrackerFactory("cmake", new DebugTrackerFactory(async () => {
                        // We need to update the canceled information by reference before starting the cancel to ensure it's updated before the process is cancelled.
                        cancelInformation.canceled = true;
                        forciblyCanceled = true;
                        await this.cancelConfiguration();
                        trackerFactoryDisposable?.dispose();
                    }));
                }

                if (type !== ConfigureType.ShowCommandOnly) {
                    log.showChannel(undefined, isAutomaticConfigureTrigger(trigger));
                    log.info(localize('run.configure', 'Configuring project: {0}', this.folderName), extraArgs);
                }

                try {
                    return this.doConfigure(type, progress, async consumer => {
                        const isConfiguringKey = 'cmake:isConfiguring';
                        if (drv) {
                            let oldProgress = 0;
                            const progressSub = drv.onProgress(pr => {
                                const newProgress = 100 * (pr.progressCurrent - pr.progressMinimum) / (pr.progressMaximum - pr.progressMinimum);
                                const increment = newProgress - oldProgress;
                                if (increment >= 1) {
                                    oldProgress += increment;
                                    progress.report({ increment });
                                }
                            });
                            progress.report({message: localize('checking.preconfigure', 'Checking pre-configure task')});
                            const preConfigureResult  = await this.executePreConfigureTask(type);
                            if (preConfigureResult.exitCode !== 0) {
                                return preConfigureResult;
                            }
                            const driverOperation = this.startDriverOperation(drv, debuggerInformation);
                            if (!driverOperation) {
                                progressSub.dispose();
                                return { exitCode: -1, resultType: ConfigureResultType.Other };
                            }
                            try {
                                progress.report({ message: this.folderName });

                                let result: ConfigureResult;
                                await setContextAndStore(isConfiguringKey, true);
                                if (type === ConfigureType.Cache) {
                                    result = await drv.configure(trigger, [], consumer, cancelInformation, debuggerInformation);
                                } else {
                                    switch (type) {
                                        case ConfigureType.Normal:
                                            result = await drv.configure(trigger, extraArgs, consumer, cancelInformation);
                                            break;
                                        case ConfigureType.NormalWithDebugger:
                                            result = await drv.configure(trigger, extraArgs, consumer, cancelInformation, debuggerInformation);
                                            break;
                                        case ConfigureType.Clean:
                                            result = await drv.cleanConfigure(trigger, extraArgs, consumer, cancelInformation);
                                            break;
                                        case ConfigureType.CleanWithDebugger:
                                            result = await drv.cleanConfigure(trigger, extraArgs, consumer, cancelInformation, debuggerInformation);
                                            break;
                                        case ConfigureType.ShowCommandOnly:
                                            result = await drv.configure(trigger, extraArgs, consumer, cancelInformation, undefined, false, true);
                                            break;
                                        case ConfigureType.FullClean:
                                            result = await drv.fullCleanConfigure(trigger, extraArgs, consumer, cancelInformation);
                                            break;
                                        default:
                                            rollbar.error(localize('unexpected.configure.type', 'Unexpected configure type'), { type });
                                            result = await this.configureInternal(trigger, extraArgs, ConfigureType.Normal);
                                            break;
                                    }
                                    await setContextAndStore(isConfiguringKey, false);
                                }

                                const cmakeConfiguration = vscode.workspace.getConfiguration('cmake');
                                const showDebuggerConfigurationString = "showConfigureWithDebuggerNotification";

                                if (result.exitCode === 0) {
                                    await enableFullFeatureSet(true);
                                    await this.refreshCompileDatabase(drv.expansionOptions);
                                    driverOperation.dispose();
                                    await this.executePostConfigureTask();
                                } else if (result.exitCode !== 0 && (await this.getCMakeExecutable()).isDebuggerSupported && cmakeConfiguration.get(showDebuggerConfigurationString) && !forciblyCanceled && !cancelInformation.canceled && result.resultType === ConfigureResultType.NormalOperation) {
                                    log.showChannel(true);
                                    const yesButtonTitle: string = localize(
                                        "yes.configureWithDebugger.button",
                                        "Debug"
                                    );
                                    const doNotShowAgainTitle = localize('options.configureWithDebuggerOnFail.do.not.show', "Don't Show Again");
                                    void vscode.window.showErrorMessage<MessageItem>(
                                        localize('configure.failed.tryWithDebugger', 'Configure failed. Would you like to attempt to configure with the CMake Debugger?'),
                                        { title: yesButtonTitle },
                                        { title: localize('no.configureWithDebugger.button', 'Cancel') },
                                        { title: doNotShowAgainTitle })
                                        .then(async chosen => {
                                            if (chosen) {
                                                if (chosen.title === yesButtonTitle) {
                                                    await vscode.debug.startDebugging(undefined, {
                                                        name: localize("cmake.debug.name", "CMake Debugger"),
                                                        request: "launch",
                                                        type: "cmake",
                                                        cmakeDebugType: "configure",
                                                        pipeName: getDebuggerPipeName(),
                                                        trigger: ConfigureTrigger.configureFailedConfigureWithDebuggerButton,
                                                        fromCommand: true
                                                    });
                                                } else if (chosen.title === doNotShowAgainTitle) {
                                                    await cmakeConfiguration.update(showDebuggerConfigurationString, false, vscode.ConfigurationTarget.Global);
                                                }
                                            }
                                        });
                                } else if (result.exitCode !== 0) {
                                    debuggerInformation?.debuggerStoppedDueToPreconditions(localize("no.configure.with.debug.due.to.preconditions", "Cannot configure with CMake debugger due to: \"{0}\"", ConfigureResultType[result.resultType]));
                                }

                                await this.refreshTestsAfterConfigure(drv);
                                this.onReconfiguredEmitter.fire();
                                return result;
                            } finally {
                                driverOperation.dispose();
                                await setContextAndStore(isConfiguringKey, false);
                                progress.report({ message: localize('finishing.configure', 'Finishing configure') });
                                progressSub.dispose();
                            }
                        } else {
                            progress.report({ message: localize('configure.failed', 'Failed to configure project') });
                            debuggerInformation?.debuggerStoppedDueToPreconditions(localize('no.driver.available.no.debug', 'Cannot configure with CMake debugger due to no CMake driver being available.'));
                            return { exitCode: -1, resultType: ConfigureResultType.NormalOperation };
                        }
                    }).finally(() => trackerFactoryDisposable?.dispose()); // If no debug session started, the next one must not cancel this project.
                } catch (e: any) {
                    const error = e as Error;
                    progress.report({ message: error.message });
                    debuggerInformation?.debuggerStoppedDueToPreconditions(localize('no.debug.configured.due.to.error', 'Cannot configure with CMake debugger due to error: {0}', error.message));
                    return { exitCode: -1, resultType: ConfigureResultType.NormalOperation };
                }
            }
        );
        // check if the an error occured during the configuration
        if (res.exitCode !== 0) {
            log.showChannel(true);
        }
        this._onConfigureResultEmitter.fire(res);
        return res;
    }

    /**
     * Implementation of `cmake.cleanConfigure()`
     * trigger: describes the circumstance that caused this configure to be run.
     *          In order to avoid a breaking change in the CMake Tools API,
     *          this parameter can default to that scenario.
     *          All other configure calls in this extension are able to provide
     *          proper trigger information.
     */
    cleanConfigure(trigger: ConfigureTrigger = ConfigureTrigger.api, cancellationToken?: vscode.CancellationToken) {
        return this.configureInternal(trigger, [], ConfigureType.Clean, undefined, cancellationToken);
    }

    /**
     * Implementation of `cmake.cleanConfigureWithDebugger()`
     * trigger: describes the circumstance that caused this configure to be run.
     *          In order to avoid a breaking change in the CMake Tools API,
     *          this parameter can default to that scenario.
     *          All other configure calls in this extension are able to provide
     *          proper trigger information.
     */
    cleanConfigureWithDebugger(trigger: ConfigureTrigger = ConfigureTrigger.api, debuggerInformation?: DebuggerInformation) {
        return this.configureInternal(trigger, [], ConfigureType.CleanWithDebugger, debuggerInformation);
    }

    /**
     * Implementation of `cmake.fullCleanConfigure()`
     * Removes the entire build directory contents before reconfiguring.
     */
    fullCleanConfigure(trigger: ConfigureTrigger = ConfigureTrigger.api, cancellationToken?: vscode.CancellationToken) {
        return this.configureInternal(trigger, [], ConfigureType.FullClean, undefined, cancellationToken);
    }

    /**
     * Save all open files. "maybe" because the user may have disabled auto-saving
     * with `config.saveBeforeBuild`.
     */
    /**
     * Save all open files. "maybe" because the user may have disabled auto-saving
     * with `config.saveBeforeBuild`.
     *
     * When preset files have unsaved changes, this method also:
     * 1. Suppresses the file-watcher to avoid redundant reapplyPresets() calls
     * 2. Saves all open editors
     * 3. Conditionally reapplies presets from disk so the caller sees fresh state
     * 4. Resumes the file-watcher
     *
     * @param showCommandOnly When true, skip the "saving files" log message
     * @param requireConfigureOnEdit When true (default), dirty presets are only
     *   reapplied if cmake.configureOnEdit is also enabled.  Pass false for
     *   explicit-configure paths where the user expects presets to be refreshed
     *   regardless of that setting (see #4792).
     * @returns Whether to continue, or the cleanup refusal if reapplying the preset was blocked.
     */
    async maybeAutoSaveAll(showCommandOnly?: boolean, requireConfigureOnEdit: boolean = true): Promise<boolean | ConfigureResult> {
        // Snapshot dirty preset state *before* saving so we can report it back.
        // After saveAll() the dirty flags will be cleared.
        const hadDirtyPresets = this.useCMakePresets && this.haveUnsavedPresetFileChanges();

        // Suppress watcher-triggered reapply during save — we will explicitly
        // await reapplyPresets() below when needed, so the file-watcher's
        // fire-and-forget call would be redundant (see #4792).
        if (hadDirtyPresets) {
            this.presetsController.suppressWatcherReapply = true;
        }

        // Suppress the watcher-triggered reconfigure for the CMake files this command is about
        // to save.  The calling command (build, test, launch, etc.) performs its own configure
        // when needed, so the save-watcher's fire-and-forget reconfigure would be redundant and
        // would race the command's configure ("Configuration is already in progress" — see #4794).
        // Kept set for the lifetime of this method and always cleared in the finally so a throw
        // from saveAll()/the prompt/reapplyPresets() can never permanently disable configure-on-edit.
        this._suppressCMakeFileReconfigure = true;
        try {
            // Save open files before we configure/build
            if (this.workspaceContext.config.saveBeforeBuild) {
                if (!showCommandOnly) {
                    log.debug(localize('saving.open.files.before', 'Saving open files before configure/build'));
                }

                const cmakeConfiguration = vscode.workspace.getConfiguration('cmake');
                const showSaveFailedNotificationString = "showNotAllDocumentsSavedQuestion";

                const saveGood = await vscode.workspace.saveAll();
                if (!saveGood && cmakeConfiguration.get(showSaveFailedNotificationString)) {
                    log.debug(localize('saving.open.files.failed', 'Saving open files failed'));
                    const yesButtonTitle: string = localize('yes.button', 'Yes');
                    const yesAndDoNotShowAgain: string = localize('do.not.show.not.saved.again', "Yes (don't show again)");
                    const chosen =
                        await vscode.window.showErrorMessage<vscode.MessageItem>(
                            localize(
                                "not.saved.continue.anyway",
                                "Not all open documents were saved. Would you like to continue anyway?"
                            ),
                            {
                                title: yesButtonTitle,
                                isCloseAffordance: false
                            },
                            {
                                title: yesAndDoNotShowAgain,
                                isCloseAffordance: false
                            },
                            {
                                title: localize("no.button", "No"),
                                isCloseAffordance: true
                            }
                        );

                    if (chosen?.title === yesAndDoNotShowAgain) {
                        await cmakeConfiguration.update(showSaveFailedNotificationString, false, vscode.ConfigurationTarget.Global);
                    }
                    const saved = chosen !== undefined && (chosen.title === yesButtonTitle || chosen.title === yesAndDoNotShowAgain);
                    if (!saved) {
                        this.presetsController.suppressWatcherReapply = false;
                        return false;
                    }
                }
            }

            // After saving, explicitly refresh presets from disk so that any
            // just-saved changes are picked up before configure/build runs.
            // Without this, the async file-watcher may not have completed yet
            // (see #4502).  The configureOnEdit gate is skipped for explicit-
            // configure paths (requireConfigureOnEdit=false) — see #4792.
            const refusal = hadDirtyPresets && (!requireConfigureOnEdit || this.workspaceContext.config.configureOnEdit)
                ? await this.presetsController.reapplyPresets()
                : undefined;
            // Resume normal file-watcher behavior now that the explicit reapply
            // (if any) has completed.  This is a no-op when hadDirtyPresets was false.
            this.presetsController.suppressWatcherReapply = false;

            return refusal ?? true;
        } finally {
            this._suppressCMakeFileReconfigure = false;
        }
    }

    /**
     * Returns true when at least one of the preset files tracked by the
     * presets controller (including files pulled in via "include") is currently
     * dirty (has unsaved changes) in VS Code.
     */
    private haveUnsavedPresetFileChanges(): boolean {
        const dirtyPaths = new Set(
            vscode.workspace.textDocuments
                .filter(doc => doc.isDirty)
                .map(doc => util.platformNormalizePath(doc.uri.fsPath))
        );
        return this.presetsController.referencedFiles
            .some(f => dirtyPaths.has(util.platformNormalizePath(f)));
    }

    /**
     * Wraps pre/post configure logic around an actual configure function
     * @param cb The actual configure callback. Called to do the configure
     */
    private async doConfigure(type: ConfigureType, progress: ProgressHandle, cb: (consumer: CMakeOutputConsumer) => Promise<ConfigureResult>): Promise<ConfigureResult> {
        progress.report({ message: localize('saving.open.files', 'Saving open files') });
        // configureOnEdit is intentionally NOT required here. doConfigure()
        // is the explicit configure path — when the user manually triggers
        // configure, we should always pick up just-saved preset changes
        // regardless of configureOnEdit (which only controls *automatic*
        // reconfigure on edit). See #4792.
        const saveResult = await this.maybeAutoSaveAll(type === ConfigureType.ShowCommandOnly, false);
        if (saveResult !== true) {
            return saveResult || { exitCode: -1, resultType: ConfigureResultType.Other };
        }
        if (!this.useCMakePresets) {
            if (!this.activeKit) {
                await vscode.window.showErrorMessage(localize('cannot.configure.no.kit', 'Cannot configure: No kit is active for this CMake project'));
                log.debug(localize('no.kit.abort', 'No kit selected. Abort configure'));
                return { exitCode: -1, resultType: ConfigureResultType.Other };
            }
            // Make sure variant manager has initialized before checking for variant
            if (!this.variantManager.hasInitialized()) {
                await this.variantManager.initialize(this.folderName);
            }
            if (!this.variantManager.haveVariant) {
                progress.report({ message: localize('waiting.on.variant', 'Waiting on variant selection') });
                await this.variantManager.selectVariant();
                if (!this.variantManager.haveVariant) {
                    log.debug(localize('no.variant.abort', 'No variant selected. Abort configure'));
                    return { exitCode: -1, resultType: ConfigureResultType.Other };
                }
            }
        } else if (!this.configurePreset) {
            void vscode.window.showErrorMessage(localize('cannot.configure.no.config.preset', 'Cannot configure: No configure preset is active for this CMake project'));
            log.debug(localize('no.preset.abort', 'No preset selected. Abort configure'));
            return { exitCode: -1, resultType: ConfigureResultType.Other, stderr: 'Cannot configure: No configure preset is active for this CMake project' };
        }
        const consumer = new CMakeOutputConsumer(this.sourceDir, cmakeLogger);
        const result = await cb(consumer);
        result.stdout = consumer.stdout;
        result.stderr = consumer.stderr || result.stderr || '';
        populateCollection(collections.cmake, consumer.diagnostics);
        return result;
    }

    /**
     * Get the name of the "all" target; that is, the target name for which CMake
     * will build all default targets.
     *
     * This is required because simply using `all` as the target name is incorrect
     * for some generators, such as Visual Studio and Xcode.
     *
     * This is async because it depends on checking the active generator name
     */
    get allTargetName() {
        return this.allTargetNameAsync();
    }
    private async allTargetNameAsync(): Promise<string> {
        const drv = await this.getCMakeDriverInstance();
        if (drv) {
            return drv.allTargetName;
        } else {
            if (!this.useCMakePresets && !this.activeKit) {
                return localize('targets.status', '[N/A - Select Kit]');
            }
            return '';
        }
    }

    /**
     * Check if the current project needs to be (re)configured
     */
    private async needsReconfigure(): Promise<boolean> {
        const drv = await this.getCMakeDriverInstance();
        if (!drv) {
            return true;
        }

        let needsReconfigure: boolean = await drv.checkNeedsReconfigure();
        if (!needsReconfigure && !await fs.exists(drv.binaryDir)) {
            needsReconfigure = true;
            log.info(localize('cmake.cache.dir.missing', 'The folder containing the CMake cache is missing. The cache will be regenerated.'));
        }

        const skipConfigureIfCachePresent = this.workspaceContext.config.skipConfigureIfCachePresent;
        if (skipConfigureIfCachePresent && needsReconfigure && await fs.exists(drv.cachePath)) {
            log.info(localize(
                'warn.skip.configure.if.cache.present',
                'The extension determined that a configuration is needed at this moment but we are skipping because the setting cmake.skipConfigureIfCachePresent is ON. Make sure the CMake cache is in sync with the latest configuration changes.'));
            return false;
        }

        return needsReconfigure;
    }

    async ensureConfigured(cancellationToken?: vscode.CancellationToken): Promise<CommandResult | null> {
        const drv = await this.getCMakeDriverInstance();
        if (!drv) {
            return null;
        }
        // First, save open files and conditionally reapply dirty presets
        const saveResult = await this.maybeAutoSaveAll();
        if (saveResult !== true) {
            return saveResult || { exitCode: -1 };
        }
        if (await this.needsReconfigure()) {
            return this.configureInternal(ConfigureTrigger.compilation, [], ConfigureType.Normal, undefined, cancellationToken);
        } else {
            return { exitCode: 0 };
        }
    }

    // Reconfigure if the saved file is a cmake file.
    async doCMakeFileChangeReconfigure(uri: vscode.Uri) {
        if (this.workspaceContext.config.languageServerOnlyMode) {
            return;
        }
        const filePath = util.platformNormalizePath(uri.fsPath);
        const driver: CMakeDriver | null = await this.getCMakeDriverInstance();

        // If we detect a change in the CMake cache file, refresh the webview
        if (this.cacheEditorWebview && driver && filePath === util.platformNormalizePath(driver.cachePath)) {
            await this.cacheEditorWebview.refreshPanel();
        }

        const sourceDirectory = util.platformNormalizePath(this.sourceDir);

        let isCmakeFile: boolean;
        if (driver && driver.cmakeFiles.length > 0) {
            // If CMake file information is available from the driver, use it
            isCmakeFile = driver.cmakeFiles.some(f => filePath === util.platformNormalizePath(path.resolve(this.sourceDir, f)));
        } else {
            // Otherwise, fallback to a simple check (does not cover CMake include files)
            isCmakeFile = false;
            if (filePath.endsWith("cmakelists.txt")) {
                const allcmakelists: string[] | undefined = await util.getAllCMakeListsPaths(this.folderPath);
                // Look for the CMakeLists.txt files that are in the sourceDirectory root.
                isCmakeFile = (filePath === path.join(sourceDirectory, "cmakelists.txt")) ||
                    (allcmakelists?.find(file => filePath === util.platformNormalizePath(file)) !== undefined);
            }
        }

        if (isCmakeFile) {
            // CMakeLists.txt change event: its creation or deletion are relevant,
            // so update full/partial feature set view for this folder.
            await updateFullFeatureSet();
            if (this._suppressCMakeFileReconfigure) {
                // A command (build, test, launch, etc.) initiated this save via maybeAutoSaveAll().
                // That command performs its own configure, so skip the watcher-triggered reconfigure
                // to avoid racing it and producing "Configuration is already in progress" (#4794).
                log.debug(localize('cmakefile.save.suppress.reconfigure',
                    'Detected saving of a CMake file during a command-initiated save; skipping the automatic reconfigure because the command will configure on its own.'));
            } else if (driver && driver.config.configureOnEdit) {
                // Debounce the automatic reconfigure so that a build/test/configure command started
                // by the same user action — including one that itself caused this save, e.g. the
                // Test Explorer where VS Code's testing.saveBeforeStart writes the file before our
                // test-run handler runs — can take ownership of the configure first. When the timer
                // fires we re-check and skip if a configure/build is already in progress (#4794).
                this.scheduleAutomaticReconfigure();
            }
        }
    }

    // Debounced entry point for the save-watcher's automatic reconfigure (see #4794).
    private scheduleAutomaticReconfigure(): void {
        this.cancelAutomaticReconfigure();
        this.automaticReconfigureTimer = setTimeout(() => {
            this.automaticReconfigureTimer = undefined;
            void this.runAutomaticReconfigure();
        }, CMakeProject.automaticReconfigureDebounceMs);
    }

    // Cancel a pending (not yet fired) save-triggered automatic reconfigure. Called both when
    // scheduling a new one and when a configure begins, so a command's configure deterministically
    // supersedes the redundant watcher reconfigure (#4794).
    private cancelAutomaticReconfigure(): void {
        if (this.automaticReconfigureTimer) {
            clearTimeout(this.automaticReconfigureTimer);
            this.automaticReconfigureTimer = undefined;
        }
    }

    private async runAutomaticReconfigure(): Promise<void> {
        const driver: CMakeDriver | null = await this.getCMakeDriverInstance();
        // If a command-initiated save is in progress, or a configure/build already started (for
        // example the build/test that prompted the save), that operation owns the configure — skip
        // this redundant automatic reconfigure so the two don't collide (#4794).
        if (this._suppressCMakeFileReconfigure || !driver || !driver.config.configureOnEdit || driver.configOrBuildInProgress()) {
            log.debug(localize('cmakelists.save.skip.reconfigure',
                'Skipping the automatic reconfigure after a CMake file change because a configure or build is already in progress.'));
            return;
        }
        log.debug(localize('cmakelists.save.trigger.reconfigure', "Detected saving of CMakeLists.txt, attempting automatic reconfigure..."));
        if (this.workspaceContext.config.clearOutputBeforeBuild) {
            log.clearOutputChannel();
        }
        await this.configureInternal(ConfigureTrigger.cmakeListsChange, [], ConfigureType.Normal);
    }

    async tasksBuildCommandDrv(drv: CMakeDriver): Promise<string | null> {
        const targets = await this.getDefaultBuildTargets();
        const buildargs = await drv.getCMakeBuildCommand(targets || undefined);
        return (buildargs) ? buildCmdStr(buildargs.command, buildargs.args) : null;
    }

    /**
     * Implementation of `cmake.tasksBuildCommand`
     */
    async tasksBuildCommand(): Promise<string | null> {
        const drv = await this.getCMakeDriverInstance();
        return drv ? this.tasksBuildCommandDrv(drv) : null;
    }

    private activeBuild: Promise<CommandResult> = Promise.resolve({exitCode: 0});

    /**
     * Implementation of `cmake.build`
     */
    async runBuild(targets?: string[], showCommandOnly?: boolean, taskConsumer?: proc.OutputConsumer, isBuildCommand?: boolean, cancellationToken?: vscode.CancellationToken, isAutomatic: boolean = false): Promise<CommandResult> {
        if (!showCommandOnly) {
            log.showChannel(undefined, isAutomatic);
            log.info(localize('run.build', 'Building folder: {0}', await this.binaryDir || this.folderName), (targets && targets.length > 0) ? targets.join(', ') : '');
        }
        let drv: CMakeDriver | null;
        if (showCommandOnly) {
            drv = await this.getCMakeDriverInstance();
            if (!drv) {
                throw new Error(localize('failed.to.get.cmake.driver', 'Failed to get CMake driver'));
            }
            const buildCmd = await drv.getCMakeBuildCommand(targets || await this.getDefaultBuildTargets());
            if (buildCmd) {
                log.showChannel();
                log.info(buildCmdStr(buildCmd.command, buildCmd.args));
            } else {
                throw new Error(localize('failed.to.get.build.command', 'Failed to get build command'));
            }
            return {
                exitCode: 0
            };
        }

        const usedCMakePresets = this.useCMakePresets;
        const configResult = await this.ensureConfigured(cancellationToken);
        if (configResult === null) {
            throw new Error(localize('unable.to.configure', 'Build failed: Unable to configure the project'));
        } else if (configResult.exitCode !== 0) {
            if (isBuildDirectoryDeletionRefusal(configResult)) {
                return configResult;
            }
            return {
                exitCode: configResult.exitCode,
                stdout: configResult.stdout,
                stderr: configResult.stderr
            };
        }
        drv = await this.getCMakeDriverInstance();
        if (this.useCMakePresets !== usedCMakePresets && await this.needsReconfigure()) {
            // A change that waited for the configure comes before the build. The new kit or preset isn't configured yet.
            this.reportPresetsChange();
            return { exitCode: -1 };
        }
        if (!drv) {
            throw new Error(localize('driver.died.after.successful.configure', 'CMake driver died immediately after successful configure'));
        }
        let newTargets = targets;
        let targetName: string;
        const defaultBuildTargets = await this.getDefaultBuildTargets();
        if (this.useCMakePresets) {
            newTargets = (newTargets && newTargets.length > 0) ? newTargets : defaultBuildTargets;
            targetName = `${this.buildPreset?.displayName || this.buildPreset?.name || ''}${newTargets ? (': ' + newTargets.join(', ')) : ''}`;
            targetName = targetName || this.buildPreset?.displayName || this.buildPreset?.name || '';
        } else {
            newTargets = (newTargets && newTargets.length > 0) ? newTargets : defaultBuildTargets!;
            targetName = newTargets.join(', ');
        }

        let consumer: CMakeBuildConsumer | undefined;
        const isBuildingKey = 'cmake:isBuilding';
        const logBuildResult = (rc: number | null) => {
            if (rc === null) {
                buildLogger.info(localize('build.was.terminated', 'Build was terminated'));
                return;
            }
            const message = localize('build.finished.with.code', 'Build finished with exit code {0}', rc);
            if (resolveBuildCompletionLogMethod(rc, drv!.config.logBuildOutputBySeverity) === 'error') {
                buildLogger.error(message);
            } else {
                buildLogger.info(message);
            }
        };
        const driverOperation = this.startDriverOperation(drv);
        if (!driverOperation) {
            return { exitCode: -1 };
        }
        try {
            this.statusMessage.set(localize('building.status', 'Building'));
            this.isBusy.set(true);
            if (drv.config.parseBuildDiagnostics) {
                collections.build.clear();
            }
            let rc: number | null;
            if (taskConsumer) {
                buildLogger.info(localize('starting.build', 'Starting build'));
                await setContextAndStore(isBuildingKey, true);
                rc = await drv!.build(newTargets, taskConsumer, isBuildCommand);
                if (rc !== 0) {
                    log.showChannel(true); // in case build has failed
                }
                await setContextAndStore(isBuildingKey, false);
                logBuildResult(rc);
                return {
                    exitCode: rc === null ? -1 : rc
                };
            } else {
                consumer = new CMakeBuildConsumer(buildLogger, drv.config);
                if (drv.config.parseBuildDiagnostics) {
                    consumer.onDiagnostic(({ source, diagnostic: rawDiag }) => {
                        if (!drv!.config.enableOutputParsers?.includes(source.toLowerCase())) {
                            return;
                        }
                        const severity = diagnosticSeverity(rawDiag.severity);
                        if (severity === undefined) {
                            return;
                        }
                        const filepath = util.resolvePath(rawDiag.file, drv!.binaryDir);
                        const diag = new vscode.Diagnostic(rawDiag.location, rawDiag.message, severity);
                        diag.source = source;
                        if (rawDiag.code) {
                            diag.code = rawDiag.code;
                        }
                        addDiagnosticToCollection(collections.build, { filepath, diag });
                    });
                }
                return await vscode.window.withProgress(
                    {
                        location: vscode.ProgressLocation.Window,
                        title: localize('building.target', 'Building: {0}', targetName),
                        cancellable: true
                    },
                    async (progress, cancel) => {
                        let oldProgress = 0;
                        consumer!.onProgress(pr => {
                            const increment = pr.value - oldProgress;
                            if (increment >= 1) {
                                progress.report({ increment, message: `${pr.value}%` });
                                oldProgress += increment;
                            }
                        });
                        const combinedToken = util.createCombinedCancellationToken(cancel, cancellationToken);
                        combinedToken.onCancellationRequested(() => rollbar.invokeAsync(localize('stop.on.cancellation', 'Stop on cancellation'), () => this.stop()));
                        buildLogger.info(localize('starting.build', 'Starting build'));
                        await setContextAndStore(isBuildingKey, true);
                        const rc = await drv!.build(newTargets, consumer, isBuildCommand);
                        await setContextAndStore(isBuildingKey, false);
                        if (rc !== 0) {
                            log.showChannel(true); // in case build has failed
                        }
                        logBuildResult(rc);
                        if (drv!.config.parseBuildDiagnostics) {
                            const fileDiags = await consumer!.compileConsumer.resolveDiagnostics(drv!.binaryDir, drv!.sourceDir);
                            if (fileDiags.length > 0) {
                                // Re-populate with fully resolved diagnostics (proper
                                // path resolution and related information). This replaces
                                // the incremental diagnostics added during the build.
                                populateCollection(collections.build, fileDiags);
                            }
                            // When empty: either the build succeeded (collection was
                            // already cleared at build start), or the build ran through
                            // the task path and diagnostics were populated by
                            // CustomBuildTaskTerminal. In both cases leave the
                            // collection as-is.
                        } else {
                            // Parsing disabled — clear any stale diagnostics that may
                            // remain from a previous build that had parsing enabled.
                            collections.build.clear();
                        }
                        if (drv!.config.testExplorerIntegrationEnabled) {
                            await this.cTestController.refreshTests(drv!);
                        }
                        await this.refreshCompileDatabase(drv!.expansionOptions);
                        return {
                            exitCode: rc === null ? -1 : rc,
                            stdout: consumer!.stdout,
                            stderr: consumer!.stderr
                        };
                    }
                );
            }
        } finally {
            driverOperation.dispose();
            await setContextAndStore(isBuildingKey, false);
            this.statusMessage.set(localize('ready.status', 'Ready'));
            this.isBusy.set(false);
            if (consumer) {
                consumer.dispose();
            }
        }
    }
    /**
     * Implementation of `cmake.build`
     */
    async build(targets?: string[], showCommandOnly?: boolean, isBuildCommand: boolean = true, cancellationToken?: vscode.CancellationToken, isAutomatic: boolean = false): Promise<CommandResult> {
        this.activeBuild = this.runBuild(targets, showCommandOnly, undefined, isBuildCommand, cancellationToken, isAutomatic);
        return this.activeBuild;
    }

    /**
     * Attempt to execute the compile command associated with the file. If it
     * fails for _any reason_, returns `null`. Otherwise returns the terminal in
     * which the compilation is running
     * @param filePath The path to a file to try and compile
     */
    async tryCompileFile(filePath: string): Promise<vscode.Terminal | null> {
        const configResult = await this.ensureConfigured();
        if (configResult === null || configResult.exitCode !== 0) {
            // Config failed?
            return null;
        }
        if (!this.compilationDatabase) {
            return null;
        }
        const cmd = this.compilationDatabase.get(filePath);
        if (!cmd) {
            return null;
        }
        const drv = await this.getCMakeDriverInstance();
        if (!drv) {
            return null;
        }
        return drv.runCompileCommand(cmd);
    }

    async editCache(): Promise<void> {
        const drv = await this.getCMakeDriverInstance();
        if (!drv) {
            void vscode.window.showErrorMessage(localize('set.up.before.edit.cache', 'Set up your CMake project before trying to edit the cache.'));
            return;
        }

        if (!await fs.exists(drv.cachePath)) {
            const doConfigure = !!(await vscode.window.showErrorMessage(
                localize('project.not.yet.configured', 'This project has not yet been configured'),
                localize('configure.now.button', 'Configure Now')));
            if (doConfigure) {
                if ((await this.configureInternal()).exitCode !== 0) {
                    return;
                }
            } else {
                return;
            }
        }

        void vscode.workspace.openTextDocument(vscode.Uri.file(drv.cachePath))
            .then(doc => void vscode.window.showTextDocument(doc));
    }

    private getPresetCacheVariableType(option: IOption, presetCacheVariable: preset.CacheVarType | undefined): string {
        if (option.type === 'Bool') {
            return 'BOOL';
        }

        if (presetCacheVariable && typeof presetCacheVariable === 'object' && 'type' in presetCacheVariable && util.isString((presetCacheVariable as any).type) && (presetCacheVariable as any).type.toUpperCase() !== 'BOOL') {
            return (presetCacheVariable as any).type;
        }

        return 'STRING';
    }

    private getPresetCacheVariableValue(option: IOption): string {
        return util.isBoolean(option.value) ? (option.value ? 'TRUE' : 'FALSE') : String(option.value);
    }

    private getPresetCacheVariableRawValue(cacheVariable: preset.CacheVarType | undefined): string | undefined {
        if (util.isString(cacheVariable)) {
            return cacheVariable;
        }

        if (cacheVariable === true) {
            return 'TRUE';
        }

        if (cacheVariable && typeof cacheVariable === 'object' && 'value' in cacheVariable) {
            const value = cacheVariable.value;
            if (util.isBoolean(value)) {
                return value ? 'TRUE' : 'FALSE';
            }
            if (util.isString(value)) {
                return value;
            }
        }

        return undefined;
    }

    private findPresetDefinitionByName(name: string): preset.ConfigurePreset | undefined {
        const userPreset = preset.userConfigurePresets(this.folderPath, true).find(configurePreset => configurePreset.name === name);
        if (userPreset) {
            return userPreset;
        }
        return preset.configurePresets(this.folderPath, true).find(configurePreset => configurePreset.name === name);
    }

    private resolvePresetVariableOrigin(
        presetName: string,
        variableName: string,
        visited: Set<string> = new Set()
    ): { presetName: string; isUserPreset: boolean; presetValue?: string } | undefined {
        if (visited.has(presetName)) {
            return undefined;
        }
        visited.add(presetName);

        const configurePreset = this.findPresetDefinitionByName(presetName);
        if (!configurePreset) {
            return undefined;
        }

        const cacheVariable = configurePreset.cacheVariables?.[variableName];
        if (cacheVariable !== undefined) {
            const isUserPreset = configurePreset.isUserPreset ?? configurePreset.__file?.__path?.endsWith('CMakeUserPresets.json') ?? false;
            return {
                presetName: configurePreset.name,
                isUserPreset,
                presetValue: this.getPresetCacheVariableRawValue(cacheVariable)
            };
        }

        if (configurePreset.inherits) {
            const parents = util.isString(configurePreset.inherits) ? [configurePreset.inherits] : configurePreset.inherits;
            if (parents) {
                for (const parent of parents) {
                    const origin = this.resolvePresetVariableOrigin(parent, variableName, visited);
                    if (origin) {
                        return origin;
                    }
                }
            }
        }

        return undefined;
    }

    private async getCacheOptionPresetMetadata(options: IOption[]): Promise<Map<string, { presetSource: string; differsFromPresetValue?: boolean }>> {
        const metadata = new Map<string, { presetSource: string; differsFromPresetValue?: boolean }>();
        if (!this.useCMakePresets || !this.configurePreset) {
            return metadata;
        }

        const activePresetName = this.configurePreset.name;
        for (const option of options) {
            const origin = this.resolvePresetVariableOrigin(activePresetName, option.key);
            if (!origin) {
                continue;
            }

            const sourceKind = origin.isUserPreset
                ? localize('preset.source.user', 'User preset')
                : localize('preset.source.project', 'Project preset');

            let differsFromPresetValue: boolean | undefined;
            if (origin.presetValue !== undefined) {
                if (option.type === 'Bool') {
                    differsFromPresetValue = util.isTruthy(String(option.value)) !== util.isTruthy(origin.presetValue);
                } else {
                    differsFromPresetValue = String(option.value) !== origin.presetValue;
                }
            }

            metadata.set(option.key, {
                presetSource: `${sourceKind}: ${origin.presetName}`,
                differsFromPresetValue
            });
        }

        return metadata;
    }

    private async updatePresetBackedCacheVariableOverrides(dirtyOptions: IOption[]): Promise<void> {
        if (!this.useCMakePresets || !this.configurePreset || dirtyOptions.length === 0) {
            return;
        }

        const presetCacheVariables = this.configurePreset.cacheVariables;
        if (!presetCacheVariables) {
            return;
        }

        const presetBackedOptions = dirtyOptions.filter(option => Object.prototype.hasOwnProperty.call(presetCacheVariables, option.key));
        if (presetBackedOptions.length === 0) {
            return;
        }

        const userPresets = preset.getOriginalUserPresetsFile(this.folderPath)
            ?? { version: preset.getOriginalPresetsFile(this.folderPath)?.version ?? 8 };
        userPresets.configurePresets = userPresets.configurePresets ?? [];

        const currentPreset = this.configurePreset;
        let targetPreset = currentPreset.isUserPreset
            ? userPresets.configurePresets.find(configurePreset => configurePreset.name === currentPreset.name)
            : undefined;

        if (!targetPreset) {
            const defaultOverrideName = `${currentPreset.name}__cacheEditorOverride`;
            let overrideName = defaultOverrideName;
            let suffix = 1;
            const allPresetNames = new Set(preset.allConfigurePresets(this.folderPath, true).map(configurePreset => configurePreset.name));

            while (allPresetNames.has(overrideName) && !userPresets.configurePresets.find(configurePreset => configurePreset.name === overrideName)) {
                overrideName = `${defaultOverrideName}_${suffix++}`;
            }

            targetPreset = userPresets.configurePresets.find(configurePreset => configurePreset.name === overrideName);
            if (!targetPreset) {
                targetPreset = {
                    name: overrideName,
                    hidden: true,
                    inherits: currentPreset.name,
                    cacheVariables: {}
                };
                userPresets.configurePresets.push(targetPreset);
            }
        }

        targetPreset.cacheVariables = targetPreset.cacheVariables ?? {};

        for (const option of presetBackedOptions) {
            const presetCacheVariable = presetCacheVariables[option.key];
            targetPreset.cacheVariables[option.key] = {
                type: this.getPresetCacheVariableType(option, presetCacheVariable),
                value: this.getPresetCacheVariableValue(option)
            };
        }

        this.presetsController.suppressWatcherReapply = true;
        await this.presetsController.updatePresetsFile(userPresets, true, false);
        await this.presetsController.reapplyPresets();

        if (targetPreset.name !== currentPreset.name) {
            await this.presetsController.setConfigurePreset(targetPreset.name);
        }
    }

    /**
   * Implementation of `cmake.EditCacheUI`
   */
    async editCacheUI(): Promise<number> {
        if (!this.cacheEditorWebview) {
            const drv = await this.getCMakeDriverInstance();
            if (!drv) {
                void vscode.window.showErrorMessage(localize('cache.load.failed', 'No CMakeCache.txt file has been found. Please configure project first!'));
                return 1;
            }

            this.cacheEditorWebview = new ConfigurationWebview(drv.cachePath, async dirtyOptions => {
                await this.updatePresetBackedCacheVariableOverrides(dirtyOptions);
                await this.configureInternal(ConfigureTrigger.commandEditCacheUI, [], ConfigureType.Cache);
            }, async options => this.getCacheOptionPresetMetadata(options));
            await this.cacheEditorWebview.initPanel();

            const refreshCacheEditor = this.onReconfigured(() => rollbar.invokeAsync(
                localize('refresh.cache.editor.after.configure', 'Refresh the CMake Cache Editor after configure'),
                async () => this.cacheEditorWebview?.refreshPanel()
            ));
            this.cacheEditorWebview.panel.onDidDispose(() => {
                refreshCacheEditor.dispose();
                this.cacheEditorWebview = undefined;
            });
        } else {
            this.cacheEditorWebview.panel.reveal();
        }

        return 0;
    }

    async buildWithTarget(specified_target?: string): Promise<number> {
        const target_selector = async (spec_target: string | undefined) => {
            if (!spec_target) {
                return this.showTargetSelector();
            }
            return spec_target;
        };
        const target = await target_selector(specified_target);
        if (target === null) {
            return -1;
        }
        let targets: string | string[] | undefined = target;
        if (target === this.targetsInPresetName) {
            targets = this.buildPreset?.targets;
        }
        return (await this.build(util.isString(targets) ? [targets] : targets)).exitCode;
    }

    private readonly targetsInPresetName = localize('targests.in.preset', '[Targets In Preset]');

    async showTargetSelector(): Promise<string | null> {
        const drv = await this.getCMakeDriverInstance();
        if (!drv) {
            void vscode.window.showErrorMessage(localize('set.up.before.selecting.target', 'Set up your CMake project before selecting a target.'));
            return '';
        }

        if (!drv.targets.length) {
            return await vscode.window.showInputBox({ prompt: localize('enter.target.name', 'Enter a target name') }) || null;
        } else {
            const folders: string[] = [];
            const itemsGroup: (RichTarget | NamedTarget | FolderTarget)[] = [];

            // Add special "[Targets In Preset]" option when using presets with defined targets
            if (this.useCMakePresets && this.buildPreset?.targets) {
                itemsGroup.push({ type: 'named', name: this.targetsInPresetName });
            }

            // group the data
            drv.uniqueTargets.forEach((t) => {
                switch (t.type) {
                    case 'named': {
                        itemsGroup.push(t);
                        break;
                    }
                    case 'rich': {
                        // check if we need to group by folder
                        if (this.workspaceContext.config.useFolderPropertyInBuildTargetDropdown && t.folder) {
                            if (!folders.includes(t.folder.name)) {
                                folders.push(t.folder.name);
                                itemsGroup.push({ type: 'folder', name: t.folder.name });
                            }
                        } else {
                            itemsGroup.push(t);
                        }
                        break;
                    }
                }
            });

            const choicesGroup = itemsGroup.map((t): vscode.QuickPickItem => {
                switch (t.type) {
                    case 'named': {
                        return {
                            label: t.name,
                            description: localize('target.to.build.description', 'Target to build')
                        };
                    }
                    case 'rich': {
                        return { label: t.name, description: t.targetType, detail: t.filepath };
                    }
                    case 'folder': {
                        return { label: t.name, description: 'FOLDER' };
                    }
                }
            });

            const selGroup = await vscode.window.showQuickPick(choicesGroup, { placeHolder: localize('select.active.target.tooltip', 'Select the default build target') });

            // exit if we do not group the folders or if we got something other than a folder
            if (!selGroup || !this.workspaceContext.config.useFolderPropertyInBuildTargetDropdown || selGroup.description !== "FOLDER") {
                return selGroup ? selGroup.label : null;
            }

            const items: (RichTarget | NamedTarget)[] = [];

            // the user has selected a folder group
            drv.uniqueTargets.forEach((t) => {
                if (t.type === 'rich' && t.folder && t.folder.name === selGroup.label) {
                    items.push(t);
                }
            });

            const choices = items.map((t): vscode.QuickPickItem => {
                switch (t.type) {
                    case 'named': {
                        return {
                            label: t.name,
                            description: localize('target.to.build.description', 'Target to build')
                        };
                    }
                    case 'rich': {
                        return { label: t.name, description: t.targetType, detail: t.filepath };
                    }
                }
            });

            const sel = await vscode.window.showQuickPick(choices, { placeHolder: localize('select.active.target.tooltip', 'Select the default build target') });
            return sel ? sel.label : null;
        }
    }

    /**
     * Implementaiton of `cmake.clean`
     */
    clean(cancellationToken?: vscode.CancellationToken): Promise<CommandResult> {
        return this.build(['clean'], false, false, cancellationToken);
    }

    /**
     * Implementation of `cmake.cleanRebuild`
     */
    async cleanRebuild(): Promise<number> {
        const cleanResult = (await this.clean()).exitCode;
        if (cleanResult !== 0) {
            return cleanResult;
        }
        return (await this.build()).exitCode;
    }

    async cleanConfigureAndBuild(trigger: ConfigureTrigger = ConfigureTrigger.api): Promise<number> {
        const configureResult = (await this.cleanConfigure(trigger)).exitCode;
        if (configureResult !== 0) {
            return configureResult;
        }
        return (await this.build()).exitCode;
    }

    async fullCleanConfigureAndBuild(trigger: ConfigureTrigger = ConfigureTrigger.api): Promise<number> {
        const configureResult = (await this.fullCleanConfigure(trigger)).exitCode;
        if (configureResult !== 0) {
            return configureResult;
        }
        return (await this.build()).exitCode;
    }

    public async runCTestCustomized(driver: CMakeDriver, testPreset?: preset.TestPreset, consumer?: proc.CommandConsumer) {
        return this.cTestController.runCTest(driver, true, testPreset, consumer);
    }

    private async preTest(fromWorkflow: boolean = false, buildTargets?: string[], isAutomatic: boolean = false): Promise<CMakeDriver> {
        if (extensionManager !== undefined && extensionManager !== null && !fromWorkflow) {
            extensionManager.cleanOutputChannel();
        }
        // When buildTargets is undefined, build() resolves the default build target (existing behavior for
        // ctest/cpack/refresh/workflow callers). A single-test run passes the specific test's target instead.
        // isAutomatic is threaded so a programmatic test run (e.g. Copilot via the API) doesn't reveal the
        // output channel for its implicit pre-build; build failures still surface via showChannel(true).
        const buildResult = await this.build(buildTargets, false, false, undefined, isAutomatic);
        if (buildResult.exitCode !== 0) {
            const message = localize('build.failed', 'Build failed.');
            if (fromWorkflow && isBuildDirectoryDeletionRefusal(buildResult)) {
                throw new BuildDirectoryDeletionError(buildResult.stderr || message, buildResult.resultType);
            }
            throw new Error(message);
        }

        const drv = await this.getCMakeDriverInstance();
        if (!drv) {
            throw new Error(localize('driver.died.after.build.succeeded', 'CMake driver died immediately after build succeeded.'));
        }
        return drv;
    }

    async ctest(fromWorkflow: boolean = false, commandConsumer?: proc.CommandConsumer, testsToRun?: string[], cancellationToken?: vscode.CancellationToken, buildTargets?: string[], isAutomatic: boolean = false): Promise<CommandResult> {
        const drv = await this.preTest(fromWorkflow, buildTargets, isAutomatic);
        const retc = await this.cTestController.runCTest(drv, undefined, undefined, commandConsumer, testsToRun, cancellationToken, isAutomatic);
        return retc;
    }

    async cpack(fromWorkflow: boolean = false): Promise<number> {
        this.isBusy.set(true);
        try {
            const drv = await this.preTest(fromWorkflow);
            return await this.cPackageController.runCPack(drv);
        } finally {
            this.isBusy.set(false);
        }
    }

    async workflow(): Promise<number> {
        // Don't call this.preTest for workflow (as all other types of presets do above).
        // The workflow handles itself any configure or building needed. It can even hurt to run preTest here (which triggers a build),
        // before the workflow preset has a chance to setup the desired configure and other parameters.
        const drv = await this.getCMakeDriverInstance();
        if (!drv) {
            throw new Error(localize('driver.died.before.workflow', 'CMake driver died before starting workflow.'));
        }

        // We shouldn't set isBusy here, because the workflow is composed of phases that each set this flag.
        const result = await this.workflowController.runWorkflow(drv, this.workflowPreset, this.configurePreset, this.buildPreset, this.testPreset, this.packagePreset);
        if (result === WorkflowDriver.cleanupRefused) {
            return result;
        }
        return result ? 0 : -1;
    }

    async revealTestExplorer() {
        if (!await this.cTestController.revealTestExplorer()) {
            await this.refreshTests();
            return this.cTestController.revealTestExplorer();
        }
    }

    async refreshTests(): Promise<number> {
        const drv = await this.preTest();
        return this.cTestController.refreshTests(drv);
    }

    async runTest(testName: string): Promise<CommandResult> {
        // Build only the target that produces this test's executable (issue #4515 / PR #4881) instead of the
        // default/ALL target. getTestBuildTargets returns [] for non-CMake test commands or when the program
        // can't be mapped to a target; in that case we fall back to the default build (existing behavior).
        const buildTargets = this.cTestController.getTestBuildTargets([testName], await this.executableTargets);
        return this.ctest(false, undefined, [testName], undefined, buildTargets.length ? buildTargets : undefined);
    }

    /**
     * Resolve the `${cmake.test*}` placeholders for a launch configuration that was started from the
     * Run and Debug view (F5). Delegates to the CTest controller, which prompts the user to select a
     * test when needed. Returns the substituted configuration, or `undefined` to abort the launch.
     */
    async resolveCTestLaunchConfiguration(config: vscode.DebugConfiguration): Promise<vscode.DebugConfiguration | undefined> {
        const drv = await this.getCMakeDriverInstance();
        return this.cTestController.resolveLaunchConfigurationForTest(config, drv);
    }

    async debugCTest(testName: string): Promise<vscode.DebugSession | null> {
        const drv = await this.getCMakeDriverInstance();
        if (!drv) {
            void vscode.window.showErrorMessage(localize('set.up.and.build.project.before.debugging', 'Set up and build your CMake project before debugging.'));
            return null;
        }

        const testInfo = this.cTestController.getTestInfo(testName);
        if (!testInfo) {
            log.error(localize('test.not.found', 'Test not found: {0}', testName));
            return null;
        }

        const target: ExecutableTarget = {
            name: testName,
            path: testInfo.program
        };

        let debugConfig;
        const userConfig = this.workspaceContext.config.debugConfig;
        if (userConfig?.type) {
            // User specified a custom debug adapter type — skip auto-detection
            // and build a minimal base config from the target. Properties from
            // userConfig are merged on top, so any base property can be overridden.
            debugConfig = {
                type: userConfig.type,
                name: `Debug ${testName}`,
                request: 'launch',
                program: testInfo.program,
                cwd: path.dirname(testInfo.program),
                args: [] as string[]
            };
            Object.assign(debugConfig, userConfig);
        } else {
            try {
                const cache = await CMakeCache.fromPath(drv.cachePath);
                debugConfig = await debuggerModule.getDebugConfigurationFromCache(cache, target, process.platform,
                    userConfig?.MIMode,
                    userConfig?.miDebuggerPath);
            } catch (error: any) {
                void vscode.window
                    .showErrorMessage(error.message, {
                        title: localize('debugging.documentation.button', 'Debugging documentation'),
                        isLearnMore: true
                    })
                    .then(item => {
                        if (item && item.isLearnMore) {
                            open('https://vector-of-bool.github.io/docs/vscode-cmake-tools/debugging.html');
                        }
                    });
                return null;
            }

            if (debugConfig === null) {
                log.error(localize('failed.to.generate.debugger.configuration', 'Failed to generate debugger configuration'));
                void vscode.window.showErrorMessage(localize('unable.to.generate.debugging.configuration', 'Unable to generate a debugging configuration.'));
                return null;
            }

            // Add debug configuration from settings
            Object.assign(debugConfig, userConfig);
        }

        // Add test arguments and working directory
        debugConfig.args = testInfo.args;
        if (testInfo.workingDirectory) {
            debugConfig.cwd = testInfo.workingDirectory;
        }

        // Merge CTest ENVIRONMENT properties into the debug environment
        const testEnvVars = util.makeDebuggerEnvironmentVars(testInfo.environment);
        const combinedEnvVars = [...testEnvVars, ...(debugConfig.environment ?? [])];
        const launchEnv = await this.getTargetLaunchEnvironment(drv, combinedEnvVars);
        debugConfig.environment = util.makeDebuggerEnvironmentVars(launchEnv);

        await vscode.debug.startDebugging(this.workspaceFolder, debugConfig);
        return vscode.debug.activeDebugSession!;
    }

    addTestExplorerRoot(folder: string) {
        return this.cTestController.addTestExplorerRoot(folder);
    }

    removeTestExplorerRoot(folder: string) {
        return this.cTestController.removeTestExplorerRoot(folder);
    }

    public async runCPack(driver: CMakeDriver, packagePreset?: preset.PackagePreset, consumer?: proc.OutputConsumer) {
        return this.cPackageController.runCPack(driver, packagePreset, consumer);
    }

    public async runWorkflow(driver: CMakeDriver, workflowPreset?: preset.WorkflowPreset, consumer?: proc.OutputConsumer) {
        return this.workflowController.runWorkflow(driver, workflowPreset, this.configurePreset, this.buildPreset, this.testPreset, this.packagePreset, consumer);
    }

    /**
     * Implementation of `cmake.install`
     */
    install(cancellationToken?: vscode.CancellationToken): Promise<CommandResult> {
        return this.build(['install'], false, false, cancellationToken);
    }

    /**
     * Implementation of `cmake.stop`
     */
    async stop(): Promise<boolean> {
        const drv = await this.cmakeDriver;
        if (!drv) {
            return false;
        }

        return this.stopDriver(drv).then(async () => {
            await this.activeBuild.catch(() => {}); // build() reports its own errors.
            this.isBusy.set(false);
            return true;
        }, () => false);
    }

    async cancelConfiguration(): Promise<boolean> {
        const drv = await this.cmakeDriver;
        if (!drv) {
            return false;
        }

        return this.stopDriver(drv).then(async () => {
            await this.activeBuild.catch(() => {}); // build() reports its own errors.
            return true;
        }, () => false);
    }

    /**
     * Implementation of `cmake.setVariant`
     */
    async setVariant(name?: string) {
        // Make this function compatibile with return code style...
        // Make sure the variant manager is initialized first
        if (!this.variantManager.hasInitialized()) {
            await this.variantManager.initialize(this.folderName);
        }

        if (await this.variantManager.selectVariant(name)) {
            if (this.workspaceContext.config.automaticReconfigure) {
                await this.configureInternal(ConfigureTrigger.setVariant, [], ConfigureType.Normal);
            }
            return 0; // succeeded
        }
        return 1; // failed
    }

    /**
     * The target that will be built with a regular build invocation
     */
    public get defaultBuildTarget(): string | null {
        return this.workspaceContext.state.getDefaultBuildTarget(this.folderName, this.isMultiProjectFolder);
    }
    private async setDefaultBuildTarget(v: string) {
        await this.workspaceContext.state.setDefaultBuildTarget(this.folderName, v, this.isMultiProjectFolder);
        this.targetName.set(v);
    }

    public async getDefaultBuildTargets(): Promise<string[] | undefined> {
        const defaultTarget = this.defaultBuildTarget;
        let targets: string | string[] | undefined = defaultTarget || undefined;
        if (this.useCMakePresets && (!defaultTarget || defaultTarget === this.targetsInPresetName)) {
            targets = this.buildPreset?.targets;
        }
        if (!this.useCMakePresets && !defaultTarget) {
            targets = await this.allTargetName;
        }
        return util.isString(targets) ? [targets] : targets;
    }

    /**
     * Set the default target to build. Implementation of `cmake.setDefaultTarget`
     * @param target If specified, set this target instead of asking the user
     */
    async setDefaultTarget(target?: string | null) {
        if (!target) {
            target = await this.showTargetSelector();
        }
        if (!target) {
            return;
        }
        await this.setDefaultBuildTarget(target);
    }

    /**
     * Implementation of `cmake.getBuildTargetName`
     */
    async buildTargetName(): Promise<string | null> {
        if (this.useCMakePresets) {
            return this.defaultBuildTarget || this.targetsInPresetName;
        }
        return this.defaultBuildTarget || this.allTargetName;
    }

    /**
     * Implementation of `cmake.selectLaunchTarget`
     * When cmake.setBuildTargetSameAsLaunchTarget is true, delegates to
     * selectBuildAndLaunchTarget so the build target is also updated.
     */
    async selectLaunchTarget(name?: string): Promise<string | null> {
        if (this.workspaceContext.config.setBuildTargetSameAsLaunchTarget) {
            return this.selectBuildAndLaunchTarget(name);
        }
        return this.setLaunchTargetByName(name);
    }

    /**
     * Implementation of `cmake.selectBuildAndLaunchTarget`
     * Sets both the build target and the launch/debug target simultaneously.
     */
    async selectBuildAndLaunchTarget(name?: string): Promise<string | null> {
        const result = await this.setLaunchTargetByName(name);
        if (result !== null) {
            const launchTargetName = this._launchTargetName.value;
            if (launchTargetName) {
                await this.setDefaultBuildTarget(launchTargetName);
            }
        }
        return result;
    }

    /**
     * Used by vscode and as test interface
     */
    async setLaunchTargetByName(name?: string | null) {
        if (await this.needsReconfigure()) {
            const rc = await this.configureInternal(ConfigureTrigger.launch, [], ConfigureType.Normal);
            if (rc.exitCode !== 0) {
                return null;
            }
        }
        const executableTargets = await this.executableTargets;
        if (executableTargets.length === 0) {
            return null;
        } if (executableTargets.length === 1) {
            const target = executableTargets[0];
            await this.setLaunchTargetName(target.name);
            return target.path;
        }

        const choices = executableTargets.map(e => ({
            label: e.name,
            description: '',
            detail: e.path
        }));
        let chosen: { label: string; detail: string } | undefined;
        if (!name) {
            chosen = await vscode.window.showQuickPick(choices, { placeHolder: localize('select.a.launch.target', 'Select a launch target for {0}', this.folderName) });
        } else {
            chosen = choices.find(choice => choice.label === name);
        }
        if (!chosen) {
            return null;
        }
        await this.setLaunchTargetName(chosen.label);
        return chosen.detail;
    }

    private async setLaunchTargetName(name: string) {
        await this.workspaceContext.state.setLaunchTargetName(this.folderName, name, this.isMultiProjectFolder);
        this._launchTargetName.set(name);
    }

    async getCurrentLaunchTarget(): Promise<ExecutableTarget | null> {
        const targetName = this.workspaceContext.state.getLaunchTargetName(this.folderName, this.isMultiProjectFolder);
        const target = (await this.executableTargets).find(e => e.name === targetName);

        if (!target) {
            return null;
        }
        return target;
    }

    /**
     * Implementation of `cmake.launchTargetPath`. This also ensures the target exists if `cmake.buildBeforeRun` is set.
     * @param name Optional target name. When provided, resolves the named target without changing the active launch target.
     */
    async launchTargetPath(name?: string): Promise<string | null> {
        const executable = await this.prepareLaunchTargetExecutable(name, true);
        if (!executable) {
            log.showChannel();
            log.warning('=======================================================');
            log.warning(localize('no.executable.target.found.to.launch', 'No executable target was found to launch. Please check:'));
            log.warning(` - ${localize('have.you.called.add_executable', 'Have you called add_executable() in your CMake project?')}`);
            log.warning(` - ${localize('have.you.configured', 'Have you executed a successful CMake configure?')}`);
            log.warning(localize('no.program.will.be.executed', 'No program will be executed'));
            return null;
        }
        return executable.path;
    }

    /**
     * Implementation of `cmake.launchTargetDirectory`. This also ensures the target exists if `cmake.buildBeforeRun` is set.
     * @param name Optional target name. When provided, resolves the named target without changing the active launch target.
     */
    async launchTargetDirectory(name?: string): Promise<string | null> {
        const targetPath = await this.launchTargetPath(name);
        if (targetPath === null) {
            return null;
        }
        return path.dirname(targetPath);
    }

    /**
     * Implementation of `cmake.launchTargetFilename`. This also ensures the target exists if `cmake.buildBeforeRun` is set.
     * @param name Optional target name. When provided, resolves the named target without changing the active launch target.
     */
    async launchTargetFilename(name?: string): Promise<string | null> {
        const targetPath = await this.launchTargetPath(name);
        if (targetPath === null) {
            return null;
        }
        return path.basename(targetPath);
    }

    /**
     * Implementation of `cmake.launchTargetName`. This also ensures the target exists if `cmake.buildBeforeRun` is set.
     * @param name Optional target name. When provided, resolves the named target without changing the active launch target.
     */
    async launchTargetNameForSubstitution(name?: string): Promise<string | null> {
        const targetPath = await this.launchTargetPath(name);
        if (targetPath === null) {
            return null;
        }
        return path.parse(targetPath).name;
    }

    /**
     * Implementation of `cmake.getLaunchTargetPath`. This does not ensure the target exists.
     * @param name Optional target name. When provided, resolves the named target without changing the active launch target.
     */
    async getLaunchTargetPath(name?: string): Promise<string | null> {
        if (await this.needsReconfigure()) {
            const rc = await this.configureInternal(ConfigureTrigger.launch, [], ConfigureType.Normal);
            if (rc.exitCode !== 0) {
                return null;
            }
        }
        let target: ExecutableTarget | null;
        if (name) {
            target = (await this.executableTargets).find(e => e.name === name) || null;
        } else {
            target = await this.getOrSelectLaunchTarget();
        }
        if (!target) {
            log.showChannel();
            log.warning('=======================================================');
            log.warning(localize('no.executable.target.found.to.launch', 'No executable target was found to launch. Please check:'));
            log.warning(` - ${localize('have.you.called.add_executable', 'Have you called add_executable() in your CMake project?')}`);
            log.warning(` - ${localize('have.you.configured', 'Have you executed a successful CMake configure?')}`);
            log.warning(localize('no.program.will.be.executed', 'No program will be executed'));
            return null;
        }

        return target.path;
    }

    /**
     * Implementation of `cmake.getLaunchTargetDirectory`. This does not ensure the target exists.
     * @param name Optional target name. When provided, resolves the named target without changing the active launch target.
     */
    async getLaunchTargetDirectory(name?: string): Promise<string | null> {
        const targetPath = await this.getLaunchTargetPath(name);
        if (targetPath === null) {
            return null;
        }
        return path.dirname(targetPath);
    }

    /**
     * Implementation of `cmake.getLaunchTargetFilename`. This does not ensure the target exists.
     * @param name Optional target name. When provided, resolves the named target without changing the active launch target.
     */
    async getLaunchTargetFilename(name?: string): Promise<string | null> {
        const targetPath = await this.getLaunchTargetPath(name);
        if (targetPath === null) {
            return null;
        }
        return path.basename(targetPath);
    }

    /**
     * Implementation of `cmake.getLaunchTargetName`. This does not ensure the target exists.
     * @param name Optional target name. When provided, resolves the named target without changing the active launch target.
     */
    async getLaunchTargetName(name?: string): Promise<string | null> {
        const targetPath = await this.getLaunchTargetPath(name);
        if (targetPath === null) {
            return null;
        }
        return path.parse(targetPath).name;
    }

    /**
     * Implementation of `cmake.buildType`
     */
    async currentBuildType(): Promise<string | null> {
        let buildType: string | null = null;
        if (this.useCMakePresets) {
            if (this.buildPreset) {
                if (this.buildPreset.configuration) {
                    // The `configuration` is set for multi-config generators, and is optional for single-config generators.
                    buildType = this.buildPreset.configuration;
                } else {
                    try {
                        // Get the value from cache for multi-config generators
                        const cache: CMakeCache = await CMakeCache.fromPath(await this.cachePath);
                        const buildTypes: string[] | undefined = cache.get('CMAKE_CONFIGURATION_TYPES')?.as<string>().split(';');
                        if (buildTypes && buildTypes.length > 0) {
                            buildType = buildTypes[0];
                        }
                    } catch (e: any) {
                    }
                }
            }
            if (!buildType && this.configurePreset && this.configurePreset.cacheVariables) {
                // Single config generators set the build type in config preset.
                buildType = preset.getStringValueFromCacheVar(this.configurePreset.cacheVariables["CMAKE_BUILD_TYPE"]);
            }
        } else {
            // Make sure the variant manager is initialized first
            if (!this.variantManager.hasInitialized()) {
                await this.variantManager.initialize(this.folderName);
            }

            buildType = this.variantManager.activeVariantOptions.buildType || null;
        }
        return buildType;
    }

    /**
     * Implementation of `cmake.buildDirectory`
     */
    async buildDirectory(): Promise<string | null> {
        const binaryDir = await this.binaryDir;
        if (binaryDir) {
            return binaryDir;
        } else {
            return null;
        }
    }

    /**
     * Implementation of `cmake.appendBuildDirectoryToWorkspace`
     */
    async appendBuildDirectoryToWorkspace() {
        const binaryDir = await this.buildDirectory();
        if (binaryDir) {
            const binaryDirUri = vscode.Uri.file(binaryDir);
            vscode.workspace.updateWorkspaceFolders(vscode.workspace.workspaceFolders ? vscode.workspace.workspaceFolders.length : 0, 0, { uri: binaryDirUri });
        } else {
            void vscode.window.showErrorMessage(localize('unable.to.get.build.directory', 'Unable to get the build directory.'));
        }
    }

    /**
     * Implementation of `cmake.buildKit`
     */
    async buildKit(): Promise<string | null> {
        if (this.activeKit) {
            return this.activeKit.name;
        } else {
            return null;
        }
    }

    /**
     * Ensure the launch target is ready to run: save, (re)configure if needed and, when
     * `cmake.buildBeforeRun` is set, build it.
     * @param name Optional target name. When provided, resolves the named target without changing the active launch target.
     * @param reuseRecentResult Whether a result prepared moments ago for the same target may be returned
     * instead of preparing the target again, and whether this result is kept for the calls that follow.
     * Only the launch-target substitution commands pass `true`, because VS Code resolves each of them
     * separately while evaluating a single launch. A command that is a whole launch on its own
     * (`cmake.launchTarget`, `cmake.debugTarget`) must always prepare the target, otherwise it would run
     * a stale executable when rerun shortly after a previous launch, and must not leave its result
     * behind for a later launch that goes through the substitutions.
     */
    async prepareLaunchTargetExecutable(name?: string, reuseRecentResult: boolean = false): Promise<ExecutableTarget | null> {
        // Short-lived cache to coalesce duplicate builds when several substitutions resolve the same
        // target in quick succession within a single launch (e.g. a launch.json using both
        // ${command:cmake.launchTargetPath} and ${command:cmake.launchTargetDirectory}, or multiple
        // ${input:...} variables). For the active launch target (no explicit name) we resolve its
        // current name so those substitutions share one build too. See #5051.
        if (reuseRecentResult) {
            const cacheKey = name ?? (await this.getCurrentLaunchTarget())?.name;
            if (cacheKey) {
                const cached = this._prepareCache.get(cacheKey);
                if (cached && (Date.now() - cached.timestamp) < CMakeProject.PREPARE_CACHE_TTL_MS
                    && await fs.exists(cached.result.path)) {
                    return cached.result;
                }
            }
        }

        let chosen: ExecutableTarget;

        // Save dirty editors and refresh presets from disk before checking whether
        // reconfiguration is needed.  This mirrors the logic in ensureConfigured()
        // and doConfigure() so that unsaved changes to included preset files are
        // picked up for debug/launch paths as well (see #4502).
        if (await this.maybeAutoSaveAll() !== true) {
            return null;
        }

        // Ensure that we've configured the project already. If we haven't, `getOrSelectLaunchTarget` won't see any
        // executable targets and may show an uneccessary prompt to the user
        const isReconfigurationNeeded = await this.needsReconfigure();
        if (isReconfigurationNeeded) {
            const rc = await this.configureInternal(ConfigureTrigger.launch, [], ConfigureType.Normal);
            if (rc.exitCode !== 0) {
                log.debug(localize('project.configuration.failed', 'Configuration of project failed.'));
                return null;
            }
        }

        if (name) {
            const found = (await this.executableTargets).find(e => e.name === name);
            if (!found) {
                return null;
            }
            chosen = found;
        } else {
            const current = await this.getOrSelectLaunchTarget();
            if (!current) {
                return null;
            }
            chosen = current;
        }

        const buildOnLaunch = this.workspaceContext.config.buildBeforeRun;
        if (buildOnLaunch || isReconfigurationNeeded) {
            if (this.isInstallTarget(chosen.name)) {
                const installResult = (await this.install()).exitCode;
                if (installResult !== 0) {
                    log.debug(localize('install.failed', 'Install failed'));
                    return null;
                }
            } else {
                const buildTargets = await this.getDefaultBuildTargets() || [];
                const allTargetName = await this.allTargetName;
                if (!buildTargets.includes(allTargetName) && !buildTargets.includes(chosen.name)) {
                    buildTargets.push(chosen.name);
                }

                const buildResult = await this.build(buildTargets);
                if (buildResult.exitCode !== 0) {
                    log.debug(localize('build.failed', 'Build failed'));
                    return null;
                }
            }

        }

        if (reuseRecentResult) {
            this._prepareCache.set(chosen.name, { timestamp: Date.now(), result: chosen });
        }

        return chosen;
    }

    isInstallTarget(target: string): boolean {
        return target.split(' (').length !== 1;
    }

    async getOrSelectLaunchTarget(): Promise<ExecutableTarget | null> {
        const current = await this.getCurrentLaunchTarget();
        if (current) {
            return current;
        }
        // Ask the user if we don't already have a target
        await this.selectLaunchTarget();
        return this.getCurrentLaunchTarget();
    }

    /**
     * Both debugTarget and launchTarget called this function, so it's refactored out
     * Array.concat's performance would not beat the Dict.merge a lot.
     * This is also the point to fixing the issue #1987
     */
    async getTargetLaunchEnvironment(drv: CMakeDriver | null, debugEnv?: DebuggerEnvironmentVariable[]): Promise<Environment> {
        let env = util.fromDebuggerEnvironmentVars(debugEnv);

        // Add environment variables from ConfigureEnvironment.
        const configureEnv = await drv?.getConfigureEnvironment();

        if ((drv?.useCMakePresets ?? false) && (checkConfigureOverridesPresent(this.workspaceContext.config) ?? false)) {
            log.info(localize('launch.with.overrides', `NOTE: You are launching a target and there are some environment overrides being applied from your VS Code settings.`));
        }

        env = EnvironmentUtils.merge([configureEnv, env]);

        if (debugEnv) {
            const options = { ... await this.getExpansionOptions(), envOverride: env, penvOverride: configureEnv };
            for (const envPair of debugEnv) {
                env[envPair.name] = await expandString(envPair.value, options);
            }
        }
        return env;
    }

    async cacheVariable(name?: string, defaultValue?: string): Promise<string | null> {
        if (await this.needsReconfigure()) {
            await this.configureInternal(ConfigureTrigger.api, [], ConfigureType.Normal);
        }
        if (!name) {
            void vscode.window.showErrorMessage(localize('cachevariable.missing.required.argument.name', 'cacheVariable: missing required argument "name".'));
            return null;
        }
        const value = (await CMakeCache.fromPath(await this.cachePath))?.get(name)?.value ?? defaultValue;
        if (value === null || value === undefined) {
            void vscode.window.showErrorMessage(localize('cachevariable.not.found', 'Variable "{0}" not found in CMake cache, and no default provided.', name));
            return null;
        }
        return value;
    }

    /**
     * Implementation of `cmake.debugTarget`
     */
    async debugTarget(name?: string): Promise<vscode.DebugSession | null> {
        const drv = await this.getCMakeDriverInstance();
        if (!drv) {
            void vscode.window.showErrorMessage(localize('set.up.and.build.project.before.debugging', 'Set up and build your CMake project before debugging.'));
            return null;
        }
        if (drv instanceof CMakeLegacyDriver) {
            void vscode.window
                .showWarningMessage(localize('target.debugging.unsupported', 'Target debugging is no longer supported with the legacy driver'), {
                    title: localize('learn.more.button', 'Learn more'),
                    isLearnMore: true
                })
                .then(item => {
                    if (item && item.isLearnMore) {
                        open('https://vector-of-bool.github.io/docs/vscode-cmake-tools/debugging.html');
                    }
                });
            return null;
        }

        const targetExecutable = await this.prepareLaunchTargetExecutable(name);
        if (!targetExecutable) {
            log.error(localize('failed.to.prepare.target', 'Failed to prepare executable target with name {0}', `"${name}"`));
            return null;
        }

        let debugConfig;
        const userConfig = this.workspaceContext.config.debugConfig;
        if (userConfig?.type) {
            // User specified a custom debug adapter type — skip auto-detection
            // and build a minimal base config from the target. Properties from
            // userConfig are merged on top, so any base property can be overridden.
            debugConfig = {
                type: userConfig.type,
                name: `Debug ${targetExecutable.name}`,
                request: 'launch',
                program: targetExecutable.path,
                cwd: targetExecutable.debuggerWorkingDirectory || path.dirname(targetExecutable.path),
                args: [] as string[]
            };
            Object.assign(debugConfig, userConfig);
            log.debug(localize('debug.configuration.from.settings', 'Debug configuration from user settings: {0}', JSON.stringify(debugConfig)));
        } else {
            try {
                const cache = await CMakeCache.fromPath(drv.cachePath);
                debugConfig = await debuggerModule.getDebugConfigurationFromCache(cache, targetExecutable, process.platform,
                    userConfig?.MIMode,
                    userConfig?.miDebuggerPath);
                log.debug(localize('debug.configuration.from.cache', 'Debug configuration from cache: {0}', JSON.stringify(debugConfig)));
            } catch (error: any) {
                void vscode.window
                    .showErrorMessage(error.message, {
                        title: localize('debugging.documentation.button', 'Debugging documentation'),
                        isLearnMore: true
                    })
                    .then(item => {
                        if (item && item.isLearnMore) {
                            open('https://vector-of-bool.github.io/docs/vscode-cmake-tools/debugging.html');
                        }
                    });
                log.debug(localize('problem.getting.debug', 'Problem getting debug configuration from cache.'), error);
                return null;
            }

            if (debugConfig === null) {
                log.error(localize('failed.to.generate.debugger.configuration', 'Failed to generate debugger configuration'));
                void vscode.window.showErrorMessage(localize('unable.to.generate.debugging.configuration', 'Unable to generate a debugging configuration.'));
                return null;
            }

            // Add debug configuration from settings.
            Object.assign(debugConfig, userConfig);
        }

        const launchEnv = await this.getTargetLaunchEnvironment(drv, debugConfig.environment);
        debugConfig.environment = util.makeDebuggerEnvironmentVars(launchEnv);
        log.debug(localize('starting.debugger.with', 'Starting debugger with following configuration.'), JSON.stringify({
            workspace: this.workspaceFolder.uri.toString(),
            config: debugConfig
        }));

        const cfg = vscode.workspace.getConfiguration('cmake', this.workspaceFolder.uri).inspect<object>('debugConfig');
        const customSetting = (cfg?.globalValue !== undefined || cfg?.workspaceValue !== undefined || cfg?.workspaceFolderValue !== undefined);
        let dbg = debugConfig.MIMode?.toString();
        if (!dbg && debugConfig.type === "cppvsdbg") {
            dbg = "vsdbg";
        } else {
            dbg = "(unset)";
        }
        const telemetryProperties: telemetry.Properties = {
            customSetting: customSetting.toString(),
            debugger: dbg
        };

        telemetry.logEvent('debug', telemetryProperties);

        await vscode.debug.startDebugging(this.workspaceFolder, debugConfig);
        return vscode.debug.activeDebugSession!;
    }

    private launchTerminals = new Map<number, vscode.Terminal>();
    private launchTaskExecutions = new Map<string, vscode.TaskExecution>();
    private launchTerminalTargetName = '_CMAKE_TOOLS_LAUNCH_TERMINAL_TARGET_NAME';
    private launchTerminalPath = '_CMAKE_TOOLS_LAUNCH_TERMINAL_PATH';
    // Watch for the user closing our terminal
    private readonly termCloseSub = vscode.window.onDidCloseTerminal(async term => {
        const processId = await term.processId;
        if (this.launchTerminals.has(processId!)) {
            this.launchTerminals.delete(processId!);
        }
    });
    // Watch for our launched tasks ending so we can drop them from the map.
    private readonly launchTaskEndSub = vscode.tasks.onDidEndTask(e => {
        for (const [key, exec] of this.launchTaskExecutions) {
            if (exec === e.execution) {
                this.launchTaskExecutions.delete(key);
                break;
            }
        }
    });

    private async createTerminal(executable: ExecutableTarget): Promise<vscode.Terminal> {
        // Create terminal options
        const userConfig = this.workspaceContext.config.debugConfig;
        const drv = await this.getCMakeDriverInstance();
        const launchEnv = await this.getTargetLaunchEnvironment(drv, userConfig.environment);
        const options: vscode.TerminalOptions = {
            name: `CMake/Launch - ${executable.name}`,
            env: launchEnv,
            cwd: (userConfig && userConfig.cwd) || path.dirname(executable.path)
        };
        if (options && options.env) {
            options.env[this.launchTerminalTargetName] = executable.name;
            options.env[this.launchTerminalPath] = vscode.env.shell;
        }

        const launchBehavior = this.workspaceContext.config.launchBehavior.toLowerCase();
        // Check for terminal re-use
        if (launchBehavior !== "newterminal") {
            for (const [, terminal] of this.launchTerminals) {
                const creationOptions = terminal.creationOptions! as vscode.TerminalOptions;
                // If the environment or working directory has changed at all since the last run, dispose of this terminal
                if (JSON.stringify(creationOptions.env) !== JSON.stringify(options.env) ||
                    JSON.stringify(creationOptions.cwd) !== JSON.stringify(options.cwd)) {
                    terminal.dispose();
                    break;
                }

                if (launchBehavior === 'breakandreuseterminal') {
                    terminal.sendText('\u0003');
                }

                return terminal;
            }
        }

        return vscode.window.createTerminal(options);
    }

    /**
     * Implementation of `cmake.launchTarget`
     */
    async launchTarget(name?: string) {
        const executable = await this.prepareLaunchTargetExecutable(name);
        if (!executable) {
            // The user has nothing selected and cancelled the prompt to select
            // a target.
            return null;
        }

        const launchCfg = this.workspaceContext.config.launchConfig;
        const mode = selectLaunchMode(launchCfg);
        telemetry.logEvent('launch', { all: 'false', customSetting: mode });

        if (mode !== 'none') {
            await this.maybeWarnDebugConfigShadow();
        }

        if (mode === 'task') {
            await this.runLaunchAsTask(executable, launchCfg!);
            return null;
        }
        if (mode === 'program') {
            return this.runLaunchAsProgram(executable, launchCfg!);
        }

        const userConfig = this.workspaceContext.config.debugConfig;
        const terminal: vscode.Terminal = await this.createTerminal(executable);

        let executablePath = shlex.quote(executable.path);
        if (executablePath.startsWith("\"")) {
            let launchTerminalPath = (terminal.creationOptions as vscode.TerminalOptions).env![this.launchTerminalPath];
            if (process.platform === 'win32') {
                executablePath = executablePath.replace(/\\/g, "/");
                launchTerminalPath = launchTerminalPath?.toLocaleLowerCase();
                if (launchTerminalPath?.includes("pwsh.exe") || launchTerminalPath?.includes("powershell")) {
                    executablePath = `.${executablePath}`;
                }
            } else {
                if (launchTerminalPath?.endsWith("pwsh")) {
                    executablePath = `.${executablePath}`;
                }
            }
        }

        terminal.sendText(executablePath, false);

        if (userConfig?.args?.length !== undefined && userConfig.args.length > 0) {
            const args = await expandStrings(userConfig.args, await this.getExpansionOptions());
            args.forEach(arg => terminal.sendText(` ${shlex.quote(arg)}`, false));
        }

        terminal.sendText('', true); // Finally send the newline to complete the command.

        terminal.show(true);

        const processId = await terminal.processId;
        this.launchTerminals.set(processId!, terminal);

        return terminal;
    }

    /**
     * Run the user-supplied VS Code task instead of launching the built target
     * directly. Returns `null` because there is no `Terminal` to surface — VS
     * Code's task runner manages presentation according to the task's own
     * `presentation.panel`/`isBackground` settings.
     */
    private async runLaunchAsTask(_executable: ExecutableTarget, cfg: LaunchConfig): Promise<void> {
        if (cfg.args?.length || cfg.cwd || cfg.environment?.length) {
            log.warning(localize('launchConfig.task.ignoredFields',
                'cmake.launchConfig: args, cwd, and environment are ignored in task mode. These settings only apply when using "program".'));
        }
        const ref: { name: string; type?: string } =
            typeof cfg.task === 'string' ? { name: cfg.task } : cfg.task!;
        // Always fetch all tasks — passing { type: 'shell' } or { type: 'process' }
        // to fetchTasks() returns nothing because those are built-in execution
        // types, not contributed task-provider types.
        const all = await vscode.tasks.fetchTasks();
        const matches = all.filter(t =>
            t.name === ref.name &&
            (!ref.type || t.definition.type === ref.type || t.source === ref.type) &&
            (t.scope === vscode.TaskScope.Global ||
             t.scope === vscode.TaskScope.Workspace ||
             t.scope === this.workspaceFolder));
        if (matches.length === 0) {
            void vscode.window.showErrorMessage(
                localize('launchConfig.task.notFound',
                    "Task '{0}' referenced by cmake.launchConfig was not found.", ref.name));
            return;
        }
        if (matches.length > 1) {
            log.warning(
                localize('launchConfig.task.ambiguous',
                    "Multiple tasks named '{0}' found; using the first. Specify 'type' in cmake.launchConfig.task to disambiguate.", ref.name));
        }
        const chosen = matches[0];
        const scopeKey = typeof chosen.scope === 'object' && chosen.scope !== null
            ? (chosen.scope as vscode.WorkspaceFolder).uri.toString()
            : (chosen.scope ?? 'global').toString();
        const key = `${scopeKey}::${chosen.definition.type}::${chosen.name}`;

        const behavior = (this.workspaceContext.config.launchBehavior || '').toLowerCase();
        if (behavior === 'breakandreuseterminal') {
            const prior = this.launchTaskExecutions.get(key);
            if (prior) {
                prior.terminate();
            }
        }

        if (ref.type) {
            log.info(localize('launchConfig.launching.task.withType',
                "Launching via task '{0}' (type: {1})", chosen.name, ref.type));
        } else {
            log.info(localize('launchConfig.launching.task',
                "Launching via task '{0}'", chosen.name));
        }
        let exec: vscode.TaskExecution;
        try {
            exec = await vscode.tasks.executeTask(chosen);
        } catch (e) {
            const errMsg = e instanceof Error ? e.message : String(e);
            log.error(localize('launchConfig.task.executeFailed',
                'Failed to execute task "{0}" referenced by cmake.launchConfig: {1}', chosen.name, errMsg));
            void vscode.window.showErrorMessage(
                localize('launchConfig.task.executeFailed',
                    'Failed to execute task "{0}" referenced by cmake.launchConfig: {1}', chosen.name, errMsg));
            return;
        }
        this.launchTaskExecutions.set(key, exec);
    }

    /**
     * Run a custom program in the same terminal lifecycle that the legacy
     * launch path uses, so `cmake.launchBehavior` (`reuseTerminal` /
     * `breakAndReuseTerminal` / `newTerminal`) and the `launchTerminals`
     * dispose hook continue to work transparently.
     */
    private async runLaunchAsProgram(executable: ExecutableTarget, cfg: LaunchConfig): Promise<vscode.Terminal | null> {
        const opts = await this.getExpansionOptions();
        const program = await expandString(cfg.program!, opts);
        const args = cfg.args ? await expandStrings(cfg.args, opts) : [];
        const cwd = cfg.cwd ? await expandString(cfg.cwd, opts) : undefined;

        // Build a synthetic ExecutableTarget so the existing createTerminal()
        // path produces a terminal whose name/lifecycle key is tied to the
        // user's program path while still showing the CMake target name.
        const drv = await this.getCMakeDriverInstance();
        const launchEnv = await this.getTargetLaunchEnvironment(drv, cfg.environment);
        const options: vscode.TerminalOptions = {
            name: `CMake/Launch - ${executable.name}`,
            env: launchEnv,
            cwd: cwd || path.dirname(program)
        };
        if (options && options.env) {
            options.env[this.launchTerminalTargetName] = executable.name;
            options.env[this.launchTerminalPath] = vscode.env.shell;
        }

        const launchBehavior = (this.workspaceContext.config.launchBehavior || '').toLowerCase();
        let terminal: vscode.Terminal | undefined;
        if (launchBehavior !== 'newterminal') {
            for (const [, t] of this.launchTerminals) {
                const creationOptions = t.creationOptions! as vscode.TerminalOptions;
                if (JSON.stringify(creationOptions.env) !== JSON.stringify(options.env) ||
                    JSON.stringify(creationOptions.cwd) !== JSON.stringify(options.cwd)) {
                    t.dispose();
                    break;
                }
                if (launchBehavior === 'breakandreuseterminal') {
                    t.sendText('\u0003');
                }
                terminal = t;
                break;
            }
        }
        if (!terminal) {
            terminal = vscode.window.createTerminal(options);
        }

        log.info(localize('launchConfig.launching.program',
            "Launching custom program '{0}'", program));

        let programPath = shlex.quote(program);
        if (programPath.startsWith("\"")) {
            let launchTerminalPath = (terminal.creationOptions as vscode.TerminalOptions).env?.[this.launchTerminalPath];
            if (process.platform === 'win32') {
                programPath = programPath.replace(/\\/g, "/");
                launchTerminalPath = launchTerminalPath?.toLocaleLowerCase();
                if (launchTerminalPath?.includes("pwsh.exe") || launchTerminalPath?.includes("powershell")) {
                    programPath = `.${programPath}`;
                }
            } else {
                if (launchTerminalPath?.endsWith("pwsh")) {
                    programPath = `.${programPath}`;
                }
            }
        }

        terminal.sendText(programPath, false);
        for (const a of args) {
            terminal.sendText(` ${shlex.quote(a)}`, false);
        }
        terminal.sendText('', true);
        terminal.show(true);

        const pid = await terminal.processId;
        if (pid !== undefined) {
            this.launchTerminals.set(pid, terminal);
        }
        return terminal;
    }

    /**
     * One-time non-modal warning when `cmake.launchConfig` is set but
     * `cmake.debugConfig.{args,cwd,environment}` are also populated — those
     * `debugConfig` fields are silently dropped on the launch path now.
     * Mirrors the twxs warning pattern at `src/extension.ts:2962-2983`.
     */
    private async maybeWarnDebugConfigShadow(): Promise<void> {
        const ctx = this.workspaceContext.state.extensionContext;
        const KEY = 'cmake.launchConfig.debugConfigShadowWarned';
        if (ctx.globalState.get<boolean>(KEY, false)) {
            return;
        }
        const debugCfg = this.workspaceContext.config.debugConfig;
        const shadowed = !!debugCfg && (
            (Array.isArray(debugCfg.args) && debugCfg.args.length > 0) ||
            !!debugCfg.cwd ||
            (Array.isArray(debugCfg.environment) && debugCfg.environment.length > 0)
        );
        if (!shadowed) {
            return;
        }
        const openSettings = localize('launchConfig.debugConfigShadow.openSettings', 'Open Settings');
        const dontShow = localize('launchConfig.debugConfigShadow.dontShowAgain', "Don't show again");
        void vscode.window.showWarningMessage(
            localize('launchConfig.debugConfigShadow.message',
                'cmake.launchConfig is set, so cmake.debugConfig.args, cmake.debugConfig.cwd, and cmake.debugConfig.environment will be ignored on the Run-Without-Debugging path. (cmake.debugConfig still applies when debugging.)'),
            openSettings, dontShow
        ).then(async (selection) => {
            if (selection === openSettings) {
                void vscode.commands.executeCommand('workbench.action.openSettings', 'cmake.launchConfig');
            } else if (selection === dontShow) {
                await ctx.globalState.update(KEY, true);
            }
            // Dismissal (undefined) intentionally does NOT persist —
            // user may want a reminder next session.
        });
    }

    /**
     * Implementation of `cmake.quickStart`
     */
    public async quickStart(workspaceFolder?: vscode.WorkspaceFolder): Promise<Number> {
        if (!workspaceFolder) {
            workspaceFolder = this.workspaceContext.folder;
        }
        if (!workspaceFolder) {
            void vscode.window.showErrorMessage(localize('no.folder.open', 'No folder is open.'));
            return -2;
        }

        const mainListFile = path.join(this.sourceDir, 'CMakeLists.txt');
        const mainPresetsFile = path.join(this.sourceDir, 'CMakePresets.json');

        if (!await fs.exists(mainListFile)) {
            if (await this.createCMakeListsFile(mainListFile) !== 0) {
                return -1;
            }
            log.info(localize('cmakelists.created', '[Quick Start] CmakeLists.txt created successfully.'));
        } else {
            log.info(localize('cmakelists.exists', '[Quick Start] A CmakeLists.txt already exists, continuing...'));
        }

        // By now, we have a valid CMakeLists.txt so move onto CMakePresets.json
        if (await fs.exists(mainPresetsFile)) {
            log.info(localize('cmakepresets.already.configured', '[Quick Start] A CMakePresets.json is already configured.'));
        } else {
            if (!await this.presetsController.selectConfigurePreset(true)) {
                await this.kitsController.setKitByName(SpecialKits.Unspecified);
                log.info(localize('cmakepresets.not.created', '[Quick Start] CMakePresets.json not created.'));
            } else {
                log.info(localize('cmakepresets.created', '[Quick Start] CMakePresets.json created successfully.'));
            }
        }

        // Regardless of the following configure return code,
        // we want full feature set view for the whole workspace.
        await enableFullFeatureSet(true);
        await this.doUseCMakePresetsChange();

        return (await this.configureInternal(ConfigureTrigger.quickStart, [], ConfigureType.Normal)).exitCode;
    }

    private async createCMakeListsFile(mainListFile: string): Promise<Number> {
        const projectName = await vscode.window.showInputBox({
            prompt: localize('new.project.name', 'Enter a name for the new project'),
            value: util.removeAllPatterns(path.basename(path.dirname(mainListFile)), [' ']),
            validateInput: (value: string): string => {
                if (!value.length) {
                    return localize('project.name.required', 'A project name is required');
                }
                if (value.includes(' ')) {
                    return localize('project.name.no.spaces', 'Project name cannot contain spaces');
                }
                return '';
            }
        });

        if (!projectName) {
            return -1;
        }

        const targetLang = (await vscode.window.showQuickPick([
            {
                label: 'C++',
                description: localize('create.cpp', 'Create a C++ project')
            },
            {
                label: 'C',
                description: localize('create.c', 'Create a C project')
            }
        ]));

        if (!targetLang) {
            return -1;
        }

        const targetType = await vscode.window.showQuickPick([
            {
                label: 'Executable',
                description: localize('create.executable', 'Create an executable')
            },
            {
                label: 'Library',
                description: localize('create.library', 'Create a library')
            }
        ]);

        if (!targetType) {
            return -1;
        }

        const addlOptions = (await vscode.window.showQuickPick([
            {
                label: 'CTest',
                description: localize('ctest.support', 'CTest support')
            },
            {
                label: 'CPack',
                description: localize('cpack.support', 'CPack support')
            }
        ], { canPickMany: true, placeHolder: localize('select.additional.options', 'Select additional options') }));

        // select current c/cpp files to add as targets, if any. If none, or none are selected, create a new one
        const files = await fs.readdir(this.sourceDir);
        const cppFiles = files.filter(file => path.extname(file) === '.cpp' || path.extname(file) === '.c');
        let selectedFiles: string[] = [];

        if (cppFiles.length > 0) {
            selectedFiles = await vscode.window.showQuickPick(cppFiles, {
                canPickMany: true,
                placeHolder: localize('select.cpp.files', 'Select targets to include in the CMakeLists.txt file')
            }) || [];
        }

        const type = targetType.label;
        const lang = targetLang.label;
        const langName = lang === "C++" ? "C CXX" : "C";
        const langExt = lang === "C++" ? "cpp" : "c";

        let failedToCreate = false;

        // Create start c/cpp file if none are selected
        if (selectedFiles.length === 0) {
            if (await this.createCppFile(projectName, langExt, type) !== 0) {
                void vscode.window.showErrorMessage(localize('create.file.failed', 'Failed to create a new {0} file. Add target to CMakeLists.txt.', langExt));
                failedToCreate = true;
            }
        }

        let init = [
            'cmake_minimum_required(VERSION 3.10.0)',
            `project(${projectName} VERSION 0.1.0 LANGUAGES ${langName})`,
            '\n'
        ].join('\n');

        if (!failedToCreate) {
            init += [
                type === 'Library' ? `add_library(${projectName} `
                    + (selectedFiles.length === 0 ? `${projectName}.${langExt}` : selectedFiles.join(' ')) + `)`
                    : `add_executable(${projectName} `
                    + (selectedFiles.length === 0 ? `main.${langExt}` : selectedFiles.join(' ')) + `)`,
                '\n'
            ].join('\n');
        }

        if (addlOptions?.some(option => option.label === 'CTest')) {
            init += [
                'include(CTest)',
                'enable_testing()',
                '\n'
            ].join('\n');
        }

        if (addlOptions?.some(option => option.label === 'CPack')) {
            init += [
                'set(CPACK_PROJECT_NAME ${PROJECT_NAME})',
                'set(CPACK_PROJECT_VERSION ${PROJECT_VERSION})',
                'include(CPack)',
                ''
            ].join('\n');
        }

        await fs.writeFile(mainListFile, init);
        const doc = await vscode.workspace.openTextDocument(mainListFile);
        await vscode.window.showTextDocument(doc);

        return 0;
    }

    /**
     * Creates a hello world C++ or C file in the source directory
     */
    private async createCppFile(fileName: string, langExt: string, projType: string): Promise<Number> {
        if (projType === 'Library') {
            if (!(await fs.exists(path.join(this.sourceDir, `${fileName}.${langExt}`)))) {
                await fs.writeFile(path.join(this.sourceDir, `${fileName}.${langExt}`),
                    (langExt === "cpp" ?
                        ([
                            '#include <iostream>',
                            '',
                            'void say_hello(){',
                            `    std::cout << "Hello, from ${fileName}!\\n";`,
                            '}',
                            ''
                        ]) :
                        ([
                            '#include <stdio.h>',
                            '',
                            'void say_hello(){',
                            `    printf("Hello, from ${fileName}!\\n");`,
                            '}',
                            ''
                        ])).join('\n'));
                return 0;
            }
        } else if (projType === 'Executable') {
            if (!(await fs.exists(path.join(this.sourceDir, `main.${langExt}`)))) {
                await fs.writeFile(path.join(this.sourceDir, `main.${langExt}`),
                    (langExt === "cpp" ?
                        ([
                            '#include <iostream>',
                            '',
                            'int main(int, char**){',
                            `    std::cout << "Hello, from ${fileName}!\\n";`,
                            '}',
                            ''
                        ]) :
                        ([
                            '#include <stdio.h>',
                            '',
                            'int main(int, char**){',
                            `    printf("Hello, from ${fileName}!\\n");`,
                            '}',
                            ''
                        ])
                    ).join('\n'));
                return 0;
            }
        }
        return -1;
    }

    /**
     * Implementation of `cmake.resetState`
     */
    async resetState() {
        await this.workspaceContext.state.reset(this.folderName, this.isMultiProjectFolder);
    }

    // Don't get this from the driver. Source dir is required to evaluate presets.
    // Presets contain generator info. Generator info is required for server api.
    private _sourceDir = '';
    get sourceDir() {
        return this._sourceDir;
    }

    async setSourceDir(sourceDir: string) {
        this._sourceDir = sourceDir;
        this.cmakeListsExists = await fs.exists(path.join(this._sourceDir, "CMakeLists.txt"));
    }

    private cmakeListsExists: boolean = false;
    hasCMakeLists(): boolean {
        return this.cmakeListsExists;
    }

    get mainListFile() {
        const drv = this.getCMakeDriverInstance();

        return drv.then(d => {
            if (!d) {
                return '';
            }
            return d.mainListFile;
        });
    }

    get binaryDir() {
        const drv = this.getCMakeDriverInstance();

        return drv.then(d => {
            if (!d) {
                return '';
            }
            return d.binaryDir;
        });
    }

    get cachePath() {
        const drv = this.getCMakeDriverInstance();

        return drv.then(d => {
            if (!d) {
                return '';
            }
            return d.cachePath;
        });
    }

    get targets() {
        const drv = this.getCMakeDriverInstance();

        return drv.then(d => {
            if (!d) {
                return [];
            }
            return d.targets;
        });
    }

    get executableTargets() {
        const drv = this.getCMakeDriverInstance();

        return drv.then(d => {
            if (!d) {
                return [];
            }
            return d.executableTargets;
        });
    }

    async jumpToCacheFile() {
        // Do nothing.
        return null;
    }

    async setBuildType() {
        // Do nothing
        return -1;
    }

    async selectEnvironments() {
        return null;
    }

    async getExpansionOptions(): Promise<ExpansionOptions> {
        const workspaceFolder: string = this.workspaceContext.folder.uri.fsPath;
        return {
            vars: {
                buildKit: '${buildKit}',
                buildType: '${buildType}',
                buildKitVendor: '${buildKitVendor}',
                buildKitTriple: '${buildKitTriple}',
                buildKitVersion: '${buildKitVersion}',
                buildKitHostOs: '${buildKitVendor}',
                buildKitTargetOs: '${buildKitTargetOs}',
                buildKitTargetArch: '${buildKitTargetArch}',
                buildKitVersionMajor: '${buildKitVersionMajor}',
                buildKitVersionMinor: '${buildKitVersionMinor}',
                generator: '${generator}',
                userHome: paths.userHome,
                workspaceFolder: workspaceFolder,
                workspaceFolderBasename: path.basename(workspaceFolder),
                sourceDir: this.sourceDir,
                workspaceHash: '${workspaceHash}',
                workspaceRoot: this.workspaceContext.folder.uri.fsPath,
                workspaceRootFolderName: path.basename(workspaceFolder)
            }
        };
    }

    async getExpandedAdditionalKitFiles(): Promise<string[]> {
        const opts: ExpansionOptions = await this.getExpansionOptions();
        return expandStrings(this.workspaceContext.config.additionalKits, opts);
    }

    async sendFileTypeTelemetry(uri: vscode.Uri): Promise<void> {
        const filePath = util.platformNormalizePath(uri.fsPath);
        const sourceDirectory = util.platformNormalizePath(this.sourceDir);
        // "outside" evaluates whether the modified cmake file belongs to the project.
        let outside: boolean = true;
        let fileType: string | undefined;
        if (filePath.endsWith("cmakelists.txt")) {
            fileType = "CMakeLists";

            // The CMakeLists.txt belongs to the project only if sourceDirectory points to it.
            if (filePath === path.join(sourceDirectory, "cmakelists.txt")) {
                outside = false;
            }
        } else if (filePath.endsWith("cmakecache.txt")) {
            fileType = "CMakeCache";
            const binaryDirectory = util.platformNormalizePath(await this.binaryDir);

            // The CMakeCache.txt belongs to the project only if binaryDirectory points to it.
            if (filePath === path.join(binaryDirectory, "cmakecache.txt")) {
                outside = false;
            }
        } else if (filePath.endsWith(".cmake")) {
            fileType = ".cmake";
            const binaryDirectory = util.platformNormalizePath(await this.binaryDir);

            // Instead of parsing how and from where a *.cmake file is included or imported
            // let's consider one inside the project if it's in the workspace folder (single-project),
            // sourceDirectory or binaryDirectory.
            if ((!this.isMultiProjectFolder && filePath.startsWith(util.platformNormalizePath(this.folderPath))) ||
                filePath.startsWith(sourceDirectory) ||
                filePath.startsWith(binaryDirectory)) {
                outside = false;
            }
        }

        if (fileType) {
            telemetry.logEvent("cmakeFileWrite", { filetype: fileType, outsideActiveFolder: outside.toString() });
        }
    }

    async getDiagnostics(): Promise<DiagnosticsConfiguration> {
        try {
            const drv = await this.getCMakeDriverInstance();
            if (drv) {
                return drv.getDiagnostics();
            }
        } catch {
        }
        return {
            folder: (this.isMultiProjectFolder) ? this.sourceDir : this.workspaceFolder.uri.fsPath || "",
            cmakeVersion: "unknown",
            configured: false,
            generator: "unknown",
            usesPresets: false,
            compilers: {}
        };
    }

    async getSettingsDiagnostics(): Promise<DiagnosticsSettings> {
        try {
            const drv = await this.getCMakeDriverInstance();
            if (drv) {
                return {
                    communicationMode: drv.config.cmakeCommunicationMode,
                    useCMakePresets: drv.config.useCMakePresets,
                    configureOnOpen: drv.config.configureOnOpen
                };
            }
        } catch {
        }
        return {
            communicationMode: 'automatic',
            useCMakePresets: 'auto',
            configureOnOpen: true
        };
    }

    get onUseCMakePresetsChanged() {
        return this.onUseCMakePresetsChangedEmitter.event;
    }

    public hideBuildButton: boolean = false;
    public hideDebugButton: boolean = false;
    public hideLaunchButton: boolean = false;

    doStatusChange(options: OptionConfig) {
        this.hideBuildButton = (options?.advanced?.build?.statusBarVisibility === "hidden" && options?.advanced?.build?.projectStatusVisibility === "hidden") ? true : false;
        this.hideDebugButton = (options?.advanced?.debug?.statusBarVisibility === "hidden" && options?.advanced?.debug?.projectStatusVisibility === "hidden") ? true : false;
        this.hideLaunchButton = (options?.advanced?.launch?.statusBarVisibility === "hidden" && options?.advanced?.launch?.projectStatusVisibility === "hidden") ? true : false;
    }
}

export default CMakeProject;
