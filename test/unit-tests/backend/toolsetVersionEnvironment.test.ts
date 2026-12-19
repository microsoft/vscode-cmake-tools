import { expect } from 'chai';
// Must load before cmakeDriver to avoid a circular-import failure under the mock
// eslint-disable-next-line import/no-unassigned-import
import '@cmt/drivers/drivers';
import { CMakeDriver } from '@cmt/drivers/cmakeDriver';
import { CMakeGenerator } from '@cmt/kits/kit';
import { Environment, EnvironmentUtils } from '@cmt/environmentVariables';

suite('MSVC toolset version requested with -T in kits mode', () => {
    interface DriverOptions {
        configureArgs?: string[];
        environment?: Environment;
        useCMakePresets?: boolean;
    }

    function makeDriver(generator: CMakeGenerator | null, options: DriverOptions = {}): CMakeDriver {
        const driver: any = Object.create(CMakeDriver.prototype);
        driver._generator = generator;
        driver._useCMakePresets = options.useCMakePresets ?? false;
        driver._configurePreset = null;
        driver._buildPreset = null;
        // What vcvarsall.bat leaves for the default MSVC toolset
        driver._kitEnvironmentVariables = EnvironmentUtils.create({ VCToolsVersion: '14.52.37025' });
        driver._variantEnv = {};
        driver.config = {
            environment: options.environment ?? {},
            configureEnvironment: {},
            buildEnvironment: {},
            configureArgs: options.configureArgs ?? []
        };
        Object.defineProperty(driver, 'expansionOptions', { value: { vars: {}, variantVars: {} } });
        return driver as CMakeDriver;
    }

    async function clearSetting(driver: CMakeDriver): Promise<(string | undefined)[]> {
        const configureEnv = await driver.getConfigureEnvironment();
        const buildEnv = await driver.getCMakeBuildCommandEnvironment();
        return [configureEnv['ClearDevCommandPromptEnvVars'], buildEnv['ClearDevCommandPromptEnvVars']];
    }

    const vs = (toolset?: string): CMakeGenerator => ({ name: 'Visual Studio 18 2026', platform: 'x64', toolset });

    test('MSBuild clears the kit toolset variables when a version is requested', async () => {
        for (const toolset of ['version=14.53', 'v143,host=x64,version=14.44']) {
            const driver = makeDriver(vs(toolset));
            expect(await clearSetting(driver), toolset).to.deep.equal(['true', 'true']);
            expect((await driver.getConfigureEnvironment())['VCToolsVersion']).to.equal('14.52.37025');
        }
        for (const configureArgs of [['-T', 'version=14.53'], ['-Tversion=14.53']]) {
            expect(await clearSetting(makeDriver(vs(), { configureArgs })), configureArgs.join(' ')).to.deep.equal(['true', 'true']);
        }
    });

    test('Kit variables keep selecting the toolset when no version is requested', async () => {
        // A kit with visualStudioArguments ["-vcvars_ver=14.44"] relies on them with a Visual Studio generator
        for (const toolset of [undefined, 'v143', 'host=x64', 'ClangCL', 'version=']) {
            expect(await clearSetting(makeDriver(vs(toolset))), String(toolset)).to.deep.equal([undefined, undefined]);
        }
        expect(await clearSetting(makeDriver({ name: 'Ninja', toolset: 'version=14.53' }))).to.deep.equal([undefined, undefined]);
        expect(await clearSetting(makeDriver(vs('version=14.53'), { useCMakePresets: true }))).to.deep.equal([undefined, undefined]);
    });

    test('Environment settings that decide the clearing are kept', async () => {
        const kept = makeDriver(vs('version=14.53'), { environment: { ClearDevCommandPromptEnvVars: 'false' } });
        expect(await clearSetting(kept)).to.deep.equal(['false', 'false']);
        for (const environment of [{ UseEnv: 'true' }, { DisableRegistryUse: 'True' }]) {
            expect(await clearSetting(makeDriver(vs('version=14.53'), { environment }))).to.deep.equal([undefined, undefined]);
        }
    });
});
