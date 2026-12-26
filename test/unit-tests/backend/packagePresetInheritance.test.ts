import { expect } from 'chai';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ExpansionErrorHandler } from '@cmt/expand';
import {
    type ConfigurePreset,
    type PackagePreset,
    type PresetsFile,
    expandPackagePresetVariables,
    getPackagePresetInherits,
    packageArgs,
    packagePresets,
    setExpandedPresets,
    setExpandedUserPresetsFile,
    setPresetsPlusIncluded,
    setUserPresetsPlusIncluded,
    updateCachedExpandedPreset,
    userPackagePresets
} from '@cmt/presets/preset';
import { PresetsParser } from '@cmt/presets/presetsParser';
import { getHostSystemNameMemo } from '@cmt/util';

const workspaceFolder = path.join(path.sep, 'cmake-tools-tests');
const folder = path.join(workspaceFolder, 'test', 'package-preset-inheritance');
const sourceDir = workspaceFolder;
const presetsPath = path.join(workspaceFolder, 'CMakePresets.json');

function createPresetsFile(configurePresets: ConfigurePreset[], packagePresets: PackagePreset[]): PresetsFile {
    const presetsFile: PresetsFile = {
        version: 8,
        __path: presetsPath,
        configurePresets,
        packagePresets
    };

    for (const preset of configurePresets) {
        preset.__file = presetsFile;
        preset.isUserPreset = false;
    }

    for (const preset of packagePresets) {
        preset.__file = presetsFile;
        preset.isUserPreset = false;
    }

    return presetsFile;
}

function createConfigurePreset(name: string = 'configureBase'): ConfigurePreset {
    return {
        name,
        binaryDir: path.join(sourceDir, 'out', 'build', name),
        generator: 'Ninja'
    };
}

function seedPresets(configurePresets: ConfigurePreset[], packagePresets: PackagePreset[]) {
    const presetsFile = createPresetsFile(configurePresets, packagePresets);
    setExpandedPresets(folder, presetsFile);
    setPresetsPlusIncluded(folder, presetsFile);
}

function clearPresets() {
    setExpandedPresets(folder, undefined);
    setPresetsPlusIncluded(folder, undefined);
    setExpandedUserPresetsFile(folder, undefined);
    setUserPresetsPlusIncluded(folder, undefined);
}

async function resolvePackagePreset(name: string, configurePresets: ConfigurePreset[], packagePresets: PackagePreset[]) {
    seedPresets(configurePresets, packagePresets);

    const inheritedPreset = await getPackagePresetInherits(
        folder,
        name,
        workspaceFolder,
        sourceDir,
        undefined,
        false,
        undefined
    );

    expect(inheritedPreset, 'package preset should resolve').to.not.equal(null);

    return expandPackagePresetVariables(inheritedPreset!, name, workspaceFolder, sourceDir);
}

suite('[package preset inheritance]', () => {
    setup(() => clearPresets());
    teardown(() => clearPresets());

    test('inherits parent package variables alongside child variables (issue #4924)', async () => {
        const expandedPreset = await resolvePackagePreset('soft_api', [createConfigurePreset()], [
            {
                name: 'packageBase',
                configurePreset: 'configureBase',
                variables: {
                    CPACK_ARCHIVE_COMPONENT_INSTALL: 'ON',
                    CPACK_COMPONENTS_GROUPING: 'IGNORE'
                }
            },
            {
                name: 'soft_api',
                inherits: 'packageBase',
                variables: {
                    CPACK_COMPONENTS_ALL: 'soft_api'
                }
            }
        ]);

        expect(expandedPreset.configurePreset).to.equal('configureBase');
        expect(expandedPreset.variables).to.deep.equal({
            CPACK_COMPONENTS_ALL: 'soft_api',
            CPACK_ARCHIVE_COMPONENT_INSTALL: 'ON',
            CPACK_COMPONENTS_GROUPING: 'IGNORE'
        });
        expect(packageArgs(expandedPreset)).to.include.members([
            '-D CPACK_COMPONENTS_ALL=soft_api',
            '-D CPACK_ARCHIVE_COMPONENT_INSTALL=ON',
            '-D CPACK_COMPONENTS_GROUPING=IGNORE'
        ]);
    });

    test('keeps child values when parent defines the same package variable', async () => {
        const expandedPreset = await resolvePackagePreset('overrideChild', [createConfigurePreset()], [
            {
                name: 'packageBase',
                configurePreset: 'configureBase',
                variables: {
                    CPACK_COMPONENTS_ALL: 'parent-components',
                    CPACK_ARCHIVE_COMPONENT_INSTALL: 'ON'
                }
            },
            {
                name: 'overrideChild',
                inherits: 'packageBase',
                variables: {
                    CPACK_COMPONENTS_ALL: 'child-components'
                }
            }
        ]);

        expect(expandedPreset.variables).to.deep.equal({
            CPACK_COMPONENTS_ALL: 'child-components',
            CPACK_ARCHIVE_COMPONENT_INSTALL: 'ON'
        });
    });

    test('inherits missing package variables through multi-level chains and empty child maps', async () => {
        const expandedPreset = await resolvePackagePreset('child', [createConfigurePreset()], [
            {
                name: 'grandparent',
                configurePreset: 'configureBase',
                variables: {
                    CPACK_ARCHIVE_COMPONENT_INSTALL: 'ON'
                }
            },
            {
                name: 'parent',
                inherits: 'grandparent',
                variables: {
                    CPACK_COMPONENTS_GROUPING: 'IGNORE'
                }
            },
            {
                name: 'child',
                inherits: 'parent',
                variables: {}
            }
        ]);

        expect(expandedPreset.variables).to.deep.equal({
            CPACK_ARCHIVE_COMPONENT_INSTALL: 'ON',
            CPACK_COMPONENTS_GROUPING: 'IGNORE'
        });
    });

    // Each field that CMake expands, with a different macro in it.
    function createMacroPreset(): PackagePreset {
        return {
            name: 'macros',
            configurePreset: 'configureBase',
            environment: { DIST: 'dist' },
            variables: {
                CPACK_PACKAGE_FILE_NAME: '${sourceDirName}-${presetName}',
                CPACK_PACKAGE_CHECKSUM: 'SHA256'
            },
            configFile: '${fileDir}/${presetName}.cmake',
            packageName: 'demo-${presetName}',
            packageVersion: '1.$penv{BUILD_NUMBER}',
            packageDirectory: '${sourceDir}/$env{DIST}/${presetName}',
            vendorName: 'vendor-${hostSystemName}'
        };
    }

    function createConfigurePresetWithParentEnvironment(): ConfigurePreset {
        return { ...createConfigurePreset(), __parentEnvironment: { BUILD_NUMBER: '42' } };
    }

    test('expands macros in the package fields that CMake expands', async () => {
        const expandedPreset = await resolvePackagePreset('macros', [createConfigurePresetWithParentEnvironment()], [createMacroPreset()]);

        expect(expandedPreset.variables).to.deep.equal({
            CPACK_PACKAGE_FILE_NAME: 'cmake-tools-tests-macros',
            CPACK_PACKAGE_CHECKSUM: 'SHA256'
        });
        expect(expandedPreset.configFile).to.equal(`${path.dirname(presetsPath)}/macros.cmake`);
        expect(expandedPreset.packageName).to.equal('demo-macros');
        expect(expandedPreset.packageVersion).to.equal('1.42');
        expect(expandedPreset.packageDirectory).to.equal(`${sourceDir}/dist/macros`);
        expect(expandedPreset.vendorName).to.equal(`vendor-${await getHostSystemNameMemo()}`);
    });

    test('expands inherited package fields with the name and environment of the inheriting preset', async () => {
        const expandedPreset = await resolvePackagePreset('child', [createConfigurePresetWithParentEnvironment()], [
            createMacroPreset(),
            {
                name: 'child',
                inherits: 'macros',
                environment: { DIST: 'child-dist' }
            }
        ]);

        expect(expandedPreset.packageDirectory).to.equal(`${sourceDir}/child-dist/child`);
        expect(expandedPreset.packageName).to.equal('demo-child');
        expect(expandedPreset.variables!['CPACK_PACKAGE_FILE_NAME']).to.equal('cmake-tools-tests-child');
    });

    test('skips $comment in package variables', async () => {
        const preset: PackagePreset = {
            name: 'commented',
            configurePreset: 'configureBase',
            variables: {
                $comment: 'Do not use ${nope} here',
                CPACK_PACKAGE_FILE_NAME: '${presetName}'
            }
        };
        const errorHandler: ExpansionErrorHandler = { errorList: [], tempErrorList: [] };

        const expandedPreset = await expandPackagePresetVariables(preset, preset.name, workspaceFolder, sourceDir, errorHandler);

        expect(errorHandler.errorList).to.deep.equal([]);
        expect(expandedPreset.variables).to.deep.equal({ CPACK_PACKAGE_FILE_NAME: 'commented' });
    });

    async function withParsedPresets(projectPreset: PackagePreset, userPresets: PackagePreset[], check: (root: string) => Promise<void>) {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'package-presets-'));
        try {
            const writePresets = (file: string, contents: PresetsFile) => fs.writeFile(path.join(root, file), JSON.stringify(contents));
            await writePresets('CMakePresets.json', { version: 8, configurePresets: [createConfigurePreset()], packagePresets: [projectPreset] });
            // This file includes CMakePresets.json implicitly.
            await writePresets('CMakeUserPresets.json', { version: 8, packagePresets: userPresets });

            const errors: string[] = [];
            const reportErrors = async (_file: string, expansionErrors: ExpansionErrorHandler) => {
                errors.push(...expansionErrors.errorList.map(error => error.join(': ')));
            };
            const noop = () => {};
            await new PresetsParser(root, root, root, reportErrors, async () => {}, noop, noop, noop).resetPresetsFiles(new Map(), false, false);

            expect(errors).to.deep.equal([]);
            await check(root);
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    }

    test('expands project package presets only once when a user presets file exists', async () => {
        const projectPreset: PackagePreset = {
            name: 'project',
            configurePreset: 'configureBase',
            packageDirectory: '${sourceDir}/${dollar}{nope}',
            variables: { CPACK_PACKAGE_FILE_NAME: '${dollar}{nope}' }
        };

        await withParsedPresets(projectPreset, [], async root => {
            for (const [preset] of [packagePresets(root), userPackagePresets(root)]) {
                expect(preset.packageDirectory).to.equal(`${root}/\${nope}`);
                expect(preset.variables).to.deep.equal({ CPACK_PACKAGE_FILE_NAME: '${nope}' });
            }
        });
    });

    test('expands fields that a user package preset inherits from the project file with its own name and environment', async () => {
        const projectPreset: PackagePreset = {
            name: 'project',
            configurePreset: 'configureBase',
            environment: { DIST: 'dist' },
            packageDirectory: '${sourceDir}/$env{DIST}/${presetName}'
        };

        await withParsedPresets(projectPreset, [{ name: 'user', inherits: 'project', environment: { DIST: 'user-dist' } }], async root => {
            expect(packagePresets(root).map(preset => preset.packageDirectory)).to.deep.equal([`${root}/dist/project`]);
            expect(userPackagePresets(root).map(preset => preset.packageDirectory)).to.deep.equal([`${root}/dist/project`, `${root}/user-dist/user`]);

            // Selecting a package preset after the load still picks up the environment of the selected configure preset.
            updateCachedExpandedPreset(root, createConfigurePresetWithParentEnvironment(), 'configurePresets');
            const selected = await getPackagePresetInherits(root, 'user', root, root, undefined, true);
            expect(selected?.__parentEnvironment).to.deep.equal({ BUILD_NUMBER: '42' });
        });
    });
});
