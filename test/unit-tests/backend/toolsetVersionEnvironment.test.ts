import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
// Must load before cmakeDriver to avoid a circular-import failure under the mock
// eslint-disable-next-line import/no-unassigned-import
import '@cmt/drivers/drivers';
import { CMakeDriver } from '@cmt/drivers/cmakeDriver';
import { CMakeGenerator } from '@cmt/kits/kit';
import { Environment, EnvironmentUtils } from '@cmt/environmentVariables';

suite('MSVC toolset version requested with -T in kits mode', () => {
    const tempDirs: string[] = [];

    // A build directory whose CMakeCache.txt records the toolset CMake was configured with
    function makeBuildTree(recordedToolset?: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolset-version-'));
        tempDirs.push(dir);
        if (recordedToolset !== undefined) {
            fs.writeFileSync(path.join(dir, 'CMakeCache.txt'), `CMAKE_GENERATOR_TOOLSET:INTERNAL=${recordedToolset}\n`);
        }
        return dir;
    }

    teardown(() => {
        tempDirs.splice(0).forEach(dir => fs.rmSync(dir, { recursive: true, force: true }));
    });

    interface DriverOptions {
        environment?: Environment;
        buildEnvironment?: Environment;
        recordedToolset?: string;
        useCMakePresets?: boolean;
    }

    function makeDriver(generator: CMakeGenerator | null, options: DriverOptions = {}): CMakeDriver {
        const driver: any = Object.create(CMakeDriver.prototype);
        driver._generator = generator;
        driver._binaryDir = makeBuildTree(options.recordedToolset);
        driver._useCMakePresets = options.useCMakePresets ?? false;
        driver._configurePreset = null;
        driver._buildPreset = null;
        // What vcvarsall.bat leaves for the default MSVC toolset
        driver._kitEnvironmentVariables = EnvironmentUtils.create({ VCToolsVersion: '14.52.37025' });
        driver._variantEnv = {};
        driver.config = {
            environment: options.environment ?? {},
            configureEnvironment: {},
            buildEnvironment: options.buildEnvironment ?? {},
            get configureArgs(): string[] {
                // Expanding them can run commands, which only the configure command line should do
                throw new Error('The environment getters must not read configureArgs');
            }
        };
        Object.defineProperty(driver, 'expansionOptions', { value: { vars: {}, variantVars: {} } });
        return driver as CMakeDriver;
    }

    // The configure environment follows the toolset in the final arguments given to CMake,
    // the build environment the one recorded in the build tree
    async function clearSetting(driver: CMakeDriver, configureArgs: string[]): Promise<(string | undefined)[]> {
        const configureEnv = await (driver as any).getConfigureCommandEnvironment(configureArgs);
        const buildEnv = await driver.getCMakeBuildCommandEnvironment();
        return [configureEnv['ClearDevCommandPromptEnvVars'], buildEnv['ClearDevCommandPromptEnvVars']];
    }

    const vs = (toolset?: string): CMakeGenerator => ({ name: 'Visual Studio 18 2026', platform: 'x64', toolset });

    test('MSBuild clears the kit toolset variables when a version is requested', async () => {
        for (const toolset of ['version=14.53', 'v143,host=x64,version=14.44']) {
            const driver = makeDriver(vs(toolset), { recordedToolset: toolset });
            expect(await clearSetting(driver, ['-T', toolset]), toolset).to.deep.equal(['true', 'true']);
            expect((await driver.getConfigureEnvironment())['VCToolsVersion']).to.equal('14.52.37025');
        }
        for (const args of [['-T', 'version=14.53'], ['-Tversion=14.53']]) {
            const driver = makeDriver(vs(), { recordedToolset: 'version=14.53' });
            expect(await clearSetting(driver, args), args.join(' ')).to.deep.equal(['true', 'true']);
        }
    });

    test('Configure uses the last -T given to CMake and build uses the recorded toolset', async () => {
        const configured = makeDriver(vs(), { recordedToolset: 'v143' });
        expect(await clearSetting(configured, ['-T', 'version=14.42', '-T', 'v143'])).to.deep.equal([undefined, undefined]);
        expect(await clearSetting(configured, ['-T', 'v143', '-Tversion=14.42'])).to.deep.equal(['true', undefined]);
        const versioned = makeDriver(vs(), { recordedToolset: 'version=14.42' });
        expect(await clearSetting(versioned, ['-T', 'v143'])).to.deep.equal([undefined, 'true']);
    });

    test('Build follows the cache of the active build directory after a variant switch', async () => {
        const versionedDir = makeBuildTree('version=14.42');
        const plainDir = makeBuildTree('v143');
        const driver: any = makeDriver(vs(), { recordedToolset: 'v143' });
        driver._binaryDir = plainDir;
        expect((await driver.getCMakeBuildCommandEnvironment())['ClearDevCommandPromptEnvVars']).to.equal(undefined);
        driver._binaryDir = versionedDir;
        expect((await driver.getCMakeBuildCommandEnvironment())['ClearDevCommandPromptEnvVars']).to.equal('true');
        driver._binaryDir = plainDir;
        expect((await driver.getCMakeBuildCommandEnvironment())['ClearDevCommandPromptEnvVars']).to.equal(undefined);
    });

    test('Kit variables keep selecting the toolset when no version is requested', async () => {
        // A kit with visualStudioArguments ["-vcvars_ver=14.44"] relies on them with a Visual Studio generator
        for (const toolset of [undefined, 'v143', 'host=x64', 'ClangCL', 'version=']) {
            const driver = makeDriver(vs(toolset), { recordedToolset: toolset });
            expect(await clearSetting(driver, toolset ? ['-T', toolset] : []), String(toolset)).to.deep.equal([undefined, undefined]);
        }
        const ninja = makeDriver({ name: 'Ninja' }, { recordedToolset: 'version=14.53' });
        expect(await clearSetting(ninja, ['-T', 'version=14.53'])).to.deep.equal([undefined, undefined]);
        const presets = makeDriver(vs(), { recordedToolset: 'version=14.53', useCMakePresets: true });
        expect(await clearSetting(presets, ['-T', 'version=14.53'])).to.deep.equal([undefined, undefined]);
    });

    test('Environment settings that decide the clearing are kept', async () => {
        const args = ['-T', 'version=14.53'];
        const kept = makeDriver(vs(), { recordedToolset: 'version=14.53', environment: { ClearDevCommandPromptEnvVars: 'false' } });
        expect(await clearSetting(kept, args)).to.deep.equal(['false', 'false']);
        for (const environment of [{ UseEnv: 'true' }, { DisableRegistryUse: 'True' }]) {
            const driver = makeDriver(vs(), { recordedToolset: 'version=14.53', environment });
            expect(await clearSetting(driver, args)).to.deep.equal([undefined, undefined]);
        }
        // The build environment can differ from the configure one
        const perPhase = makeDriver(vs(), { recordedToolset: 'version=14.53', buildEnvironment: { UseEnv: 'true' } });
        expect(await clearSetting(perPhase, args)).to.deep.equal(['true', undefined]);
    });
});
