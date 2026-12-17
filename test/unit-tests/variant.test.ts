import { ConfigurationReader } from '@cmt/config';
import { VariantManager } from '@cmt/kits/variant';
import { StateManager } from '@cmt/state';
import { DefaultExtensionContext } from '@test/helpers/vscodefake/extensioncontext';
import { expect } from '@test/util';
import * as vscode from 'vscode';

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

    test('Reports a variant change when reloaded variants change the variant in use, and only then', async () => {
        const folder = vscode.workspace.workspaceFolders![0];
        const state = new StateManager(new DefaultExtensionContext(), folder);
        await state.setActiveVariantSettings('project', new Map([['buildType', 'debug']]), false);
        const config = ConfigurationReader.create(folder);
        const debug = { short: 'Debug', buildType: 'Debug' };
        const release = { short: 'Release', buildType: 'Release' };
        config.updatePartial({ defaultVariants: { buildType: { default: 'debug', choices: { debug, release } } } }, false);
        const variants = new VariantManager(folder, state, config, false);
        let changes = 0;
        variants.onActiveVariantChanged(() => changes++);
        const reload = () => (variants as any)._reloadVariantsFile() as Promise<void>;
        try {
            await variants.initialize('project');
            config.updatePartial({ defaultVariants: { buildType: { default: 'debug', description: 'Debug or Release', choices: { debug, release } } } }, false);
            await reload();
            expect(changes).to.eq(0);

            config.updatePartial({ defaultVariants: { buildType: { default: 'release', choices: { release } } } }, false);
            await reload();
            expect(changes).to.eq(1);
            expect(variants.activeKeywordSetting?.get('buildType')).to.eq('release');
            expect(variants.activeVariantOptions.buildType).to.eq('Release');
        } finally {
            variants.dispose();
            config.dispose();
        }
    });
});
