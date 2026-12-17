import { expect } from 'chai';
import { resolveDefaultVariants } from '@cmt/config';

function choice(short: string, buildType: string) {
    return { short, buildType };
}

function builtInVariants() {
    return {
        buildType: {
            default: 'debug',
            description: 'The build type.',
            choices: {
                debug: choice('Debug', 'Debug'),
                release: choice('Release', 'Release'),
                minsize: choice('MinSizeRel', 'MinSizeRel'),
                reldeb: choice('RelWithDebInfo', 'RelWithDebInfo'),
                unspecified: choice('Unspecified', 'Unspecified')
            }
        }
    };
}

const builtInChoices = ['debug', 'release', 'minsize', 'reldeb', 'unspecified'];

suite('[resolveDefaultVariants]', () => {
    test('Choices listed with their default replace the built-in choices', () => {
        const workspaceValue = {
            buildType: {
                default: 'beepbeep',
                description: 'The build type.',
                choices: { beepbeep: { short: 'Beep Beep', long: 'This build goes beep beep', buildType: 'Beep' } }
            }
        };
        const result = resolveDefaultVariants({ defaultValue: builtInVariants(), workspaceValue }) as any;
        expect(result).to.deep.equal(workspaceValue);
    });

    test('A setting that only changes the default keeps the built-in choices', () => {
        const result = resolveDefaultVariants({ defaultValue: builtInVariants(), workspaceValue: { buildType: { default: 'reldeb' } } }) as any;
        expect(result.buildType.default).to.equal('reldeb');
        expect(Object.keys(result.buildType.choices)).to.deep.equal(builtInChoices);
    });

    test('Choices whose default is not one of them are added to the built-in choices', () => {
        const globalValue = { buildType: { default: 'debug', choices: { asan: choice('Asan', 'Asan') } } };
        const result = resolveDefaultVariants({ defaultValue: builtInVariants(), globalValue }) as any;
        expect(Object.keys(result.buildType.choices)).to.deep.equal([...builtInChoices, 'asan']);
    });

    test('Variant settings that are not listed keep their built-in choices', () => {
        const linkage = { default: 'static', choices: { static: { short: 'Static', linkage: 'static' }, shared: { short: 'Shared', linkage: 'shared' } } };
        const result = resolveDefaultVariants({ defaultValue: builtInVariants(), workspaceFolderValue: { linkage } }) as any;
        expect(Object.keys(result)).to.deep.equal(['buildType', 'linkage']);
        expect(Object.keys(result.buildType.choices)).to.deep.equal(builtInChoices);
        expect(result.linkage).to.deep.equal(linkage);
    });

    test('Each scope applies on top of the lower scopes', () => {
        const globalValue = { buildType: { default: 'asan', choices: { asan: choice('Asan', 'Asan'), tsan: choice('Tsan', 'Tsan') } } };
        const withWorkspaceDefault = resolveDefaultVariants({ defaultValue: builtInVariants(), globalValue, workspaceValue: { buildType: { default: 'tsan' } } }) as any;
        expect(withWorkspaceDefault.buildType.default).to.equal('tsan');
        expect(Object.keys(withWorkspaceDefault.buildType.choices)).to.deep.equal(['asan', 'tsan']);

        const workspaceFolderValue = { buildType: { default: 'release', choices: { release: choice('Release', 'Release') } } };
        const folder = resolveDefaultVariants({ defaultValue: builtInVariants(), globalValue, workspaceValue: { buildType: { default: 'tsan' } }, workspaceFolderValue }) as any;
        expect(folder.buildType).to.deep.equal({ default: 'release', description: 'The build type.', choices: { release: choice('Release', 'Release') } });
    });

    test('Does not change the values it reads', () => {
        const defaultValue = builtInVariants();
        const globalValue = { buildType: { default: 'asan', choices: { asan: choice('Asan', 'Asan') } } };
        resolveDefaultVariants({ defaultValue, globalValue });
        expect(defaultValue).to.deep.equal(builtInVariants());
        expect(globalValue).to.deep.equal({ buildType: { default: 'asan', choices: { asan: choice('Asan', 'Asan') } } });
    });
});
