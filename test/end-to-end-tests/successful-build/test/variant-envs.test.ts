/* eslint-disable no-unused-expressions */

import { CMakeCache, CacheEntryType } from '@cmt/cache';
import { CMakeProject } from '@cmt/cmakeProject';
import { clearExistingKitConfigurationFile, DefaultEnvironment, expect, getFirstSystemKit } from '@test/util';
import { fs } from '@cmt/pr';
import * as path from 'path';
import * as vscode from 'vscode';

suite('Environment Variables in Variants', () => {
    let cmakeProject: CMakeProject;
    let testEnv: DefaultEnvironment;

    setup(async function (this: Mocha.Context) {
        this.timeout(100000);

        testEnv = new DefaultEnvironment('test/end-to-end-tests/successful-build/project-folder', 'build', 'output.txt');
        cmakeProject = await CMakeProject.create(testEnv.wsContext, "${workspaceFolder}");

        // This test will use all on the same kit.
        // No rescan of the tools is needed
        // No new kit selection is needed
        await clearExistingKitConfigurationFile();
        await cmakeProject.setKit(await getFirstSystemKit());

        testEnv.projectFolder.buildDirectory.clear();
    });

    teardown(async function (this: Mocha.Context) {
        const variantFileBackup = path.join(testEnv.projectFolder.location, '.vscode', 'cmake-variants.json.backup');
        if (await fs.exists(variantFileBackup)) {
            const variantFile = path.join(testEnv.projectFolder.location, '.vscode', 'cmake-variants.json');
            await fs.rename(variantFileBackup, variantFile);
        }
        await vscode.workspace.getConfiguration('cmake', vscode.workspace.workspaceFolders![0].uri).update('defaultVariants', undefined, vscode.ConfigurationTarget.Global);

        this.timeout(30000);
        await cmakeProject.asyncDispose();
        testEnv.teardown();
    });

    test('Replace default variant', async () => {
        const variantFile = path.join(testEnv.projectFolder.location, '.vscode', 'cmake-variants.json');
        const variantFileBackup = path.join(testEnv.projectFolder.location, '.vscode', 'cmake-variants.json.backup');
        await fs.rename(variantFile, variantFileBackup);
        expect(await fs.exists(variantFile)).to.be.false;

        // Use the real setting, which VS Code merges with the built-in variants. The teardown removes it.
        await vscode.workspace.getConfiguration('cmake', vscode.workspace.workspaceFolders![0].uri).update('defaultVariants', {
            buildType: {
                default: 'debug-label',
                choices: {
                    'debug-label': { short: 'debug-label short', buildType: 'Debug' },
                    'not-debug': { short: 'not-debug short', buildType: 'Release' }
                }
            },
            otherVariant: {
                default: 'option1',
                choices: {
                    option1: { short: 'option1 short', env: { TEST_VARIANT_ENV: '0xCAFE' } },
                    option2: { short: 'option2 short' }
                }
            }
        }, vscode.ConfigurationTarget.Global);

        // Give enough time for the file watcher to kick in and update the variant manager
        await new Promise<void>(resolve => {
            setTimeout(() => {
                resolve();
            }, 2000);
        });

        // Configure
        expect((await cmakeProject.configure()).exitCode).to.be.eq(0, '[variantEnv] configure failed');
        expect(testEnv.projectFolder.buildDirectory.isCMakeCachePresent).to.eql(true, 'expected cache not present');
        const cache = await CMakeCache.fromPath(await cmakeProject.cachePath);

        const cacheEntry_ = cache.get('variantEnv');
        expect(cacheEntry_).to.not.be.eq(null, '[variantEnv] Cache entry was not present');
        const cacheEntry = cacheEntry_!;
        expect(cacheEntry.type).to.eq(CacheEntryType.String, '[variantEnv] unexpected cache entry type');
        expect(cacheEntry.key).to.eq('variantEnv', '[variantEnv] unexpected cache entry key name');
        expect(typeof cacheEntry.value).to.eq('string', '[variantEnv] unexpected cache entry value type');
        expect(cacheEntry.as<string>()).to.eq('0xCAFE', '[variantEnv] incorrect environment variable');

        expect(await cmakeProject.setVariant('Debug + option1 short')).to.eq(1, 'the built-in build types should not be offered');
    }).timeout(100000);

    test('Update the driver when changed variant settings change the variant in use', async () => {
        const driver = await cmakeProject.getCMakeDriverInstance();
        expect(driver).to.not.be.null;
        expect(driver!.currentBuildType).to.eq('Debug');

        const variantFile = path.join(testEnv.projectFolder.location, '.vscode', 'cmake-variants.json');
        await fs.rename(variantFile, `${variantFile}.backup`);
        // The teardown restores the variants file and removes the setting.
        await vscode.workspace.getConfiguration('cmake', vscode.workspace.workspaceFolders![0].uri).update('defaultVariants', {
            buildType: { default: 'release', choices: { release: { short: 'Release', buildType: 'Release' } } }
        }, vscode.ConfigurationTarget.Global);

        // The variants reload after the file watcher and the settings change report them
        for (let tries = 0; tries < 50 && driver!.currentBuildType !== 'Release'; tries++) {
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        expect(driver!.currentBuildType).to.eq('Release');
        expect(driver!.expansionOptions.variantVars?.buildType).to.eq('release');
    }).timeout(100000);
});
