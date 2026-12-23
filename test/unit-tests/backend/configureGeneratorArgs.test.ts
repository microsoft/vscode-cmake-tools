import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
// Must load before cmakeDriver to avoid a circular-import failure under the mock
// eslint-disable-next-line import/no-unassigned-import
import '@cmt/drivers/drivers';
import { CMakeDriver } from '@cmt/drivers/cmakeDriver';
import { CMakeFileApiDriver } from '@cmt/drivers/cmakeFileApiDriver';
import { CMakeGenerator } from '@cmt/kits/kit';
import { ConfigurePreset } from '@cmt/presets/preset';

suite('Generator arguments passed to CMake on configure', () => {
    // The generator CMake Tools reads from an existing CMakeCache.txt, or kept from the previous preset.
    const cachedGenerator: CMakeGenerator = { name: 'Visual Studio 17 2022', toolset: 'v143', platform: 'Win32' };

    function generatorArgs(opts: { useCMakePresets: boolean; selectedPreset?: ConfigurePreset | null; presetOverride?: ConfigurePreset }): string[] {
        const driver: any = Object.create(CMakeDriver.prototype);
        driver._useCMakePresets = opts.useCMakePresets;
        driver._configurePreset = opts.selectedPreset ?? null;
        driver._generator = cachedGenerator;
        return driver.getGeneratorArgsForConfigure(opts.presetOverride);
    }

    test('Preset without a generator passes its toolset and architecture instead of the cached generator', () => {
        const selectedPreset: ConfigurePreset = {
            name: 'v141',
            toolset: { value: 'v141', strategy: 'set' },
            architecture: 'x64'
        };
        expect(generatorArgs({ useCMakePresets: true, selectedPreset })).to.deep.equal(['-T', 'v141', '-A', 'x64']);
    });

    test('Without a generator, toolset and architecture objects without a strategy are treated as set', () => {
        const selectedPreset: ConfigurePreset = {
            name: 'nostrategy',
            toolset: { value: 'v141' },
            architecture: { value: 'Win32' }
        };
        expect(generatorArgs({ useCMakePresets: true, selectedPreset })).to.deep.equal(['-T', 'v141', '-A', 'Win32']);
    });

    test('With a generator, toolset and architecture objects without a strategy are not passed', () => {
        const selectedPreset: ConfigurePreset = {
            name: 'ninja',
            generator: 'Ninja',
            toolset: { value: 'v141' },
            architecture: { value: 'x64' }
        };
        expect(generatorArgs({ useCMakePresets: true, selectedPreset })).to.deep.equal(['-G', 'Ninja']);
    });

    test('Preset without a generator, toolset or architecture leaves them to CMake', () => {
        expect(generatorArgs({ useCMakePresets: true, selectedPreset: { name: 'default' } })).to.deep.equal([]);
    });

    test('Preset generator, toolset and architecture are all passed', () => {
        const selectedPreset: ConfigurePreset = {
            name: 'vs',
            generator: 'Visual Studio 16 2019',
            toolset: 'v141',
            architecture: { value: 'x64', strategy: 'set' }
        };
        expect(generatorArgs({ useCMakePresets: true, selectedPreset })).to.deep.equal(['-G', 'Visual Studio 16 2019', '-T', 'v141', '-A', 'x64']);
    });

    test('Toolset and architecture with the external strategy are not passed', () => {
        const selectedPreset: ConfigurePreset = {
            name: 'ninja',
            generator: 'Ninja',
            toolset: { value: 'v141', strategy: 'external' },
            architecture: { value: 'x64', strategy: 'external' }
        };
        expect(generatorArgs({ useCMakePresets: true, selectedPreset })).to.deep.equal(['-G', 'Ninja']);
    });

    test('A preset passed by the task provider is used instead of the selected one', () => {
        expect(generatorArgs({
            useCMakePresets: true,
            selectedPreset: { name: 'selected', generator: 'Ninja' },
            presetOverride: { name: 'task', toolset: 'v142' }
        })).to.deep.equal(['-T', 'v142']);
    });

    test('Kits use the generator chosen for the kit', () => {
        expect(generatorArgs({ useCMakePresets: false })).to.deep.equal(['-G', 'Visual Studio 17 2022', '-T', 'v143', '-A', 'Win32']);
    });

    test('Configuring with a preset without a generator passes the preset toolset to CMake', async () => {
        const binaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-generator-args-'));
        try {
            const driver: any = Object.create(CMakeFileApiDriver.prototype);
            driver._useCMakePresets = true;
            driver._configurePreset = { name: 'v141', toolset: { value: 'v141', strategy: 'set' }, architecture: 'x64' };
            driver._generator = cachedGenerator;
            Object.defineProperty(driver, 'sourceDir', { value: binaryDir });
            Object.defineProperty(driver, 'binaryDir', { value: binaryDir });
            Object.defineProperty(driver, 'cmake', { value: { path: 'cmake' } });
            Object.defineProperty(driver, 'isMultiConfig', { value: false });
            driver.getConfigureEnvironment = async () => ({});
            let cmakeArgs: string[] = [];
            driver.executeCommand = (_command: string, args: string[]) => {
                cmakeArgs = args;
                return { result: Promise.resolve({ retc: 1, stdout: '', stderr: '' }) };
            };

            await driver.doConfigure([]);

            expect([cmakeArgs[0], cmakeArgs[2]]).to.deep.equal(['-S', '-B']);
            expect(cmakeArgs.slice(4)).to.deep.equal(['-T', 'v141', '-A', 'x64']);
        } finally {
            fs.rmSync(binaryDir, { recursive: true, force: true });
        }
    });
});
