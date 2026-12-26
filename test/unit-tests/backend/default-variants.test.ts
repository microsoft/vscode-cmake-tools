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

    test('Choices without a default, or whose default is not one of them, are added to the built-in choices', () => {
        const unlistedDefault = resolveDefaultVariants({ defaultValue: builtInVariants(), globalValue: { buildType: { default: 'debug', choices: { asan: choice('Asan', 'Asan') } } } }) as any;
        expect(Object.keys(unlistedDefault.buildType.choices)).to.deep.equal([...builtInChoices, 'asan']);
        const noDefault = resolveDefaultVariants({ defaultValue: builtInVariants(), globalValue: { buildType: { choices: { asan: choice('Asan', 'Asan') } } } }) as any;
        expect(noDefault.buildType.default).to.equal('debug');
        expect(Object.keys(noDefault.buildType.choices)).to.deep.equal([...builtInChoices, 'asan']);
    });

    test('Listed choices named like built-in ones keep the built-in fields they do not set', () => {
        const globalValue = {
            buildType: {
                default: 'debug',
                choices: { debug: { env: { MY_VAR: '1' } }, release: { short: 'Rel' }, asan: { short: 'Asan' } }
            }
        };
        const result = resolveDefaultVariants({ defaultValue: builtInVariants(), globalValue }) as any;
        expect(result.buildType.choices).to.deep.equal({
            debug: { short: 'Debug', buildType: 'Debug', env: { MY_VAR: '1' } },
            release: { short: 'Rel', buildType: 'Release' },
            asan: { short: 'Asan' }
        });
    });

    test('A default from a higher scope keeps the built-in choice it names', () => {
        const globalValue = { buildType: { default: 'debug', choices: { debug: choice('Debug', 'Debug') } } };
        const result = resolveDefaultVariants({ defaultValue: builtInVariants(), globalValue, workspaceValue: { buildType: { default: 'release' } } }) as any;
        expect(result.buildType.default).to.equal('release');
        expect(result.buildType.choices).to.deep.equal({ debug: choice('Debug', 'Debug'), release: choice('Release', 'Release') });
    });

    test('A later default-only edit keeps the choice an earlier default kept', () => {
        const globalValue = { buildType: { default: 'debug', choices: { debug: choice('Debug', 'Debug') } } };
        const result = resolveDefaultVariants({
            defaultValue: builtInVariants(),
            globalValue,
            workspaceValue: { buildType: { default: 'release' } },
            workspaceFolderValue: { buildType: { default: 'debug' } }
        }) as any;
        expect(result.buildType.default).to.equal('debug');
        expect(result.buildType.choices).to.deep.equal({ debug: choice('Debug', 'Debug'), release: choice('Release', 'Release') });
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
        const globalValue = { buildType: { default: 'debug', choices: { debug: { env: { MY_VAR: '1' } } } } };
        const workspaceValue = { buildType: { default: 'release' } };
        resolveDefaultVariants({ defaultValue, globalValue, workspaceValue });
        expect(defaultValue).to.deep.equal(builtInVariants());
        expect(globalValue).to.deep.equal({ buildType: { default: 'debug', choices: { debug: { env: { MY_VAR: '1' } } } } });
        expect(workspaceValue).to.deep.equal({ buildType: { default: 'release' } });
    });
});
