import { expect } from 'chai';
import * as path from 'path';
import { Environment } from '@cmt/environmentVariables';
import { ExpansionErrorHandler } from '@cmt/expand';
import {
    type BuildPreset,
    type Condition,
    type ConfigurePreset,
    type PresetsFile,
    evaluateCondition,
    expandBuildPresetVariables,
    expandConfigurePresetVariables,
    getBuildPresetInherits,
    getConfigurePresetInherits,
    getSettingsEnvironments,
    setExpandedPresets,
    setExpandedUserPresetsFile,
    setPresetsPlusIncluded,
    setUserPresetsPlusIncluded
} from '@cmt/presets/preset';

const workspaceFolder = path.join(path.sep, 'cmake-tools-tests');
const folder = path.join(workspaceFolder, 'test', 'preset-settings-environment');
const sourceDir = workspaceFolder;
const presetsPath = path.join(workspaceFolder, 'CMakePresets.json');

const processEnvVar = 'CMT_TEST_4384_PROCESS_VAR';

function seedPresets(configurePresets: ConfigurePreset[], buildPresets: BuildPreset[] = []) {
    const presetsFile: PresetsFile = {
        version: 8,
        __path: presetsPath,
        configurePresets,
        buildPresets
    };
    for (const preset of [...configurePresets, ...buildPresets]) {
        preset.__file = presetsFile;
        preset.isUserPreset = false;
    }
    setExpandedPresets(folder, presetsFile);
    setPresetsPlusIncluded(folder, presetsFile);
}

function clearPresets() {
    setExpandedPresets(folder, undefined);
    setPresetsPlusIncluded(folder, undefined);
    setExpandedUserPresetsFile(folder, undefined);
    setUserPresetsPlusIncluded(folder, undefined);
}

function createErrorHandler(): ExpansionErrorHandler {
    return { errorList: [], tempErrorList: [] };
}

async function expandConfigurePreset(preset: ConfigurePreset, settingsEnvironments?: Environment[], errorHandler?: ExpansionErrorHandler) {
    seedPresets([preset]);
    const inherited = await getConfigurePresetInherits(folder, preset.name, false, true, errorHandler);
    expect(inherited, 'configure preset should resolve').to.not.equal(null);
    return expandConfigurePresetVariables(inherited!, folder, preset.name, workspaceFolder, sourceDir, false, true, errorHandler, settingsEnvironments);
}

suite('[preset expansion with VS Code settings environment]', () => {
    setup(() => clearPresets());
    teardown(() => {
        clearPresets();
        delete process.env[processEnvVar];
    });

    test('$env{} in a configure preset resolves variables from cmake.environment (issue #4384)', async () => {
        const createPreset = (): ConfigurePreset => ({
            name: 'base',
            binaryDir: '${sourceDir}/build',
            generator: 'Ninja',
            environment: {
                MY_LOCAL_EVAR: '$env{MY_ENV_VAR}'
            },
            cacheVariables: {
                FROM_ENV: '$env{MY_ENV_VAR}',
                FROM_LOCAL_ENV: '$env{MY_LOCAL_EVAR}',
                FROM_PENV: '$penv{MY_ENV_VAR}'
            }
        });

        const expanded = await expandConfigurePreset(createPreset(), [{ MY_ENV_VAR: 'from-settings' }]);

        expect(expanded.environment?.MY_LOCAL_EVAR).to.equal('from-settings');
        expect(expanded.cacheVariables).to.deep.equal({
            FROM_ENV: 'from-settings',
            FROM_LOCAL_ENV: 'from-settings',
            FROM_PENV: 'from-settings'
        });

        const withoutSettings = await expandConfigurePreset(createPreset());
        expect(withoutSettings.cacheVariables?.FROM_ENV).to.equal('');
    });

    test('preset environment overrides settings for $env{}, while $penv{} sees the settings value', async () => {
        const expanded = await expandConfigurePreset({
            name: 'override',
            binaryDir: '${sourceDir}/build',
            generator: 'Ninja',
            environment: {
                SHARED_VAR: 'from-preset'
            },
            cacheVariables: {
                ENV_VALUE: '$env{SHARED_VAR}',
                PENV_VALUE: '$penv{SHARED_VAR}'
            }
        }, [{ SHARED_VAR: 'from-settings' }]);

        expect(expanded.cacheVariables).to.deep.equal({
            ENV_VALUE: 'from-preset',
            PENV_VALUE: 'from-settings'
        });
    });

    test('cmake.configureEnvironment overrides cmake.environment and can reference it', async () => {
        const settings = getSettingsEnvironments({
            environment: { LAYERED_VAR: 'from-environment', BASE_VAR: 'base' },
            configureEnvironment: { LAYERED_VAR: 'from-configure', DERIVED_VAR: '${env:BASE_VAR}-derived' },
            buildEnvironment: {},
            testEnvironment: {},
            cpackEnvironment: {}
        });

        const expanded = await expandConfigurePreset({
            name: 'layered',
            binaryDir: '${sourceDir}/build',
            generator: 'Ninja',
            cacheVariables: {
                LAYERED: '$env{LAYERED_VAR}',
                DERIVED: '$env{DERIVED_VAR}'
            }
        }, settings.configure);

        expect(expanded.cacheVariables).to.deep.equal({
            LAYERED: 'from-configure',
            DERIVED: 'base-derived'
        });
    });

    test('a setting that references its own variable is expanded once without errors', async () => {
        process.env[processEnvVar] = 'original';
        const errorHandler = createErrorHandler();

        const expanded = await expandConfigurePreset({
            name: 'selfReference',
            binaryDir: '${sourceDir}/build',
            generator: 'Ninja',
            cacheVariables: {
                ENV_VALUE: `$env{${processEnvVar}}`,
                PENV_VALUE: `$penv{${processEnvVar}}`
            }
        }, [{ [processEnvVar]: `prefix;\${env:${processEnvVar}}` }], errorHandler);

        expect(expanded.cacheVariables).to.deep.equal({
            ENV_VALUE: 'prefix;original',
            PENV_VALUE: 'prefix;original'
        });
        expect(errorHandler.errorList).to.be.empty;
        expect(errorHandler.tempErrorList).to.be.empty;
    });

    test('a setting that uses a macro that is not available in presets is ignored without errors', async () => {
        const errorHandler = createErrorHandler();

        const expanded = await expandConfigurePreset({
            name: 'unavailableMacro',
            binaryDir: '${sourceDir}/build',
            generator: 'Ninja',
            cacheVariables: {
                BUILD_TYPE_VALUE: '$env{BUILD_TYPE_DIR}',
                WORKSPACE_VALUE: '$env{WORKSPACE_DIR}'
            }
        }, [{ BUILD_TYPE_DIR: '${workspaceFolder}/${buildType}', WORKSPACE_DIR: '${workspaceFolder}/out' }], errorHandler);

        expect(expanded.cacheVariables).to.deep.equal({
            BUILD_TYPE_VALUE: '',
            WORKSPACE_VALUE: `${workspaceFolder}/out`
        });
        expect(errorHandler.errorList).to.be.empty;
        expect(errorHandler.tempErrorList).to.be.empty;
    });

    test('an escaped dollar in a setting stays literal and is not expanded as a macro', async () => {
        const errorHandler = createErrorHandler();

        const expanded = await expandConfigurePreset({
            name: 'escapedDollar',
            binaryDir: '${sourceDir}/build',
            generator: 'Ninja',
            environment: {
                ALIAS: '$env{ESCAPED}'
            },
            cacheVariables: {
                DIRECT: '$env{ESCAPED}',
                VIA_ALIAS: '$env{ALIAS}',
                VIA_PENV: '$penv{ESCAPED}'
            }
        }, [{ ESCAPED: '${dollar}{buildType}' }], errorHandler);

        expect(expanded.cacheVariables).to.deep.equal({
            DIRECT: '${buildType}',
            VIA_ALIAS: '${buildType}',
            VIA_PENV: '${buildType}'
        });
        expect(errorHandler.errorList).to.be.empty;
        expect(errorHandler.tempErrorList).to.be.empty;
    });

    test('a build preset that inherits an alias of an escaped dollar setting stays literal', async () => {
        const errorHandler = createErrorHandler();
        const settings = [{ ESCAPED: '${dollar}{buildType}' }];
        const configurePreset: ConfigurePreset = {
            name: 'configure',
            binaryDir: path.join(sourceDir, 'build'),
            generator: 'Ninja',
            environment: { ALIAS: '$env{ESCAPED}' }
        };
        seedPresets([configurePreset], [{
            name: 'build',
            configurePreset: 'configure',
            targets: ['$env{ALIAS}']
        }]);

        const expandedConfigure = await expandConfigurePresetVariables(configurePreset, folder, 'configure', workspaceFolder, sourceDir, false, true, errorHandler, settings);
        setExpandedPresets(folder, { version: 8, __path: presetsPath, configurePresets: [expandedConfigure], buildPresets: [] });
        const inherited = await getBuildPresetInherits(folder, 'build', workspaceFolder, sourceDir, undefined, undefined, false, undefined, true);
        expect(inherited, 'build preset should resolve').to.not.equal(null);
        const expanded = await expandBuildPresetVariables(inherited!, 'build', workspaceFolder, sourceDir, errorHandler, settings);

        expect(expanded.targets).to.deep.equal(['${buildType}']);
        expect(errorHandler.errorList).to.be.empty;
        expect(errorHandler.tempErrorList).to.be.empty;
    });

    test('settings values that are not strings are handled like when CMake runs', async () => {
        const expanded = await expandConfigurePreset({
            name: 'nonStringValues',
            binaryDir: '${sourceDir}/build',
            generator: 'Ninja',
            cacheVariables: {
                NUMBER_VALUE: '$env{NUMBER_VAR}',
                NULL_VALUE: '$env{NULL_VAR}'
            }
        }, [{ NUMBER_VAR: 8, NULL_VAR: null } as unknown as Environment]);

        expect(expanded.cacheVariables).to.deep.equal({
            NUMBER_VALUE: '8',
            NULL_VALUE: ''
        });
    });

    test('preset conditions can use variables from settings', async () => {
        const createPreset = (): ConfigurePreset => ({
            name: 'conditional',
            binaryDir: '${sourceDir}/build',
            generator: 'Ninja',
            condition: {
                type: 'equals',
                lhs: '$env{ENABLE_PRESET}',
                rhs: 'on'
            }
        });

        const expanded = await expandConfigurePreset(createPreset(), [{ ENABLE_PRESET: 'on' }]);
        expect(evaluateCondition(expanded.condition as Condition)).to.equal(true);

        const withoutSettings = await expandConfigurePreset(createPreset());
        expect(evaluateCondition(withoutSettings.condition as Condition)).to.equal(false);
    });

    test('build presets resolve variables from cmake.buildEnvironment', async () => {
        const settings = getSettingsEnvironments({
            environment: { COMMON_VAR: 'common' },
            configureEnvironment: { TARGET_VAR: 'from-configure' },
            buildEnvironment: { TARGET_VAR: 'from-build' },
            testEnvironment: {},
            cpackEnvironment: {}
        });
        seedPresets([{
            name: 'configure',
            binaryDir: path.join(sourceDir, 'build'),
            generator: 'Ninja'
        }], [{
            name: 'build',
            configurePreset: 'configure',
            targets: ['$env{TARGET_VAR}', '$env{COMMON_VAR}']
        }]);

        const inherited = await getBuildPresetInherits(folder, 'build', workspaceFolder, sourceDir, undefined, undefined, false, undefined, true);
        expect(inherited, 'build preset should resolve').to.not.equal(null);
        const expanded = await expandBuildPresetVariables(inherited!, 'build', workspaceFolder, sourceDir, undefined, settings.build);

        expect(expanded.targets).to.deep.equal(['from-build', 'common']);
    });
});
