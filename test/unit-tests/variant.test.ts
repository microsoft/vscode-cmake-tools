import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationReader } from '@cmt/config';
import { VariantManager } from '@cmt/kits/variant';
import { StateManager } from '@cmt/state';
import { DefaultExtensionContext } from '@test/helpers/vscodefake/extensioncontext';

/**
 * Global state that behaves like the extension memento of VS Code: `update` changes the value in memory, and a
 * storage change event replaces the whole value with the one it carries. VS Code can deliver the change event of
 * an earlier save after a newer `update`, so the value it carries can be older than the one in memory (#5206).
 */
class ExtensionMementoLike implements vscode.Memento {
    constructor(private value: { [key: string]: any } = {}) {}

    keys(): readonly string[] {
        return Object.keys(this.value);
    }

    get<T>(key: string): T | undefined;
    get<T>(key: string, defaultValue: T): T;
    get<T>(key: string, defaultValue?: T): T | undefined {
        const value = this.value[key];
        return value === undefined ? defaultValue : value;
    }

    async update(key: string, value: any): Promise<void> {
        this.value[key] = value !== null && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value;
    }

    snapshot(): { [key: string]: any } {
        return JSON.parse(JSON.stringify(this.value));
    }

    acceptStorageChange(value: { [key: string]: any }) {
        this.value = value;
    }
}

suite('Build variant state', () => {
    let globalState: ExtensionMementoLike;
    let config: ConfigurationReader;
    let variantManagers: VariantManager[];
    let folders: string[];

    setup(() => {
        globalState = new ExtensionMementoLike();
        config = ConfigurationReader.create();
        variantManagers = [];
        folders = [];
    });

    teardown(() => {
        variantManagers.forEach(variantManager => variantManager.dispose());
        config.dispose();
        folders.forEach(folder => fs.rmSync(folder, { recursive: true, force: true }));
    });

    function kitsFolder(name: string): vscode.WorkspaceFolder {
        const folderPath = fs.mkdtempSync(path.join(os.tmpdir(), `cmake-variant-${name}-`));
        folders.push(folderPath);
        return { uri: vscode.Uri.file(folderPath), name, index: folders.length - 1 };
    }

    function variantManagerFor(folder: vscode.WorkspaceFolder): VariantManager {
        const stateManager = new StateManager({ globalState } as unknown as vscode.ExtensionContext, folder);
        const variantManager = new VariantManager(folder, stateManager, config, false);
        variantManagers.push(variantManager);
        return variantManager;
    }

    test('Keeps the default variant of each kits folder when an older global state arrives while the folders load', async () => {
        const first = variantManagerFor(kitsFolder('kitsNinja'));
        const second = variantManagerFor(kitsFolder('kitsMulti'));
        const beforeFirstSave = globalState.snapshot();
        await first.initialize('kitsNinja');
        // The change event of an earlier save arrives after the first folder saved its default variant,
        // and the second folder saves its default variant on top of that older value.
        globalState.acceptStorageChange(beforeFirstSave);
        await second.initialize('kitsMulti');

        for (const variantManager of [first, second]) {
            expect(variantManager.haveVariant).to.equal(true);
            expect(variantManager.activeVariantOptions.buildType).to.equal('Debug');
        }
    });

    test('Keeps the selected variant when an older global state arrives after the selection', async () => {
        const variantManager = variantManagerFor(kitsFolder('kits'));
        await variantManager.initialize('kits');
        const beforeSelection = globalState.snapshot();
        expect(await variantManager.selectVariant('Release')).to.equal(true);
        globalState.acceptStorageChange(beforeSelection);

        expect(variantManager.activeVariantOptions.buildType).to.equal('Release');
        expect(variantManager.activeKeywordSetting?.get('buildType')).to.equal('release');
    });

    test('Restores the variant selected in an earlier session', async () => {
        const folder = kitsFolder('kits');
        const earlier = variantManagerFor(folder);
        await earlier.initialize('kits');
        expect(await earlier.selectVariant('MinSizeRel')).to.equal(true);

        // The next session starts from the global state that the selection saved.
        globalState = new ExtensionMementoLike(globalState.snapshot());
        const later = variantManagerFor(folder);
        await later.initialize('kits');

        expect(later.activeVariantOptions.buildType).to.equal('MinSizeRel');
        expect(later.activeKeywordSetting?.get('buildType')).to.equal('minsize');
    });
});

suite('Variant manager', () => {
    test('Uses the default choices for ${variant:...} when the saved selection no longer exists', async () => {
        const folder = vscode.workspace.workspaceFolders![0];
        const state = new StateManager(new DefaultExtensionContext(), folder);
        await state.setActiveVariantSettings('project', new Map([['buildType', 'removed']]), false);
        const config = ConfigurationReader.create(folder);
        config.updatePartial({
            defaultVariants: {
                buildType: {
                    default: 'release',
                    choices: { debug: { short: 'Debug', buildType: 'Debug' }, release: { short: 'Release', buildType: 'Release' } }
                }
            }
        }, false);
        const variants = new VariantManager(folder, state, config, false);
        try {
            await variants.initialize('project');
            expect(variants.activeVariantOptions.buildType).to.eq('Release');
            expect(variants.activeKeywordSetting?.get('buildType')).to.eq('release');
        } finally {
            variants.dispose();
            config.dispose();
        }
    });
});
