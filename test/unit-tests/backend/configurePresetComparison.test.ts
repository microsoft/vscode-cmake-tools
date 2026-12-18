import { expect } from 'chai';
import * as path from 'path';
import { CMakeDriver } from '@cmt/drivers/drivers';
import type { ConfigurePreset, PresetsFile } from '@cmt/presets/preset';

function createDriver(cachePath = __filename) {
    const reloads: boolean[] = [];
    // Use the real comparison and cache existence check, without starting a driver.
    const driver: CMakeDriver = Object.create(CMakeDriver.prototype, {
        cachePath: { value: cachePath },
        doSetConfigurePreset: {
            value: async (needsClean: boolean, apply: () => Promise<void>) => {
                reloads.push(needsClean);
                await apply();
            }
        }
    });
    return { driver, reloads };
}

function includedFile(level: number, visit: () => void): PresetsFile {
    const presets = level > 0 ? [...includedFile(level - 1, visit).configurePresets!] : [];
    const file: PresetsFile = {
        version: 6,
        get configurePresets() {
            visit();
            return presets;
        }
    };
    presets.push({ name: `debug-${level}`, __file: file }, { name: `release-${level}`, __file: file });
    return file;
}

function presetFields(value: string, alternate: boolean): Required<Omit<ConfigurePreset, '__file'>> {
    return {
        name: `preset-${value}`,
        displayName: value,
        description: value,
        hidden: alternate,
        inherits: [`base-${value}`],
        environment: { BUILD_MODE: alternate ? null : value },
        vendor: { 'example.com/presets/1.0': { mode: value } },
        condition: { type: 'matches', string: '${hostSystemName}', regex: value },
        isUserPreset: alternate,
        generator: alternate ? 'Ninja Multi-Config' : 'Ninja',
        architecture: { value: alternate ? 'arm64' : 'x64', strategy: 'set' },
        toolset: { value, strategy: 'set' },
        binaryDir: path.join('out', value),
        cmakeExecutable: path.join(value, 'cmake'),
        cacheVariables: { __file: { type: 'STRING', value } },
        warnings: { dev: alternate },
        errors: { deprecated: alternate },
        debug: { tryCompile: alternate },
        trace: { mode: alternate ? 'expand' : 'on', redirect: 'trace.log' },
        toolchainFile: path.join(value, 'toolchain.cmake'),
        installDir: path.join('install', value),
        graphviz: path.join(value, 'targets.dot'),
        __parentEnvironment: { BUILD_MODE: value },
        __expanded: alternate,
        __inheritedPresetCondition: alternate,
        __developerEnvironmentArchitecture: alternate ? 'arm64' : 'x64',
        __vsDevEnvInstallationPath: path.join(value, 'VS')
    };
}

suite('Configure preset comparison', () => {
    test('skips reloading an unchanged preset without visiting its include graph', async () => {
        let visits = 0;
        const visit = () => {
            visits++;
        };
        const previous = { ...presetFields('before', false), __file: includedFile(4, visit) };
        const current = { ...presetFields('before', false), __file: includedFile(4, visit) };
        const { driver, reloads } = createDriver();

        await driver.setConfigurePreset(previous);
        visits = 0;
        await driver.setConfigurePreset(current);

        expect(reloads).to.have.length(1);
        expect(visits).to.equal(0);
    });

    test('skips reloading when only the defining file changes', async () => {
        const fields = presetFields('before', false);
        const { driver, reloads } = createDriver();

        await driver.setConfigurePreset({ ...fields, __file: { version: 6, configurePresets: [{ name: 'unrelated' }] } });
        await driver.setConfigurePreset({ ...fields, __file: { version: 6, configurePresets: [{ name: 'renamed' }] } });

        expect(reloads).to.have.length(1);
    });

    test('keeps the new preset and its include graph without reloading', async () => {
        const previous = { name: 'dev', __file: { version: 6, configurePresets: [{ name: 'unrelated' }] } };
        const current = { ...previous, __file: { version: 6 } };
        const { driver, reloads } = createDriver();

        await driver.setConfigurePreset(previous);
        await driver.setConfigurePreset(current);

        const stored = driver['_configurePreset'];
        expect(stored).to.equal(current);
        expect(stored?.__file).to.equal(current.__file);
        expect(reloads).to.have.length(1);
    });

    test('does not replace a different preset selected during the cache check', async () => {
        const previous = { name: 'dev', binaryDir: path.join('out', 'dev'), __file: { version: 6 } };
        const current = { ...previous, __file: { version: 6, configurePresets: [{ name: 'unrelated' }] } };
        const next = { name: 'release', binaryDir: path.join('out', 'release') };
        const { driver, reloads } = createDriver();

        await driver.setConfigurePreset(previous);
        // The cache check yields, while the test driver's reload callback applies the different preset synchronously.
        const pendingSkip = driver.setConfigurePreset(current);
        await Promise.all([pendingSkip, driver.setConfigurePreset(next)]);

        expect(driver['_configurePreset']).to.equal(next);
        expect(reloads).to.have.length(2);
    });

    test('reloads an unchanged preset if its cache is missing', async () => {
        const { driver, reloads } = createDriver(path.join(__filename, 'CMakeCache.txt'));

        await driver.setConfigurePreset(presetFields('before', false));
        await driver.setConfigurePreset(presetFields('before', false));

        expect(reloads).to.have.length(2);
    });

    const before = presetFields('before', false);
    const after = presetFields('after', true);
    for (const key of Object.keys(after) as (keyof typeof after)[]) {
        test(`reloads when ${key} changes`, async () => {
            const { driver, reloads } = createDriver();

            await driver.setConfigurePreset(before);
            await driver.setConfigurePreset({ ...before, [key]: after[key] });

            expect(reloads).to.have.length(2);
        });
    }
});
