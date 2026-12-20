import { ExpansionErrorHandler } from "@cmt/expand";
import { PresetsFile } from "@cmt/presets/preset";
import { PresetsParser } from "@cmt/presets/presetsParser";
import { expect } from "@test/util";
import * as fs from "fs";
import * as preset from "@cmt/presets/preset";
import * as path from "path";
import * as lodash from "lodash";

/**
 * This test suite is designed specifically for testing the validation of a CMake Presets file.
 * This specifically means that we are testing the existence of fields in the presets file based on what is supported for each
 * presets version.
 * This suite holds integration tests for the PresetsParser class that is responsible for validating, expanding, and including presets files.
 * TODO: It might be more clear to break this up into multiple test suites. This could be a suite per version of Presets, or a suite per validation/inclusion/expansion, etc.
 * In order to do this, it might be beneficial to create a helper class so we don't duplicate the setup code.
 * TODO: It might be wise to consider having actual these tests based on a file that is in the repo, not just created on the fly as
 * this could make it easier for integration tests and/or e2e tests.
*/
suite('Presets validation, inclusion, and expansion tests', () => {
    let workspaceFolder: string;
    let sourceDirectory: string;
    let folderPath: string;
    let presetsFileVersionErrors: string[] = [];
    let presetsFileErrors: string[] = [];
    let presetsParser: PresetsParser;

    suiteSetup(async function (this: Mocha.Context) {
        this.timeout(100000);

        workspaceFolder = __dirname;
        sourceDirectory = workspaceFolder;
        folderPath = sourceDirectory;

        presetsParser = new PresetsParser(
            folderPath,
            sourceDirectory,
            workspaceFolder,
            async (_path: string, _errors: ExpansionErrorHandler) => {
                _errors.errorList.forEach((error) => {
                    presetsFileErrors.push(error[0]);
                });
            },
            async (_file: string) => {
                presetsFileVersionErrors.push(`Version error in ${_file}`);
            },
            (_filePath: string) => {
                console.log("Modifying the collection for the Problems pane, not needed in this unit test");
            },
            (_file: PresetsFile | undefined) => {
                console.log("Presets file handler");
            },
            (_file: PresetsFile | undefined) => {
                console.log("User Presets file handler");
            }
        );
    });

    setup(async function (this: Mocha.Context) {
        this.timeout(100000);

        presetsFileVersionErrors = [];
        presetsFileErrors = [];
    });

    suite('CMake Presets version validation', () => {
        test('Validate that we fail on CMakePresets version 1', async () => {
            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify({
                    "version": 1,
                    "configurePresets": [
                        {
                            "name": "configure",
                            "hidden": false,
                            "generator": "Ninja",
                            "binaryDir": "${workspaceFolder}/build"
                        }
                    ]
                }
                ));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileVersionErrors).to.have.lengthOf(1);
        }).timeout(100000);

        /**
         * TODO: We need improvements in the code to ensure that we're requiring `binaryDir` in version 2.
         * Test version 2 of CMake Prests.
         * We want to ensure that we're requiring `binaryDir`.
         * `installDir`, `condition`, `toolchainFile` are not supported in version 2.
         */
        /* test('Validate version 2 CMakePresets, requires binaryDir', async () => {
            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify({
                    "version": 2,
                    "configurePresets": [
                        {
                            "name": "configure",
                            "hidden": false,
                            "generator": "Ninja"
                        }
                    ]
                }
                ));
            await presetsParser.resetPresetsFiles(
                (_f, p) => (presetsContainer.expandedPresets = p),
                (_f, p) => (presetsContainer.expandedUserPresets = p),
                (_f, p) => (presetsContainer.presetsPlusIncluded = p),
                (_f, p) => (presetsContainer.userPresetsPlusIncluded = p),
                (_f, p) => (presetsContainer.originalPresets = p),
                (_f, p) => (presetsContainer.originalUserPresets = p),
                new Map<string, PresetsFile>(),
                false,
                false
            );
            expect(presetsFileErrors).to.have.lengthOf(1);
            expect(presetsFileErrors.filter((e) => e.includes("binaryDir"))).to.have.lengthOf(1);
            expect(presetsContainer.expandedPresets).to.be.undefined;
            expect(presetsContainer.expandedUserPresets).to.be.undefined;
            expect(presetsContainer.presetsPlusIncluded).to.be.undefined;
            expect(presetsContainer.userPresetsPlusIncluded).to.be.undefined;
        }).timeout(100000);*/

        /**
         * Test version 2 of CMake Prests.
         * Ensure that we're validating and that `installDir`, `condition`, and `toolchainFile` aren't allowed.
         */
        test('Validate version 2 CMakePresets, requires binaryDir', async () => {
            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify({
                    "version": 2,
                    "configurePresets": [
                        {
                            "name": "configure",
                            "hidden": false,
                            "generator": "Ninja",
                            "installDir": "${workspaceFolder}/install",
                            "condition": {
                                "type": "equals",
                                "lhs": "${hostSystemName}",
                                "rhs": "Windows"
                            },
                            "toolchainFile": ""
                        }
                    ]
                }
                ));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(4);
            expect(presetsFileErrors.filter((e) => e.includes("should NOT have additional properties: installDir"))).to.have.lengthOf(1);
            expect(presetsFileErrors.filter((e) => e.includes("should NOT have additional properties: condition"))).to.have.lengthOf(1);
            expect(presetsFileErrors.filter((e) => e.includes("should NOT have additional properties: toolchainFile"))).to.have.lengthOf(1);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(0);
        }).timeout(100000);

        const v3SupportedPresets: any = {
            "version": 3,
            "configurePresets": [
                {
                    "name": "configure",
                    "hidden": false,
                    "generator": "Ninja",
                    "installDir": "${workspaceFolder}/install",
                    "condition": {
                        "type": "equals",
                        "lhs": "${hostSystemName}",
                        "rhs": "Windows"
                    },
                    "toolchainFile": ""
                }
            ]
        };

        /**
         * Test validation of version 3 of CMake Prests.
         * Ensure that `installDir` and `condition` are accepted.
         *
         * Then, add add `include` and `buildPresets with `resolvePackageReference`, confirm that `include` and `resolvePackageReference` are not allowed.
         */
        test('Validate version 3 CMakePresets', async () => {
            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify(v3SupportedPresets));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(1);

            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify({
                    "version": 3,
                    "include": ["test.json"],
                    "configurePresets": [
                        {
                            "name": "configure",
                            "hidden": false,
                            "generator": "Ninja",
                            "installDir": "${workspaceFolder}/install",
                            "condition": {
                                "type": "equals",
                                "lhs": "${hostSystemName}",
                                "rhs": "Windows"
                            },
                            "toolchainFile": ""
                        }
                    ],
                    "buildPresets": [
                        {
                            "name": "x64-debug",
                            "configurePreset": "configure",
                            "cleanFirst": true,
                            "resolvePackageReferences": "on"
                        }
                    ]
                }
                ));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(3);
            expect(presetsFileErrors.filter((e) => e.includes("should NOT have additional properties: include"))).to.have.lengthOf(1);
            expect(presetsFileErrors.filter((e) => e.includes("should NOT have additional properties: resolvePackageReference"))).to.have.lengthOf(1);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(0);
        }).timeout(100000);

        /**
         * First test that the `include` and `resolvePackageReferences` fields are allowed in version 4.
         * Then, test that fields only allowed in 5 aren't supported, by adding a testPreset with the `testOutputTrunction` field added.
         */
        test('Validate version 4 CMakePresets', async () => {
            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify({
                    "version": 4,
                    "include": ["test.json"],
                    "configurePresets": [
                        {
                            "name": "configure",
                            "hidden": false,
                            "generator": "Ninja",
                            "installDir": "${workspaceFolder}/install",
                            "condition": {
                                "type": "equals",
                                "lhs": "${hostSystemName}",
                                "rhs": "Windows"
                            },
                            "toolchainFile": ""
                        }
                    ],
                    "buildPresets": [
                        {
                            "name": "x64-debug",
                            "configurePreset": "configure",
                            "cleanFirst": true,
                            "resolvePackageReferences": "on"
                        }
                    ]
                }
                ));
            fs.writeFileSync(path.join(presetsParser.presetsPath, "..", "test.json"),
                JSON.stringify({
                    "version": 4,
                    "configurePresets": [
                        {
                            "name": "blah",
                            "hidden": false,
                            "generator": "Ninja",
                            "installDir": "${workspaceFolder}/install",
                            "condition": {
                                "type": "equals",
                                "lhs": "${hostSystemName}",
                                "rhs": "Windows"
                            },
                            "toolchainFile": ""
                        }
                    ]
                }
                ));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(2);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(1);

            // Remove the include.
            fs.rmSync(path.join(presetsParser.presetsPath, "..", "test.json"));

            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify({
                    "version": 4,
                    "configurePresets": [
                        {
                            "name": "configure",
                            "hidden": false,
                            "generator": "Ninja",
                            "installDir": "${workspaceFolder}/install",
                            "condition": {
                                "type": "equals",
                                "lhs": "${hostSystemName}",
                                "rhs": "Windows"
                            },
                            "toolchainFile": ""
                        }
                    ],
                    "buildPresets": [
                        {
                            "name": "x64-debug",
                            "configurePreset": "configure",
                            "cleanFirst": true,
                            "resolvePackageReferences": "on"
                        }
                    ],
                    "testPresets": [
                        {
                            "name": "x64-debug",
                            "configurePreset": "configure",
                            "output": {
                                "testOutputTruncation": "tail"
                            }
                        }
                    ]
                }
                ));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(2);
            expect(presetsFileErrors.filter((e) => e.includes("should NOT have additional properties: testOutputTruncation"))).to.have.lengthOf(1);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(0);
        }).timeout(100000);

        /**
         * First test that the `testOutputTruncation field is allowed in version 5.
         */
        test('Validate version 5 CMakePresets', async () => {
            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify({
                    "version": 5,
                    "configurePresets": [
                        {
                            "name": "configure",
                            "hidden": false,
                            "generator": "Ninja",
                            "installDir": "${workspaceFolder}/install",
                            "condition": {
                                "type": "equals",
                                "lhs": "${hostSystemName}",
                                "rhs": "Windows"
                            },
                            "toolchainFile": ""
                        }
                    ],
                    "buildPresets": [
                        {
                            "name": "x64-debug",
                            "configurePreset": "configure",
                            "cleanFirst": true,
                            "resolvePackageReferences": "on"
                        }
                    ],
                    "testPresets": [
                        {
                            "name": "x64-debug",
                            "configurePreset": "configure",
                            "output": {
                                "testOutputTruncation": "tail"
                            }
                        }
                    ]
                }
                ));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.testPresets(sourceDirectory).length).to.be.equal(1);

            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify({
                    "version": 5,
                    "configurePresets": [
                        {
                            "name": "configure",
                            "hidden": false,
                            "generator": "Ninja",
                            "installDir": "${workspaceFolder}/install",
                            "condition": {
                                "type": "equals",
                                "lhs": "${hostSystemName}",
                                "rhs": "Windows"
                            },
                            "toolchainFile": ""
                        }
                    ],
                    "buildPresets": [
                        {
                            "name": "x64-debug",
                            "configurePreset": "configure",
                            "cleanFirst": true,
                            "resolvePackageReferences": "on"
                        }
                    ],
                    "testPresets": [
                        {
                            "name": "x64-debug",
                            "configurePreset": "configure",
                            "output": {
                                "testOutputTruncation": "tail"
                            }
                        }
                    ],
                    "packagePresets": [
                        {
                            "name": "x64-debug-package"
                        }
                    ],
                    "workflowPresets": [
                        {
                            "name": "x64-debug-workflow",
                            "steps": [
                                {
                                    "type": "configure",
                                    "name": "x64-debug"
                                }
                            ]
                        }
                    ]
                }
                ));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(3);
            expect(presetsFileErrors.filter((e) => e.includes("should NOT have additional properties: packagePresets"))).to.have.lengthOf(1);
            expect(presetsFileErrors.filter((e) => e.includes("should NOT have additional properties: workflowPresets"))).to.have.lengthOf(1);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.testPresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.packagePresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.workflowPresets(sourceDirectory).length).to.be.equal(0);
        }).timeout(100000);

        const v6SupportedPresets: any = {
            "version": 6,
            "configurePresets": [
                {
                    "name": "configure",
                    "hidden": false,
                    "generator": "Ninja",
                    "installDir": "${workspaceFolder}/install",
                    "condition": {
                        "type": "equals",
                        "lhs": "${hostSystemName}",
                        "rhs": "Windows"
                    },
                    "toolchainFile": ""
                }
            ],
            "buildPresets": [
                {
                    "name": "x64-debug",
                    "configurePreset": "configure",
                    "cleanFirst": true,
                    "resolvePackageReferences": "on"
                }
            ],
            "testPresets": [
                {
                    "name": "x64-debug",
                    "configurePreset": "configure",
                    "output": {
                        "testOutputTruncation": "tail"
                    }
                }
            ],
            "packagePresets": [
                {
                    "name": "x64-debug-package"
                }
            ],
            "workflowPresets": [
                {
                    "name": "x64-debug-workflow",
                    "steps": [
                        {
                            "type": "configure",
                            "name": "configure"
                        }
                    ]
                }
            ]
        };

        /**
         * Validate the `packagePresets` and `workflowPresets` are supported in Presets v6.
         * Then, confirm that the `trace` object isn't allowed in v6, as it was introduced in v7
         */
        test('Validate version 6 CMakePresets', async () => {
            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify(v6SupportedPresets));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.testPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.packagePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.workflowPresets(sourceDirectory).length).to.be.equal(1);

            const v6AddedTrace = lodash.cloneDeep(v6SupportedPresets);
            v6AddedTrace.configurePresets[0].trace = {};

            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify(v6AddedTrace));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(2);
            expect(presetsFileErrors.filter((e) => e.includes("should NOT have additional properties: trace"))).to.have.lengthOf(1);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.testPresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.packagePresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.workflowPresets(sourceDirectory).length).to.be.equal(0);
        }).timeout(100000);

        const version7SupportedPresets: any = {
            "version": 7,
            "configurePresets": [
                {
                    "name": "configure",
                    "hidden": false,
                    "generator": "Ninja",
                    "installDir": "${workspaceFolder}/install",
                    "condition": {
                        "type": "equals",
                        "lhs": "${hostSystemName}",
                        "rhs": "Windows"
                    },
                    "toolchainFile": "",
                    "trace": {}
                }
            ],
            "buildPresets": [
                {
                    "name": "x64-debug",
                    "configurePreset": "configure",
                    "cleanFirst": true,
                    "resolvePackageReferences": "on"
                }
            ],
            "testPresets": [
                {
                    "name": "x64-debug",
                    "configurePreset": "configure",
                    "output": {
                        "testOutputTruncation": "tail"
                    }
                }
            ],
            "packagePresets": [
                {
                    "name": "x64-debug-package"
                }
            ],
            "workflowPresets": [
                {
                    "name": "x64-debug-workflow",
                    "steps": [
                        {
                            "type": "configure",
                            "name": "configure"
                        }
                    ]
                }
            ]
        };

        /**
         * First validate the version 7 supports the `trace` field.
         * Then, confirm that the `$schema` field isn't allowed in v7.
         */
        test('Validate version 7 CMake Presets', async () => {
            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify(version7SupportedPresets));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.testPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.packagePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.workflowPresets(sourceDirectory).length).to.be.equal(1);

            const v7AddedSchema = lodash.cloneDeep(version7SupportedPresets);
            v7AddedSchema["$schema"] = "test";

            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify(v7AddedSchema));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(2);
            expect(presetsFileErrors.filter((e) => e.includes("should NOT have additional properties: $schema"))).to.have.lengthOf(1);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.testPresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.packagePresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.workflowPresets(sourceDirectory).length).to.be.equal(0);
        }).timeout(100000);

        /**
         * Confirm that penv expansion doesn't work for `include` in v6.
         * Then, confirm that penv works in v7.
         */
        test('Validate `include` field supporting penv macro expansion in v7', async () => {
            const v6WithInclude: any = lodash.cloneDeep(v6SupportedPresets);
            v6WithInclude.include = ["$penv{TEST}/test.json"];

            fs.writeFileSync(presetsParser.presetsPath, JSON.stringify(v6WithInclude));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(1);
            expect(presetsFileErrors.filter((e) => e.includes("penv") && e.includes("cannot be found"))).to.have.lengthOf(1);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.testPresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.packagePresets(sourceDirectory).length).to.be.equal(0);
            expect(preset.workflowPresets(sourceDirectory).length).to.be.equal(0);

            presetsFileErrors = [];
            process.env.TEST = sourceDirectory;
            const v7WithInclude: any = lodash.cloneDeep(version7SupportedPresets);
            v7WithInclude.include = ["$penv{TEST}/test.json"];

            // We need a unique name in order to confirm that the presets get included.
            v7WithInclude.configurePresets[0].name = "testName";

            fs.writeFileSync(presetsParser.presetsPath, JSON.stringify(v7WithInclude));

            // Create the include file.
            fs.writeFileSync(path.join(presetsParser.presetsPath, "..", "test.json"),
                JSON.stringify(v3SupportedPresets));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(2);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.testPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.packagePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.workflowPresets(sourceDirectory).length).to.be.equal(1);

            // Remove the include file.
            fs.rmSync(path.join(presetsParser.presetsPath, "..", "test.json"));
        }).timeout(100000);

        /**
         * Confirm that $penv{} in include paths resolves environment variables
         * set via settingsEnvironment (cmake.environment / cmake.configureEnvironment).
         * Also verify that settingsEnvironment takes precedence over process.env for $penv{}.
         */
        test('Validate `include` field supporting penv macro expansion with settings environment in v7', async () => {
            // Remove any process.env.SETTINGS_TEST that might exist.
            const origSettingsTest = process.env.SETTINGS_TEST;
            delete process.env.SETTINGS_TEST;

            // Set the settings environment to provide SETTINGS_TEST variable.
            presetsParser.settingsEnvironment = { SETTINGS_TEST: sourceDirectory };

            const v7WithInclude: any = lodash.cloneDeep(version7SupportedPresets);
            v7WithInclude.include = ["$penv{SETTINGS_TEST}/test.json"];
            v7WithInclude.configurePresets[0].name = "testSettingsName";

            fs.writeFileSync(presetsParser.presetsPath, JSON.stringify(v7WithInclude));

            // Create the include file.
            fs.writeFileSync(path.join(presetsParser.presetsPath, "..", "test.json"),
                JSON.stringify(v3SupportedPresets));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            // Should succeed: SETTINGS_TEST is resolved from settingsEnvironment.
            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(2);

            // Verify settingsEnvironment takes precedence over process.env for the same variable.
            presetsFileErrors = [];
            process.env.SETTINGS_TEST = "/nonexistent/path";
            presetsParser.settingsEnvironment = { SETTINGS_TEST: sourceDirectory };

            fs.writeFileSync(presetsParser.presetsPath, JSON.stringify(v7WithInclude));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            // Should succeed: settingsEnvironment value (sourceDirectory) takes precedence.
            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(2);

            // Clean up.
            fs.rmSync(path.join(presetsParser.presetsPath, "..", "test.json"));
            presetsParser.settingsEnvironment = {};
            if (origSettingsTest !== undefined) {
                process.env.SETTINGS_TEST = origSettingsTest;
            } else {
                delete process.env.SETTINGS_TEST;
            }
        }).timeout(100000);

        /**
         * Validate the v8 supports `$schema` field.
         */
        test('Validate version 8 CMake Presets', async () => {
            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify({
                    "version": 8,
                    "$schema": "test",
                    "configurePresets": [
                        {
                            "name": "configure",
                            "hidden": false,
                            "generator": "Ninja",
                            "installDir": "${workspaceFolder}/install",
                            "condition": {
                                "type": "equals",
                                "lhs": "${hostSystemName}",
                                "rhs": "Windows"
                            },
                            "toolchainFile": "",
                            "trace": {}
                        }
                    ],
                    "buildPresets": [
                        {
                            "name": "x64-debug",
                            "configurePreset": "configure",
                            "cleanFirst": true,
                            "resolvePackageReferences": "on"
                        }
                    ],
                    "testPresets": [
                        {
                            "name": "x64-debug",
                            "configurePreset": "configure",
                            "output": {
                                "testOutputTruncation": "tail"
                            }
                        }
                    ],
                    "packagePresets": [
                        {
                            "name": "x64-debug-package"
                        }
                    ],
                    "workflowPresets": [
                        {
                            "name": "x64-debug-workflow",
                            "steps": [
                                {
                                    "type": "configure",
                                    "name": "configure"
                                }
                            ]
                        }
                    ]
                }
                ));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.testPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.packagePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.workflowPresets(sourceDirectory).length).to.be.equal(1);
        });

        /**
         * Validate that CMake Presets v9 is supported, specifically additional macros in the `include` field.
         */
        test('Validate version 9 CMake Presets', async () => {
            const v9WithInclude: any = lodash.cloneDeep(v6SupportedPresets);
            v9WithInclude.version = 9;
            v9WithInclude.include = ["${sourceDir}/test.json"];

            // We need a unique configure preset name.
            v9WithInclude.configurePresets[0].name = "testName";

            fs.writeFileSync(presetsParser.presetsPath, JSON.stringify(v9WithInclude));
            fs.writeFileSync(path.join(presetsParser.presetsPath, "..", "test.json"), JSON.stringify(v3SupportedPresets));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(2);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.testPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.packagePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.workflowPresets(sourceDirectory).length).to.be.equal(1);
        }).timeout(100000);

        const version10SupportedPresets: any = {
            "version": 10,
            "$comment": "This is a top-level comment",
            "configurePresets": [
                {
                    "$comment": "Comment on configure preset",
                    "name": "configure",
                    "hidden": false,
                    "generator": "Ninja",
                    "installDir": "${workspaceFolder}/install",
                    "condition": {
                        "type": "equals",
                        "lhs": "${hostSystemName}",
                        "rhs": "Windows"
                    },
                    "toolchainFile": "",
                    "trace": {},
                    "graphviz": "${sourceDir}/build/deps.dot"
                }
            ],
            "buildPresets": [
                {
                    "name": "x64-debug",
                    "configurePreset": "configure",
                    "cleanFirst": true,
                    "resolvePackageReferences": "on"
                }
            ],
            "testPresets": [
                {
                    "name": "x64-debug",
                    "configurePreset": "configure",
                    "output": {
                        "testOutputTruncation": "tail"
                    }
                }
            ],
            "packagePresets": [
                {
                    "name": "x64-debug-package"
                }
            ],
            "workflowPresets": [
                {
                    "name": "x64-debug-workflow",
                    "steps": [
                        {
                            "type": "configure",
                            "name": "configure"
                        }
                    ]
                }
            ]
        };

        /**
         * Validate v10 supports `$comment` at any level and `graphviz` on configure presets.
         * Then confirm that `graphviz` is rejected on v9.
         */
        test('Validate version 10 CMake Presets', async () => {
            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify(version10SupportedPresets));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.testPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.packagePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.workflowPresets(sourceDirectory).length).to.be.equal(1);

            // Confirm graphviz is NOT allowed in v9
            const v9WithGraphviz = lodash.cloneDeep(version10SupportedPresets);
            v9WithGraphviz.version = 9;
            delete v9WithGraphviz["$comment"];
            delete v9WithGraphviz.configurePresets[0]["$comment"];

            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify(v9WithGraphviz));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors.length).to.be.greaterThan(0);
            expect(presetsFileErrors.filter((e) => e.includes("graphviz"))).to.have.lengthOf(1);
        }).timeout(100000);

        /**
         * Validate v11 supports the `jobs` field as an empty string in test preset execution.
         * Then confirm that an empty string `jobs` is rejected on v10.
         */
        test('Validate version 11 CMake Presets', async () => {
            const v11Presets: any = lodash.cloneDeep(version10SupportedPresets);
            v11Presets.version = 11;
            v11Presets.testPresets[0].execution = {
                "jobs": ""
            };

            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify(v11Presets));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.testPresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.packagePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.workflowPresets(sourceDirectory).length).to.be.equal(1);

            // Confirm that empty string `jobs` is rejected on v10
            const v10WithStringJobs: any = lodash.cloneDeep(v11Presets);
            v10WithStringJobs.version = 10;

            fs.writeFileSync(presetsParser.presetsPath,
                JSON.stringify(v10WithStringJobs));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors.length).to.be.greaterThan(0);
            expect(presetsFileErrors.filter((e) => e.includes("jobs"))).to.have.lengthOf(1);
        }).timeout(100000);
    });

    suite('Presets include field and CMakePresets+CMakeUserPresets', () => {
        const presets: any = {
            "version": 9,
            "configurePresets": [
                {
                    "name": "presetConfigurePreset",
                    "hidden": false,
                    "generator": "Ninja",
                    "installDir": "${workspaceFolder}/install",
                    "toolchainFile": ""
                }
            ]
        };
        const userPreset: any = {
            "version": 9,
            "configurePresets": [
                {
                    "name": "userPresetConfigurePreset",
                    "hidden": false,
                    "generator": "Ninja",
                    "installDir": "${workspaceFolder}/install",
                    "toolchainFile": ""
                }
            ]
        };
        const includedPreset: any = {
            "version": 9,
            "configurePresets": [
                {
                    "name": "includedConfigurePreset",
                    "hidden": false,
                    "generator": "Ninja",
                    "installDir": "${workspaceFolder}/install",
                    "toolchainFile": ""
                }
            ]
        };

        test('Ensure CMakeUserPresets inherently includes CMakePresets', async () => {
            fs.writeFileSync(presetsParser.presetsPath, JSON.stringify(presets));
            fs.writeFileSync(presetsParser.userPresetsPath, JSON.stringify(userPreset));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(1);
            expect(preset.userConfigurePresets(sourceDirectory).length).to.be.equal(2);
        });

        test('Ensure included field works combined with user preset', async () => {
            const updatedPresets = lodash.cloneDeep(presets);
            updatedPresets.include = ["./included.json"];
            fs.writeFileSync(presetsParser.presetsPath, JSON.stringify(updatedPresets));
            fs.writeFileSync(presetsParser.userPresetsPath, JSON.stringify(userPreset));
            fs.writeFileSync(path.join(presetsParser.presetsPath, "..", "included.json"), JSON.stringify(includedPreset));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(2);
            expect(preset.userConfigurePresets(sourceDirectory).length).to.be.equal(3);
        });
    });

    suite('Presets inheritance and expansions', () => {
        test('Testing inheritance of cacheVariables - 3603', async () => {
            const asset = fs.readFileSync(path.join(__dirname, "..", "..", "..", "..", "test", "integration-tests", "presets", "assets", "3603_CMakePresets.json"), "utf-8");
            fs.writeFileSync(presetsParser.presetsPath, asset);

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(4);
            expect(preset.buildPresets(sourceDirectory).length).to.be.equal(12);
            const toolsMSVCConfigPreset = preset.configurePresets(sourceDirectory).find(p => p.name === "tools-MSVC");
            expect(toolsMSVCConfigPreset?.cacheVariables?.["BUILD_TOOLS"]).to.be.equal(true);
            expect(toolsMSVCConfigPreset?.cacheVariables?.["CMAKE_C_COMPILER"]).to.be.equal("cl");
            expect(toolsMSVCConfigPreset?.cacheVariables?.["CMAKE_CXX_COMPILER"]).to.be.equal("cl");
            expect(toolsMSVCConfigPreset?.cacheVariables?.["CMAKE_EXPORT_COMPILE_COMMANDS"]).to.be.equal(true);

        });

        test('Testing inheritance and expansion of PATH - 3473', async () => {
            const asset = fs.readFileSync(path.join(__dirname, "..", "..", "..", "..", "test", "integration-tests", "presets", "assets", "3473_CMakePresets.json"), "utf-8");
            fs.writeFileSync(presetsParser.presetsPath, asset);

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(3);
            const customConfigurePreset = preset.configurePresets(sourceDirectory).find(p => p.name === "custom");
            expect(customConfigurePreset?.environment?.PATH?.startsWith("C:\\msys64\\ucrt64\\bin;")).to.be.equal(true);
            if (process.platform === "win32") {
                expect(customConfigurePreset?.environment?.PATH?.includes("Program Files")).to.be.equal(true);
            } else {
                expect(customConfigurePreset?.environment?.PATH?.includes("$penv{PATH}")).to.be.equal(false);
            }
        });

        test('Testing inheritance and overriding of variables', async () => {
            fs.writeFileSync(presetsParser.presetsPath, JSON.stringify({
                "version": 3,
                "configurePresets": [
                    {
                        "name": "default",
                        "environment": {
                            "PATH": "C:\\msys64\\ucrt64\\bin;$penv{PATH}",
                            "TEST": "test"
                        }
                    },
                    {
                        "name": "custom",
                        "inherits": ["default"],
                        "environment": {
                            "UPDATE_PATH": "$env{PATH}",
                            "TEST": "overridden"
                        }
                    }
                ]
            }));

            await presetsParser.resetPresetsFiles(
                new Map<string, PresetsFile>(),
                false,
                false
            );

            expect(presetsFileErrors).to.have.lengthOf(0);
            expect(preset.configurePresets(sourceDirectory).length).to.be.equal(2);
            const configurePreset = preset.configurePresets(sourceDirectory).find(p => p.name === "custom");
            expect(configurePreset?.environment?.UPDATE_PATH?.startsWith("C:/msys64/ucrt64/bin;")).to.be.equal(true);
            expect(configurePreset?.environment?.TEST).to.be.equal("overridden");
        });

        suite('Inherited fields are expanded in the context of the inheriting preset', () => {
            const userPresetName = "debug-log-signal";

            const writeInheritedBinaryDirPresets = () => {
                fs.writeFileSync(presetsParser.presetsPath, JSON.stringify({
                    "version": 6,
                    "include": ["./included.json"],
                    "configurePresets": [
                        {
                            "name": "debug",
                            "inherits": "release",
                            "cacheVariables": { "CMAKE_BUILD_TYPE": "Debug" }
                        }
                    ]
                }));
                fs.writeFileSync(path.join(presetsParser.presetsPath, "..", "included.json"), JSON.stringify({
                    "version": 6,
                    "configurePresets": [
                        {
                            "name": "base",
                            "hidden": true,
                            "generator": "Ninja",
                            "binaryDir": "${sourceDir}/build/${presetName}"
                        },
                        {
                            "name": "release",
                            "inherits": "base",
                            "cacheVariables": { "CMAKE_BUILD_TYPE": "Release" }
                        }
                    ]
                }));
                fs.writeFileSync(presetsParser.userPresetsPath, JSON.stringify({
                    "version": 6,
                    "configurePresets": [
                        {
                            "name": userPresetName,
                            "inherits": ["debug"],
                            "cacheVariables": { "LOG_SIGNAL": "ON" }
                        }
                    ]
                }));
            };

            // Mirrors CMakeProject.expandConfigPresetbyName, which is what selecting a configure preset runs.
            const selectConfigurePreset = async (name: string) => {
                const inherited = await preset.getConfigurePresetInherits(sourceDirectory, name, true, true);
                expect(inherited).to.not.be.null;
                const expanded = await preset.expandConfigurePresetVariables(inherited!, sourceDirectory, name, workspaceFolder, sourceDirectory, true, true);
                preset.updateCachedExpandedPreset(sourceDirectory, expanded, "configurePresets");
                return expanded;
            };

            const expectBinaryDirOf = (configurePreset: preset.ConfigurePreset | undefined | null, name: string) => {
                expect(configurePreset?.binaryDir).to.not.be.undefined;
                expect(path.basename(configurePreset!.binaryDir!)).to.be.equal(name);
                expect(path.basename(path.dirname(configurePreset!.binaryDir!))).to.be.equal("build");
            };

            teardown(() => {
                const includedPath = path.join(presetsParser.presetsPath, "..", "included.json");
                if (fs.existsSync(includedPath)) {
                    fs.rmSync(includedPath);
                }
            });

            test('Expanded presets caches', async () => {
                writeInheritedBinaryDirPresets();
                await presetsParser.resetPresetsFiles(new Map<string, PresetsFile>(), false, false);

                expect(presetsFileErrors).to.have.lengthOf(0);
                expectBinaryDirOf(preset.getPresetByName(preset.configurePresets(sourceDirectory), "release"), "release");
                expectBinaryDirOf(preset.getPresetByName(preset.configurePresets(sourceDirectory), "debug"), "debug");
                expectBinaryDirOf(preset.getPresetByName(preset.userConfigurePresets(sourceDirectory), "debug"), "debug");
                expectBinaryDirOf(preset.getPresetByName(preset.userConfigurePresets(sourceDirectory), userPresetName), userPresetName);
            });

            test('Selecting presets', async () => {
                // Parsing resolves inheritance in the caches that selecting a preset reads: selecting presets in any
                // order must still expand each one in its own context.
                writeInheritedBinaryDirPresets();
                await presetsParser.resetPresetsFiles(new Map<string, PresetsFile>(), false, false);
                expect(presetsFileErrors).to.have.lengthOf(0);

                expectBinaryDirOf(await selectConfigurePreset(userPresetName), userPresetName);
                expectBinaryDirOf(await selectConfigurePreset("debug"), "debug");
                expectBinaryDirOf(await selectConfigurePreset(userPresetName), userPresetName);
                expectBinaryDirOf(await selectConfigurePreset("release"), "release");
            });

            test('Selecting presets after reparsing the presets files', async () => {
                writeInheritedBinaryDirPresets();
                await presetsParser.resetPresetsFiles(new Map<string, PresetsFile>(), false, false);
                expectBinaryDirOf(await selectConfigurePreset("debug"), "debug");

                // A file watcher event reparses everything, then reapplies the selected preset. That can take seconds,
                // and builds started meanwhile read the expanded cache.
                await presetsParser.resetPresetsFiles(new Map<string, PresetsFile>(), false, false);
                expect(presetsFileErrors).to.have.lengthOf(0);
                expectBinaryDirOf(preset.getPresetByName(preset.userConfigurePresets(sourceDirectory), userPresetName), userPresetName);
                expectBinaryDirOf(await selectConfigurePreset(userPresetName), userPresetName);
            });

            test('Every inherited field is expanded in the context of the inheriting preset', async () => {
                // Each field combines macros whose value differs between the parent and the user preset:
                // ${presetName}, ${generator} (overridden by the user preset) and $env{} (overridden by the user preset).
                const macros = "${presetName}|${generator}|$env{FLAVOR}";
                fs.writeFileSync(presetsParser.presetsPath, JSON.stringify({
                    "version": 6,
                    "configurePresets": [
                        {
                            "name": "parent",
                            "generator": "Ninja",
                            "binaryDir": `\${sourceDir}/build/${macros}`,
                            "installDir": `\${sourceDir}/install/${macros}`,
                            "toolchainFile": `\${sourceDir}/toolchains/${macros}.cmake`,
                            "environment": {
                                "FLAVOR": "parent-flavor",
                                "EXPANDED_ENV": macros
                            },
                            "cacheVariables": {
                                "STRING_VAR": macros,
                                "TYPED_VAR": { "type": "STRING", "value": macros }
                            }
                        }
                    ]
                }));
                fs.writeFileSync(presetsParser.userPresetsPath, JSON.stringify({
                    "version": 6,
                    "configurePresets": [
                        {
                            "name": userPresetName,
                            "inherits": "parent",
                            "generator": "Ninja Multi-Config",
                            "environment": { "FLAVOR": "user-flavor" }
                        }
                    ]
                }));

                await presetsParser.resetPresetsFiles(new Map<string, PresetsFile>(), false, false);
                expect(presetsFileErrors).to.have.lengthOf(0);

                const expected = `${userPresetName}|Ninja Multi-Config|user-flavor`;
                const expectExpandedForUserPreset = (configurePreset: preset.ConfigurePreset | null) => {
                    expect(configurePreset).to.not.be.null;
                    expect(path.basename(configurePreset!.binaryDir!)).to.be.equal(expected);
                    expect(path.basename(configurePreset!.installDir!)).to.be.equal(expected);
                    expect(path.basename(configurePreset!.toolchainFile!)).to.be.equal(`${expected}.cmake`);
                    expect(configurePreset!.environment?.EXPANDED_ENV).to.be.equal(expected);
                    expect(configurePreset!.cacheVariables?.STRING_VAR).to.be.equal(expected);
                    expect(configurePreset!.cacheVariables?.TYPED_VAR).to.be.deep.equal({ type: "STRING", value: expected });
                };

                // The expanded cache, read e.g. by the build preset to get its binaryDir.
                expectExpandedForUserPreset(preset.getPresetByName(preset.userConfigurePresets(sourceDirectory), userPresetName));
                // Selecting the preset.
                expectExpandedForUserPreset(await selectConfigurePreset(userPresetName));
            });

            test('Default build preset builds in the inheriting preset binaryDir', async () => {
                writeInheritedBinaryDirPresets();
                await presetsParser.resetPresetsFiles(new Map<string, PresetsFile>(), false, false);
                expect(presetsFileErrors).to.have.lengthOf(0);

                // The build preset is resolved from the expanded caches, without the configure preset being selected first.
                const buildPreset = await preset.getBuildPresetInherits(sourceDirectory, preset.defaultBuildPreset.name, workspaceFolder, sourceDirectory, undefined, undefined, true, userPresetName);
                expect(buildPreset?.__binaryDir).to.not.be.undefined;
                expect(path.basename(buildPreset!.__binaryDir!)).to.be.equal(userPresetName);
            });

            test('Build, test and package preset conditions see the configure preset inherited fields', async () => {
                // Package presets don't support ${generator}, but they do inherit the configure preset environment.
                const buildCondition = { "type": "equals", "lhs": "${generator}|$env{FLAVOR}", "rhs": "Ninja|base-flavor" };
                const packageCondition = { "type": "equals", "lhs": "$env{FLAVOR}", "rhs": "base-flavor" };
                const presetsReferencing = (configurePreset: string) => ({
                    "buildPresets": [{ "name": `build-${configurePreset}`, "configurePreset": configurePreset, "condition": buildCondition }],
                    "testPresets": [{ "name": `test-${configurePreset}`, "configurePreset": configurePreset, "condition": buildCondition }],
                    "packagePresets": [{ "name": `package-${configurePreset}`, "configurePreset": configurePreset, "condition": packageCondition }]
                });
                fs.writeFileSync(presetsParser.presetsPath, JSON.stringify({
                    "version": 6,
                    "configurePresets": [
                        { "name": "base", "hidden": true, "generator": "Ninja", "environment": { "FLAVOR": "base-flavor" } },
                        { "name": "child", "inherits": "base" }
                    ],
                    ...presetsReferencing("child")
                }));
                fs.writeFileSync(presetsParser.userPresetsPath, JSON.stringify({
                    "version": 6,
                    "configurePresets": [
                        { "name": userPresetName, "inherits": "base" }
                    ],
                    ...presetsReferencing(userPresetName)
                }));

                await presetsParser.resetPresetsFiles(new Map<string, PresetsFile>(), false, false);
                expect(presetsFileErrors).to.have.lengthOf(0);

                const expectConditionMet = (presets: preset.Preset[], name: string) => {
                    const found = preset.getPresetByName(presets, name);
                    expect(found, name).to.not.be.null;
                    const condition = found!.condition as preset.Condition;
                    expect(condition.lhs, name).to.be.equal(condition.rhs);
                    expect(preset.evaluatePresetCondition(found!, presets), name).to.be.equal(true);
                };
                for (const configurePreset of ["child", userPresetName]) {
                    expectConditionMet(preset.allBuildPresets(sourceDirectory), `build-${configurePreset}`);
                    expectConditionMet(preset.allTestPresets(sourceDirectory), `test-${configurePreset}`);
                    expectConditionMet(preset.allPackagePresets(sourceDirectory), `package-${configurePreset}`);
                }
            });
        });
    });

    teardown(async () => {
        if (fs.existsSync(presetsParser.presetsPath)) {
            fs.rmSync(presetsParser.presetsPath);
        }

        if (fs.existsSync(presetsParser.userPresetsPath)) {
            fs.rmSync(presetsParser.userPresetsPath);
        }
    });
});
