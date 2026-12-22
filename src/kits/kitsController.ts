'use strict';

import * as path from 'path';
import * as vscode from 'vscode';
import * as nls from 'vscode-nls';

import { CMakeProject, ConfigureTrigger, ConfigureType } from '@cmt/cmakeProject';
import {
    Kit,
    descriptionForKit,
    readKitsFile,
    scanForKits,
    USER_KITS_FILEPATH,
    kitsPathForWorkspaceFolder,
    OLD_USER_KITS_FILEPATH,
    SpecialKits,
    SpecialKitsCount,
    getAdditionalKits
} from '@cmt/kits/kit';
import * as logging from '@cmt/logging';
import { fs } from '@cmt/pr';
import rollbar from '@cmt/rollbar';
import { Strand } from '@cmt/strand';
import { ProgressHandle, reportProgress } from '@cmt/util';
import { ConfigurationType } from 'vscode-cmake-tools';
import * as which from 'which';
import { CompilerPathState, classifyCompilerPathProbe, classifyWhichResult } from '@cmt/kits/compilerPathState';

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();

const log = logging.createLogger('kitsController');

export enum KitsReadMode {
    userKits,
    folderKits,
    allAvailable
}

export interface ScanForKitsControllerOptions {
    directoriesToScan?: string[];
    removeStaleCompilerKits?: boolean;
}

export function shouldKeepUserKitAfterScan(kit: Kit, discoveredKitNames: ReadonlySet<string>, removeStaleCompilerKits: boolean): boolean {
    if (!removeStaleCompilerKits) {
        return true;
    }
    if (!kit.compilers) {
        return true;
    }
    if (kit.keep === true) {
        return true;
    }
    return discoveredKitNames.has(kit.name);
}

/**
 * Recursively collect subdirectories of `folder` (down to `depth` levels) to
 * scan for kits, skipping directories that cannot be read or entries that
 * cannot be stat-ed rather than aborting the whole scan. See #5020.
 */
export async function accumulateDirsToScan(folder: string, progress: ProgressHandle, cancel: vscode.CancellationToken, depth: number = 5): Promise<string[]> {
    if (cancel.isCancellationRequested) {
        return [];
    }

    const files: string[] = [];
    progress.report({ message: folder });
    let entries: string[];
    try {
        entries = await fs.readdir(folder);
    } catch (e: any) {
        log.debug(localize('skip.unreadable.dir', 'Skipping directory that could not be read while scanning for kits: {0} ({1})', folder, e.code ?? e.message ?? String(e)));
        return files;
    }
    // At the deepest level nothing is traversed or added, so skip the loop
    // entirely to avoid stat-ing every entry in large directories.
    if (depth > 0) {
        for (const file of entries) {
            if (cancel.isCancellationRequested) {
                break;
            }
            const filePath = path.join(folder, file);
            let isDirectory = false;
            try {
                isDirectory = (await fs.stat(filePath)).isDirectory();
            } catch (e: any) {
                log.debug(localize('skip.unstattable.entry', 'Skipping entry that could not be inspected while scanning for kits: {0} ({1})', filePath, e.code ?? e.message ?? String(e)));
                continue;
            }
            if (isDirectory) {
                files.push(...await accumulateDirsToScan(filePath, progress, cancel, depth - 1));
                files.push(filePath);
            }
        }
    }

    return files;
}

// TODO: migrate all kit related things in extension.ts to this class.
export class KitsController {
    static additionalCompilerSearchDirs: string[] | undefined;
    /**
     * The kits available from the user-local kits file
     */
    static userKits: Kit[] = [];

    /**
     * The non-Kit entries (scan, unspecified)
     */
    static specialKits: Kit[] = [];

    private static checkingHaveKits = false;
    public static isScanningForKits() {
        return this.checkingHaveKits;
    }

    folderKits: Kit[] = [];
    additionalKits: Kit[] = [];

    private readonly _kitsWatchers: vscode.Disposable[] = [];
    private readonly _kitUpdates = new Strand();
    private _additionalKitsSubscription?: vscode.Disposable;

    private constructor(readonly project: CMakeProject) {}

    static async init(project: CMakeProject) {
        if (KitsController.userKits.length === 0) {
            // never initialized before
            await KitsController.readUserKits(project);
        }

        const kitsController = new KitsController(project);
        const refresh = () => kitsController._kitUpdates.execute(() => kitsController.watchKitFiles());
        kitsController._additionalKitsSubscription = project.workspaceContext.config.onChange('additionalKits', refresh);
        try {
            await refresh();
            return kitsController;
        } catch (error) {
            kitsController.dispose();
            throw error;
        }
    }

    private async watchKitFiles() {
        const additionalFiles = await this.project.getExpandedAdditionalKitFiles();
        if (!this._additionalKitsSubscription) {
            return;
        }
        for (const watcher of this._kitsWatchers.splice(0)) {
            watcher.dispose();
        }

        const folderKitsFiles = new Set([KitsController._workspaceKitsPath(this.workspaceFolder), ...additionalFiles]);
        const rereadHandler = () => rollbar.takePromise(localize('rereading.kits', 'Re-reading folder kits'), {},
            this._kitUpdates.execute(() => this._additionalKitsSubscription && this.readKits(KitsReadMode.folderKits)));
        for (const kitFile of folderKitsFiles) {
            const dirUri = vscode.Uri.file(path.dirname(kitFile));
            const pattern = new vscode.RelativePattern(dirUri, path.basename(kitFile));
            const watcher = vscode.workspace.createFileSystemWatcher(pattern);
            watcher.onDidChange(rereadHandler);
            watcher.onDidCreate(rereadHandler);
            watcher.onDidDelete(rereadHandler);
            this._kitsWatchers.push(watcher);
        }
        await this.readKits(KitsReadMode.folderKits);
    }

    dispose() {
        this._additionalKitsSubscription?.dispose();
        this._additionalKitsSubscription = undefined;
        if (this._pickKitCancellationTokenSource) {
            this._pickKitCancellationTokenSource.dispose();
        }
        for (const watcher of this._kitsWatchers) {
            watcher.dispose();
        }
    }

    get availableKits() {
        console.assert(KitsController.length > 0, 'readKits should have been called at least once before.');
        if (this.project.workspaceContext.config.showSystemKits) {
            return KitsController.specialKits.concat(this.folderKits.concat(this.additionalKits.concat(KitsController.userKits)));
        } else {
            return KitsController.specialKits.concat(this.folderKits.concat(this.additionalKits));
        }
    }

    get workspaceFolder() {
        return this.project.workspaceFolder;
    }

    static async readUserKits(project: CMakeProject | undefined, progress?: ProgressHandle) {
        if (undefined === project) {
            return;
        }
        // Read user kits if we are under userKits/allAvailable read mode, or if userKits is empty (which means userKits are never loaded)
        // Migrate kits from old pre-1.1.3 location
        try {
            if (await fs.exists(OLD_USER_KITS_FILEPATH) && !await fs.exists(USER_KITS_FILEPATH)) {
                rollbar.info(localize('migrating.kits.file', 'Migrating kits file'), { from: OLD_USER_KITS_FILEPATH, to: USER_KITS_FILEPATH });
                await fs.mkdir_p(path.dirname(USER_KITS_FILEPATH));
                await fs.rename(OLD_USER_KITS_FILEPATH, USER_KITS_FILEPATH);
            }
        } catch (e: any) {
            rollbar.exception(localize('failed.to.migrate.kits.file', 'Failed to migrate prior user-local kits file.'),
                e,
                { from: OLD_USER_KITS_FILEPATH, to: USER_KITS_FILEPATH });
        }

        // Special kits - include order is important
        KitsController.specialKits = [
            // Spcial __scanforkits__ kit used for invoking the "Scan for kits"
            { name: SpecialKits.ScanForKits, isTrusted: true },
            // Special __scanSpecificDir__ kit for invoking the "Scan for kits in specific directories"
            { name: SpecialKits.ScanSpecificDir, isTrusted: true },
            // Special __unspec__ kit for opting-out of kits
            { name: SpecialKits.Unspecified, isTrusted: true }
        ];

        // Load user-kits
        reportProgress(localize('loading.kits', 'Loading kits'), progress);

        const kits = await readKitsFile(USER_KITS_FILEPATH, project.workspaceContext.folder.uri.fsPath, await project.getExpansionOptions());
        if (kits !== undefined) {
            KitsController.userKits = kits;
        }
    }

    /**
     * Load the list of available kits from the filesystem. This will also update the kit loaded into the current backend if applicable.
     */
    async readKits(kitsReadMode = KitsReadMode.allAvailable, progress?: ProgressHandle) {
        if (kitsReadMode === KitsReadMode.userKits || kitsReadMode === KitsReadMode.allAvailable) {
            await KitsController.readUserKits(this.project, progress);
        }

        if (kitsReadMode === KitsReadMode.folderKits || kitsReadMode === KitsReadMode.allAvailable) {
            // Read default folder kits
            const folderKitsResult = await readKitsFile(KitsController._workspaceKitsPath(this.workspaceFolder), this.project.workspaceContext.folder.uri.fsPath, await this.project.getExpansionOptions());
            if (folderKitsResult !== undefined) {
                this.folderKits = folderKitsResult;
            }

            // Read additional folder kits
            this.additionalKits = await getAdditionalKits(this.project);
        }

        // If the current kit was selected from the set that is updated with this call to readKits,
        // load it again to ensure it is up to date.
        const current = this.project.activeKit;
        if (current) {
            const searchKits: Kit[] = (kitsReadMode === KitsReadMode.allAvailable) ? this.availableKits :
                (kitsReadMode === KitsReadMode.userKits) ? KitsController.userKits : this.folderKits.concat(this.additionalKits);
            const already_active_kit = searchKits.find(kit => kit.name === current.name);
            if (already_active_kit) {
                await this.setFolderActiveKit(already_active_kit);
            }
        }
    }

    /**
     * The path to the workspace-local kits file, dependent on the path to the
     * active workspace folder.
     */
    private static _workspaceKitsPath(folder: vscode.WorkspaceFolder): string {
        return kitsPathForWorkspaceFolder(folder);
    }

    /**
     * Set the current kit for the specified workspace folder
     * @param k The kit
     */
    async setFolderActiveKit(k: Kit | null): Promise<string> {
        const inst = this.project;
        const raw_name = k ? k.name : SpecialKits.Unspecified;
        if (inst) {
            // Generate a message that we will show in the progress notification
            let message = '';
            switch (raw_name) {
                case SpecialKits.Unspecified:
                    // Empty string/unspec is un-setting the kit:
                    message = localize('unsetting.kit', 'Unsetting kit');
                    break;
                default:
                    // Everything else is just loading a kit:
                    message = localize('loading.kit', 'Loading kit {0}', raw_name);
                    break;
            }
            // Load the kit into the backend
            await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: message
                },
                () => inst.setKit(k)
            );
        }
        return raw_name;
    }

    async checkHaveKits(): Promise<boolean> {
        const avail = this.availableKits;
        if (avail.length > SpecialKitsCount) {
            // We have kits. Okay.
            return true;
        }
        if (!avail.find(kit => kit.name === SpecialKits.Unspecified)) {
            // We should _always_ have the 'UnspecifiedKit'.
            rollbar.error(localize('invalid.only.kit', 'Invalid only kit. Expected to find {0}', '"SpecialKits.Unspecified"'));
            return false;
        }

        // We don't have any kits defined. Scan for kits
        if (!KitsController.checkingHaveKits) {
            KitsController.checkingHaveKits = true;
            await KitsController.scanForKits(await this.project.getCMakePathofProject(), {
                removeStaleCompilerKits: this.project.workspaceContext.config.removeStaleKitsOnScan
            });
            KitsController.checkingHaveKits = false;
            return true;
        } else {
            rollbar.error(localize('already.checking.kits', 'Already checking kits. Please try again later.'));
            return false;
        }
    }

    private _pickKitCancellationTokenSource: vscode.CancellationTokenSource = new vscode.CancellationTokenSource();

    /**
     * Show UI to allow the user to select an active kit
     */
    async selectKit(reconfigureAfterSelection: boolean = true): Promise<boolean> {
        // Check that we have kits
        const state = await this.checkHaveKits();
        if (!state) {
            return false;
        }

        const avail = this.availableKits;
        log.debug(localize('start.selection.of.kits', 'Start selection of kits. Found {0} kits.', avail.length));

        interface KitItem extends vscode.QuickPickItem {
            kit: Kit;
        }
        log.debug(localize('opening.kit.selection', 'Opening kit selection QuickPick'));
        // Generate the quickpick items from our known kits
        const getKitName = (kit: Kit) => {
            switch (kit.name) {
                case SpecialKits.ScanForKits as string:
                    return `[${localize('scan.for.kits.button', 'Scan for kits')}]`;
                case SpecialKits.ScanSpecificDir as string:
                    return `[${localize('scan.for.kits.in.specific.dir.button', 'Scan recursively for kits in specific directories (max depth: 5)')}]`;
                case SpecialKits.Unspecified as string:
                    return `[${localize('unspecified.kit.name', 'Unspecified')}]`;
                default:
                    return kit.name;
            }
        };
        const item_promises = avail.map(
            async (kit): Promise<KitItem> => ({
                label: getKitName(kit),
                description: await descriptionForKit(kit),
                kit
            })
        );
        const items = await Promise.all(item_promises);
        const chosen_kit = await vscode.window.showQuickPick(items,
            { placeHolder: localize('select.a.kit.placeholder', 'Select a Kit for {0}', this.project.folderName) },
            this._pickKitCancellationTokenSource.token);
        this._pickKitCancellationTokenSource.dispose();
        this._pickKitCancellationTokenSource = new vscode.CancellationTokenSource();
        if (chosen_kit === undefined) {
            log.debug(localize('user.cancelled.kit.selection', 'User cancelled Kit selection'));
            // No selection was made
            return false;
        } else {
            if (chosen_kit.kit.name === SpecialKits.ScanForKits) {
                await KitsController.scanForKits(await this.project.getCMakePathofProject(), {
                    removeStaleCompilerKits: this.project.workspaceContext.config.removeStaleKitsOnScan
                });
                return false;
            } else if (chosen_kit.kit.name === SpecialKits.ScanSpecificDir) {
                await KitsController.scanForKitsInSpecificFolder(this.project);
                return false;
            } else {
                log.debug(localize('user.selected.kit', 'User selected kit {0}', JSON.stringify(chosen_kit)));
                const kitChanged = chosen_kit.kit !== this.project.activeKit;
                if (kitChanged) {
                    await this.setFolderActiveKit(chosen_kit.kit);
                    if (this.project.activeKit?.name !== chosen_kit.kit.name) {
                        return false;
                    }
                    this.project.notifyOnSelectedConfigurationChanged(ConfigurationType.Kit);
                }

                // Skip the automatic reconfigure when the caller (e.g. configure-on-open) is going to
                // run its own configure immediately after selection, so the project is not configured twice.
                if (chosen_kit.kit.name !== SpecialKits.Unspecified && kitChanged && this.project.workspaceContext.config.automaticReconfigure && reconfigureAfterSelection) {
                    await this.project.configureInternal(ConfigureTrigger.selectKit, [], ConfigureType.Normal);
                }
                return true;
            }
        }
    }

    /**
     * Set the current kit by name of the kit
     */
    async setKitByName(kitName: string) {
        if (!kitName) {
            kitName = SpecialKits.Unspecified;
        }
        const newKit: Kit | undefined = this.availableKits.find(kit => kit.name === kitName);
        await this.setFolderActiveKit(newKit || null);
        // if we are showing a quickpick menu...
        this._pickKitCancellationTokenSource.cancel();
    }

    /**
     * Single-flight guard for {@link _startPruneOutdatedKitsAsync}. Prevents
     * overlapping scans from stacking additional bursts of filesystem probes.
     */
    private static prunePromise?: Promise<void>;

    /**
     * Set when a scan requests pruning while a prune is already running, so that
     * exactly one more pass runs afterward (coalesced) instead of stacking a
     * concurrent burst of probes. Kits already kept (`keep === true`) or removed
     * are not re-prompted on the follow-up pass.
     */
    private static pruneAgain = false;

    /**
     * User-interactive kit pruning:
     *
     * This function will find all user-local kits that identify files that are
     * no longer present (such as compiler binaries), and will show a popup
     * notification to the user requesting an action.
     *
     * This function will not prune kits that have the `keep` field marked `true`,
     * and it will never prompt to remove a kit whose compiler could not be
     * probed reliably (for example under file-handle exhaustion) -- only
     * definitively-missing compilers are treated as stale.
     *
     * If the user chooses to remove the kit, we call `_removeKit()` and erase it
     * from the user-local file.
     *
     * If the user chooses to keep teh kit, we call `_keepKit()` and set the
     * `keep` field on the kit to `true`.
     *
     * Always returns immediately.
     */
    private static _startPruneOutdatedKitsAsync(cmakePath: string) {
        if (KitsController.prunePromise) {
            // A prune is already running; don't launch another concurrent burst of
            // probes. Instead request a single coalesced follow-up pass so a scan
            // that finishes mid-prune still gets its (newly) stale kits checked.
            KitsController.pruneAgain = true;
            return;
        }
        const pr = KitsController._pruneOutdatedKits(cmakePath).finally(() => {
            // Clear the guard so a later scan can prune again, even if this run
            // failed for a transient reason.
            KitsController.prunePromise = undefined;
            if (KitsController.pruneAgain) {
                KitsController.pruneAgain = false;
                KitsController._startPruneOutdatedKitsAsync(cmakePath);
            }
        });
        KitsController.prunePromise = pr;
        rollbar.takePromise(localize('pruning.kit', "Pruning kit"), {}, pr);
    }

    /**
     * Probe whether a kit compiler binary exists, preserving the error cause so
     * that transient failures (e.g. `EMFILE`) are not misread as "missing".
     *
     * Absolute paths are stat'd directly (error codes are preserved). Relative
     * names are resolved with the `which` package; because `which` cannot reliably
     * distinguish a missing binary from a transient probe failure, any `which`
     * failure is treated as `unknown` rather than `absent`.
     */
    private static async probeCompilerPath(compilerPath: string): Promise<CompilerPathState> {
        if (path.isAbsolute(compilerPath)) {
            try {
                await fs.stat(compilerPath);
                return 'present';
            } catch (e) {
                return classifyCompilerPathProbe(e as NodeJS.ErrnoException);
            }
        }
        return new Promise<CompilerPathState>(resolve => {
            which(compilerPath, (err: Error | null, resolved?: string) => {
                resolve(classifyWhichResult(err, resolved));
            });
        });
    }

    private static async _pruneOutdatedKits(cmakePath: string): Promise<void> {
        // Cache probe results within a single run so multiple kits that reference
        // the same compiler binary do not re-stat it.
        const pathStates = new Map<string, CompilerPathState>();

        // Iterate over _user_ kits. We don't care about workspace-local kits
        for (const kit of KitsController.userKits) {
            if (kit.keep === true) {
                // Kit is explicitly marked to be kept
                continue;
            }
            if (!kit.compilers) {
                // We only prune kits with a `compilers` field.
                continue;
            }

            let missingPath: string | undefined;
            let hasUnknown = false;
            for (const lang in kit.compilers) {
                const compilerPath = kit.compilers[lang];
                let state = pathStates.get(compilerPath);
                if (state === undefined) {
                    // Probe sequentially to avoid launching an unbounded burst of
                    // filesystem/PATH probes at once.
                    state = await KitsController.probeCompilerPath(compilerPath);
                    pathStates.set(compilerPath, state);
                }
                if (state === 'unknown') {
                    // The probe failed transiently; this is not proof the compiler
                    // is missing, so never prompt to remove this kit.
                    hasUnknown = true;
                    break;
                }
                if (state === 'absent' && missingPath === undefined) {
                    missingPath = compilerPath;
                }
            }

            if (hasUnknown || missingPath === undefined) {
                continue;
            }

            // This kit contains a compiler that definitively does not exist. Ask
            // the user what to do, one prompt at a time so notifications don't
            // compete.
            interface UpdateKitsItem extends vscode.MessageItem {
                action: 'remove' | 'keep';
            }
            const chosen = await vscode.window.showInformationMessage<UpdateKitsItem>(
                localize('kit.references.non-existent',
                    'The kit {0} references a non-existent compiler binary [{1}]. What would you like to do?',
                    `"${kit.name}"`, missingPath),
                {},
                {
                    action: 'remove',
                    title: localize('remove.it.button', 'Remove it')
                },
                {
                    action: 'keep',
                    title: localize('keep.it.button', 'Keep it')
                }
            );
            if (chosen === undefined) {
                continue;
            }
            switch (chosen.action) {
                case 'keep':
                    await KitsController._keepKit(cmakePath, kit);
                    break;
                case 'remove':
                    await KitsController._removeKit(cmakePath, kit);
                    break;
            }
        }
    }

    /**
     * Mark a kit to be "kept". This set the `keep` value to `true` and writes
     * re-writes the user kits file.
     * @param kit The kit to mark
     */
    private static async _keepKit(cmakePath: string, kit: Kit) {
        const new_kits = KitsController.userKits.map(k => {
            if (k.name === kit.name) {
                return { ...k, keep: true };
            } else {
                return k;
            }
        });
        KitsController.userKits = new_kits;
        return KitsController._writeUserKitsFile(cmakePath, new_kits);
    }

    /**
     * Remove a kit from the user-local kits.
     * @param kit The kit to remove
     */
    private static async _removeKit(cmakePath: string, kit: Kit) {
        const new_kits = KitsController.userKits.filter(k => k.name !== kit.name);
        KitsController.userKits = new_kits;
        return KitsController._writeUserKitsFile(cmakePath, new_kits);
    }

    /**
     * Write the given kits the the user-local cmake-kits.json file.
     * @param kits The kits to write to the file.
     */
    private static async _writeUserKitsFile(cmakePath: string, kits: Kit[]) {
        log.debug(localize('saving.kits.to', 'Saving kits to {0}', USER_KITS_FILEPATH));

        // Remove the special kits
        const stripped_kits = kits.filter(kit => ((kit.name !== SpecialKits.ScanForKits) &&
            (kit.name !== SpecialKits.Unspecified) && (kit.name !== SpecialKits.ScanSpecificDir)));

        // Sort the kits by name so they always appear in order in the file.
        const sorted_kits = stripped_kits.sort((a, b) => {
            if (a.name === b.name) {
                return 0;
            } else if (a.name < b.name) {
                return -1;
            } else {
                return 1;
            }
        });
        // Do the save.
        try {
            log.debug(localize('saving.new.kits.to', 'Saving new kits to {0}', USER_KITS_FILEPATH));
            // Create the directory where the kits will go
            await fs.mkdir_p(path.dirname(USER_KITS_FILEPATH));
            // Write the file
            await fs.writeFile(USER_KITS_FILEPATH, JSON.stringify(sorted_kits, null, 2));
        } catch (e: any) {
            // Failed to write the file. What to do...
            interface FailOptions extends vscode.MessageItem {
                do: 'retry' | 'cancel';
            }
            const pr = vscode.window.showErrorMessage<FailOptions>(
                `Failed to write kits file to disk: ${USER_KITS_FILEPATH}: ${e.toString()}`,
                {
                    title: localize('retry.button', 'Retry'),
                    do: 'retry'
                },
                {
                    title: localize('cancel.button', 'Cancel'),
                    do: 'cancel'
                })
                .then(choice => {
                    if (!choice) {
                        return false;
                    }
                    switch (choice.do) {
                        case 'retry':
                            return KitsController.scanForKits(cmakePath);
                        case 'cancel':
                            return false;
                    }
                });
            // Don't block on writing re-trying the write
            rollbar.takePromise('retry-kit-save-fail', {}, pr);
            return false;
        }
    }

    /**
     * Rescan the system for kits and save them to the user-local kits file.
     * If cmake-tools-kits.json still has kits saved with the old format kit definition
     *     (visualStudio field as "VisualStudio.$(installation version)", as opposed to "$(unique installation id)"),
     * then ask if the user allows them to be deleted from the user-local kits file.
     *
     * If the user answers 'NO' or doesn't answer, nothing needs to be done, even if there is an active kit set,
     * because the extension is able to work with both definitions of a VS kit.
     * In this case, the new cmake-tools-kits.json may have some duplicate kits pointing to the same toolset.
     *
     * If the answer is 'YES' and if there is an active kit selected that is among the ones to be deleted,
     * then the user must also pick a new kit.
     *
     * @returns if any duplicate vs kits are removed.
     */
    static async scanForKits(cmakePath: string, options?: ScanForKitsControllerOptions) {
        log.debug(localize('rescanning.for.kits', 'Rescanning for kits'));

        const directoriesToScan = options?.directoriesToScan;
        const removeStaleCompilerKits = options?.removeStaleCompilerKits === true && !directoriesToScan;

        // Do the scan:
        const discovered_kits = await scanForKits(cmakePath, !!directoriesToScan ? {
            scanDirs: directoriesToScan,
            useDefaultScanDirs: false
        } : { scanDirs: KitsController.additionalCompilerSearchDirs });

        // The list with the new definition user kits starts with the non VS ones,
        // which do not have any variations in the way they can be defined.
        const new_definition_user_kits = KitsController.userKits.filter(kit => !!!kit.visualStudio);

        // The VS kits saved so far in cmake-tools-kits.json
        const user_vs_kits = KitsController.userKits.filter(kit => !!kit.visualStudio);

        // Separate the VS kits based on old/new definition.
        const old_definition_vs_kits = [];
        user_vs_kits.forEach(kit => {
            if (kit.visualStudio && (kit.visualStudio.startsWith("VisualStudio.15") || kit.visualStudio.startsWith("VisualStudio.16"))) {
                old_definition_vs_kits.push(kit);
            } else {
                // The new definition VS kits can complete the final user kits list
                new_definition_user_kits.push(kit);
            }
        });

        let duplicateRemoved: boolean = false;
        if (old_definition_vs_kits.length > 1) {
            log.info(localize('found.duplicate.kits', 'Found Visual Studio kits with the old ids saved in the cmake-tools-kits.json.'));
            const yesButtonTitle: string = localize('yes.button', 'Yes');
            const chosen = await vscode.window.showInformationMessage<vscode.MessageItem>(
                localize('delete.duplicate.kits', 'Would you like to delete the duplicate Visual Studio kits from cmake-tools-kits.json?'),
                {
                    title: yesButtonTitle,
                    isCloseAffordance: true
                },
                {
                    title: localize('no.button', 'No'),
                    isCloseAffordance: true
                });

            if (chosen !== undefined && (chosen.title === yesButtonTitle)) {
                KitsController.userKits = new_definition_user_kits;
                duplicateRemoved = true;
            }
        }

        // Convert the kits into a by-name mapping so that we can restore the ones
        // we know about after the fact.
        // We only save the user-local kits: We don't want to save workspace kits
        // in the user kits file.
        const old_kits_by_name = KitsController.userKits.reduce(
            (acc, kit) => ({ ...acc, [kit.name]: kit }),
            {} as { [kit: string]: Kit }
        );

        // Update the new kits we know about.
        const new_kits_by_name = discovered_kits.reduce(
            (acc, kit) => KitsController.isBetterMatch(kit, acc[kit.name]) ? { ...acc, [kit.name]: kit } : acc,
            old_kits_by_name
        );

        // Build the set of kit names found in this scan so we can drop stale entries.
        const discovered_kit_names = new Set(discovered_kits.map(k => k.name));

        // Optionally remove compiler-based kits that were not rediscovered in a
        // full scan. Partial scans of specific directories never remove existing
        // kits because they do not represent the full discovery set.
        const new_kits = Object.keys(new_kits_by_name)
            .map(k => new_kits_by_name[k])
            .filter(kit => shouldKeepUserKitAfterScan(kit, discovered_kit_names, removeStaleCompilerKits));
        KitsController.userKits = new_kits;
        await KitsController._writeUserKitsFile(cmakePath, new_kits);

        KitsController._startPruneOutdatedKitsAsync(cmakePath);

        return duplicateRemoved;
    }

    static async scanForKitsInSpecificFolder(project: CMakeProject) {
        const dir = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: localize('select.folder', 'Select Folder')
        });

        if (!dir || dir.length === 0) {
            return;
        }

        const accumulatedDirs: string[] = [];
        await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: localize('accumulating.folders', 'Recursively accumulating folders to scan'),
                cancellable: true
            },
            async (progress, cancel) => {
                accumulatedDirs.push(dir[0].fsPath);
                accumulatedDirs.push(...(await accumulateDirsToScan(dir[0].fsPath, progress, cancel)));
            }
        );

        await KitsController.scanForKits(await project.getCMakePathofProject(), {
            directoriesToScan: accumulatedDirs
        });
    }

    static isBetterMatch(newKit: Kit, existingKit?: Kit): boolean {
        if (KitsController.isBetterClangCLDefinition(newKit, existingKit)) {
            return true;
        }
        return KitsController.isBetterCompilerMatch(newKit.compilers, existingKit?.compilers);
    }

    static isBetterClangCLDefinition(newKit: Kit, existingKit?: Kit): boolean {
        if (newKit.name.indexOf('MSVC CLI') >= 0) {
            return (existingKit?.visualStudioArchitecture === 'amd64') ||
                (existingKit?.preferredGenerator?.platform === 'amd64') ||
                (existingKit?.preferredGenerator?.toolset !== undefined && existingKit.preferredGenerator.toolset.indexOf('amd64') >= 0);
        }
        return false;
    }

    static isBetterCompilerMatch(newCompilers?: { [lang: string]: string }, existingCompilers?: { [lang: string]: string }): boolean {
        // Try to keep the best match (e.g. compilers for C and CXX exist)
        if (!existingCompilers) {
            return true;
        }
        if (newCompilers) {
            const newLangs = Object.keys(newCompilers);
            const existingLangs = Object.keys(existingCompilers);
            if (newLangs.length > existingLangs.length) {
                return true;
            }
            const path = process.env["PATH"]?.split(process.platform === 'win32' ? ';' : ':');
            if (path && newLangs.length === existingLangs.length) {
                // Prioritize compiler paths listed higher in the PATH environment variable.
                for (const p of path) {
                    const newScore = newLangs.reduce((acc, lang) => newCompilers[lang]?.startsWith(p) ? 1 + acc : acc, 0);
                    const existingScore = existingLangs.reduce((acc, lang) => existingCompilers[lang]?.startsWith(p) ? 1 + acc : acc, 0);
                    if (newScore > existingScore) {
                        return true;
                    } else if (existingScore > newScore) {
                        return false;
                    }
                }
            }
        }
        return false;
    };

}
