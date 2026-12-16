/* eslint-disable no-unused-expressions */
/**
 * Extension startup/teardown
 */

'use strict';

import * as path from 'path';
import * as vscode from 'vscode';
import * as cpt from 'vscode-cpptools';
import * as nls from 'vscode-nls';
import * as api from 'vscode-cmake-tools';
import { CMakeCache } from '@cmt/cache';
import { CMakeProject, ConfigureType, ConfigureTrigger, DiagnosticsConfiguration, DiagnosticsSettings } from '@cmt/cmakeProject';
import { ConfigurationReader, getSettingsChangePromise, TouchBarConfig } from '@cmt/config';
import { CMakeDriver, CMakePreconditionProblems, ConfigureResult, ConfigureResultType } from '@cmt/drivers/cmakeDriver';
import { CppConfigurationProvider, DiagnosticsCpptools } from '@cmt/cpptools';
import { ProjectController, AfterAcknowledgeFolderType} from '@cmt/projectController';

import {
    SpecialKits,
    USER_KITS_FILEPATH,
    findCLCompilerPath,
    scanForKitsIfNeeded
} from '@cmt/kits/kit';
import { KitsController } from '@cmt/kits/kitsController';
import * as logging from '@cmt/logging';
import { fs } from '@cmt/pr';
import { FireNow, FireLate } from '@cmt/prop';
import rollbar from '@cmt/rollbar';
import { StateManager } from './state';
import { cmakeTaskProvider, CMakeTaskProvider } from '@cmt/cmakeTaskProvider';
import * as telemetry from '@cmt/telemetry';
import { ProjectOutline, ProjectNode, TargetNode, SourceFileNode, WorkspaceFolderNode, BaseNode, DirectoryNode, CTestTestNode } from '@cmt/ui/projectOutline/projectOutline';
import { BookmarksProvider, BookmarkNode } from '@cmt/ui/bookmarks';
import { DevToolsNotification } from '@cmt/ui/devToolsNotification';
import { shouldShowInitializingView, isDefinitivelyAbsentError } from '@cmt/activation';
import * as util from '@cmt/util';
import { ProgressHandle, DummyDisposable, reportProgress, runCommand } from '@cmt/util';
import { DEFAULT_VARIANTS } from '@cmt/kits/variant';
import { expandString, KitContextVars } from '@cmt/expand';
import paths from '@cmt/paths';
import { platform } from 'os';
import { CMakeToolsApiImpl } from '@cmt/api';
import { DirectoryContext } from '@cmt/workspace';
import { ProjectStatus } from '@cmt/ui/projectStatus';
import { PinnedCommands } from '@cmt/ui/pinnedCommands';
import { TestCodeLensProvider } from './ui/testCodeLensProvider';
import { StatusBar } from '@cmt/status';
import { DebugAdapterNamedPipeServerDescriptorFactory } from '@cmt/debug/cmakeDebugger/debugAdapterNamedPipeServerDescriptorFactory';
import { getCMakeExecutableInformation } from '@cmt/cmakeExecutable';
import { DebuggerInformation, getDebuggerPipeName } from '@cmt/debug/cmakeDebugger/debuggerConfigureDriver';
import { DebugConfigurationProvider, DynamicDebugConfigurationProvider } from '@cmt/debug/cmakeDebugger/debugConfigurationProvider';
import { deIntegrateTestExplorer, CTestLaunchConfigurationProvider } from "@cmt/ctest";
import collections from '@cmt/diagnostics/collections';
import { LanguageServiceData } from './languageServices/languageServiceData';
import { CMakeListsModifier } from './cmakeListsModifier';

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();
let taskProvider: vscode.Disposable;
let pinnedCommands: PinnedCommands;

const log = logging.createLogger('extension');

const multiProjectModeKey = 'cmake:multiProject';
const initializingContextKey = 'cmake:isInitializing';
export const hideLaunchCommandKey = 'cmake:hideLaunchCommand';
export const hideDebugCommandKey = 'cmake:hideDebugCommand';
export const hideBuildCommandKey = 'cmake:hideBuildCommand';

/**
 * Friendly display names for known vendor extensions. Used to show a nicer
 * progress message (e.g., "Waiting for STM32Cube for VS Code..." instead of
 * "Waiting for stmicroelectronics.stm32-vscode-extension...").
 * Extensions not in this map fall back to their raw ID.
 */
const vendorExtensionLabels: ReadonlyMap<string, string> = new Map([
    ['stmicroelectronics.stm32-vscode-extension', 'STM32Cube for VS Code'],
    ['espressif.esp-idf-extension', 'ESP-IDF'],
    ['NXPSemiconductors.mcuxpresso', 'MCUXpresso'],
    ['nordic-semiconductor.nrf-connect', 'nRF Connect']
]);

/**
 * Check if any extension ID from the given list is currently installed.
 * Returns the friendly display name of the first match, or undefined if none.
 */
function getInstalledVendorHint(vendorIds: string[]): string | undefined {
    for (const id of vendorIds) {
        if (vscode.extensions.getExtension(id)) {
            return vendorExtensionLabels.get(id) ?? id;
        }
    }
    return undefined;
}

/** Maximum number of retries when CMake is not found during configure-on-open. */
const cmakeNotFoundMaxRetries = 4;
/** Delay sequence (in ms) between retries — exponential backoff. */
const cmakeNotFoundRetryDelaysMs: readonly number[] = [2000, 4000, 8000, 16000];

/**
 * The global extension manager. There is only one of these, even if multiple
 * backends.
 */
export let extensionManager: ExtensionManager | null = null;

type RunCMakeCommand = (project: CMakeProject) => Thenable<any>;
type QueryCMakeProject = (project: CMakeProject) => Thenable<string | string[] | null>;
type FolderTargetNameArgsType = vscode.WorkspaceFolder | string | { folder?: vscode.WorkspaceFolder | string; targetName?: string };

interface Diagnostics {
    os: string;
    vscodeVersion: string;
    cmtVersion: string;
    configurations: DiagnosticsConfiguration[];
    settings: DiagnosticsSettings[];
    cpptoolsIntegration: DiagnosticsCpptools;
}

interface ExtensionActiveCommandsInfo {
    contextUsed: {[key: string]: any};
    extensionActiveCommands: string [];
}

/**
 * A class to manage the extension.
 * This is the true "singleton" of the extension. It acts as the glue between
 * the lower layers and the VSCode UX. When a user presses a button to
 * necessitate user input, this class acts as intermediary and will send
 * important information down to the lower layers.
 */
export class ExtensionManager implements vscode.Disposable {
    constructor(public readonly extensionContext: vscode.ExtensionContext) {
        telemetry.activate(extensionContext);
        this.api = new CMakeToolsApiImpl(this);
        // Wire bookmarks to resolve TargetNodes from the outline using stable IDs
        this.bookmarksProvider.setTargetResolver((id: string) => this.projectOutline.findTargetNodeById(id));
        this.projectOutline.setBookmarksProvider(this.bookmarksProvider);
    }

    private contextValues: {[key: string]: any} = {};
    private extensionActiveCommandsInfo: ExtensionActiveCommandsInfo | null = null;
    private localizedStrings: {[key: string]: string} = {};
    /**
     * Whether the automatic workspace-open flow should prompt the given project
     * without stealing the user's quick pick (#5000). The state lives on the
     * project itself so it is scoped per folder: one folder clearing it (for
     * example because its notification was already shown) must not affect any
     * other folder that is still starting up. Applies only to automatic
     * prompts; explicit user actions (CMake: Configure, status bar, palette)
     * always show the regular modal picker.
     */
    private shouldNotifyInsteadOfPrompt(project: CMakeProject): boolean {
        return project.isStartupPromptSuppressed();
    }
    private onDidChangeActiveTextEditorSub: vscode.Disposable = new DummyDisposable();
    private readonly extensionActiveCommandsEmitter = new vscode.EventEmitter<void>();
    private readonly workspaceConfig: ConfigurationReader = ConfigurationReader.create();
    private readonly CMAKE_LANGUAGE = "cmake";
    private readonly CMAKE_SELECTOR: vscode.DocumentSelector = [
        { language: this.CMAKE_LANGUAGE, scheme: "file" },
        { language: this.CMAKE_LANGUAGE, scheme: "untitled" }
    ];
    private languageServicesDisposables: vscode.Disposable[] = [];
    private languageServiceData?: LanguageServiceData;

    private updateTouchBarVisibility(config: TouchBarConfig) {
        const touchBarVisible = config.visibility === "default";
        void setContextAndStore("cmake:enableTouchBar", touchBarVisible);
        void setContextAndStore("cmake:enableTouchBar.build", touchBarVisible && !(config.advanced?.build === "hidden"));
        void setContextAndStore("cmake:enableTouchBar.configure", touchBarVisible && !(config.advanced?.configure === "hidden"));
        void setContextAndStore("cmake:enableTouchBar.debug", touchBarVisible && !(config.advanced?.debug === "hidden"));
        void setContextAndStore("cmake:enableTouchBar.launch", touchBarVisible && !(config.advanced?.launch === "hidden"));
    }
    /**
     * Second-phase async init
     */
    public async init() {
        if (this.workspaceConfig.enableLanguageServices) {
            this.enableLanguageServices();
            this.workspaceConfig.onChange('enableLanguageServices', (value) => {
                if (value) {
                    this.enableLanguageServices();
                } else {
                    this.disposeLanguageServices();
                    telemetry.logEvent('disableLanguageServices');
                }
            });
        }
        this.workspaceConfig.onChange('languageServerOnlyMode', async () => {
            await updateFullFeatureSet();
        });

        this.updateTouchBarVisibility(this.workspaceConfig.touchbar);
        this.workspaceConfig.onChange('touchbar', config => this.updateTouchBarVisibility(config));

        let cmakePath = this.workspaceConfig.rawCMakePath;
        if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0]) {
            const workspaceContext = DirectoryContext.createForDirectory(vscode.workspace.workspaceFolders[0], new StateManager(this.extensionContext, vscode.workspace.workspaceFolders[0]));
            cmakePath = await workspaceContext.getCMakePath() || '';
        }
        // initialize the state of the cmake exe
        await getCMakeExecutableInformation(cmakePath, this.workspaceConfig, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);

        await util.setContextValue("cmake:testExplorerIntegrationEnabled", this.workspaceConfig.testExplorerIntegrationEnabled);
        if (this.workspaceConfig.testExplorerIntegrationEnabled) {
            this.extensionContext.subscriptions.push(
                vscode.languages.registerCodeLensProvider(
                    [{ language: 'cpp', scheme: 'file' }, { language: 'c', scheme: 'file' }, { language: 'cmake', scheme: 'file' }],
                    new TestCodeLensProvider(this.projectController)
                )
            );
        }
        this.workspaceConfig.onChange("ctest", async (value) => {
            await util.setContextValue("cmake:testExplorerIntegrationEnabled", value.testExplorerIntegrationEnabled);
            if (!value.testExplorerIntegrationEnabled) {
                // Dynamically de-integrate the test explorer.
                deIntegrateTestExplorer();
            } else {
                // Attempt to refresh the tests when dynamically re-integrating the test explorer.
                await getActiveProject()?.refreshTests();
                // Re-register CodeLens provider when test explorer is re-enabled
                this.extensionContext.subscriptions.push(
                    vscode.languages.registerCodeLensProvider(
                        [{ language: 'cpp', scheme: 'file' }, { language: 'c', scheme: 'file' }, { language: 'cmake', scheme: 'file' }],
                        new TestCodeLensProvider(this.projectController)
                    )
                );
            }
        });

        this.onDidChangeActiveTextEditorSub = vscode.window.onDidChangeActiveTextEditor(e => this.onDidChangeActiveTextEditor(e), this);

        this.projectController.onAfterAcknowledgeFolder(async (obj: AfterAcknowledgeFolderType) => {
            const folder: vscode.WorkspaceFolder = obj.folderProjectType.folder;
            if (obj.isInitial) {
                if (this.projectController.numOfWorkspaceFolders === 1) {
                    // First folder added
                    await this.updateActiveProject(folder);
                } else {
                    await this.initActiveProject();
                }
            }
            await setContextAndStore(multiProjectModeKey, this.projectController.hasMultipleProjects);
            this.projectOutline.addFolder(folder);
            if (this.codeModelUpdateSubs.get(folder.uri.fsPath)) {
                this.codeModelUpdateSubs.get(folder.uri.fsPath)?.forEach(sub => sub.dispose());
                this.codeModelUpdateSubs.delete(folder.uri.fsPath);
            }
            const subs: vscode.Disposable[] = [];
            for (const project of obj.folderProjectType.projects) {
                project.addTestExplorerRoot(project.folderPath);
                subs.push(project.onCodeModelChanged(FireLate, () => this.updateCodeModel(project)));
                subs.push(project.onTargetNameChanged(FireLate, () => this.updateCodeModel(project)));
                subs.push(project.onLaunchTargetNameChanged(FireLate, () => this.updateCodeModel(project)));
                subs.push(project.onActiveBuildPresetChanged(FireLate, () => this.updateCodeModel(project)));
                subs.push(project.workspaceContext.config.onChange('outlineViewType', () => this.updateCodeModel(project)));
                subs.push(project.cTestController.onTestsChanged(() => this.updateTestsInOutline(project)));
                this.codeModelUpdateSubs.set(project.folderPath, subs);
                rollbar.takePromise('Post-folder-open', { folder: folder, project: project }, this.postWorkspaceOpen(project));
            }
        });

        this.projectController.onBeforeIgnoreFolder(async projects => {
            for (const project of projects) {
                project.removeTestExplorerRoot(project.folderPath);
            }
        });

        this.projectController.onAfterIgnoreFolder(async folder => {
            console.assert((vscode.workspace.workspaceFolders === undefined && this.projectController.numOfWorkspaceFolders === 0) ||
                (vscode.workspace.workspaceFolders !== undefined && vscode.workspace.workspaceFolders.length === this.projectController.numOfWorkspaceFolders));
            this.codeModelUpdateSubs.get(folder.uri.fsPath)?.forEach(sub => sub.dispose());
            this.codeModelUpdateSubs.delete(folder.uri.fsPath);
            const workspaceFolders = this.projectController.getCMakeFoldersWithProject();
            if (workspaceFolders.length === 0) {
                await this.updateActiveProject(undefined);
            } else {
                if (this.activeFolderPath() === folder.uri.fsPath) {
                    await this.updateActiveProject(workspaceFolders[0]);
                } else {
                    this.setupSubscriptions();
                }
                await setContextAndStore(multiProjectModeKey, this.projectController.hasMultipleProjects);
                // Update the full/partial view of the workspace by verifying if after the folder removal
                // it still has at least one CMake project.
                await updateFullFeatureSet();
            }

            this.projectOutline.removeFolder(folder);
        });

        this.workspaceConfig.onChange('autoSelectActiveFolder', v => {
            if (this.projectController.hasMultipleProjects) {
                telemetry.logEvent('configChanged.autoSelectActiveFolder', { autoSelectActiveFolder: `${v}` });
            }
            this.statusBar.setAutoSelectActiveProject(v);
        });
        this.workspaceConfig.onChange('options', v => {
            telemetry.logEvent('configChanged.options', {
                statusBarVisibility: `${v.statusBarVisibility}`,
                advanced_configure_projectStatusVisibility: `${v.advanced?.configure?.projectStatusVisibility}`,
                advanced_configurePreset_statusBarVisibility: `${v.advanced?.configurePreset?.statusBarVisibility}`,
                advanced_configurePreset_statusBarLength: `${v.advanced?.configurePreset?.statusBarLength}`,
                advanced_buildPreset_statusBarVisibility: `${v.advanced?.buildPreset?.statusBarVisibility}`,
                advanced_buildPreset_statusBarLength: `${v.advanced?.buildPreset?.statusBarLength}`,
                advanced_testPreset_statusBarVisibility: `${v.advanced?.testPreset?.statusBarVisibility}`,
                advanced_testPreset_statusBarLength: `${v.advanced?.testPreset?.statusBarLength}`,
                advanced_packagePreset_statusBarVisibility: `${v.advanced?.packagePreset?.statusBarVisibility}`,
                advanced_packagePreset_statusBarLength: `${v.advanced?.packagePreset?.statusBarLength}`,
                advanced_workflowPreset_statusBarVisibility: `${v.advanced?.workflowPreset?.statusBarVisibility}`,
                advanced_workflowPreset_statusBarLength: `${v.advanced?.workflowPreset?.statusBarLength}`,
                advanced_kit_statusBarVisibility: `${v.advanced?.kit?.statusBarVisibility}`,
                advanced_kit_statusBarLength: `${v.advanced?.kit?.statusBarLength}`,
                advanced_variant_statusBarVisibility: `${v.advanced?.variant?.statusBarVisibility}`,
                advanced_folder_statusBarVisibility: `${v.advanced?.folder?.statusBarVisibility}`,
                advanced_folder_statusBarLength: `${v.advanced?.folder?.statusBarLength}`,
                advanced_folder_projectStatusVisibility: `${v.advanced?.folder?.projectStatusVisibility}`,
                advanced_buildTarget_statusBarVisibility: `${v.advanced?.buildTarget?.statusBarVisibility}`,
                advanced_buildTarget_statusBarLength: `${v.advanced?.buildTarget?.statusBarLength}`,
                advanced_build_statusBarVisibility: `${v.advanced?.build?.statusBarVisibility}`,
                advanced_build_projectStatusVisibility: `${v.advanced?.build?.projectStatusVisibility}`,
                advanced_launchTarget_statusBarVisibility: `${v.advanced?.launchTarget?.statusBarVisibility}`,
                advanced_launchTarget_statusBarLength: `${v.advanced?.launchTarget?.statusBarLength}`,
                advanced_debug_statusBarVisibility: `${v.advanced?.debug?.statusBarVisibility}`,
                advanced_debug_projectStatusVisibility: `${v.advanced?.debug?.projectStatusVisibility}`,
                advanced_launch_statusBarVisibility: `${v.advanced?.launch?.statusBarVisibility}`,
                advanced_launch_projectStatusVisibility: `${v.advanced?.launch?.projectStatusVisibility}`,
                advanced_ctest_statusBarVisibility: `${v.advanced?.ctest?.statusBarVisibility}`,
                advanced_ctest_statusBarLength: `${v.advanced?.ctest?.statusBarLength}`,
                advanced_ctest_color: `${v.advanced?.ctest?.color}`,
                advanced_ctest_projectStatusVisibility: `${v.advanced?.ctest?.projectStatusVisibility}`,
                advanced_cpack_statusBarVisibility: `${v.advanced?.cpack?.statusBarVisibility}`,
                advanced_cpack_statusBarLength: `${v.advanced?.cpack?.statusBarLength}`,
                advanced_cpack_color: `${v.advanced?.cpack?.color}`,
                advanced_cpack_projectStatusVisibility: `${v.advanced?.cpack?.projectStatusVisibility}`,
                advanced_workflow_statusBarVisibility: `${v.advanced?.workflow?.statusBarVisibility}`,
                advanced_workflow_statusBarLength: `${v.advanced?.workflow?.statusBarLength}`,
                advanced_workflow_color: `${v.advanced?.workflow?.color}`,
                advanced_workflow_projectStatusVisibility: `${v.advanced?.workflow?.projectStatusVisibility}`
            });
        });
        this.workspaceConfig.onChange('additionalCompilerSearchDirs', async _ => {
            KitsController.additionalCompilerSearchDirs = await this.getAdditionalCompilerDirs();
        });
        this.workspaceConfig.onChange('mingwSearchDirs', async _ => { // Deprecated in 1.14, replaced by additionalCompilerSearchDirs, but kept for backwards compatibility
            KitsController.additionalCompilerSearchDirs = await this.getAdditionalCompilerDirs();
        });
        KitsController.additionalCompilerSearchDirs = await this.getAdditionalCompilerDirs();

        let isMultiProject = false;
        if (vscode.workspace.workspaceFolders) {
            await this.projectController.loadAllFolders();
            isMultiProject = this.projectController.hasMultipleProjects;
            await setContextAndStore(multiProjectModeKey, isMultiProject);
            if (this.workspaceConfig.autoSelectActiveFolder && isMultiProject) {
                this.statusBar.setAutoSelectActiveProject(true);
            }
            await this.initActiveProject();
        }
        const isFullyActivated: boolean = this.workspaceHasAtLeastOneProject() && !this.workspaceConfig.languageServerOnlyMode;
        await enableFullFeatureSet(isFullyActivated);

        const telemetryProperties: telemetry.Properties = {
            isMultiRoot: `${this.projectController.hasMultipleRoots}`,
            hasMultiProject: `${this.projectController.hasMultipleProjectsInOneFolder}`,
            isFullyActivated: `${isFullyActivated}`
        };
        if (isMultiProject) {
            telemetryProperties['autoSelectActiveFolder'] = `${this.workspaceConfig.autoSelectActiveFolder}`;
        }
        telemetryProperties['enableLanguageServices'] = `${this.workspaceConfig.enableLanguageServices}`;
        telemetryProperties['excludedFoldersCount'] = `${this.workspaceConfig.exclude.length}`;
        telemetry.sendOpenTelemetry(telemetryProperties);

        // do these last
        this.localizedStrings = await util.getExtensionLocalizedPackageJson();
        this.setExtensionActiveCommands();
    }

    public getWorkspaceConfig() {
        return this.workspaceConfig;
    }

    public updateContextValues(key: string, value: string) {
        this.contextValues[key] = value;

        // contextvalues have changed so update active extension commands.
        if (this.extensionActiveCommandsInfo && (!this.extensionActiveCommandsInfo.contextUsed.hasOwnProperty(key) || this.extensionActiveCommandsInfo.contextUsed[key] !== value)) {
            this.setExtensionActiveCommands();
            this.extensionActiveCommandsEmitter.fire();
        }
    }

    public onExtensionActiveCommandsChanged(listener: () => any, thisObject: any | null) {
        this.extensionActiveCommandsEmitter.event(listener, thisObject);
    }

    get extensionActiveCommands(): string[] {
        return this.extensionActiveCommandsInfo ? this.extensionActiveCommandsInfo.extensionActiveCommands : [];
    }

    get extensionLocalizedStrings(): {[key: string]: string} {
        return this.localizedStrings;
    }

    public setExtensionActiveCommands() {
        this.extensionActiveCommandsInfo  = { contextUsed: this.contextValues ? {...this.contextValues} : {}, extensionActiveCommands: this.contextValues ? util.thisExtensionActiveCommands(this.contextValues) : [] } as ExtensionActiveCommandsInfo;
    }

    public showStatusBar(fullFeatureSet: boolean) {
        this.statusBar.setVisible(fullFeatureSet);
    }

    public getStatusBar(): StatusBar {
        return this.statusBar;
    }

    /**
     * Create a new extension manager instance. There must only be one!
     * @param ctx The extension context
     */
    static async create(ctx: vscode.ExtensionContext) {
        const inst = new ExtensionManager(ctx);
        return inst;
    }
    /**
     * The project status view controller
     */
    projectStatus = new ProjectStatus();

    // NOTE: (from sidebar) The project controller manages all the projects in the workspace
    public readonly projectController = new ProjectController(this.extensionContext, this.projectStatus, this.workspaceConfig);
    /**
     * The status bar controller
     */
    private readonly statusBar = new StatusBar(this.workspaceConfig);
    // Subscriptions for status bar items:
    private statusMessageSub: vscode.Disposable = new DummyDisposable();
    private targetNameSub: vscode.Disposable = new DummyDisposable();
    private buildTypeSub: vscode.Disposable = new DummyDisposable();
    private launchTargetSub: vscode.Disposable = new DummyDisposable();
    private projectSubscriptions: vscode.Disposable[] = [
        this.targetNameSub,
        this.launchTargetSub
    ];
    private ctestEnabledSub: vscode.Disposable = new DummyDisposable();
    private isBusySub: vscode.Disposable = new DummyDisposable();
    private activeConfigurePresetSub: vscode.Disposable = new DummyDisposable();
    private activeBuildPresetSub: vscode.Disposable = new DummyDisposable();
    private activeTestPresetSub: vscode.Disposable = new DummyDisposable();
    private activePackagePresetSub: vscode.Disposable = new DummyDisposable();
    private activeWorkflowPresetSub: vscode.Disposable = new DummyDisposable();
    private enableLanguageServicesSub: vscode.Disposable = new DummyDisposable();

    // Watch the code model so that we may update the tree view
    // <fspath, sub>
    private readonly codeModelUpdateSubs = new Map<string, vscode.Disposable[]>();

    /**
     * The project outline tree data provider
     */
    private readonly projectOutline = new ProjectOutline();
    private readonly projectOutlineTreeView = vscode.window.createTreeView('cmake.outline', {
        treeDataProvider: this.projectOutline,
        showCollapseAll: true
    });

    /**
     * The bookmarks tree data provider
     */
    private readonly bookmarksProvider = new BookmarksProvider(this.extensionContext);
    private readonly bookmarksTreeView = vscode.window.createTreeView('cmake.bookmarks', {
        treeDataProvider: this.bookmarksProvider,
        showCollapseAll: false
    });

    /**
     * Automatic modifier of CMakeLists.txt files
     */
    private readonly cmakeListsModifier = new CMakeListsModifier();

    /**
     * CppTools project configuration provider. Tells cpptools how to search for
     * includes, preprocessor defs, etc.
     */
    private readonly configProvider = new CppConfigurationProvider();
    private cppToolsAPI?: cpt.CppToolsApi;
    private configProviderRegistered?: boolean = false;

    private enableLanguageServices() {
        // Defensive guard against duplicate registrations if this is called
        // more than once (e.g. via the enableLanguageServices onChange handler).
        this.disposeLanguageServices();

        // Construct the provider synchronously; the bundled language-service
        // data is loaded on first hover/completion rather than during
        // activation. Register the providers and language configuration
        // immediately so language services work without blocking activation on
        // any asset I/O.
        const languageServices = LanguageServiceData.create(() => {
            log.error(
                localize(
                    "language.service.failed",
                    "Failed to initialize language services"
                )
            );
        });
        this.languageServiceData = languageServices;
        this.languageServicesDisposables.push(vscode.languages.registerHoverProvider(
            this.CMAKE_SELECTOR,
            languageServices
        ));
        this.languageServicesDisposables.push(vscode.languages.registerCompletionItemProvider(
            this.CMAKE_SELECTOR,
            languageServices
        ));
        this.languageServicesDisposables.push(vscode.languages.setLanguageConfiguration(
            this.CMAKE_LANGUAGE,
            {
                indentationRules: {
                    // ^(.*\*/)?\s*\}.*$
                    decreaseIndentPattern: /^(.*\*\/)?\s*\}.*$/,
                    // ^.*\{[^}"']*$
                    increaseIndentPattern: /^.*\{[^}"']*$/
                },
                wordPattern:
                    /(-?\d*\.\d\w*)|([^\`\~\!\@\#\%\^\&\*\(\)\-\=\+\[\{\]\}\\\|\;\:\'\"\,\.\<\>\/\?\s]+)/g,
                comments: {
                    lineComment: "#"
                },
                brackets: [
                    ["{", "}"],
                    ["(", ")"]
                ],

                __electricCharacterSupport: {
                    brackets: [
                        {
                            tokenType: "delimiter.curly.ts",
                            open: "{",
                            close: "}",
                            isElectric: true
                        },
                        {
                            tokenType: "delimiter.square.ts",
                            open: "[",
                            close: "]",
                            isElectric: true
                        },
                        {
                            tokenType: "delimiter.paren.ts",
                            open: "(",
                            close: ")",
                            isElectric: true
                        }
                    ]
                },

                __characterPairSupport: {
                    autoClosingPairs: [
                        { open: "{", close: "}" },
                        { open: "(", close: ")" },
                        { open: '"', close: '"', notIn: ["string"] }
                    ]
                }
            }
        ));
    }

    private disposeLanguageServices() {
        this.languageServiceData?.dispose();
        this.languageServiceData = undefined;
        this.languageServicesDisposables.forEach(sub => sub.dispose());
        this.languageServicesDisposables = [];
    }

    private getWorkspaceFolder(folder?: vscode.WorkspaceFolder | string): vscode.WorkspaceFolder | undefined {
        if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length === 1) {
            // We don't want to break existing setup for single root projects.
            return vscode.workspace.workspaceFolders[0];
        }
        if (util.isString(folder)) {
            // Expected schema is file...
            return vscode.workspace.getWorkspaceFolder(vscode.Uri.file(folder as string));
        }
        const workspaceFolder = folder as vscode.WorkspaceFolder;
        if (util.isNullOrUndefined(folder) || util.isNullOrUndefined(workspaceFolder.uri)) {
            return this.activeCMakeWorkspaceFolder();
        }
        return workspaceFolder;
    }

    /**
     * Ensure that there is an active kit or configure preset for the current CMakeProject.
     *
     * @returns `false` if there is not active CMakeProject, or it has no active kit
     * and the user cancelled the kit selection dialog.
     */
    private async ensureActiveConfigurePresetOrKit(cmakeProject?: CMakeProject, reconfigureAfterSelection: boolean = true): Promise<boolean> {
        if (!cmakeProject) {
            cmakeProject = this.getActiveProject();
        }
        if (!cmakeProject) {
            // No CMakeProject. Probably no workspace open.
            return false;
        }

        if (cmakeProject.useCMakePresets) {
            if (cmakeProject.configurePreset) {
                return true;
            }
            // During workspace-open auto-prompts we must not pop the modal picker, since
            // that would cancel whatever quick pick the user or another extension opened
            // during activation (#5000). Surface the need via a non-modal notification
            // and let the user invoke the manual command from the button or the status
            // bar / palette. The notification is fire-and-forget so it cannot block
            // whatever called us.
            if (this.shouldNotifyInsteadOfPrompt(cmakeProject)) {
                void this.notifyMissingConfigurePreset(cmakeProject);
                return false;
            }
            const didChoosePreset = await this.selectConfigurePreset(cmakeProject.workspaceFolder, reconfigureAfterSelection);
            if (!didChoosePreset && !cmakeProject.configurePreset) {
                return false;
            }
            return !!cmakeProject.configurePreset;
        } else {
            if (cmakeProject.activeKit) {
                // We have an active kit. We're good.
                return true;
            }

            const hascmakelists = await util.globForFileName("CMakeLists.txt", 3, cmakeProject.folderPath);

            // No kit selected? Is enable kit scan on?
            // Or, is this an empty workspace from QuickStart ie: no CMakeLists.txt
            if (!this.workspaceConfig.enableAutomaticKitScan || !hascmakelists) {
                await cmakeProject.kitsController.setKitByName(SpecialKits.Unspecified);
                return true;
            }
            // See the matching comment in the presets branch above for the rationale.
            if (this.shouldNotifyInsteadOfPrompt(cmakeProject)) {
                void this.notifyMissingKit(cmakeProject);
                return false;
            }
            // Ask the user what they want.
            const didChooseKit = await this.selectKit(cmakeProject.workspaceFolder, cmakeProject.folderPath, reconfigureAfterSelection);
            if (!didChooseKit && !cmakeProject.activeKit) {
                // The user did not choose a kit and kit isn't set in other way such as setKitByName
                return false;
            }
            // Return whether we have an active kit defined.
            return !!cmakeProject.activeKit;
        }
    }

    /**
     * Show a non-modal notification prompting the user to pick a configure preset.
     * Used on workspace open so we do not steal the user's active quick pick (#5000).
     * The button invokes the manual selection command, which then runs the regular
     * modal picker path.
     */
    private async notifyMissingConfigurePreset(cmakeProject: CMakeProject): Promise<void> {
        const selectButton = localize('startup.select.configure.preset.button', 'Select Configure Preset');
        const chosen = await vscode.window.showInformationMessage(
            localize(
                'startup.missing.configure.preset',
                'CMake Tools needs a configure preset to build {0}. Click "Select Configure Preset" to choose one.',
                cmakeProject.folderName
            ),
            selectButton
        );
        if (chosen === selectButton) {
            // Clicking the button is an explicit user action, so open the modal picker
            // even if this project's startup flow is still running (#5000). Only this
            // project is affected; sibling folders keep their own prompt state.
            cmakeProject.clearStartupPromptSuppression();
            // Skip the selection-time automatic reconfigure: the guaranteed configure
            // below is the one configure this path runs, so the project is never
            // configured twice (with `cmake.automaticReconfigure` on) and is always
            // configured once (with it off). Mirrors the kit handler below.
            await this.selectConfigurePreset(cmakeProject.workspaceFolder, false);
            await this.configureAfterStartupPromptSelection(cmakeProject, ConfigureTrigger.selectConfigurePreset);
        }
    }

    /**
     * Show a non-modal notification prompting the user to pick a kit. Mirrors
     * `notifyMissingConfigurePreset`; see #5000 for the reason this exists.
     */
    private async notifyMissingKit(cmakeProject: CMakeProject): Promise<void> {
        const selectButton = localize('startup.select.kit.button', 'Select Kit');
        const chosen = await vscode.window.showInformationMessage(
            localize(
                'startup.missing.kit',
                'CMake Tools needs a kit to build {0}. Click "Select Kit" to choose one.',
                cmakeProject.folderName
            ),
            selectButton
        );
        if (chosen === selectButton) {
            // Clicking the button is an explicit user action, so open the modal picker
            // even if this project's startup flow is still running (#5000). Only this
            // project is affected; sibling folders keep their own prompt state.
            cmakeProject.clearStartupPromptSuppression();
            // Skip the selection-time automatic reconfigure: the guaranteed configure
            // below is the one configure this path runs, so the project is never
            // configured twice (with `cmake.automaticReconfigure` on) and is always
            // configured once (with it off, or when `[Unspecified]` was picked).
            await this.selectKit(cmakeProject.workspaceFolder, cmakeProject.folderPath, false);
            // The kits controller only auto-reconfigures when `cmake.automaticReconfigure`
            // is on and a concrete kit (not `[Unspecified]`) was picked. On the
            // workspace-open flow the folder was opening because the user opted into
            // configure-on-open, so honor `cmake.configureOnOpen` here regardless of
            // those two conditions (#5000 review).
            await this.configureAfterStartupPromptSelection(cmakeProject, ConfigureTrigger.selectKit);
        }
    }

    /**
     * After a kit or configure preset was picked from the workspace-open notification,
     * configure the folder when `cmake.configureOnOpen` is on. The selection helpers
     * are invoked with `reconfigureAfterSelection=false`, so this is the single
     * guaranteed configure: without it no configure would run when
     * `cmake.automaticReconfigure` is off or when `[Unspecified]` was picked.
     */
    private async configureAfterStartupPromptSelection(cmakeProject: CMakeProject, trigger: ConfigureTrigger): Promise<void> {
        if (!cmakeProject.workspaceContext.config.configureOnOpen) {
            return;
        }
        await this.configureExtensionInternal(trigger, cmakeProject);
    }

    /**
     * Ensure that there is an active build preset for the current CMakeProject.
     * We pass this in function calls so make it an lambda instead of a function.
     *
     * @returns `false` if there is not active CMakeProject, or it has no active preset
     * and the user cancelled the preset selection dialog.
     */
    private readonly ensureActiveBuildPreset = async (project?: CMakeProject): Promise<boolean> => {
        if (!project) {
            project = this.getActiveProject();
        }
        if (!project) {
            // No CMakeProject. Probably no workspace open.
            return false;
        }
        if (project.useCMakePresets) {
            if (project.buildPreset) {
                return true;
            }
            const didChoosePreset = await this.selectBuildPreset(project.workspaceFolder);
            if (!didChoosePreset && !project.buildPreset) {
                return false;
            }
            return !!project.buildPreset;
        }
        return true;
    };

    private readonly ensureActiveTestPreset = async (project?: CMakeProject): Promise<boolean> => {
        if (!project) {
            project = this.getActiveProject();
        }
        if (!project) {
            // No CMakeProject. Probably no workspace open.
            return false;
        }
        if (project.useCMakePresets) {
            if (project.testPreset) {
                return true;
            }
            const didChoosePreset = await this.selectTestPreset(project.workspaceFolder);
            if (!didChoosePreset && !project.testPreset) {
                return false;
            }
            return !!project.testPreset;
        }
        return true;
    };

    private readonly ensureActivePackagePreset = async (project?: CMakeProject): Promise<boolean> => {
        if (!project) {
            project = this.getActiveProject();
        }
        if (!project) {
            // No CMakeProject. Probably no workspace open.
            return false;
        }
        if (project.useCMakePresets) {
            if (project.packagePreset) {
                return true;
            }
            const didChoosePreset = await this.selectPackagePreset(project.workspaceFolder);
            if (!didChoosePreset && !project.packagePreset) {
                return false;
            }
            return !!project.packagePreset;
        }
        return true;
    };

    private readonly ensureActiveWorkflowPreset = async (project?: CMakeProject): Promise<boolean> => {
        if (!project) {
            project = this.getActiveProject();
        }
        if (!project) {
            // No CMakeProject. Probably no workspace open.
            return false;
        }
        if (project.useCMakePresets) {
            if (project.workflowPreset) {
                return true;
            }
            const didChoosePreset = await this.selectWorkflowPreset(project.workspaceFolder);
            if (!didChoosePreset && !project.workflowPreset) {
                return false;
            }
            return !!project.workflowPreset;
        }
        return true;
    };

    /**
     * Dispose of the CMake Tools extension.
     *
     * If you can, prefer to call `asyncDispose`, which awaits on the children.
     */
    dispose() {
        rollbar.invokeAsync(localize('dispose.cmake.tools', 'Dispose of CMake Tools'), () => this.asyncDispose());
    }

    /**
     * Asynchronously dispose of all the child objects.
     */
    async asyncDispose() {
        this.disposeSubs();
        this.disposeLanguageServices();
        this.codeModelUpdateSubs.forEach(
            subs => subs.forEach(
                sub => sub.dispose()
            )
        );
        this.onDidChangeActiveTextEditorSub.dispose();
        void this.kitsWatcher.dispose();
        this.projectOutlineTreeView.dispose();
        this.bookmarksTreeView.dispose();
        this.cmakeListsModifier.dispose();
        this.extensionActiveCommandsEmitter.dispose();
        pinnedCommands.dispose();
        if (this.cppToolsAPI) {
            this.cppToolsAPI.dispose();
        }
        if (this.projectStatus) {
            this.projectStatus.dispose();
        }
        await this.projectController.dispose();
        await telemetry.deactivate();
    }

    async configureExtensionInternal(trigger: ConfigureTrigger, project: CMakeProject): Promise<ConfigureResult> {
        // Selection is only a prerequisite here; this method runs its own configure right after, so
        // suppress the selection-time automatic reconfigure to avoid configuring the project twice
        // (e.g. configure-on-open opening the preset picker and then configuring). See #5050.
        if (trigger !== ConfigureTrigger.configureWithCache && !await this.ensureActiveConfigurePresetOrKit(project, false)) {
            return { exitCode: -1, resultType: ConfigureResultType.Other };
        }

        return project.configureInternal(trigger, [], ConfigureType.Normal);
    }

    async postWorkspaceOpen(project?: CMakeProject) {
        if (!project) {
            return;
        }
        if (project.workspaceContext.config.languageServerOnlyMode) {
            log.debug('Skipping CMake project integration during workspace open because language-server-only mode is enabled.');
            return;
        }
        // The startup path may end up asking the user to pick a kit, configure preset,
        // or CMakeLists.txt. Those prompts run during extension activation, so popping
        // a modal would cancel any quick pick the user or another extension already
        // has on screen. Suppress the automatic modal for this folder only (#5000):
        // the helpers show a non-modal notification instead, and the state lives on
        // the project so one folder's startup does not affect any other folder.
        project.suppressStartupPrompt();
        try {
            await this.postWorkspaceOpenImpl(project);
        } finally {
            project.clearStartupPromptSuppression();
        }
    }

    private async postWorkspaceOpenImpl(project: CMakeProject) {
        const rootFolder: vscode.WorkspaceFolder = project.workspaceFolder;
        // Scan for kits even under presets mode, so we can create presets from compilers.
        // Silent re-scan when detecting a breaking change in the kits definition.
        // Do this only for the first folder, to avoid multiple rescans taking place in a multi-root workspace.
        const silentScanForKitsNeeded: boolean = vscode.workspace.workspaceFolders !== undefined &&
            vscode.workspace.workspaceFolders[0] === rootFolder &&
            await scanForKitsIfNeeded(project);

        const shouldConfigure = project?.workspaceContext.config.configureOnOpen;

        const hascmakelists = await util.globForFileName("CMakeLists.txt", 3, project.folderPath);
        if (!project.hasCMakeLists()) {
            // The workspace root has no CMakeLists.txt. If one exists in a subdirectory, let the
            // precondition handler auto-detect/offer it so the UI activates. This runs regardless of
            // configureOnOpen (the handler only auto-configures when configureOnOpen is enabled), so a
            // nested project still surfaces its UI instead of staying hidden.
            if (hascmakelists) {
                // Pass `true` for `isAutomaticPrompt` so the precondition handler shows a
                // non-modal notification when it cannot auto-detect a CMakeLists.txt, instead
                // of popping a quick pick during activation (#5000). The notification's
                // button opens the manual picker.
                await project.cmakePreConditionProblemHandler(CMakePreconditionProblems.MissingCMakeListsFile, false, project.workspaceContext.config, true);
            }
        } else {
            if (shouldConfigure) {
                // We've opened a new workspace folder, and the user wants us to
                // configure it now.
                log.debug(localize('configuring.workspace.on.open', 'Configuring workspace on open {0}', project.folderPath));

                // Check cmake availability first. If cmake is not present AND
                // a vendor extension from the cmake.cmakeProviderExtensions setting is
                // installed, poll for cmake to appear (the vendor may still be
                // installing it). Otherwise, proceed to configure immediately —
                // the standard "Bad CMake executable" error will surface if needed.
                const cmake = await project.getCMakeExecutable();
                if (cmake.isPresent) {
                    await this.configureExtensionInternal(ConfigureTrigger.configureOnOpen, project);
                } else {
                    const vendorIds = project.workspaceContext.config.cmakeProviderExtensions;
                    const vendorHint = getInstalledVendorHint(vendorIds);
                    if (vendorHint) {
                        await this.waitForCmakeAndConfigure(project, vendorHint);
                    } else {
                        // No vendor extension installed — cmake is genuinely missing.
                        // Run configure to surface the error immediately.
                        await this.configureExtensionInternal(ConfigureTrigger.configureOnOpen, project);
                    }
                }
            } else {
                const configureButtonMessage = localize('configure.now.button', 'Configure Now');
                let result: string | undefined;
                if (silentScanForKitsNeeded) {
                    // This popup will show up the first time after deciding not to configure, if a version change has been detected
                    // in the kits definition. This may happen during a CMake Tools extension upgrade.
                    // The warning is emitted only once because scanForKitsIfNeeded returns true only once after such change,
                    // being tied to a global state variable.
                    result = await vscode.window.showWarningMessage(localize('configure.recommended', 'It is recommended to reconfigure after upgrading to a new kits definition.'), configureButtonMessage);
                }
                if (result === configureButtonMessage) {
                    await this.configureExtensionInternal(ConfigureTrigger.buttonNewKitsDefinition, project);
                } else {
                    log.debug(localize('using.cache.to.configure.workspace.on.open', 'Attempting to use cache to configure workspace {0}', rootFolder.uri.toString()));
                    await this.configureExtensionInternal(ConfigureTrigger.configureWithCache, project);
                }
            }
        }
    }

    /**
     * Wait for CMake to become available, then configure.
     *
     * When cmake is not found during the automatic configureOnOpen flow and a
     * vendor extension from the `cmake.cmakeProviderExtensions` setting is installed,
     * this method polls for cmake presence with exponential backoff. This handles
     * the case where a vendor extension (e.g., STMicroelectronics, Espressif) is
     * still downloading or installing cmake when CMake Tools activates.
     *
     * A window progress indicator is shown while retrying.
     *
     * Only the lightweight getCMakeExecutable() probe runs during the retry
     * window — no configure pipeline, no error popups, no driver strand held.
     * When cmake is finally found, a single configureExtensionInternal() call
     * runs the full configure.
     *
     * @param vendorHint Display name of the detected vendor extension, used in
     *                   the progress message.
     */
    private async waitForCmakeAndConfigure(project: CMakeProject, vendorHint: string): Promise<void> {
        const progressTitle = localize('cmake.retry.vendor.title', 'Waiting for {0} to set up CMake...', vendorHint);

        log.info(localize('cmake.not.found.retrying', 'CMake not found during configure-on-open. Waiting for {0} to finish setup...', vendorHint));

        const found = await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Window,
                title: progressTitle
            },
            async (): Promise<boolean> => {
                for (let attempt = 0; attempt < cmakeNotFoundMaxRetries; attempt++) {
                    const delayMs = cmakeNotFoundRetryDelaysMs[
                        Math.min(attempt, cmakeNotFoundRetryDelaysMs.length - 1)
                    ];

                    // Wait for delayMs or cmake.cmakePath change
                    await this.waitForDelayOrCmakePathChange(delayMs);

                    // Lightweight probe: just check if cmake is available now.
                    // This does NOT enter the driverStrand, does NOT show popups,
                    // and does NOT run the configure pipeline.
                    const cmake = await project.getCMakeExecutable();
                    if (cmake.isPresent) {
                        log.info(localize('cmake.retry.success', 'CMake found after {0}s (attempt {1}/{2})',
                            cmakeNotFoundRetryDelaysMs.slice(0, attempt + 1).reduce((a, b) => a + b, 0) / 1000,
                            attempt + 1, cmakeNotFoundMaxRetries));
                        return true;
                    }

                    log.debug(localize('cmake.retry.not.yet', 'CMake not yet available (attempt {0}/{1})',
                        attempt + 1, cmakeNotFoundMaxRetries));
                }
                return false;
            }
        );

        if (found) {
            log.info(localize('cmake.retry.configuring', 'CMake is now available — configuring project'));
        } else {
            // All retries exhausted. Run configure anyway to surface the
            // "Bad CMake executable" error popup so the user knows what's wrong.
            log.warning(localize('cmake.retry.exhausted', 'CMake not found after {0} retries', cmakeNotFoundMaxRetries));
        }
        await this.configureExtensionInternal(ConfigureTrigger.configureOnOpen, project);
    }

    private async waitForDelayOrCmakePathChange(delay: number): Promise<void> {
        return new Promise<void>(resolve => {
            let settled = false;

            const finish = () => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timeout);
                sub.dispose();
                resolve();
            };

            const timeout = setTimeout(() => {
                finish();
            }, delay);

            const sub = this.workspaceConfig.onChange('cmakePath', () => {
                log.info(localize('cmake.configuration.change.detected', 'Detected change in CMake configuration while waiting for CMake to become available.'));
                finish();
            });
        });
    }

    private async onDidChangeActiveTextEditor(editor: vscode.TextEditor | undefined): Promise<void> {
        if (this.workspaceConfig.autoSelectActiveFolder && this.projectController.hasMultipleProjects && vscode.workspace.workspaceFolders) {
            let folder: vscode.WorkspaceFolder | undefined;
            if (editor) {
                folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
            }
            if (folder) {
                if (!this.activeCMakeWorkspaceFolder() || folder.uri.fsPath !== this.activeFolderPath()) {
                    // active folder changed.
                    await this.updateActiveProject(folder, editor);
                }
            } else if (!folder && !this.activeCMakeWorkspaceFolder() && vscode.workspace.workspaceFolders.length >= 1) {
                await this.updateActiveProject(vscode.workspace.workspaceFolders[0], editor);
            } else if (!folder) {
                // When adding a folder but the focus is on somewhere else
                // Do nothing but make sure we are showing the active folder correctly
                this.statusBar.update();
            }
        }
    }

    /**
     * Show UI to allow the user to select an active project
     */
    async selectActiveFolder(project?: CMakeProject | string[]) {
        let selection: CMakeProject | undefined;
        if (project instanceof CMakeProject) {
            selection = project;
        } else if (Array.isArray(project) && project.length > 0 && typeof project[0] === "string") {
            const projects: CMakeProject[] = this.projectController.getAllCMakeProjects();
            if (projects.length !== 0) {
                selection = util.findProjectByFolder(projects, project[0]);
            }
        } else if (vscode.workspace.workspaceFolders?.length) {
            selection = await this.pickCMakeProject();
        }

        if (selection) {
            // Ignore if user cancelled
            await this.setActiveProject(selection);
            telemetry.logEvent("selectactivefolder");
            const currentActiveFolderPath = this.activeFolderPath();
            await this.extensionContext.workspaceState.update('activeFolder', currentActiveFolderPath);
        }
    }

    private async initActiveProject(): Promise<CMakeProject | undefined> {
        let folder: vscode.WorkspaceFolder | undefined;
        const workspaceFoldersWithProjects = this.projectController.getCMakeFoldersWithProject();
        if (workspaceFoldersWithProjects.length > 0 && vscode.window.activeTextEditor && this.workspaceConfig.autoSelectActiveFolder) {
            folder = vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri);
            await this.updateActiveProject(folder ?? workspaceFoldersWithProjects[0], folder ? vscode.window.activeTextEditor : undefined);
            return this.getActiveProject();
        }
        const activeFolder = this.extensionContext.workspaceState.get<string>('activeFolder');
        if (activeFolder) {
            folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(activeFolder));
        }

        let activeTextEditor = vscode.window.activeTextEditor;
        const defaultActiveFolder = this.workspaceConfig.defaultActiveFolder;
        if (defaultActiveFolder) {
            // do not use the active text editor for updating active project
            activeTextEditor = undefined;
            folder = workspaceFoldersWithProjects!.find(candidate => candidate.uri.path.endsWith(defaultActiveFolder));
        }

        if (!folder) {
            folder = workspaceFoldersWithProjects![0];
        }
        await this.updateActiveProject(folder, activeTextEditor);
        return this.getActiveProject();
    }

    // Update the active project
    private async updateActiveProject(workspaceFolder?: vscode.WorkspaceFolder, editor?: vscode.TextEditor): Promise<void> {
        await this.projectController.updateActiveProject(workspaceFolder, editor, this.workspaceConfig.options);
        await this.postUpdateActiveProject();
    }

    // Update the active project from the staus bar
    private async setActiveProject(project: CMakeProject): Promise<void> {
        await this.projectController.setActiveProject(project);
        await this.postUpdateActiveProject();
    }

    async updateStatusBarForActiveProjectChange(): Promise<void> {
        await this.postUpdateActiveProject();
    }

    private async postUpdateActiveProject() {
        const activeProject: CMakeProject | undefined = this.getActiveProject();
        if (activeProject) {
            this.statusBar.setActiveProjectName(activeProject.folderName, this.projectController.hasMultipleProjects);
            const useCMakePresets = activeProject?.useCMakePresets || false;
            this.statusBar.useCMakePresets(useCMakePresets);
            if (!useCMakePresets) {
                this.statusBar.setActiveKitName(activeProject.activeKit?.name || '');
            }
            this.projectOutline.setActiveFolder(activeProject.folderPath);
            this.setupSubscriptions();
            this.onActiveProjectChangedEmitter.fire(vscode.Uri.file(activeProject.folderPath));
            const currentActiveFolderPath = this.activeFolderPath();
            await this.extensionContext.workspaceState.update('activeFolder', currentActiveFolderPath);
        }
    }

    private disposeSubs() {
        util.disposeAll(this.projectSubscriptions);
        for (const sub of [this.statusMessageSub, this.targetNameSub, this.buildTypeSub, this.launchTargetSub, this.ctestEnabledSub, this.isBusySub, this.activeConfigurePresetSub, this.activeBuildPresetSub, this.activeTestPresetSub, this.activePackagePresetSub, this.activeWorkflowPresetSub, this.enableLanguageServicesSub]) {
            sub.dispose();
        }
    }

    private updateTestsInOutline(cmakeProject?: CMakeProject) {
        if (!cmakeProject) {
            return;
        }
        const tests = cmakeProject.cTestController.getTestsForOutline(cmakeProject.codeModelContent);
        this.projectOutline.updateTests(cmakeProject, tests);
    }

    private updateCodeModel(cmakeProject?: CMakeProject) {
        if (!cmakeProject) {
            return;
        }
        const folder: vscode.WorkspaceFolder = cmakeProject.workspaceFolder;
        this.projectOutline.updateCodeModel(cmakeProject, cmakeProject.codeModelContent);
        // Try to reattach bookmarks to live TargetNodes after outline refresh
        void this.bookmarksProvider.reattachTargets();
        // Re-apply test data to the outline after code model update
        this.updateTestsInOutline(cmakeProject);
        rollbar.invokeAsync(localize('update.code.model.for.list.modifier', 'Update code model for automatic list file modifier'), {}, async () => {
            let cache: CMakeCache;
            try {
                cache = await CMakeCache.fromPath(await cmakeProject.cachePath);
            } catch (e: any) {
                rollbar.exception(localize('failed.to.open.cache.file.on.code.model.update', 'Failed to open CMake cache file on code model update'), e);
                return;
            }
            this.cmakeListsModifier.updateCodeModel(cmakeProject, cache);
        });
        rollbar.invokeAsync(localize('update.code.model.for.cpptools', 'Update code model for cpptools'), {}, async () => {
            if (vscode.workspace.getConfiguration('C_Cpp', folder.uri).get<string>('intelliSenseEngine')?.toLocaleLowerCase() === 'disabled') {
                log.debug(localize('update.intellisense.disabled', 'Not updating the configuration provider because {0} is set to {1}', '"C_Cpp.intelliSenseEngine"', '"Disabled"'));
                return;
            }
            if (!this.cppToolsAPI && !util.isTestMode()) {
                try {
                    this.cppToolsAPI = await cpt.getCppToolsApi(cpt.Version.latest);
                } catch (err) {
                    log.debug(localize('failed.to.get.cpptools.api', 'Failed to get cppTools API'));
                }
            }

            if (this.cppToolsAPI && (cmakeProject.activeKit || cmakeProject.configurePreset)) {
                const cpptools = this.cppToolsAPI;
                let cache: CMakeCache;
                try {
                    cache = await CMakeCache.fromPath(await cmakeProject.cachePath);
                } catch (e: any) {
                    rollbar.exception(localize('failed.to.open.cache.file.on.code.model.update', 'Failed to open CMake cache file on code model update'), e);
                    return;
                }
                const drv: CMakeDriver | null = await cmakeProject.getCMakeDriverInstance();
                const configureEnv = await drv?.getConfigureEnvironment();

                const configurationTypes = cache.get('CMAKE_CONFIGURATION_TYPES');
                const isMultiConfig = !!configurationTypes;
                if (drv) {
                    drv.isMultiConfig = isMultiConfig;
                }
                const actualBuildType = await cmakeProject.currentBuildType();

                const clCompilerPath = await findCLCompilerPath(configureEnv);
                this.configProvider.cpptoolsVersion = cpptools.getVersion();
                let codeModelContent;
                if (cmakeProject.codeModelContent) {
                    codeModelContent = cmakeProject.codeModelContent;
                    this.configProvider.updateConfigurationData({ cache, codeModelContent, clCompilerPath, activeTarget: cmakeProject.defaultBuildTarget, activeBuildTypeVariant: actualBuildType, folder: cmakeProject.folderPath });
                } else if (drv && drv.codeModelContent) {
                    codeModelContent = drv.codeModelContent;
                    this.configProvider.updateConfigurationData({ cache, codeModelContent, clCompilerPath, activeTarget: cmakeProject.defaultBuildTarget, activeBuildTypeVariant: actualBuildType, folder: cmakeProject.folderPath });
                    this.projectOutline.updateCodeModel(cmakeProject, codeModelContent);
                }
                // Inform cpptools that custom CppConfigurationProvider will be able to service the current workspace.
                this.ensureCppToolsProviderRegistered();
                if (this.configProvider.ready) {
                    // TODO: Make this smarter and only notify when there are changes to files that have been requested by cpptools already.
                    cpptools.didChangeCustomBrowseConfiguration(this.configProvider);
                    cpptools.didChangeCustomConfiguration(this.configProvider);
                } else {
                    // we should only initialize and call the cpptools notifyReady if we actually have content.
                    if (codeModelContent) {
                        this.configProvider.markAsReady();
                        if (cpptools.notifyReady) {
                            // Notify cpptools that the provider is ready to provide IntelliSense configurations.
                            cpptools.notifyReady(this.configProvider);
                        } else {
                            cpptools.didChangeCustomBrowseConfiguration(
                                this.configProvider
                            );
                            cpptools.didChangeCustomConfiguration(
                                this.configProvider
                            );
                        }
                    }
                }
            }
        });
    }

    private setupSubscriptions() {
        this.disposeSubs();
        const cmakeProject = this.getActiveProject();
        // Note: No package nor workflow preset info in the status bar
        if (!cmakeProject) {
            this.statusBar.setVisible(false);
            this.statusMessageSub = new DummyDisposable();
            this.targetNameSub = new DummyDisposable();
            this.buildTypeSub = new DummyDisposable();
            this.launchTargetSub = new DummyDisposable();
            this.ctestEnabledSub = new DummyDisposable();
            this.isBusySub = new DummyDisposable();
            this.activeConfigurePresetSub = new DummyDisposable();
            this.activeBuildPresetSub = new DummyDisposable();
            this.activeTestPresetSub = new DummyDisposable();
            this.activePackagePresetSub = new DummyDisposable();
            this.activeWorkflowPresetSub = new DummyDisposable();
            this.enableLanguageServicesSub = new DummyDisposable();
            this.statusBar.setActiveKitName('');
            this.statusBar.setConfigurePresetName('');
            this.statusBar.setBuildPresetName('');
            this.statusBar.setTestPresetName('');
            this.statusBar.setPackagePresetName('');
            this.statusBar.setWorkflowPresetName('');
        } else {
            this.statusMessageSub = cmakeProject.onStatusMessageChanged(FireNow, s => this.statusBar.setStatusMessage(s));
            this.targetNameSub = cmakeProject.onTargetNameChanged(FireNow, t => {
                this.statusBar.setBuildTargetName(t);
                this.onBuildTargetChangedEmitter.fire(t);
            });
            this.buildTypeSub = cmakeProject.onActiveVariantNameChanged(FireNow, bt => this.statusBar.setVariantLabel(bt));
            this.launchTargetSub = cmakeProject.onLaunchTargetNameChanged(FireNow, t => {
                this.statusBar.setLaunchTargetName(t || '');
                this.onLaunchTargetChangedEmitter.fire(t || '');
            });
            this.ctestEnabledSub = cmakeProject.onCTestEnabledChanged(FireNow, e => this.statusBar.setCTestEnabled(e));
            this.isBusySub = cmakeProject.onIsBusyChanged(FireNow, b => this.statusBar.setIsBusy(b));
            this.statusBar.setActiveKitName(cmakeProject.activeKit ? cmakeProject.activeKit.name : '');
            this.activeConfigurePresetSub = cmakeProject.onActiveConfigurePresetChanged(FireNow, p => {
                this.statusBar.setConfigurePresetName(p?.displayName || p?.name || '');
                cmakeProject.notifyOnSelectedConfigurationChanged(api.ConfigurationType.ConfigurePreset);
            });
            this.activeBuildPresetSub = cmakeProject.onActiveBuildPresetChanged(FireNow, p => {
                this.statusBar.setBuildPresetName(p?.displayName || p?.name || '');
                cmakeProject.notifyOnSelectedConfigurationChanged(api.ConfigurationType.BuildPreset);
            });
            this.activeTestPresetSub = cmakeProject.onActiveTestPresetChanged(FireNow, p => {
                this.statusBar.setTestPresetName(p?.displayName || p?.name || '');
            });
            this.activePackagePresetSub = cmakeProject.onActivePackagePresetChanged(FireNow, p => {
                this.statusBar.setPackagePresetName(p?.displayName || p?.name || '');
            });
            this.activeWorkflowPresetSub = cmakeProject.onActiveWorkflowPresetChanged(FireNow, p => {
                this.statusBar.setWorkflowPresetName(p?.displayName || p?.name || '');
            });
        }
    }

    /**
     * Watches for changes to the kits file
     */
    private readonly kitsWatcher: vscode.FileSystemWatcher = (() => {
        const dirUri = vscode.Uri.file(path.dirname(USER_KITS_FILEPATH));
        const pattern = new vscode.RelativePattern(dirUri, path.basename(USER_KITS_FILEPATH));
        const watcher = vscode.workspace.createFileSystemWatcher(pattern);
        const rereadHandler = () => rollbar.takePromise(localize('rereading.kits', 'Re-reading kits'), {}, KitsController.readUserKits(this.getActiveProject()));
        watcher.onDidChange(rereadHandler);
        watcher.onDidCreate(rereadHandler);
        watcher.onDidDelete(rereadHandler);
        return watcher;
    })();

    /**
     * Opens a text editor with the user-local `cmake-kits.json` file.
     */
    async editKits(): Promise<vscode.TextEditor | null> {
        log.debug(localize('opening.text.editor.for', 'Opening text editor for {0}', USER_KITS_FILEPATH));
        if (!await fs.exists(USER_KITS_FILEPATH)) {
            interface Item extends vscode.MessageItem {
                action: 'scan' | 'cancel';
            }
            const chosen = await vscode.window.showInformationMessage<Item>(
                localize('no.kits.file.what.to.do', 'No kits file is present. What would you like to do?'),
                { modal: true },
                {
                    title: localize('scan.for.kits.button', 'Scan for kits'),
                    action: 'scan'
                },
                {
                    title: localize('cancel.button', 'Cancel'),
                    isCloseAffordance: true,
                    action: 'cancel'
                }
            );
            if (!chosen || chosen.action === 'cancel') {
                return null;
            } else {
                await this.scanForKits();
                return this.editKits();
            }
        }
        const doc = await vscode.workspace.openTextDocument(USER_KITS_FILEPATH);
        return vscode.window.showTextDocument(doc);
    }

    async scanForCompilers() {
        await this.scanForKits();
        await this.getActiveProject()?.presetsController.reapplyPresets();
    }

    async scanForKits() {
        KitsController.additionalCompilerSearchDirs = await this.getAdditionalCompilerDirs();
        if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length < 1) {
            return;
        }

        // Resolve the cmake path from workspace folders.  In a multiroot workspace different
        // folders may configure different cmake.cmakePath values; try each folder and use the
        // first one that resolves to a non-empty path.
        let cmakePath = '';
        for (const folder of vscode.workspace.workspaceFolders) {
            const workspaceContext = DirectoryContext.createForDirectory(folder, new StateManager(this.extensionContext, folder));
            cmakePath = await workspaceContext.getCMakePath() || '';
            if (cmakePath) {
                break;
            }
        }

        const duplicateRemoved = await KitsController.scanForKits(cmakePath, {
            removeStaleCompilerKits: this.workspaceConfig.removeStaleKitsOnScan
        });
        if (duplicateRemoved) {
            // Check each project. If there is an active kit set and if it is of the old definition, unset the kit.
            for (const project of this.projectController.getAllCMakeProjects()) {
                const activeKit = project.activeKit;
                if (activeKit) {
                    const definition = activeKit.visualStudio;
                    if (definition && (definition.startsWith("VisualStudio.15") || definition.startsWith("VisualStudio.16"))) {
                        await project.kitsController.setFolderActiveKit(null);
                    }
                }
            }
        }
    }

    /**
     * Get the current additional compiler search directories, like MinGW directories.
     * In multiroot workspaces, reads the setting from each folder's scoped configuration
     * and expands ${workspaceFolder} per-folder, returning the union of all directories.
     */
    private async getAdditionalCompilerDirs(): Promise<string[]> {
        const result = new Set<string>();
        const folders = vscode.workspace.workspaceFolders ?? [];

        // Collect (folder, dirs) pairs from all workspace folders.
        // Each folder may have its own cmake.additionalCompilerSearchDirs override.
        const folderDirPairs: { folderPath: string; dirs: string[] }[] = [];
        if (folders.length === 0) {
            // No workspace folders — fall back to the extension-level config
            folderDirPairs.push({ folderPath: '', dirs: this.workspaceConfig.additionalCompilerSearchDirs });
        } else {
            for (const folder of folders) {
                const folderConfig = ConfigurationReader.loadConfig(folder);
                const dirs = ConfigurationReader.getAdditionalCompilerSearchDirsFromConfig(folderConfig);
                folderDirPairs.push({ folderPath: folder.uri.fsPath, dirs });
            }
        }

        for (const { folderPath, dirs } of folderDirPairs) {
            const optsVars: KitContextVars = {
                userHome: paths.userHome,

                // This is called during scanning for kits, which is an operation that happens
                // outside the scope of a project folder, so it doesn't need most of the below variables.
                // workspaceFolder is populated so that ${workspaceFolder} can be used in additionalCompilerSearchDirs.
                buildKit: "",
                buildType: "",
                generator: "",
                workspaceFolder: folderPath,
                workspaceFolderBasename: folderPath ? path.basename(folderPath) : "",
                workspaceHash: folderPath ? util.makeHashString(folderPath) : "",
                workspaceRoot: folderPath,
                workspaceRootFolderName: folderPath ? path.basename(folderPath) : "",
                buildKitVendor: "",
                buildKitTriple: "",
                buildKitVersion: "",
                buildKitHostOs: "",
                buildKitTargetOs: "",
                buildKitTargetArch: "",
                buildKitVersionMajor: "",
                buildKitVersionMinor: "",
                projectName: "",
                sourceDir: ""
            };
            for (const dir of dirs) {
                const expandedDir: string = util.lightNormalizePath(await expandString(dir, { vars: optsVars }));
                result.add(expandedDir);
            }
        }

        return Array.from(result);
    }

    viewPackageSettings(): void {
        void vscode.commands.executeCommand('workbench.action.openSettings', '@id:cmake.cpackArgs, @id:cmake.cpackEnvironment, @id:cmake.environment');
    }

    /**
    * Show UI to allow the user to select an active kit
    */
    async selectKit(folder?: vscode.WorkspaceFolder, sourceDirectory?: string, reconfigureAfterSelection: boolean = true): Promise<string> {
        if (util.isTestMode()) {
            log.trace(localize('selecting.kit.in.test.mode', 'Running CMakeTools in test mode. selectKit is disabled.'));
            return '';
        }

        // Resolve the exact project to select a kit for. When triggered automatically for a
        // specific project (e.g. configure-on-open), the caller passes that project's source
        // directory so we target the correct project by identity — even when a workspace folder
        // contains multiple CMake projects, or when a different folder holds the active editor.
        // Previously this always operated on the active project, which in a multi-root workspace
        // caused the automatic kit prompt to be titled for, and applied to, whichever folder had
        // the active editor rather than the folder that actually triggered configuration. #5011
        let targetProject: CMakeProject | undefined;
        if (sourceDirectory) {
            targetProject = await this.projectController.getProjectForFolder(sourceDirectory);
        } else if (folder) {
            targetProject = await this.projectController.getProjectForFolder(folder.uri.fsPath);
        }
        if (!targetProject) {
            // Manual invocation (status bar / command palette) with no folder: use the active project.
            targetProject = this.getActiveProject();
        }
        if (!targetProject) {
            return '';
        }

        const activeProject = this.getActiveProject();
        const kitSelected = await targetProject.kitsController.selectKit(reconfigureAfterSelection);

        let kitSelectionType;
        const selectedKit = targetProject?.activeKit;
        if (selectedKit) {
            // The status bar reflects the active project, so only update it when the kit was
            // selected for the active project (otherwise leave the active project's kit shown).
            if (targetProject === activeProject) {
                this.statusBar.setActiveKitName(selectedKit.name);
            }
            if (selectedKit.name === "__unspec__") {
                kitSelectionType = "unspecified";
            } else {
                if (selectedKit.visualStudio ||
                    selectedKit.visualStudioArchitecture) {
                    kitSelectionType = "vsInstall";
                } else {
                    kitSelectionType = "compilerSet";
                }
            }
        }

        if (kitSelectionType) {
            const telemetryProperties: telemetry.Properties = {
                type: kitSelectionType
            };

            telemetry.logEvent('kitSelection', telemetryProperties);
        }

        return kitSelected ? selectedKit?.name ?? '' : '';
    }

    /**
     * Set the current kit used in the specified folder by name of the kit
     * For backward compatibility, apply kitName to all folders if folder is undefined
     */
    async setKitByName(kitName: string, folder?: vscode.WorkspaceFolder) {
        const projects = folder ? this.projectController.getProjectsForWorkspaceFolder(folder) : this.projectController.getAllCMakeProjects();
        for (const project of projects || []) {
            await project.kitsController.setKitByName(kitName);
        }
        const activeKit = this.getActiveProject()?.activeKit;
        if (activeKit) {
            this.statusBar.setActiveKitName(activeKit.name);
        }
    }

    /**
     * Set the current preset used in the specified folder by name of the preset
     * For backward compatibility, apply preset to all folders if folder is undefined
     */
    async setConfigurePreset(presetName: string, folder?: vscode.WorkspaceFolder) {
        if (folder) {
            if (!this.useCMakePresets(folder)) {
                log.info(localize('skip.set.config.preset', 'Using kits, skip setting configure preset: {0}', presetName));
                return;
            }
            await this.getActiveProject()?.presetsController.setConfigurePreset(presetName);
        } else {
            for (const project of this.projectController.getAllCMakeProjects()) {
                if (!project.useCMakePresets) {
                    log.info(localize('skip.set.config.preset', 'Using kits, skip setting configure preset: {0}', presetName));
                    return;
                }
                await project.presetsController.setConfigurePreset(presetName);
            }
        }
    }

    async setBuildPreset(presetName: string, folder?: vscode.WorkspaceFolder) {
        if (folder) {
            if (!this.useCMakePresets(folder)) {
                log.info(localize('skip.set.build.preset', 'Using kits, skip setting build preset: {0}', presetName));
                return;
            }
            await this.getActiveProject()?.presetsController.setBuildPreset(presetName);
        } else {
            for (const project of this.projectController.getAllCMakeProjects()) {
                if (!project.useCMakePresets) {
                    log.info(localize('skip.set.build.preset', 'Using kits, skip setting build preset: {0}', presetName));
                    return;
                }
                await project.presetsController.setBuildPreset(presetName);
            }
        }
    }

    async setTestPreset(presetName: string, folder?: vscode.WorkspaceFolder) {
        if (folder) {
            if (!this.useCMakePresets(folder)) {
                log.info(localize('skip.set.test.preset', 'Using kits, skip setting test preset: {0}', presetName));
                return;
            }
            await this.getActiveProject()?.presetsController.setTestPreset(presetName);
        } else {
            for (const project of this.projectController.getAllCMakeProjects()) {
                if (!project.useCMakePresets) {
                    log.info(localize('skip.set.test.preset', 'Using kits, skip setting test preset: {0}', presetName));
                    return;
                }
                await project.presetsController.setTestPreset(presetName);
            }
        }
    }

    async setPackagePreset(presetName: string, folder?: vscode.WorkspaceFolder) {
        if (folder) {
            if (!this.useCMakePresets(folder)) {
                log.info(localize('skip.set.package.preset', 'Using kits, skip setting package preset: {0}', presetName));
                return;
            }
            await this.getActiveProject()?.presetsController.setPackagePreset(presetName);
        } else {
            for (const project of this.projectController.getAllCMakeProjects()) {
                if (!project.useCMakePresets) {
                    log.info(localize('skip.set.package.preset', 'Using kits, skip setting package preset: {0}', presetName));
                    return;
                }
                await project.presetsController.setPackagePreset(presetName);
            }
        }
    }

    async setWorkflowPreset(presetName: string, folder?: vscode.WorkspaceFolder) {
        if (folder) {
            if (!this.useCMakePresets(folder)) {
                log.info(localize('skip.set.workflow.preset', 'Using kits, skip setting workflow preset: {0}', presetName));
                return;
            }
            await this.getActiveProject()?.presetsController.setWorkflowPreset(presetName);
        } else {
            for (const project of this.projectController.getAllCMakeProjects()) {
                if (!project.useCMakePresets) {
                    log.info(localize('skip.set.workflow.preset', 'Using kits, skip setting workflow preset: {0}', presetName));
                    return;
                }
                await project.presetsController.setWorkflowPreset(presetName);
            }
        }
    }

    useCMakePresets(folder: vscode.WorkspaceFolder): boolean {
        return this.projectController.useCMakePresetsForFolder(folder);
    }

    ensureCppToolsProviderRegistered() {
        if (!this.configProviderRegistered) {
            this.doRegisterCppTools();
            this.configProviderRegistered = true;
        }
    }

    doRegisterCppTools() {
        if (this.cppToolsAPI) {
            this.cppToolsAPI.registerCustomConfigurationProvider(this.configProvider);
        }
    }

    cleanOutputChannel() {
        if (this.workspaceConfig.clearOutputBeforeBuild) {
            log.clearOutputChannel();
        }
    }

    // The below functions are all wrappers around the backend.
    async runCMakeCommandForProject(command: RunCMakeCommand,
        cmakeProject = this.getActiveProject(),
        precheck?: (cmakeProject: CMakeProject) => Promise<boolean>): Promise<any> {
        if (!cmakeProject) {
            rollbar.error(localize('no.active.cmake.project', 'No active CMake project.'));
            return -2;
        }
        if (!await this.ensureActiveConfigurePresetOrKit(cmakeProject)) {
            return -1;
        }
        if (precheck && !await precheck(cmakeProject)) {
            return -100;
        }

        return command(cmakeProject);
    }

    async runCMakeCommandForAll(command: RunCMakeCommand, precheck?: (cmakeProject: CMakeProject) => Promise<boolean>, cleanOutputChannel?: boolean): Promise<any> {
        if (cleanOutputChannel) {
            this.cleanOutputChannel();
        }
        const projects = this.projectController.getAllCMakeProjects();
        for (const project of projects) {
            if (!await this.ensureActiveConfigurePresetOrKit(project)) {
                return -1;
            }
            if (precheck && !await precheck(project)) {
                return -100;
            }

            const retc = await command(project);
            if (retc) {
                return retc;
            }
        }
        // Succeeded
        return 0;
    }

    private getProjectFromFolder(folder?: vscode.WorkspaceFolder | string, sourceDir?: string) {
        const workspaceFolder: vscode.WorkspaceFolder | undefined = this.getWorkspaceFolder(folder);
        if (workspaceFolder) {
            const activeProject: CMakeProject | undefined = this.getActiveProject();
            const projects: CMakeProject[] | undefined = this.projectController.getProjectsForWorkspaceFolder(workspaceFolder);
            if (!projects || projects.length === 0) {
                return activeProject;
            } else {
                // Choose project by corresponding source directory (use platformNormalizePath for case-insensitive matching on Windows)
                return projects.find(project => sourceDir && (util.platformNormalizePath(sourceDir) === util.platformNormalizePath(project.folderPath)))
                    // Choose project by folder of active project
                    ?? projects.find(project => activeProject && (util.platformNormalizePath(activeProject.folderPath) === util.platformNormalizePath(project.folderPath)))
                    // Fallback to first project
                    ?? projects[0];
            }
        }
        return undefined;
    }

    runCMakeCommand(command: RunCMakeCommand, folder?: vscode.WorkspaceFolder, precheck?: (cmakeProject: CMakeProject) => Promise<boolean>, cleanOutputChannel?: boolean, sourceDir?: string): Promise<any> {
        if (cleanOutputChannel) {
            this.cleanOutputChannel();
        }
        const project = this.getProjectFromFolder(folder, sourceDir);
        if (project) {
            return this.runCMakeCommandForProject(command, project, precheck);
        }

        rollbar.error(localize('invalid.folder', 'Invalid folder.'));
        return this.runCMakeCommandForProject(command, project, precheck);
    }

    async queryCMakeProject(query: QueryCMakeProject, folder?: vscode.WorkspaceFolder | string) {
        const project = this.getProjectFromFolder(folder);
        if (project) {
            if (!await this.ensureActiveConfigurePresetOrKit(project)) {
                return null;
            }
            return query(project);
        }

        rollbar.error(localize('invalid.folder', 'Invalid folder.'));
        return null;
    }

    cleanConfigure(folder?: vscode.WorkspaceFolder) {
        telemetry.logEvent("deleteCacheAndReconfigure");
        return this.runCMakeCommand(async cmakeProject => (await cmakeProject.cleanConfigure(ConfigureTrigger.commandCleanConfigure)).exitCode, folder, undefined, true);
    }

    cleanConfigureWithDebugger(folder?: vscode.WorkspaceFolder) {
        return vscode.debug.startDebugging(undefined, {
            name: localize("cmake.debug.name", "CMake Debugger"),
            request: "launch",
            type: "cmake",
            cmakeDebugType: "configure",
            pipeName: getDebuggerPipeName(),
            folder,
            fromCommand: true
        });
    }

    cleanConfigureWithDebuggerInternal(debuggerInformation: DebuggerInformation, folder?: vscode.WorkspaceFolder) {
        telemetry.logEvent("deleteCacheAndReconfigureWithDebugger");
        return this.runCMakeCommand(async cmakeProject => (await cmakeProject.cleanConfigureWithDebugger(ConfigureTrigger.commandCleanConfigureWithDebugger, debuggerInformation)).exitCode, folder, undefined, true);
    }

    cleanConfigureAll() {
        telemetry.logEvent("deleteCacheAndReconfigure");
        return this.runCMakeCommandForAll(async cmakeProject => (await cmakeProject.cleanConfigure(ConfigureTrigger.commandCleanConfigureAll)).exitCode, undefined, true);
    }

    fullCleanConfigure(folder?: vscode.WorkspaceFolder) {
        telemetry.logEvent("deleteBuildDirAndReconfigure");
        return this.runCMakeCommand(async cmakeProject => (await cmakeProject.fullCleanConfigure(ConfigureTrigger.commandFullCleanConfigure)).exitCode, folder, undefined, true);
    }

    fullCleanConfigureAll() {
        telemetry.logEvent("deleteBuildDirAndReconfigure");
        return this.runCMakeCommandForAll(async cmakeProject => (await cmakeProject.fullCleanConfigure(ConfigureTrigger.commandFullCleanConfigureAll)).exitCode, undefined, true);
    }

    cleanConfigureAllWithDebugger(trigger?: ConfigureTrigger) {
        return vscode.debug.startDebugging(undefined, {
            name: localize("cmake.debug.name", "CMake Debugger"),
            request: "launch",
            type: "cmake",
            cmakeDebugType: "configure",
            pipeName: getDebuggerPipeName(),
            trigger,
            fromCommand: true
        });
    }

    cleanConfigureAllWithDebuggerInternal(debuggerInformation: DebuggerInformation, trigger?: ConfigureTrigger) {
        telemetry.logEvent("deleteCacheAndReconfigureWithDebugger");
        return this.runCMakeCommandForAll(cmakeProject => cmakeProject.cleanConfigureWithDebugger(trigger ?? ConfigureTrigger.commandCleanConfigureAllWithDebugger, debuggerInformation), undefined, true);
    }

    configure(folder?: vscode.WorkspaceFolder, showCommandOnly?: boolean, sourceDir?: string) {
        return this.runCMakeCommand(
            async cmakeProject => (await cmakeProject.configureInternal(ConfigureTrigger.commandConfigure, [], showCommandOnly ? ConfigureType.ShowCommandOnly : ConfigureType.Normal)).exitCode,
            folder, undefined, true, sourceDir);
    }

    configureWithDebugger(folder?: vscode.WorkspaceFolder, sourceDir?: string, trigger?: ConfigureTrigger) {
        return vscode.debug.startDebugging(undefined, {
            name: localize("cmake.debug.name", "CMake Debugger"),
            request: "launch",
            type: "cmake",
            cmakeDebugType: "configure",
            pipeName: getDebuggerPipeName(),
            folder,
            sourceDir,
            trigger,
            fromCommand: true
        });
    }

    configureWithDebuggerInternal(debuggerInformation: DebuggerInformation, folder?: vscode.WorkspaceFolder, showCommandOnly?: boolean, sourceDir?: string, trigger?: ConfigureTrigger) {
        return this.runCMakeCommand(
            async cmakeProject => (await cmakeProject.configureInternal(trigger ?? ConfigureTrigger.commandConfigureWithDebugger, [], showCommandOnly ? ConfigureType.ShowCommandOnly : ConfigureType.NormalWithDebugger, debuggerInformation)).exitCode,
            folder, undefined, true, sourceDir);
    }

    showConfigureCommand(folder?: vscode.WorkspaceFolder) {
        return this.configure(folder, true, undefined);
    }

    configureAll() {
        return this.runCMakeCommandForAll(async cmakeProject => ((await cmakeProject.configureInternal(ConfigureTrigger.commandCleanConfigureAll, [], ConfigureType.Normal)).exitCode), undefined, true);
    }

    configureAllWithDebugger(trigger?: ConfigureTrigger) {
        return vscode.debug.startDebugging(undefined, {
            name: localize("cmake.debug.name", "CMake Debugger"),
            request: "launch",
            type: "cmake",
            cmakeDebugType: "configure",
            pipeName: getDebuggerPipeName(),
            trigger,
            fromCommand: true
        });
    }

    configureAllWithDebuggerInternal(debuggerInformation: DebuggerInformation, trigger?: ConfigureTrigger) {
        // I need to add ConfigureTriggers that account for coming from the project status view or project outline.
        return this.runCMakeCommandForAll(async cmakeProject => (await cmakeProject.configureInternal(trigger ?? ConfigureTrigger.commandConfigureAllWithDebugger, [], ConfigureType.NormalWithDebugger, debuggerInformation)).exitCode, undefined, true);
    }

    editCacheUI() {
        telemetry.logEvent("editCMakeCache", { command: "editCMakeCacheUI" });
        return this.runCMakeCommand(cmakeProject => cmakeProject.editCacheUI());
    }

    build(folder?: vscode.WorkspaceFolder, name?: string, sourceDir?: string, showCommandOnly?: boolean, isBuildCommand?: boolean) {
        telemetry.logEvent("build", { all: "false"});
        return this.runCMakeCommand(async cmakeProject => {
            const targets = name ? [name] : undefined;
            return (await cmakeProject.build(targets, showCommandOnly, (isBuildCommand === undefined) ? true : isBuildCommand)).exitCode;
        },
        folder,
        this.ensureActiveBuildPreset,
        true,
        sourceDir);
    }

    showBuildCommand(folder?: vscode.WorkspaceFolder, name?: string) {
        return this.build(folder, name, undefined, true, false);
    }

    buildAll(name?: string | string[]) {
        telemetry.logEvent("build", { all: "true"});
        return this.runCMakeCommandForAll(async cmakeProject => {
            const targets = util.isArrayOfString(name) ? name : util.isString(name) ? [name] : undefined;
            return (await cmakeProject.build(targets)).exitCode;
        },
        this.ensureActiveBuildPreset,
        true);
    }

    setDefaultTarget(folder?: vscode.WorkspaceFolder, name?: string, sourceDir?: string) {
        return this.runCMakeCommand(cmakeProject => cmakeProject.setDefaultTarget(name), folder, undefined, undefined, sourceDir);
    }

    setVariant(folder?: vscode.WorkspaceFolder, name?: string) {
        return this.runCMakeCommand(cmakeProject => cmakeProject.setVariant(name), folder);
    }

    async setVariantAll() {
        // Only supports default variants for now
        const variantItems: vscode.QuickPickItem[] = [];
        const choices = DEFAULT_VARIANTS.buildType!.choices;
        for (const key in choices) {
            variantItems.push({
                label: choices[key]!.short,
                description: choices[key]!.long
            });
        }
        const choice = await vscode.window.showQuickPick(variantItems);
        if (choice) {
            return this.runCMakeCommandForAll(cmakeProject => cmakeProject.setVariant(choice.label));
        }
        return false;
    }

    install(folder?: vscode.WorkspaceFolder) {
        telemetry.logEvent("install", { all: "false"});
        return this.runCMakeCommand(cmakeProject => cmakeProject.install(), folder, undefined, true);
    }

    installAll() {
        telemetry.logEvent("install", { all: "true"});
        return this.runCMakeCommandForAll(cmakeProject => cmakeProject.install(), undefined, true);
    }

    editCache(folder: vscode.WorkspaceFolder) {
        telemetry.logEvent("editCMakeCache", { command: "editCMakeCache" });
        return this.runCMakeCommand(cmakeProject => cmakeProject.editCache(), folder);
    }

    clean(folder?: vscode.WorkspaceFolder) {
        telemetry.logEvent("clean", { all: "false"});
        return this.build(folder, 'clean', undefined, undefined, false);
    }

    cleanAll() {
        telemetry.logEvent("clean", { all: "true"});
        return this.buildAll(['clean']);
    }

    cleanRebuild(folder?: vscode.WorkspaceFolder) {
        telemetry.logEvent("cleanRebuild", { all: "false"});
        return this.runCMakeCommand(cmakeProject => cmakeProject.cleanRebuild(), folder, this.ensureActiveBuildPreset, true);
    }

    cleanRebuildAll() {
        telemetry.logEvent("cleanRebuild", { all: "true"});
        return this.runCMakeCommandForAll(cmakeProject => cmakeProject.cleanRebuild(), this.ensureActiveBuildPreset, true);
    }

    cleanConfigureAndBuild(folder?: vscode.WorkspaceFolder) {
        telemetry.logEvent("deleteCacheReconfigureAndBuild", { all: "false"});
        return this.runCMakeCommand(cmakeProject => cmakeProject.cleanConfigureAndBuild(ConfigureTrigger.commandCleanConfigure), folder, this.ensureActiveBuildPreset, true);
    }

    cleanConfigureAndBuildAll() {
        telemetry.logEvent("deleteCacheReconfigureAndBuild", { all: "true"});
        return this.runCMakeCommandForAll(cmakeProject => cmakeProject.cleanConfigureAndBuild(ConfigureTrigger.commandCleanConfigureAll), this.ensureActiveBuildPreset, true);
    }

    fullCleanConfigureAndBuild(folder?: vscode.WorkspaceFolder) {
        telemetry.logEvent("deleteBuildDirReconfigureAndBuild", { all: "false"});
        return this.runCMakeCommand(cmakeProject => cmakeProject.fullCleanConfigureAndBuild(ConfigureTrigger.commandFullCleanConfigure), folder, this.ensureActiveBuildPreset, true);
    }

    fullCleanConfigureAndBuildAll() {
        telemetry.logEvent("deleteBuildDirReconfigureAndBuild", { all: "true"});
        return this.runCMakeCommandForAll(cmakeProject => cmakeProject.fullCleanConfigureAndBuild(ConfigureTrigger.commandFullCleanConfigureAll), this.ensureActiveBuildPreset, true);
    }

    async buildWithTarget(target?: string) {
        telemetry.logEvent("build", { command: "buildWithTarget", all: "false"});
        this.cleanOutputChannel();
        let activeProject: CMakeProject | undefined = this.getActiveProject();
        if (!activeProject) {
            activeProject = await this.pickCMakeProject();
            if (!activeProject) {
                return; // Error or nothing is opened
            }
        } else {
            return activeProject.buildWithTarget(target);
        }
    }

    private async pickCMakeProject(): Promise<CMakeProject | undefined> {
        const projects: CMakeProject[] = this.projectController.getAllCMakeProjects();
        if (projects.length === 0) {
            return undefined;
        }
        interface ProjectItem extends vscode.QuickPickItem {
            cmakeProject: CMakeProject;
        }
        const items = projects.map(project => {
            const item: ProjectItem = {
                label: project.folderName,
                cmakeProject: project,
                description: project.folderPath
            };
            return item;
        });
        const selection = await vscode.window.showQuickPick(items, { placeHolder: localize('select.a.cmake.project', 'Select a cmake project') });
        if (selection) {
            console.assert(selection.cmakeProject.folderName, 'Project not found in project controller.');
            return selection.cmakeProject;
        }
    }

    /**
     * Compile a single source file.
     * @param file The file to compile. Either a file path or the URI to the file.
     * If not provided, compiles the file in the active text editor.
     */
    async compileFile(file?: string | vscode.Uri) {
        this.cleanOutputChannel();
        if (file instanceof vscode.Uri) {
            file = file.fsPath;
        }
        if (!file) {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                return null;
            }
            file = editor.document.uri.fsPath;
        }
        for (const project of this.projectController.getAllCMakeProjects()) {
            const term = await project.tryCompileFile(file);
            if (term) {
                return term;
            }
        }
        void vscode.window.showErrorMessage(localize('compilation information.not.found', 'Unable to find compilation information for this file'));
    }

    async selectWorkspace(folder?: vscode.WorkspaceFolder) {
        if (!folder) {
            return;
        }
        await this.updateActiveProject(folder);
    }

    ctest(folder?: vscode.WorkspaceFolder) {
        telemetry.logEvent("runTests", { all: "false"});
        return this.runCMakeCommand(cmakeProject => cmakeProject.ctest(), folder, this.ensureActiveTestPreset);
    }

    ctestAll() {
        telemetry.logEvent("runTests", { all: "true"});
        return this.runCMakeCommandForAll(cmakeProject => cmakeProject.ctest(), this.ensureActiveTestPreset);
    }

    cpack(folder?: vscode.WorkspaceFolder) {
        telemetry.logEvent("runCPack", { all: "false"});
        return this.runCMakeCommand(cmakeProject => cmakeProject.cpack(), folder, this.ensureActivePackagePreset);
    }

    cpackAll() {
        telemetry.logEvent("runCPack", { all: "true"});
        return this.runCMakeCommandForAll(cmakeProject => cmakeProject.cpack(), this.ensureActivePackagePreset);
    }

    workflow(folder?: vscode.WorkspaceFolder) {
        telemetry.logEvent("runWorkflow", { all: "false"});
        return this.runCMakeCommand(cmakeProject => cmakeProject.workflow(), folder, this.ensureActiveWorkflowPreset);
    }

    workflowAll() {
        telemetry.logEvent("runWorkflow", { all: "true"});
        return this.runCMakeCommandForAll(cmakeProject => cmakeProject.workflow(), this.ensureActiveWorkflowPreset);
    }

    revealTestExplorer(folder?: vscode.WorkspaceFolder) {
        return this.runCMakeCommand(cmakeProject => cmakeProject.revealTestExplorer(), folder, this.ensureActiveTestPreset);
    }

    refreshTests(folder?: vscode.WorkspaceFolder) {
        return this.runCMakeCommand(cmakeProject => cmakeProject.refreshTests(), folder);
    }

    refreshTestsAll() {
        return this.runCMakeCommandForAll(cmakeProject => cmakeProject.refreshTests());
    }

    runTest(folder?: vscode.WorkspaceFolder, testName?: string, sourceDir?: string) {
        if (!testName) {
            return Promise.resolve(null);
        }
        return this.runCMakeCommand(cmakeProject => cmakeProject.runTest(testName), folder, undefined, undefined, sourceDir);
    }

    debugCTest(folder?: vscode.WorkspaceFolder, testName?: string, sourceDir?: string) {
        if (!testName) {
            return Promise.resolve(null);
        }
        return this.runCMakeCommand(cmakeProject => cmakeProject.debugCTest(testName), folder, undefined, undefined, sourceDir);
    }

    /**
     * Run a test by name (called from CodeLens).
     * Finds the active project that contains this test and runs it.
     */
    async runTestFromCodeLens(testName: string) {
        try {
            const project = this.findProjectForTest(testName) ?? this.getActiveProject();
            if (!project) {
                void vscode.window.showErrorMessage(localize('no.active.cmake.project', 'No active CMake project.'));
                return;
            }
            log.info(localize('codelens.run.test', "Running test from CodeLens: '{0}'", testName));
            // Note: `await` is required so that a rejection from the async run is caught below
            // (and the test run is finalized) instead of escaping this handler silently.
            return await project.runTest(testName);
        } catch (err) {
            log.error(`Error running test from CodeLens: ${err}`);
            void vscode.window.showErrorMessage(localize('test.run.error', 'Failed to run test: {0}', String(err)));
        }
    }

    /**
     * Finds the CMake project that owns a test with the given name, falling back to undefined
     * when no project reports it (callers then use the active project).
     */
    private findProjectForTest(testName: string): CMakeProject | undefined {
        return this.projectController.getAllCMakeProjects()
            .find(project => (project.cTestController.getTestNames() ?? []).includes(testName));
    }

    /**
     * Debug a test by name (called from CodeLens).
     * Finds the active project that contains this test and debugs it.
     */
    async debugTestFromCodeLens(testName: string) {
        try {
            const project = this.findProjectForTest(testName) ?? this.getActiveProject();
            if (!project) {
                void vscode.window.showErrorMessage(localize('no.active.cmake.project', 'No active CMake project.'));
                return;
            }
            log.info(localize('codelens.debug.test', "Debugging test from CodeLens: '{0}'", testName));
            return await project.debugCTest(testName);
        } catch (err) {
            log.error(`Error debugging test from CodeLens: ${err}`);
            void vscode.window.showErrorMessage(localize('test.debug.error', 'Failed to debug test: {0}', String(err)));
        }
    }

    stop(folder?: vscode.WorkspaceFolder) {
        return this.runCMakeCommand(cmakeProject => cmakeProject.stop(), folder);
    }

    stopAll() {
        return this.runCMakeCommandForAll(cmakeProject => cmakeProject.stop());
    }

    async quickStart(folder?: vscode.WorkspaceFolder) {
        telemetry.logEvent("quickStart");

        // Check if there are no workspace folders open
        if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
            const openFolder = localize('open.folder', 'Open Folder');
            const result = await vscode.window.showErrorMessage(
                localize('no.folder.open.for.quickstart', 'No folder is open. Please open a folder to use CMake: Quick Start.'),
                openFolder
            );
            if (result === openFolder) {
                await vscode.commands.executeCommand('vscode.openFolder');
            }
            return -2;
        }

        return this.runCMakeCommandForProject(cmakeProject => cmakeProject.quickStart(folder));
    }

    addFileToCMakeLists(file?: vscode.Uri) {
        return this.runCMakeCommand(project => this.cmakeListsModifier.addSourceFileToCMakeLists(file, project));
    }

    removeFileFromCMakeLists(file?: vscode.Uri) {
        return this.runCMakeCommand(project => this.cmakeListsModifier.removeSourceFileFromCMakeLists(file, project));
    }

    resolveFolderTargetNameArgs(args?: FolderTargetNameArgsType): [ folder?: vscode.WorkspaceFolder | string, targetName?: string ] {
        let folder: vscode.WorkspaceFolder | string | undefined;
        let targetName: string | undefined;

        if (args === undefined) {
            folder = undefined;
            targetName = undefined;
        } else if (util.isString(args) || util.isWorkspaceFolder(args)) {
            folder = args;
            targetName = undefined;
        } else {
            folder = args.folder;
            targetName = args.targetName;
        }

        return [ folder, targetName ];
    }

    launchTargetPath(args?: FolderTargetNameArgsType) {
        const [folder, targetName] = this.resolveFolderTargetNameArgs(args);

        telemetry.logEvent("substitution", { command: "launchTargetPath" });
        return this.queryCMakeProject(async cmakeProject => {
            if (targetName !== undefined && targetName !== null) {
                return cmakeProject.launchTargetPath(targetName);
            }
            const targetPath = await cmakeProject.launchTargetPath();
            return targetPath;
        }, folder);
    }

    launchTargetDirectory(args?: FolderTargetNameArgsType) {
        const [folder, targetName] = this.resolveFolderTargetNameArgs(args);

        telemetry.logEvent("substitution", { command: "launchTargetDirectory" });
        return this.queryCMakeProject(async cmakeProject => {
            if (targetName !== undefined && targetName !== null) {
                return cmakeProject.launchTargetDirectory(targetName);
            }
            const targetDirectory = await cmakeProject.launchTargetDirectory();
            return targetDirectory;
        }, folder);
    }

    launchTargetFilename(args?: FolderTargetNameArgsType) {
        const [folder, targetName] = this.resolveFolderTargetNameArgs(args);

        telemetry.logEvent("substitution", { command: "launchTargetFilename" });
        return this.queryCMakeProject(async cmakeProject => {
            if (targetName !== undefined && targetName !== null) {
                return cmakeProject.launchTargetFilename(targetName);
            }
            const targetFilename = await cmakeProject.launchTargetFilename();
            return targetFilename;
        }, folder);
    }

    launchTargetName(args?: FolderTargetNameArgsType) {
        const [folder, targetName] = this.resolveFolderTargetNameArgs(args);

        telemetry.logEvent("substitution", { command: "launchTargetName" });
        return this.queryCMakeProject(async cmakeProject => {
            if (targetName !== undefined && targetName !== null) {
                return cmakeProject.launchTargetNameForSubstitution(targetName);
            }
            const targetFilename = await cmakeProject.launchTargetNameForSubstitution();
            return targetFilename;
        }, folder);
    }

    getLaunchTargetPath(args?: FolderTargetNameArgsType) {
        const [folder, targetName] = this.resolveFolderTargetNameArgs(args);

        telemetry.logEvent("substitution", { command: "getLaunchTargetPath" });
        return this.queryCMakeProject(async cmakeProject => {
            if (targetName !== undefined && targetName !== null) {
                return cmakeProject.getLaunchTargetPath(targetName);
            }
            const targetPath = await cmakeProject.getLaunchTargetPath();
            return targetPath;
        }, folder);
    }

    getLaunchTargetDirectory(args?: FolderTargetNameArgsType) {
        const [folder, targetName] = this.resolveFolderTargetNameArgs(args);

        telemetry.logEvent("substitution", { command: "getLaunchTargetDirectory" });
        return this.queryCMakeProject(async cmakeProject => {
            if (targetName !== undefined && targetName !== null) {
                return cmakeProject.getLaunchTargetDirectory(targetName);
            }
            const targetDirectory = await cmakeProject.getLaunchTargetDirectory();
            return targetDirectory;
        }, folder);
    }

    getLaunchTargetFilename(args?: FolderTargetNameArgsType) {
        const [folder, targetName] = this.resolveFolderTargetNameArgs(args);

        telemetry.logEvent("substitution", { command: "getLaunchTargetFilename" });
        return this.queryCMakeProject(async cmakeProject => {
            if (targetName !== undefined && targetName !== null) {
                return cmakeProject.getLaunchTargetFilename(targetName);
            }
            const targetFilename = await cmakeProject.getLaunchTargetFilename();
            return targetFilename;
        }, folder);
    }

    getLaunchTargetName(args?: FolderTargetNameArgsType) {
        const [folder, targetName] = this.resolveFolderTargetNameArgs(args);

        telemetry.logEvent("substitution", { command: "getLaunchTargetName" });
        return this.queryCMakeProject(async cmakeProject => {
            if (targetName !== undefined && targetName !== null) {
                return cmakeProject.getLaunchTargetName(targetName);
            }
            const targetFilename = await cmakeProject.getLaunchTargetName();
            return targetFilename;
        }, folder);
    }

    buildTargetName(folder?: vscode.WorkspaceFolder | string) {
        telemetry.logEvent("substitution", { command: "buildTargetName" });
        return this.queryCMakeProject(cmakeProject => cmakeProject.buildTargetName(), folder);
    }

    buildType(folder?: vscode.WorkspaceFolder | string) {
        telemetry.logEvent("substitution", { command: "buildType" });
        return this.queryCMakeProject(cmakeProject => cmakeProject.currentBuildType(), folder);
    }

    buildDirectory(folder?: vscode.WorkspaceFolder | string) {
        telemetry.logEvent("substitution", { command: "buildDirectory" });
        return this.queryCMakeProject(cmakeProject => cmakeProject.buildDirectory(), folder);
    }

    buildKit(folder?: vscode.WorkspaceFolder | string) {
        telemetry.logEvent("substitution", { command: "buildKit" });
        return this.queryCMakeProject(cmakeProject => cmakeProject.buildKit(), folder);
    }

    executableTargets(folder?: vscode.WorkspaceFolder | string) {
        telemetry.logEvent("substitution", { command: "executableTargets" });
        return this.queryCMakeProject(async cmakeProject => (await cmakeProject.executableTargets).map(target => target.name), folder);
    }

    tasksBuildCommand(folder?: vscode.WorkspaceFolder | string) {
        telemetry.logEvent("substitution", { command: "tasksBuildCommand" });
        return this.queryCMakeProject(cmakeProject => cmakeProject.tasksBuildCommand(), folder);
    }

    cacheVariable(args: { name?: string; default?: string }) {
        telemetry.logEvent("substitution", { input: "cacheVariable", ...args });
        return this.queryCMakeProject(cmakeProject => cmakeProject.cacheVariable(args.name, args.default));
    }

    debugTarget(folder?: vscode.WorkspaceFolder, name?: string, sourceDir?: string): Promise<vscode.DebugSession | null> {
        telemetry.logEvent("debug", { all: "false" });
        return this.runCMakeCommand(cmakeProject => cmakeProject.debugTarget(name), folder, undefined, true, sourceDir);
    }

    async debugTargetAll(): Promise<(vscode.DebugSession | null)[]> {
        telemetry.logEvent("debug", { all: "true" });
        const debugSessions: (vscode.DebugSession | null)[] = [];
        for (const cmakeProject of this.projectController.getAllCMakeProjects()) {
            debugSessions.push(await this.runCMakeCommandForProject(cmakeProject => cmakeProject.debugTarget(), cmakeProject));
        }
        return debugSessions;
    }

    launchTarget(folder?: vscode.WorkspaceFolder, name?: string, sourceDir?: string): Promise<vscode.Terminal | null> {
        telemetry.logEvent("launch", { all: "false" });
        return this.runCMakeCommand(cmakeProject => cmakeProject.launchTarget(name), folder, undefined, true, sourceDir);
    }

    async launchTargetAll(): Promise<(vscode.Terminal | null)[]> {
        telemetry.logEvent("launch", { all: "true" });
        const terminals: (vscode.Terminal | null)[] = [];
        for (const cmakeProject of this.projectController.getAllCMakeProjects()) {
            terminals.push(await this.runCMakeCommandForProject(cmakeProject => cmakeProject.launchTarget(), cmakeProject));
        }
        return terminals;
    }

    selectLaunchTarget(folder?: vscode.WorkspaceFolder, name?: string, sourceDir?: string) {
        return this.runCMakeCommand(cmakeProject => cmakeProject.selectLaunchTarget(name), folder, undefined, undefined, sourceDir);
    }

    selectBuildAndLaunchTarget(folder?: vscode.WorkspaceFolder, name?: string, sourceDir?: string) {
        return this.runCMakeCommand(cmakeProject => cmakeProject.selectBuildAndLaunchTarget(name), folder, undefined, undefined, sourceDir);
    }

    async resetState(folder?: vscode.WorkspaceFolder) {
        telemetry.logEvent("resetExtension");
        if (folder) {
            await this.runCMakeCommand(cmakeProject => cmakeProject.resetState(), folder);
        } else {
            await this.runCMakeCommandForAll(cmakeProject => cmakeProject.resetState());
        }

        void vscode.commands.executeCommand('workbench.action.reloadWindow');
    }

    openSettings() {
        void vscode.commands.executeCommand('workbench.action.openSettings', '@ext:ms-vscode.cmake-tools');
    }

    async viewLog() {
        telemetry.logEvent("openLogFile");
        await logging.showLogFile();
    }

    async logDiagnostics() {
        telemetry.logEvent("logDiagnostics");
        const configurations: DiagnosticsConfiguration[] = [];
        const settings: DiagnosticsSettings[] = [];
        for (const project of this.projectController.getAllCMakeProjects()) {
            configurations.push(await project.getDiagnostics());
            settings.push(await project.getSettingsDiagnostics());
        }

        const result: Diagnostics = {
            os: platform(),
            vscodeVersion: vscode.version,
            cmtVersion: util.thisExtensionPackage().version,
            configurations,
            cpptoolsIntegration: this.configProvider.getDiagnostics(),
            settings
        };
        const output = logging.channelManager.get("CMake Diagnostics");
        output.clear();
        output.appendLine(JSON.stringify(result, null, 2));
        output.show();
    }

    async clearBuildDiagnostics() {
        telemetry.logEvent("clearBuildDiagnostics");
        collections.clearAll();
    }

    activeCMakeWorkspaceFolder(): vscode.WorkspaceFolder | undefined {
        return this.getActiveProject()?.workspaceFolder;
    }

    activeFolderName(): string {
        return this.projectController.activeFolderName || '';
    }

    activeFolderPath(): string {
        return this.projectController.activeFolderPath || '';
    }

    public getActiveProject(): CMakeProject | undefined {
        return this.projectController.getActiveCMakeProject();
    }

    async hideLaunchCommand(shouldHide: boolean = true) {
        // Don't hide command selectLaunchTarget here since the target can still be useful, one example is ${command:cmake.launchTargetPath} in launch.json
        // await this.projectController.hideLaunchButton(shouldHide);
        this.statusBar.hideLaunchButton(shouldHide);
        await this.projectStatus.hideLaunchButton(shouldHide);
        await setContextAndStore(hideLaunchCommandKey, shouldHide);
    }

    async hideDebugCommand(shouldHide: boolean = true) {
        // Don't hide command selectLaunchTarget here since the target can still be useful, one example is ${command:cmake.launchTargetPath} in launch.json
        // await this.projectController.hideDebugButton(shouldHide);
        this.statusBar.hideDebugButton(shouldHide);
        await this.projectStatus.hideDebugButton(shouldHide);
        await setContextAndStore(hideDebugCommandKey, shouldHide);
    }

    async hideBuildCommand(shouldHide: boolean = true) {
        // await this.projectController.hideBuildButton(shouldHide);
        this.statusBar.hideBuildButton(shouldHide);
        await this.projectStatus.hideBuildButton(shouldHide);
        await setContextAndStore(hideBuildCommandKey, shouldHide);
    }

    // Answers whether the workspace contains at least one project folder that is CMake based,
    // without recalculating the valid states of CMakeLists.txt.
    workspaceHasAtLeastOneProject(): boolean {
        const projects: CMakeProject[] | undefined = this.projectController.getAllCMakeProjects();
        if (!projects || projects.length === 0) {
            return false;
        }
        return projects.some(project => project.hasCMakeLists());
    }

    /**
     * Get all CMake projects in the workspace
     *
     * @returns All CMake projects in the workspace
     */
    getAllCMakeProjects(): CMakeProject[] {
        return this.projectController.getAllCMakeProjects();
    }

    /**
     * Get the CMake project for the given folder
     *
     * @param folder The folder to get the project for
     * @returns The CMake project for the folder
     */
    async getProjectForFolder(folder: vscode.WorkspaceFolder): Promise<CMakeProject | undefined> {
        return this.projectController.getProjectForFolder(folder.uri.fsPath);
    }

    activeConfigurePresetName(): string {
        telemetry.logEvent("substitution", { command: "activeConfigurePresetName" });
        return this.getActiveProject()?.configurePreset?.name || '';
    }

    activeBuildPresetName(): string {
        telemetry.logEvent("substitution", { command: "activeBuildPresetName" });
        return this.getActiveProject()?.buildPreset?.name || '';
    }

    activeTestPresetName(): string {
        telemetry.logEvent("substitution", { command: "activeTestPresetName" });
        return this.getActiveProject()?.testPreset?.name || '';
    }

    activePackagePresetName(): string {
        telemetry.logEvent("substitution", { command: "activePackagePresetName" });
        return this.getActiveProject()?.packagePreset?.name || '';
    }

    activeWorkflowPresetName(): string {
        telemetry.logEvent("substitution", { command: "activeWorkflowPresetName" });
        return this.getActiveProject()?.workflowPreset?.name || '';
    }

    /**
     * Opens CMakePresets.json at the root of the project. Creates one if it does not exist.
     */
    async openCMakePresets(): Promise<void> {
        await this.getActiveProject()?.presetsController.openCMakePresets();
    }

    /**
     * Appends the build directory of the active project to the current workspace
     */
    async appendBuildDirectoryToWorkspace() {
        await this.getActiveProject()?.appendBuildDirectoryToWorkspace();
    }

    /**
     * Show UI to allow the user to add an active configure preset
     */
    async addConfigurePreset(folder: vscode.WorkspaceFolder): Promise<boolean> {
        if (util.isTestMode()) {
            log.trace(localize('add.config.preset.in.test.mode', 'Running CMakeTools in test mode. addConfigurePreset is disabled.'));
            return false;
        }

        const cmakeProject = this.getProjectFromFolder(folder);
        if (!cmakeProject) {
            return false;
        }

        return cmakeProject.presetsController.addConfigurePreset();
    }

    /**
     * Show UI to allow the user to add an active build preset
     */
    async addBuildPreset(folder: vscode.WorkspaceFolder): Promise<boolean> {
        if (util.isTestMode()) {
            log.trace(localize('add.build.preset.in.test.mode', 'Running CMakeTools in test mode. addBuildPreset is disabled.'));
            return false;
        }

        const cmakeProject = this.getProjectFromFolder(folder);
        if (!cmakeProject) {
            return false;
        }

        return cmakeProject.presetsController.addBuildPreset();
    }

    /**
     * Show UI to allow the user to add an active test preset
     */
    async addTestPreset(folder: vscode.WorkspaceFolder): Promise<boolean> {
        if (util.isTestMode()) {
            log.trace(localize('add.test.preset.in.test.mode', 'Running CMakeTools in test mode. addTestPreset is disabled.'));
            return false;
        }

        const cmakeProject = this.getProjectFromFolder(folder);
        if (!cmakeProject) {
            return false;
        }

        return cmakeProject.presetsController.addTestPreset();
    }

    /**
     * Show UI to allow the user to add an active package preset
     */
    async addPackagePreset(folder: vscode.WorkspaceFolder): Promise<boolean> {
        if (util.isTestMode()) {
            log.trace(localize('add.package.preset.in.test.mode', 'Running CMakeTools in test mode. addPackagePreset is disabled.'));
            return false;
        }

        const cmakeProject = this.getProjectFromFolder(folder);
        if (!cmakeProject) {
            return false;
        }

        return cmakeProject.presetsController.addPackagePreset();
    }

    /**
     * Show UI to allow the user to add an active test preset
     */
    async addWorkflowPreset(folder: vscode.WorkspaceFolder): Promise<boolean> {
        if (util.isTestMode()) {
            log.trace(localize('add.workflow.preset.in.test.mode', 'Running CMakeTools in test mode. addWorkflowPreset is disabled.'));
            return false;
        }

        const cmakeProject = this.getProjectFromFolder(folder);
        if (!cmakeProject) {
            return false;
        }

        return cmakeProject.presetsController.addWorkflowPreset();
    }

    // Referred in presetsController.ts
    /**
     * Show UI to allow the user to select an active configure preset
     */
    async selectConfigurePreset(folder?: vscode.WorkspaceFolder, reconfigureAfterSelection: boolean = true): Promise<string> {
        if (util.isTestMode()) {
            log.trace(localize('selecting.config.preset.in.test.mode', 'Running CMakeTools in test mode. selectConfigurePreset is disabled.'));
            return '';
        }

        const project = this.getProjectFromFolder(folder);
        if (!project) {
            return '';
        }

        if (!project.useCMakePresets) {
            log.info(localize('skip.set.configure.preset', 'Using kits, skip selecting configure preset'));
            return '';
        }

        const presetSelected = await project.presetsController.selectConfigurePreset(undefined, reconfigureAfterSelection);
        const configurePreset = project.configurePreset;
        this.statusBar.setConfigurePresetName(configurePreset?.displayName || configurePreset?.name || '');

        // Reset build and test presets since they might not be used with the selected configure preset
        const buildPreset = project.buildPreset;
        this.statusBar.setBuildPresetName(buildPreset?.displayName || buildPreset?.name || '');
        const testPreset = project.testPreset;
        this.statusBar.setTestPresetName(testPreset?.displayName || testPreset?.name || '');
        return presetSelected ? configurePreset?.name ?? '' : '';
    }

    viewConfigureSettings(): void {
        void vscode.commands.executeCommand('workbench.action.openSettings', '@id:cmake.configureArgs, @id:cmake.configureEnvironment, @id:cmake.environment');
    }

    /**
     * Show UI to allow the user to select an active build preset
     */
    async selectBuildPreset(folder?: vscode.WorkspaceFolder): Promise<string> {
        if (util.isTestMode()) {
            log.trace(localize('selecting.build.preset.in.test.mode', 'Running CMakeTools in test mode. selectBuildPreset is disabled.'));
            return '';
        }

        const project = this.getProjectFromFolder(folder);
        if (!project) {
            return '';
        }

        if (!project.useCMakePresets) {
            log.info(localize('skip.set.build.preset', 'Using kits, skip selecting build preset'));
            return '';
        }

        const presetSelected = await project.presetsController.selectBuildPreset();
        const buildPreset = project.buildPreset;
        this.statusBar.setBuildPresetName(buildPreset?.displayName || buildPreset?.name || '');
        return presetSelected ? buildPreset?.name ?? '' : '';
    }

    viewBuildSettings(): void {
        void vscode.commands.executeCommand('workbench.action.openSettings', '@id:cmake.buildArgs, @id:cmake.buildToolArgs @id:cmake.buildEnvironment @id:cmake.environment');
    }

    /**
     * Show UI to allow the user to select an active test preset
     */
    async selectTestPreset(folder?: vscode.WorkspaceFolder): Promise<string> {
        if (util.isTestMode()) {
            log.trace(localize('selecting.test.preset.in.test.mode', 'Running CMakeTools in test mode. selectTestPreset is disabled.'));
            return '';
        }

        const project = this.getProjectFromFolder(folder);
        if (!project) {
            return '';
        }

        if (!project.useCMakePresets) {
            log.info(localize('skip.set.test.preset', 'Using kits, skip selecting test preset'));
            return '';
        }

        const presetSelected = await project.presetsController.selectTestPreset();
        const testPreset = project.testPreset;
        this.statusBar.setTestPresetName(testPreset?.displayName || testPreset?.name || '');
        return presetSelected ? testPreset?.name ?? '' : '';
    }

    viewTestSettings(): void {
        void vscode.commands.executeCommand('workbench.action.openSettings', '@id:cmake.ctestArgs, @id:cmake.testEnvironment, @id:cmake.environment');
    }

    /**
     * Show UI to allow the user to select an active package preset
     */
    async selectPackagePreset(folder?: vscode.WorkspaceFolder): Promise<string> {
        if (util.isTestMode()) {
            log.trace(localize('selecting.package.preset.in.test.mode', 'Running CMakeTools in test mode. selectPackagePreset is disabled.'));
            return '';
        }

        const project = this.getProjectFromFolder(folder);
        if (!project) {
            return '';
        }

        if (!project.useCMakePresets) {
            log.info(localize('skip.set.package.preset', 'Using kits, skip selecting package preset'));
            return '';
        }

        const presetSelected = await project.presetsController.selectPackagePreset();
        const packagePreset = project.packagePreset;
        this.statusBar.setPackagePresetName(packagePreset?.displayName || packagePreset?.name || '');
        return presetSelected ? packagePreset?.name ?? '' : '';
    }

    /**
     * Show UI to allow the user to select an active workflow preset
     */
    async selectWorkflowPreset(folder?: vscode.WorkspaceFolder): Promise<string> {
        if (util.isTestMode()) {
            log.trace(localize('selecting.workflow.preset.in.test.mode', 'Running CMakeTools in test mode. selectWorkflowPreset is disabled.'));
            return '';
        }

        const project = this.getProjectFromFolder(folder);
        if (!project) {
            return '';
        }

        if (!project.useCMakePresets) {
            log.info(localize('skip.set.workflow.preset', 'Using kits, skip selecting workflow preset'));
            return '';
        }

        const presetSelected = await project.presetsController.selectWorkflowPreset();
        const workflowPreset = project.workflowPreset;
        this.statusBar.setWorkflowPresetName(workflowPreset?.displayName || workflowPreset?.name || '');
        return presetSelected ? workflowPreset?.name ?? '' : '';
    }

    public api: CMakeToolsApiImpl;

    get onBuildTargetChanged() {
        return this.onBuildTargetChangedEmitter.event;
    }
    private readonly onBuildTargetChangedEmitter = new vscode.EventEmitter<string>();

    get onLaunchTargetChanged() {
        return this.onLaunchTargetChangedEmitter.event;
    }
    private readonly onLaunchTargetChangedEmitter = new vscode.EventEmitter<string>();

    get onActiveProjectChanged() {
        return this.onActiveProjectChangedEmitter.event;
    }
    private readonly onActiveProjectChangedEmitter = new vscode.EventEmitter<vscode.Uri | undefined>();

    getProjectOutline() {
        return this.projectOutline;
    }

    getBookmarksProvider() {
        return this.bookmarksProvider;
    }
}

async function setup(context: vscode.ExtensionContext, progress?: ProgressHandle): Promise<api.CMakeToolsExtensionExports> {
    reportProgress(localize('initial.setup', 'Initial setup'), progress);
    const ext = extensionManager!;
    // A register function that helps us bind the commands to the extension
    function register<K extends keyof ExtensionManager>(name: K) {
        return vscode.commands.registerCommand(`cmake.${name}`, (...args: any[]) => {
            // Generate a unqiue ID that can be correlated in the log file.
            const id = util.randint(1000, 10000);
            // Create a promise that resolves with the command.
            const pr = (async () => {
                // Debug when the commands start/stop
                log.debug(`[${id}]`, `cmake.${name}`, localize('started', 'started'));
                // Bind the method
                const command = (ext[name] as Function).bind(ext);
                // Call the method
                const ret = await command(...args);
                try {
                    // Log the result of the command.
                    log.debug(localize('cmake.finished.returned', '{0} finished (returned {1})', `[${id}] cmake.${name}`, JSON.stringify(ret)));
                } catch (e) {
                    // Log, but don't try to serialize the return value.
                    log.debug(localize('cmake.finished.returned.unserializable', '{0} finished (returned an unserializable value)', `[${id}] cmake.${name}`));
                }
                // Return the result of the command.
                return ret;
            })();
            // Hand the promise to rollbar.
            rollbar.takePromise(name, {}, pr);
            // Return the promise so that callers will get the result of the command.
            return pr;
        });
    }

    context.subscriptions.push(
        vscode.debug.registerDebugAdapterDescriptorFactory(
            "cmake",
            new DebugAdapterNamedPipeServerDescriptorFactory()
        )
    );

    context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider("cmake", new DebugConfigurationProvider()));
    context.subscriptions.push(
        vscode.debug.registerDebugConfigurationProvider(
            "cmake",
            new DynamicDebugConfigurationProvider(),
            vscode.DebugConfigurationProviderTriggerKind.Dynamic)
    );

    // Resolve the ${cmake.test*} placeholders when a test's launch configuration is started directly
    // from the Run and Debug view (F5), rather than only from the Test Explorer (issue #4574).
    const ctestLaunchResolver = new CTestLaunchConfigurationProvider(ext.projectController);
    for (const debugType of ["cppdbg", "cppvsdbg", "lldb", "lldb-dap", "gdb"]) {
        context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider(debugType, ctestLaunchResolver));
    }
    log.debug(localize('registered.ctest.launch.resolver', 'Registered CTest launch configuration resolver for external debugger types.'));

    // List of functions that will be bound commands
    const funs: (keyof ExtensionManager)[] = [
        'activeFolderName',
        'activeFolderPath',
        'activeConfigurePresetName',
        'activeBuildPresetName',
        'activeTestPresetName',
        'activePackagePresetName',
        'activeWorkflowPresetName',
        "useCMakePresets",
        "openCMakePresets",
        "appendBuildDirectoryToWorkspace",
        'addConfigurePreset',
        'addBuildPreset',
        'addTestPreset',
        'addPackagePreset',
        'addWorkflowPreset',
        'selectConfigurePreset',
        'viewConfigureSettings',
        'selectBuildPreset',
        'viewBuildSettings',
        'selectTestPreset',
        'viewTestSettings',
        'selectPackagePreset',
        'viewPackageSettings',
        'selectWorkflowPreset',
        'selectActiveFolder',
        'editKits',
        'scanForKits',
        'scanForCompilers',
        'selectKit',
        'setKitByName',
        'setConfigurePreset',
        'setBuildPreset',
        'setTestPreset',
        'setPackagePreset',
        'setWorkflowPreset',
        'build',
        'showBuildCommand',
        'buildAll',
        'buildWithTarget',
        'setVariant',
        'setVariantAll',
        'install',
        'installAll',
        'editCache',
        'clean',
        'cleanAll',
        'cleanConfigure',
        'cleanConfigureWithDebugger',
        'cleanConfigureAll',
        'cleanConfigureAllWithDebugger',
        'fullCleanConfigure',
        'fullCleanConfigureAll',
        'cleanRebuild',
        'cleanRebuildAll',
        'cleanConfigureAndBuild',
        'cleanConfigureAndBuildAll',
        'fullCleanConfigureAndBuild',
        'fullCleanConfigureAndBuildAll',
        'configure',
        'configureWithDebugger',
        'showConfigureCommand',
        'configureAll',
        'configureAllWithDebugger',
        'editCacheUI',
        'ctest',
        'ctestAll',
        'cpack',
        'cpackAll',
        'workflow',
        'workflowAll',
        'revealTestExplorer',
        'refreshTests',
        'refreshTestsAll',
        'runTest',
        'debugCTest',
        'stop',
        'stopAll',
        'quickStart',
        'addFileToCMakeLists',
        'removeFileFromCMakeLists',
        'launchTargetPath',
        'launchTargetDirectory',
        'launchTargetFilename',
        'launchTargetName',
        'getLaunchTargetPath',
        'getLaunchTargetDirectory',
        'getLaunchTargetFilename',
        'getLaunchTargetName',
        'buildTargetName',
        'buildKit',
        'buildType',
        'buildDirectory',
        'executableTargets',
        'cacheVariable',
        'debugTarget',
        'debugTargetAll',
        'launchTarget',
        'launchTargetAll',
        'selectLaunchTarget',
        'selectBuildAndLaunchTarget',
        'setDefaultTarget',
        'resetState',
        'openSettings',
        'viewLog',
        'logDiagnostics',
        'clearBuildDiagnostics',
        'compileFile',
        'selectWorkspace',
        'tasksBuildCommand',
        'hideLaunchCommand',
        'hideDebugCommand',
        'hideBuildCommand'
        // 'toggleCoverageDecorations', // XXX: Should coverage decorations be revived?
    ];

    // Register the functions before the extension is done loading so that fast
    // fingers won't cause "unregistered command" errors while CMake Tools starts
    // up. The command wrapper will await on the extension promise.
    reportProgress(localize('loading.extension.commands', 'Loading extension commands'), progress);
    for (const key of funs) {
        log.trace(localize('register.command', 'Register CMakeTools extension command {0}', `cmake.${key}`));
        context.subscriptions.push(register(key));
    }
    if (util.isTestMode()) {
        log.trace(localize('register.command', 'Register CMakeTools extension command cmake.getSettingsChangePromise'));
        context.subscriptions.push(vscode.commands.registerCommand('cmake.getSettingsChangePromise', () => getSettingsChangePromise()));
    }

    // Helper to resolve a BookmarkNode to its underlying TargetNode
    const resolveTargetNode = (what: TargetNode | BookmarkNode): TargetNode | undefined => {
        if (what instanceof TargetNode) {
            return what;
        }
        if (what instanceof BookmarkNode) {
            // Fast path: the bookmark is already attached to a live TargetNode.
            if (what.bookmark.sourceNode instanceof TargetNode) {
                return what.bookmark.sourceNode;
            }
            // Fallback: try to resolve by stable id via the current project outline.
            const node = ext.getProjectOutline().findTargetNodeById(what.bookmark.id);
            if (node instanceof TargetNode) {
                what.bookmark.sourceNode = node;
                return node;
            }
            log.error(localize('bookmark.target.not.resolved', 'Bookmark "{0}" could not be resolved to a target. The project may need to be reconfigured.', what.bookmark.name));
        }
        return undefined;
    };

    context.subscriptions.push(...[
        // Special commands that don't require logging or separate error handling
        vscode.commands.registerCommand('cmake.outline.configureAll', () => runCommand('configureAll')),
        // add parameters that give a more specific configureTrigger
        vscode.commands.registerCommand('cmake.outline.configureAllWithDebugger', () => runCommand('configureAllWithDebugger', ConfigureTrigger.projectOutlineConfigureAllWithDebugger)),
        // add parameters that give a more specific configureTrigger
        vscode.commands.registerCommand(
            "cmake.outline.search",
            async () => {
                const result = await vscode.window.showInputBox({
                    prompt: localize('search.project.outline', 'Enter a search term to filter the Project Outline'),
                    value: ext.getProjectOutline().getSearchTerm()
                });
                if (result !== undefined) {
                    await ext.getProjectOutline().setSearchTerm(result);
                }
            }
        ),
        vscode.commands.registerCommand(
            "cmake.outline.clearFilter",
            async () => {
                await ext.getProjectOutline().setSearchTerm("");
            }
        ),
        vscode.commands.registerCommand(
            "cmake.outline.toggleBookmark",
            async (node?: BaseNode) => {
                if (!node) {
                    return;
                }

                let nodeName: string = '';
                if (node instanceof TargetNode) {
                    nodeName = node.name;
                } else if (node instanceof SourceFileNode) {
                    nodeName = node.name;
                } else if (node instanceof DirectoryNode) {
                    nodeName = node.pathPart;
                } else {
                    nodeName = node.id;
                }

                const wasAdded = await ext.getBookmarksProvider().toggleBookmark(node);
                const action = wasAdded ? localize('added.to', 'added to') : localize('removed.from', 'removed from');
                void vscode.window.showInformationMessage(localize('bookmark.toggled', '"{0}" {1} bookmarks', nodeName, action));
                ext.getProjectOutline().refresh(); // Refresh the outline to show the bookmark icon change
            }
        ),
        vscode.commands.registerCommand(
            "cmake.outline.removeBookmark",
            async (bookmarkNode?: any) => {
                if (bookmarkNode?.bookmark) {
                    await ext.getBookmarksProvider().removeBookmark(bookmarkNode.bookmark.id);
                    void vscode.window.showInformationMessage(localize('bookmark.removed', 'Bookmark for "{0}" removed', bookmarkNode.bookmark.name));
                    ext.getProjectOutline().refresh(); // Refresh the outline to remove the bookmark from the list
                }
            }
        ),
        vscode.commands.registerCommand(
            "cmake.outline.removeBookmarkInline",
            async (node?: BaseNode) => {
                if (!node) {
                    return;
                }
                await ext.getBookmarksProvider().removeBookmark(node.id);
                const nodeName = node instanceof TargetNode ? node.name : node instanceof SourceFileNode ? node.name : node instanceof DirectoryNode ? node.pathPart : node.id;
                void vscode.window.showInformationMessage(localize('bookmark.removed', 'Bookmark for "{0}" removed', nodeName));
                ext.getProjectOutline().refresh(); // Refresh the outline to remove the bookmark from the list
            }
        ),
        vscode.commands.registerCommand(
            "cmake.bookmarks.clearAll",
            async () => {
                const result = await vscode.window.showWarningMessage(
                    localize('clear.all.bookmarks.confirm', 'Are you sure you want to clear all bookmarks?'),
                    localize('yes', 'Yes'), localize('no', 'No')
                );
                if (result === localize('yes', 'Yes')) {
                    await ext.getBookmarksProvider().clearAllBookmarks();
                    void vscode.window.showInformationMessage(localize('all.bookmarks.cleared', 'All bookmarks cleared'));
                    ext.getProjectOutline().refresh(); // Refresh the outline to remove all bookmarks from the list
                }
            }
        ),
        vscode.commands.registerCommand('cmake.outline.buildAll', () => runCommand('buildAll')),
        vscode.commands.registerCommand('cmake.outline.stopAll', () => runCommand('stopAll')),
        vscode.commands.registerCommand('cmake.outline.cleanAll', () => runCommand('cleanAll')),
        vscode.commands.registerCommand('cmake.outline.cleanConfigureAll', () => runCommand('cleanConfigureAll')),
        vscode.commands.registerCommand('cmake.outline.cleanConfigureAllWithDebugger', () => runCommand('cleanConfigureAllWithDebugger', ConfigureTrigger.projectOutlineCleanConfigureAllWithDebugger)),
        vscode.commands.registerCommand('cmake.outline.fullCleanConfigureAll', () => runCommand('fullCleanConfigureAll')),
        vscode.commands.registerCommand('cmake.outline.editCacheUI', () => runCommand('editCacheUI')),
        vscode.commands.registerCommand('cmake.outline.cleanRebuildAll', () => runCommand('cleanRebuildAll')),
        vscode.commands.registerCommand('cmake.outline.cleanConfigureAndBuildAll', () => runCommand('cleanConfigureAndBuildAll')),
        vscode.commands.registerCommand('cmake.outline.fullCleanConfigureAndBuildAll', () => runCommand('fullCleanConfigureAndBuildAll')),
        // Commands for outline items
        vscode.commands.registerCommand('cmake.outline.configure', async (what: ProjectNode|SourceFileNode) => {
            if (what instanceof ProjectNode) {
                await runCommand('configure', what.folder, false, what.sourceDirectory);
            } else if (what instanceof SourceFileNode) {
                await runCommand('configure', what.folder, false, what.sourcePath);
            }
        }),
        vscode.commands.registerCommand('cmake.outline.configureWithDebugger', async (what: SourceFileNode) => {
            await runCommand('configureWithDebugger', what.folder, what.sourcePath, ConfigureTrigger.projectOutlineConfigureWithDebugger);
        }),
        vscode.commands.registerCommand('cmake.outline.build', (what: ProjectNode) => runCommand('build', what.folder, "all", what.sourceDirectory)),
        vscode.commands.registerCommand('cmake.outline.clean', (what: ProjectNode) => runCommand('build', what.folder, "clean", what.sourceDirectory)),
        vscode.commands.registerCommand('cmake.outline.buildTarget', (what: TargetNode | BookmarkNode) => {
            const target = resolveTargetNode(what);
            if (target) {
                return runCommand('build', target.folder, target.name, target.sourceDir);
            }
        }),
        vscode.commands.registerCommand('cmake.outline.runUtilityTarget', (what: TargetNode | BookmarkNode) => {
            const target = resolveTargetNode(what);
            if (target) {
                return runCommand('build', target.folder, target.name, target.sourceDir);
            }
        }),
        vscode.commands.registerCommand('cmake.outline.debugTarget', (what: TargetNode | BookmarkNode) => {
            const target = resolveTargetNode(what);
            if (target) {
                return runCommand('debugTarget', target.folder, target.name, target.sourceDir);
            }
        }),
        vscode.commands.registerCommand('cmake.outline.launchTarget', (what: TargetNode | BookmarkNode) => {
            const target = resolveTargetNode(what);
            if (target) {
                return runCommand('launchTarget', target.folder, target.name, target.sourceDir);
            }
        }),
        vscode.commands.registerCommand('cmake.outline.setDefaultTarget', (what: TargetNode | BookmarkNode) => {
            const target = resolveTargetNode(what);
            if (target) {
                return runCommand('setDefaultTarget', target.folder, target.name, target.sourceDir);
            }
        }),
        vscode.commands.registerCommand('cmake.outline.setLaunchTarget', (what: TargetNode | BookmarkNode) => {
            const target = resolveTargetNode(what);
            if (target) {
                return runCommand('selectLaunchTarget', target.folder, target.name, target.sourceDir);
            }
        }),
        vscode.commands.registerCommand('cmake.outline.revealInCMakeLists', (what: TargetNode | BookmarkNode) => {
            const target = resolveTargetNode(what);
            if (target) {
                return target.openInCMakeLists();
            }
        }),
        vscode.commands.registerCommand('cmake.outline.runTest', (what: CTestTestNode) => runCommand('runTest', what.folder, what.testName, what.sourceDir)),
        vscode.commands.registerCommand('cmake.outline.debugTest', (what: CTestTestNode) => runCommand('debugCTest', what.folder, what.testName, what.sourceDir)),
        vscode.commands.registerCommand('cmake.runTestFromCodeLens', (testName: string) => ext?.runTestFromCodeLens(testName)),
        vscode.commands.registerCommand('cmake.debugTestFromCodeLens', (testName: string) => ext?.debugTestFromCodeLens(testName)),
        vscode.commands.registerCommand('cmake.outline.compileFile', (what: SourceFileNode) => runCommand('compileFile', what.filePath)),
        // vscode.commands.registerCommand('cmake.outline.selectWorkspace', (what: WorkspaceFolderNode) => runCommand('selectWorkspace', what.wsFolder))
        vscode.commands.registerCommand('cmake.outline.selectWorkspace', (what: WorkspaceFolderNode) => runCommand('selectWorkspace', what.wsFolder)),
        // Notification of active project change (e.g. when cmake.sourceDirectory changes)
        vscode.commands.registerCommand('cmake.statusbar.update', () => extensionManager?.updateStatusBarForActiveProjectChange())
    ]);

    return { getApi: (version: api.Version) => {
        // Since our API is backwards compatible, we can make our version number match that which was requested.
        if (version === api.Version.v1 || version === api.Version.v2 || version === api.Version.v3 || version === api.Version.v4 || version === api.Version.v5) {
            ext.api.version = version;
        }
        return ext.api;
    }
    };
}

class SchemaProvider implements vscode.TextDocumentContentProvider {
    public async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        console.assert(uri.path[0] === '/', "A preceeding slash is expected on schema uri path");
        const fileName: string = uri.path.substr(1);
        const locale: string = util.getLocaleId();
        let localizedFilePath: string = path.join(util.thisExtensionPath(), "dist/schema/", locale, "schemas", fileName);
        const fileExists: boolean = await util.checkFileExists(localizedFilePath);
        if (!fileExists) {
            localizedFilePath = path.join(util.thisExtensionPath(), "schemas", fileName);
        }
        return fs.readFile(localizedFilePath, "utf8");
    }
}

/**
 * Cheap, best-effort preflight: returns true when a non-excluded workspace folder plausibly has a
 * CMake project (one `CMakeLists.txt` stat per configured source dir; no project/kit/preset init,
 * subprocess, or recursive scan). Fails open — only a definitive `ENOENT`/`ENOTDIR` counts as
 * "no project", so transient errors (e.g. `EMFILE`) and `${command:...}` source dirs still show the
 * placeholder. A false positive is harmless: the placeholder is inert and self-clears once init settles.
 */
async function workspaceHasCMakeProjectForInitialization(): Promise<boolean> {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        try {
            const config = ConfigurationReader.loadConfig(folder);

            // Mirror ProjectController.addFolder(): skip folders excluded from CMake project detection.
            const normalizedFolder = util.normalizePath(folder.uri.fsPath, { normCase: 'always' });
            const isExcluded = util.expandExcludePaths(config.exclude ?? [], folder)
                .some(excluded => util.normalizePath(excluded, { normCase: 'always' }) === normalizedFolder);
            if (isExcluded) {
                continue;
            }

            const sourceDirectories = Array.isArray(config.sourceDirectory) ? config.sourceDirectory : [config.sourceDirectory];
            const expansionOptions = { ...CMakeDriver.sourceDirExpansionOptions(folder.uri.fsPath), doNotSupportCommands: true };
            for (const sourceDirectory of sourceDirectories) {
                if (!sourceDirectory) {
                    continue;
                }
                // Can't resolve ${command:...} cheaply; fail open.
                if (sourceDirectory.includes('${command:')) {
                    return true;
                }
                let sourceDir = util.lightNormalizePath(await expandString(sourceDirectory, expansionOptions));
                if (path.basename(sourceDir).toLocaleLowerCase() === 'cmakelists.txt') {
                    // Tolerate a sourceDirectory pointing directly at CMakeLists.txt (matches normalizeAndVerifySourceDir).
                    sourceDir = path.dirname(sourceDir);
                }
                try {
                    await fs.stat(path.join(sourceDir, 'CMakeLists.txt'));
                    return true;
                } catch (statErr) {
                    if (isDefinitivelyAbsentError((statErr as NodeJS.ErrnoException)?.code)) {
                        continue; // Definitively absent; keep checking.
                    }
                    return true; // Transient/ambiguous error (e.g. EMFILE): fail open.
                }
            }
        } catch (e) {
            // Config/expansion error: fail open.
            log.debug(localize('init.preflight.inconclusive', 'CMake initialization preflight for folder {0} was inconclusive ({1}); showing the initializing placeholder.', folder.uri.fsPath, util.errorToString(e)));
            return true;
        }
    }
    return false;
}

/**
 * Starts up the extension.
 * @param context The extension context
 * @returns A promise that will resolve when the extension is ready for use
 */
export async function activate(context: vscode.ExtensionContext): Promise<api.CMakeToolsExtensionExports> {
    // CMakeTools versions newer or equal to #1.2 should not coexist with older versions
    // because the publisher changed (from vector-of-bool into ms-vscode),
    // causing many undesired behaviors (duplicate operations, registrations for UI elements, etc...)
    const oldCMakeToolsExtension = vscode.extensions.getExtension('vector-of-bool.cmake-tools');
    if (oldCMakeToolsExtension) {
        await vscode.window.showWarningMessage(localize('uninstall.old.cmaketools', 'Please uninstall any older versions of the CMake Tools extension. It is now published by Microsoft starting with version 1.2.0.'));
    }

    const twxsExtension = vscode.extensions.getExtension('twxs.cmake');
    const key = "ms-vscode.cmake-tools.twxs.cmake.showWarning";
    const showTwxsWarning = context.globalState.get(key, true);
    if (twxsExtension && showTwxsWarning) {
        const twxsUninstallString = localize('uninstall.twxs.uninstall', 'Uninstall twxs.cmake');
        void vscode.window.showWarningMessage(localize('uninstall.twxs.cmaketools', 'We recommend that you uninstall the twxs.cmake extension. The CMake Tools extension now provides Language Services and no longer depends on twxs.cmake.'),
            twxsUninstallString).then(async (selection) => {
            // Uninstall twxs.cmake if the user clicked the button or cancelled
            if (selection === twxsUninstallString || selection === undefined) {
                if (selection === twxsUninstallString) {
                    // Open extensions pane so user can uninstall the extension.
                    void vscode.commands.executeCommand(
                        "workbench.extensions.search",
                        "twxs.cmake"
                    );
                }

                // Don't show this warning again.
                await context.globalState.update(key, false);
            }
        });
    }

    if (vscode.workspace.getConfiguration('cmake').get('showOptionsMovedNotification')) {
        void vscode.window.showInformationMessage(
            localize('options.moved.notification.body', "Some status bar options in CMake Tools have now moved to the Project Status View in the CMake Tools sidebar. You can customize your view with the 'cmake.options' property in settings."),
            localize('options.moved.notification.configure.cmake.options', 'Configure CMake Options Visibility'),
            localize('options.moved.notification.do.not.show', "Do Not Show Again")
        ).then(async (selection) => {
            if (selection !== undefined) {
                if (selection === localize('options.moved.notification.configure.cmake.options', 'Configure CMake Options Visibility')) {
                    await vscode.commands.executeCommand('workbench.action.openSettings', 'cmake.options');
                } else if (selection === localize('options.moved.notification.do.not.show', "Do Not Show Again")) {
                    await vscode.workspace.getConfiguration('cmake').update('showOptionsMovedNotification', false, vscode.ConfigurationTarget.Global);
                }
            }
        });
    }

    // Start with a partial feature set view. The first valid CMake project will cause a switch to full feature set.
    await enableFullFeatureSet(false);

    // Register a protocol handler to serve localized schemas
    vscode.workspace.registerTextDocumentContentProvider('cmake-tools-schema', new SchemaProvider());
    await setContextAndStore("inCMakeProject", true);

    taskProvider = vscode.tasks.registerTaskProvider(CMakeTaskProvider.CMakeScriptType, cmakeTaskProvider);
    // Load a new extension manager
    extensionManager = await ExtensionManager.create(context);

    // Two-phase reveal: show the CMake activity-bar container with an "initializing" placeholder (from
    // viewsWelcome) as soon as the manager exists; real views/commands/status stay gated on
    // cmake:enableFullFeatureSet until init() completes.
    const languageServerOnlyMode = extensionManager.getWorkspaceConfig().languageServerOnlyMode;
    // The placeholder is never shown in language-server-only mode, so skip the preflight there.
    const hasCMakeProject = !languageServerOnlyMode && await workspaceHasCMakeProjectForInitialization();
    const showInitializingView = shouldShowInitializingView(hasCMakeProject, languageServerOnlyMode);
    try {
        if (showInitializingView) {
            // setContextValue (not setContextAndStore): this key gates only UI visibility, so it must
            // not trigger an active-commands recompute.
            await util.setContextValue(initializingContextKey, true);
        }
        await extensionManager.init();

        // need the extensionManager to be initialized for this.
        pinnedCommands = new PinnedCommands(extensionManager.getWorkspaceConfig(), extensionManager.extensionContext);

        const devToolsNotification = new DevToolsNotification();
        context.subscriptions.push(devToolsNotification.start(() => extensionManager?.workspaceHasAtLeastOneProject() ?? false, context.globalState));
        return await setup(context);
    } finally {
        // Always clear the placeholder so the icon never sticks on failure or when no project is found.
        await util.setContextValue(initializingContextKey, false);
    }
}

// Enable all or part of the CMake Tools palette commands
// and show or hide the buttons in the status bar, according to the boolean.
// The scope of this is the whole workspace.
export async function enableFullFeatureSet(fullFeatureSet: boolean) {
    const enableFeatureSet = fullFeatureSet && !extensionManager?.getWorkspaceConfig().languageServerOnlyMode;
    await setContextAndStore("cmake:enableFullFeatureSet", enableFeatureSet);
    extensionManager?.showStatusBar(enableFeatureSet);
}

export function getActiveProject(): CMakeProject | undefined {
    return extensionManager?.getActiveProject();
}

export async function setContextAndStore(key: string, value: any) {
    await util.setContextValue(key, value);
    extensionManager?.updateContextValues(key, value);
}

export function getExtensionActiveCommands(): string[] {
    return extensionManager ? extensionManager.extensionActiveCommands : [];
}

export function getExtensionLocalizedStrings(): {[key: string]: string} {
    return extensionManager ? extensionManager.extensionLocalizedStrings : {};
}

export function onExtensionActiveCommandsChanged(listener: () => any, thisObject: any | null) {
    extensionManager?.onExtensionActiveCommandsChanged(listener, thisObject);
}

// This method updates the full/partial view state.
// (by analyzing the valid state of its CMakeLists.txt)
// and also calculates the impact on the whole workspace.
// It is called whenever a project folder goes through a relevant event:
// sourceDirectory change, CMakeLists.txt creation/move/deletion.
export async function updateFullFeatureSet() {
    if (extensionManager) {
        await enableFullFeatureSet(extensionManager.workspaceHasAtLeastOneProject());
    } else {
        // This shouldn't normally happen (not finding a cmake project or not having a valid extension manager)
        // but just in case, disable full feature set.
        log.info(`We don't have an extension manager created yet. ` +
            `Feature set including CMake Tools commands palette is disabled.`);
        await enableFullFeatureSet(false);
    }
}

// this method is called when your extension is deactivated.
export async function deactivate() {
    log.debug(localize('deactivate.cmaketools', 'Deactivate CMakeTools'));
    if (extensionManager) {
        await extensionManager.asyncDispose();
    }
    if (taskProvider) {
        taskProvider.dispose();
    }
}

export function getStatusBar(): StatusBar | undefined {
    if (extensionManager) {
        return extensionManager.getStatusBar();
    }
}
