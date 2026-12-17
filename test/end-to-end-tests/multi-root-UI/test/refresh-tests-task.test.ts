import { getExtension, expect } from '@test/util';
import type { ExtensionManager } from '@cmt/extension';
import { SpecialKits } from '@cmt/kits/kit';
import { lightNormalizePath } from '@cmt/util';
import { spawnSync } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CMakeToolsApi, CMakeToolsExtensionExports, Version } from 'vscode-cmake-tools';

suite('Refresh Tests task', () => {
    const [folderA, folderB] = vscode.workspace.workspaceFolders!;
    const discoveryMarker = 'discovered.txt';
    const fixtures = new Map<vscode.WorkspaceFolder, { source: string; settings: string }>();
    let extensionContext: vscode.ExtensionContext | undefined;
    let originalActiveProject: string | undefined;
    let originalActiveFolderState: string | undefined;
    const originalProjectState = new Map<string, unknown>();

    function projectStateKeys(state: vscode.Memento): string[] {
        return state.keys().filter(key => [folderA, folderB].some(folder => key.startsWith(folder.uri.fsPath)));
    }

    function settingsFile(folder: vscode.WorkspaceFolder): string {
        return path.join(folder.uri.fsPath, '.vscode', 'settings.json');
    }

    function file(folder: vscode.WorkspaceFolder, name: string) {
        return path.join(fixtures.get(folder)!.source, 'build', name);
    }

    function markDiscovery(folder: vscode.WorkspaceFolder): string {
        return `file(APPEND "${lightNormalizePath(file(folder, discoveryMarker))}" "$ENV{REFRESH_TASK_MODE}\\n")\n`;
    }

    async function updateSettings(folder: vscode.WorkspaceFolder, settings: string, setting = 'cmake.sourceDirectory'): Promise<void> {
        if (await fs.readFile(settingsFile(folder), 'utf8') === settings) {
            return;
        }
        return new Promise<void>((resolve, reject) => {
            const listener = vscode.workspace.onDidChangeConfiguration(event => {
                if (event.affectsConfiguration(setting, folder.uri)) {
                    listener.dispose();
                    void vscode.commands.executeCommand('cmake.getSettingsChangePromise').then(() => resolve(), reject);
                }
            });
            void fs.writeFile(settingsFile(folder), settings).catch(error => {
                listener.dispose();
                reject(error);
            });
        });
    }

    async function runTask(folder: vscode.WorkspaceFolder, preset?: string): Promise<number | undefined> {
        const tasks = await vscode.tasks.fetchTasks({ type: 'cmake' });
        const template = tasks.find(task => task.definition.command === 'refreshTests' &&
            typeof task.scope === 'object' && task.scope.uri.fsPath === folder.uri.fsPath);
        expect(template, 'Refresh Tests template for the task folder').not.to.be.undefined;
        const task = preset === undefined ? template! : new vscode.Task(
            { ...template!.definition, preset }, folder, 'Refresh Tests with a preset', template!.source, template!.execution
        );
        let listener: vscode.Disposable | undefined;
        const ended = new Promise<number | undefined>(resolve => {
            listener = vscode.tasks.onDidEndTaskProcess(event => {
                if (event.execution.task.name === task.name) {
                    resolve(event.exitCode);
                }
            });
        });
        try {
            await vscode.tasks.executeTask(task);
            return await ended;
        } finally {
            listener?.dispose();
        }
    }

    function discoverWithCTest(folder: vscode.WorkspaceFolder, args: string[] = []) {
        return spawnSync('ctest', ['--show-only=json-v1', '-C', 'Debug', ...args], {
            cwd: path.dirname(file(folder, 'CTestTestfile.cmake')),
            encoding: 'utf8'
        });
    }

    suiteSetup(async () => {
        const extension: CMakeToolsExtensionExports = await getExtension();
        const api = extension.getApi(Version.v5) as CMakeToolsApi & { manager: ExtensionManager };
        const context = api.manager.extensionContext;
        originalActiveProject = await vscode.commands.executeCommand<string>('cmake.activeFolderPath');
        originalActiveFolderState = context.workspaceState.get('activeFolder');
        // The temporary projects share persisted workspace-folder state with the other suites.
        for (const key of projectStateKeys(context.globalState)) {
            originalProjectState.set(key, structuredClone(context.globalState.get(key)));
        }
        extensionContext = context;
        for (const folder of [folderA, folderB]) {
            const settings = await fs.readFile(settingsFile(folder), 'utf8');
            const source = await fs.mkdtemp(path.join(folder.uri.fsPath, 'refresh-task-'));
            fixtures.set(folder, { source, settings });
            const usePresets = folder === folderB;
            const configurePreset = {
                name: 'refresh-config',
                generator: 'Ninja Multi-Config',
                binaryDir: '${sourceDir}/build'
            };
            const prebuild = 'add_custom_target(prebuild ALL COMMAND "${CMAKE_COMMAND}" -E touch "${CMAKE_BINARY_DIR}/prebuilt")';
            await fs.writeFile(path.join(source, 'CMakeLists.txt'), [
                'cmake_minimum_required(VERSION 3.17)',
                usePresets ? 'project(RefreshTask LANGUAGES C)' : 'project(RefreshTask LANGUAGES NONE)',
                prebuild,
                ...(usePresets ? ['add_executable(refresh main.c)', 'add_dependencies(refresh prebuild)'] : []),
                'enable_testing()',
                'set_property(DIRECTORY PROPERTY TEST_INCLUDE_FILES "${CMAKE_CURRENT_SOURCE_DIR}/mark-discovery.cmake")',
                'add_test(NAME refresh_test COMMAND "${CMAKE_COMMAND}" -E true)',
                ''
            ].join('\n'));
            await fs.writeFile(path.join(source, 'mark-discovery.cmake'), markDiscovery(folder));
            if (usePresets) {
                await fs.writeFile(path.join(source, 'main.c'), 'int main(void) { return 0; }\n');
                await fs.writeFile(path.join(source, 'CMakePresets.json'), JSON.stringify({
                    version: 3,
                    configurePresets: [configurePreset],
                    buildPresets: [{ name: 'refresh-build', configurePreset: configurePreset.name, configuration: 'Debug' }],
                    testPresets: [{ name: 'refresh-test', configurePreset: configurePreset.name, configuration: 'Debug',
                        environment: { REFRESH_TASK_MODE: 'presets' } }]
                }));
            }
            await updateSettings(folder, JSON.stringify({
                ...JSON.parse(settings),
                'cmake.sourceDirectory': source,
                'cmake.configureOnOpen': false,
                'cmake.configureOnEdit': false,
                'cmake.automaticReconfigure': false,
                ...(usePresets ? {} : {
                    'cmake.configureEnvironment': { CMAKE_GENERATOR: 'Ninja' },
                    'cmake.testEnvironment': { REFRESH_TASK_MODE: 'kits' }
                }),
                'cmake.ctest.testExplorerIntegrationEnabled': usePresets
            }));
            if (usePresets) {
                await vscode.commands.executeCommand('cmake.selectActiveFolder', [folder.uri.fsPath]);
                await vscode.commands.executeCommand('cmake.setConfigurePreset', configurePreset.name, folder);
                await vscode.commands.executeCommand('cmake.setBuildPreset', 'refresh-build', folder);
                await vscode.commands.executeCommand('cmake.setTestPreset', 'refresh-test', folder);
            } else {
                await vscode.commands.executeCommand('cmake.setKitByName', SpecialKits.Unspecified, folder);
                await vscode.commands.executeCommand('cmake.setVariant', folder, 'Debug');
            }
            expect(await vscode.commands.executeCommand('cmake.configure', folder)).to.eq(0);
            await vscode.commands.executeCommand('cmake.setDefaultTarget', folder, 'all');
        }
        await vscode.commands.executeCommand('cmake.selectActiveFolder', [folderA.uri.fsPath]);
    });

    suiteTeardown(async () => {
        if (extensionContext) {
            const state = extensionContext.globalState;
            for (const key of new Set([...originalProjectState.keys(), ...projectStateKeys(state)])) {
                await state.update(key, originalProjectState.get(key));
            }
        }
        for (const [folder, { settings }] of fixtures) {
            await updateSettings(folder, settings);
        }
        if (originalActiveProject) {
            await vscode.commands.executeCommand('cmake.selectActiveFolder', [originalActiveProject]);
        }
        await extensionContext?.workspaceState.update('activeFolder', originalActiveFolderState);
        for (const { source } of fixtures.values()) {
            await fs.rm(source, { recursive: true, force: true });
        }
    });

    setup(async () => {
        for (const folder of fixtures.keys()) {
            await fs.rm(file(folder, discoveryMarker), { force: true });
            await fs.rm(file(folder, 'prebuilt'), { force: true });
        }
    });

    test('refreshes B using its active presets while A is active', async () => {
        expect(await vscode.commands.executeCommand('cmake.activeFolderPath')).to.eq(folderA.uri.fsPath);
        expect(await runTask(folderB)).to.eq(0);
        expect((await fs.readFile(file(folderB, discoveryMarker), 'utf8')).split(/\r?\n/)).to.include('presets');
        await fs.access(file(folderB, 'prebuilt'));
        await expect(fs.access(file(folderA, discoveryMarker))).to.be.rejectedWith('ENOENT');
        await expect(fs.access(file(folderA, 'prebuilt'))).to.be.rejectedWith('ENOENT');
    });

    test('discovers tests in kits mode with Test Explorer integration disabled', async () => {
        expect(await runTask(folderA)).to.eq(0);
        expect((await fs.readFile(file(folderA, discoveryMarker), 'utf8')).split(/\r?\n/)).to.include('kits');
    });

    test('matches native CTest discovery for a broken test file', async () => {
        const testFile = file(folderB, 'CTestTestfile.cmake');
        const valid = await fs.readFile(testFile, 'utf8');
        try {
            await fs.appendFile(testFile, 'unrecognized_ctest_command()\n');
            const result = discoverWithCTest(folderB);
            // CTest 3.18 reports the malformed file without necessarily exiting nonzero.
            expect(result.stderr).to.contain('unrecognized_ctest_command');
            expect(await runTask(folderB)).to.eq(result.status);
        } finally {
            await fs.writeFile(testFile, valid);
        }
    });

    test('passes through a positive CTest exit code', async () => {
        const args = ['-T', 'invalid-action'];
        const result = discoverWithCTest(folderA, args);
        expect(result.status).to.be.greaterThan(0);
        const settings = await fs.readFile(settingsFile(folderA), 'utf8');
        try {
            await updateSettings(folderA, JSON.stringify({ ...JSON.parse(settings), 'cmake.ctestArgs': args }), 'cmake.ctestArgs');
            expect(await runTask(folderA)).to.eq(result.status);
        } finally {
            await updateSettings(folderA, settings, 'cmake.ctestArgs');
        }
    });

    test('succeeds with zero tests and without a CTest test file', async () => {
        const testFile = file(folderA, 'CTestTestfile.cmake');
        const valid = await fs.readFile(testFile, 'utf8');
        try {
            await fs.writeFile(testFile, markDiscovery(folderA));
            expect(await runTask(folderA)).to.eq(0);
            expect((await fs.readFile(file(folderA, discoveryMarker), 'utf8')).split(/\r?\n/)).to.include('kits');
            await fs.unlink(testFile);
            expect(await runTask(folderA)).to.eq(0);
            await expect(fs.access(testFile)).to.be.rejectedWith('ENOENT');
        } finally {
            await fs.writeFile(testFile, valid);
        }
    });

    test('rejects a task preset before building or discovering tests', async () => {
        expect(await runTask(folderB, 'refresh-test')).to.eq(-1);
        await expect(fs.access(file(folderB, 'prebuilt'))).to.be.rejectedWith('ENOENT');
        await expect(fs.access(file(folderB, discoveryMarker))).to.be.rejectedWith('ENOENT');
    });

    test('fails with -1 when the default-target prebuild has a compile error', async () => {
        const main = path.join(fixtures.get(folderB)!.source, 'main.c');
        const valid = await fs.readFile(main, 'utf8');
        try {
            await fs.writeFile(main, '#error expected compile failure\n');
            expect(await runTask(folderB)).to.eq(-1);
            await fs.access(file(folderB, 'prebuilt'));
        } finally {
            await fs.writeFile(main, valid);
        }
    });
});
