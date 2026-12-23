import { expect } from 'chai';
// Must load before cmakeDriver to avoid a circular-import failure under the mock
// eslint-disable-next-line import/no-unassigned-import
import '@cmt/drivers/drivers';
import { CMakeDriver } from '@cmt/drivers/cmakeDriver';
import type * as preset from '@cmt/presets/preset';

suite('generateBuildCommandFromPreset all target normalization', () => {
    function makeDriver(generatorName: string): CMakeDriver {
        const driver: any = Object.create(CMakeDriver.prototype);
        Object.defineProperty(driver, 'generatorName', { value: generatorName });
        Object.defineProperty(driver, 'expansionOptions', { value: { vars: {}, variantVars: {} } });
        driver.cmake = { path: 'cmake' };
        driver.config = {
            buildArgs: [],
            buildToolArgs: [],
            buildEnvironment: {},
            environment: {},
            numJobsForPreset: undefined
        };
        driver.getCMakeBuildCommandEnvironment = async (env: Record<string, string>) => env;
        return driver as CMakeDriver;
    }

    test('maps "all" target to ALL_BUILD for Visual Studio generators without mutating caller array', async () => {
        const driver = makeDriver('Visual Studio 17 2022');
        const buildPreset: preset.BuildPreset = { name: 'vs', configurePreset: 'vs', __binaryDir: 'build' };
        const targets = ['all'];
        const cmd = await driver.generateBuildCommandFromPreset(buildPreset, targets);
        expect(cmd).to.not.be.null;
        expect(cmd!.args).to.deep.equal(['--build', 'build', '--target', 'ALL_BUILD', '--']);
        expect(targets).to.deep.equal(['all']);
    });

    test('maps string buildPreset.targets = "all" to ALL_BUILD for Visual Studio generators', async () => {
        const driver = makeDriver('Visual Studio 17 2022');
        const buildPreset: preset.BuildPreset = { name: 'vs', configurePreset: 'vs', __binaryDir: 'build', targets: 'all' };
        const cmd = await driver.generateBuildCommandFromPreset(buildPreset);
        expect(cmd).to.not.be.null;
        expect(cmd!.args).to.deep.equal(['--build', 'build', '--target', 'ALL_BUILD', '--']);
    });

    test('maps array buildPreset.targets = ["all"] to ALL_BUILD for Visual Studio generators', async () => {
        const driver = makeDriver('Visual Studio 17 2022');
        const buildPreset: preset.BuildPreset = { name: 'vs', configurePreset: 'vs', __binaryDir: 'build', targets: ['all'] };
        const cmd = await driver.generateBuildCommandFromPreset(buildPreset);
        expect(cmd).to.not.be.null;
        expect(cmd!.args).to.deep.equal(['--build', 'build', '--target', 'ALL_BUILD', '--']);
    });

    test('omits --target when neither targets nor buildPreset.targets is set', async () => {
        const driver = makeDriver('Visual Studio 17 2022');
        const buildPreset: preset.BuildPreset = { name: 'vs', configurePreset: 'vs', __binaryDir: 'build' };
        const cmd = await driver.generateBuildCommandFromPreset(buildPreset);
        expect(cmd).to.not.be.null;
        expect(cmd!.args).to.deep.equal(['--build', 'build', '--']);
    });

    test('keeps "all" target unchanged for Ninja generator', async () => {
        const driver = makeDriver('Ninja');
        const buildPreset: preset.BuildPreset = { name: 'ninja', configurePreset: 'ninja', __binaryDir: 'build' };
        const cmd = await driver.generateBuildCommandFromPreset(buildPreset, ['all']);
        expect(cmd).to.not.be.null;
        expect(cmd!.args).to.deep.equal(['--build', 'build', '--target', 'all', '--']);
    });

    test('uses buildPreset.__generator instead of active driver generator when set', async () => {
        const driver = makeDriver('Visual Studio 17 2022');
        const buildPreset: preset.BuildPreset = {
            name: 'ninja',
            configurePreset: 'ninja',
            __binaryDir: 'build',
            __generator: 'Ninja'
        };
        const cmd = await driver.generateBuildCommandFromPreset(buildPreset, ['all']);
        expect(cmd).to.not.be.null;
        expect(cmd!.args).to.deep.equal(['--build', 'build', '--target', 'all', '--']);
    });

    test('keeps explicit ALL_BUILD target unchanged for Green Hills MULTI preset', async () => {
        const driver = makeDriver('Visual Studio 17 2022');
        const buildPreset: preset.BuildPreset = {
            name: 'ghs',
            configurePreset: 'ghs',
            __binaryDir: 'build',
            __generator: 'Green Hills MULTI',
            targets: 'ALL_BUILD'
        };
        const cmd = await driver.generateBuildCommandFromPreset(buildPreset);
        expect(cmd).to.not.be.null;
        expect(cmd!.args).to.deep.equal(['--build', 'build', '--target', 'ALL_BUILD', '--']);
    });
});
