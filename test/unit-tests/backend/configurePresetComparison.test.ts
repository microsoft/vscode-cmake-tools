import { expect } from 'chai';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { CMakeDriver, CMakeFileApiDriver } from '@cmt/drivers/drivers';
import { CMakeProject } from '@cmt/cmakeProject';
import { type ConfigurePreset, type PresetsFile, setExpandedPresets, setOriginalPresetsFile, setPresetsPlusIncluded } from '@cmt/presets/preset';
import { PresetsParser } from '@cmt/presets/presetsParser';
import { fs as cmakeFs } from '@cmt/pr';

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

function pauseCacheCheck(callIndex: number) {
    let resume!: () => void;
    const gate = new Promise<void>(resolve => {
        resume = resolve;
    });
    const realExists = cmakeFs.exists;
    const exists = sinon.stub(cmakeFs, 'exists').callsFake(realExists);
    exists.onCall(callIndex).callsFake(async file => {
        await gate;
        return realExists(file);
    });
    return { exists, resume };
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

    for (const [cacheState, cachePath] of [['present', __filename], ['missing', path.join(__filename, 'CMakeCache.txt')]]) {
        test(`keeps the preset selected during the cache check with cache ${cacheState}`, async () => {
            const previous = { name: 'dev', binaryDir: path.join('out', 'dev'), __file: { version: 6 } };
            const current = { ...previous, __file: { version: 6, configurePresets: [{ name: 'unrelated' }] } };
            const next = { name: 'release', binaryDir: path.join('out', 'release') };
            const { driver, reloads } = createDriver(cachePath);

            await driver.setConfigurePreset(previous);
            // The cache check yields, while the test driver's reload callback applies the different preset synchronously.
            const pendingReapply = driver.setConfigurePreset(current);
            await Promise.all([pendingReapply, driver.setConfigurePreset(next)]);

            expect(driver['_configurePreset']).to.equal(next);
            expect(reloads).to.have.length(2);
        });
    }

    test('reloads an unchanged preset if its cache is missing', async () => {
        const { driver, reloads } = createDriver(path.join(__filename, 'CMakeCache.txt'));

        await driver.setConfigurePreset(presetFields('before', false));
        await driver.setConfigurePreset(presetFields('before', false));

        expect(reloads).to.have.length(2);
    });

    test('keeps the newer include graph when overlapping cache hits finish in request order', async () => {
        const initial = { name: 'dev', __file: { version: 6 } };
        const older = { ...initial, __file: { version: 6, configurePresets: [{ name: 'removed' }] } };
        const newer = { ...initial, __file: { version: 6, configurePresets: [] } };
        const { driver, reloads } = createDriver();
        await driver.setConfigurePreset(initial);

        const { exists, resume } = pauseCacheCheck(1);
        try {
            const first = driver.setConfigurePreset(older);
            const second = driver.setConfigurePreset(newer);
            try {
                await first;
                expect(exists.callCount).to.equal(2);
            } finally {
                resume();
                await second;
            }
            expect(driver['_configurePreset']).to.equal(newer);
            expect(reloads).to.have.length(1);
        } finally {
            exists.restore();
        }
    });

    for (const missIsNewer of [false, true]) {
        test(`reconfigures when the ${missIsNewer ? 'newer' : 'older'} equivalent request misses after an overlapping hit`, async () => {
            const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'overlapping-presets-'));
            try {
                const cachePath = path.join(folder, 'CMakeCache.txt');
                await fs.writeFile(cachePath, 'CMAKE_GENERATOR:INTERNAL=Ninja\n');

                const initial = { name: 'dev', generator: 'Ninja', binaryDir: folder, __file: { version: 6 } };
                const older = { ...initial, __file: { version: 6, configurePresets: [{ name: 'removed' }] } };
                const newer = { ...initial, __file: { version: 6, configurePresets: [] } };
                const driver: CMakeFileApiDriver = Object.create(CMakeFileApiDriver.prototype);
                await driver.setConfigurePreset(initial);
                driver['_needsReconfigure'] = false;

                const { exists, resume } = pauseCacheCheck(missIsNewer ? 1 : 0);
                try {
                    const first = driver.setConfigurePreset(older);
                    const second = driver.setConfigurePreset(newer);
                    try {
                        await (missIsNewer ? first : second);
                        expect(exists.callCount).to.equal(2);
                        expect(await driver.checkNeedsReconfigure()).to.equal(false);
                        await fs.unlink(cachePath);
                    } finally {
                        resume();
                        await (missIsNewer ? second : first);
                    }

                    expect(await driver.checkNeedsReconfigure()).to.equal(true);
                    expect(driver['_configurePreset']).to.equal(newer);
                } finally {
                    exists.restore();
                }
            } finally {
                await fs.rm(folder, { recursive: true, force: true });
            }
        });
    }

    test('reloads a parsed preset for an inherited cache change but not an unrelated include edit', async () => {
        const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'include-presets-'));
        try {
            const binaryDir = path.join(folder, 'build');
            const cachePath = path.join(binaryDir, 'CMakeCache.txt');
            await fs.mkdir(binaryDir);
            await fs.writeFile(cachePath, 'CMAKE_GENERATOR:INTERNAL=Ninja\n');

            const writePresets = (file: string, contents: PresetsFile) => fs.writeFile(path.join(folder, file), JSON.stringify(contents));
            const writeIncludedPreset = (file: string, name: string, mode: string) => writePresets(file, {
                version: 4,
                configurePresets: [{ name, hidden: true, cacheVariables: { MODE: mode } }]
            });
            await writePresets('CMakePresets.json', {
                version: 4,
                include: ['parent.json', 'unrelated.json'],
                configurePresets: [{ name: 'dev', inherits: 'parent', generator: 'Ninja', binaryDir }]
            });
            await writeIncludedPreset('parent.json', 'parent', 'before-${presetName}');
            await writeIncludedPreset('unrelated.json', 'unrelated', 'unused');

            const fail = async (file: string) => {
                throw new Error(`Could not load presets from ${file}`);
            };
            const noop = () => {};
            const parser = new PresetsParser(folder, folder, folder, fail, fail, noop, noop, noop);
            const project = { folderPath: folder, _sourceDir: folder, sourceDir: folder, workspaceContext: { config: {} } };
            const parseAndExpand = async () => {
                await parser.resetPresetsFiles(new Map(), false, false);
                const expanded = await CMakeProject.prototype.expandConfigPresetbyName.call(project, 'dev');
                if (!expanded?.__file) {
                    throw new Error('Expected an expanded dev preset with its defining file');
                }
                return expanded;
            };

            const { driver, reloads } = createDriver(cachePath);
            const initial = await parseAndExpand();
            expect(initial.cacheVariables?.MODE).to.equal('before-dev');
            await driver.setConfigurePreset(initial);

            await writeIncludedPreset('unrelated.json', 'unrelated', 'still-unused');
            const unrelatedEdit = await parseAndExpand();
            const unrelated = unrelatedEdit.__file?.configurePresets?.find(preset => preset.name === 'unrelated');
            expect(unrelated?.cacheVariables?.MODE).to.equal('still-unused');
            await driver.setConfigurePreset(unrelatedEdit);
            expect(reloads).to.have.length(1);

            await writeIncludedPreset('parent.json', 'parent', 'after-${presetName}');
            const parentEdit = await parseAndExpand();
            expect(parentEdit.cacheVariables?.MODE).to.equal('after-dev');
            await driver.setConfigurePreset(parentEdit);
            expect(reloads).to.have.length(2);
            expect(driver['_configurePreset']?.cacheVariables?.MODE).to.equal('after-dev');
        } finally {
            setExpandedPresets(folder, undefined);
            setPresetsPlusIncluded(folder, undefined);
            setOriginalPresetsFile(folder, undefined);
            await fs.rm(folder, { recursive: true, force: true });
        }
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
