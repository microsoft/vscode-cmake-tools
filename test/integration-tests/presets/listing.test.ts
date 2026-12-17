import { ExpansionErrorHandler } from "@cmt/expand";
import * as preset from "@cmt/presets/preset";
import { PresetsParser } from "@cmt/presets/presetsParser";
import { expect } from "@test/util";
import * as fs from "fs";
import * as path from "path";

suite("Dependent preset listing compatibility", () => {
    const kinds = [
        ["build", preset.allBuildPresets],
        ["test", preset.allTestPresets],
        ["package", preset.allPackagePresets]
    ] as const;
    const outer = ["CMT_LISTING_EMPTY", "CMT_LISTING_PARENT", "CMT_LISTING_NULL"];
    const previousEnv = new Map<string, string | undefined>();
    const sourceDir = path.join(__dirname, "listing");
    const errors: [string, string][] = [];
    const parser = new PresetsParser(sourceDir, sourceDir, sourceDir,
        async (_file: string, expansionErrors: ExpansionErrorHandler) => {
            errors.push(...expansionErrors.errorList);
        },
        async (file: string) => {
            errors.push(["Unexpected preset version", file]);
        },
        () => {}, () => {}, () => {});
    const equals = (lhs: string, rhs: string): preset.Condition => ({ type: "equals", lhs, rhs });
    const configure = (name: string, generator = "Ninja"): preset.ConfigurePreset => ({
        name, generator, binaryDir: "${sourceDir}/build/${presetName}",
        environment: {
            CMT_LISTING_TAG: "${presetName}",
            CMT_LISTING_EMPTY: "",
            CMT_LISTING_LITERAL: "literal",
            CMT_LISTING_GENERATOR: "${generator}",
            CMT_LISTING_PENV: "$penv{CMT_LISTING_PARENT}",
            CMT_LISTING_NULL: null,
            CMT_LISTING_REVISION: "before"
        }
    });
    const write = (relativePath: string, file: preset.PresetsFile) => {
        const fullPath = path.join(sourceDir, relativePath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, JSON.stringify(file));
    };
    const root = (file: Partial<preset.PresetsFile>) => write("CMakePresets.json", { version: 6, ...file });
    const user = (file: Partial<preset.PresetsFile>) => write("CMakeUserPresets.json", { version: 6, ...file });
    const dependents = (configurePreset: string, configureTag = configurePreset, generator = "Ninja") => {
        const entries = (kind: typeof kinds[number][0]) => {
            const named = (suffix: string, condition: preset.Condition, fields?: { inherits?: string; inheritConfigureEnvironment?: boolean }) =>
                ({ name: `${kind}-${suffix}`, configurePreset, condition, ...fields });
            const nameCondition = equals("$env{CMT_LISTING_TAG}", "${presetName}");
            const configureNameCondition = equals("$env{CMT_LISTING_TAG}", configureTag);
            return [
                named("consuming-name", nameCondition),
                named("empty", equals("[$env{CMT_LISTING_EMPTY}]", "[]")),
                named("configure-name", configureNameCondition),
                named("ambient-empty", equals("$env{CMT_LISTING_EMPTY}", "outer")),
                named("literal", equals("$env{CMT_LISTING_LITERAL}", "literal")),
                named("generator", equals("$env{CMT_LISTING_GENERATOR}", kind === "package" ? "null" : generator)),
                ...(kind === "package" ? [named("configure-generator", equals("$env{CMT_LISTING_GENERATOR}", generator))] : []),
                named("penv-empty", equals("[$env{CMT_LISTING_PENV}]", "[]")),
                named("penv-outer", equals("$env{CMT_LISTING_PENV}", "outer")),
                named("null-empty", equals("[$env{CMT_LISTING_NULL}]", "[]")),
                named("null-outer", equals("$env{CMT_LISTING_NULL}", "outer")),
                named("opt-out", equals("[$env{CMT_LISTING_TAG}|$env{CMT_LISTING_EMPTY}]", "[|outer]"), { inheritConfigureEnvironment: false }),
                named("parent-context", nameCondition, { inherits: `${kind}-parent`, inheritConfigureEnvironment: false }),
                named("parent-configure", configureNameCondition, { inherits: `${kind}-parent`, inheritConfigureEnvironment: false }),
                { name: `${kind}-parent`, configurePreset, hidden: true },
                named("before", equals("$env{CMT_LISTING_REVISION}", "before")),
                named("after", equals("$env{CMT_LISTING_REVISION}", "after"))
            ];
        };
        return { buildPresets: entries("build"), testPresets: entries("test"), packagePresets: entries("package") };
    };

    // These are the ordered results from 1.25.10, not native CMake's expansion rules.
    const expectListing = async (context: "dependent" | "configure", revision = "before") => {
        await parser.resetPresetsFiles(new Map(), false, false);
        expect(errors).to.be.empty;
        for (const [kind, getPresets] of kinds) {
            const presets: preset.Preset[] = getPresets(sourceDir);
            const eligible = presets.filter(p => !p.hidden && preset.evaluatePresetCondition(p, presets)).map(p => p.name);
            const suffixes = context === "dependent"
                ? ["consuming-name", "empty", "literal", "generator", "penv-empty", "null-empty", "opt-out", "parent-context", revision]
                : ["configure-name", "ambient-empty", "literal", kind === "package" ? "configure-generator" : "generator", "penv-outer", "null-outer", "opt-out", "parent-configure", revision];
            expect(eligible, kind).to.deep.equal(suffixes.map(suffix => `${kind}-${suffix}`));
        }
    };

    setup(() => {
        errors.length = 0;
        for (const key of outer) {
            previousEnv.set(key, process.env[key]);
            process.env[key] = "outer";
        }
    });

    teardown(() => {
        for (const [key, value] of previousEnv) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        fs.rmSync(sourceDir, { recursive: true, force: true });
    });

    test("Lists project presets in release order", async () => {
        root({ configurePresets: [configure("cfg")], ...dependents("cfg") });
        await expectListing("dependent");
    });

    test("Lists nested include presets in release order after reparse", async () => {
        const generator = "Ninja Multi-Config";
        const base = { ...configure("base", generator), hidden: true };
        root({ include: ["included/presets.json"] });
        write(path.join("included", "presets.json"), {
            version: 6, include: ["leaf/base.json"],
            configurePresets: [{ name: "cfg", inherits: "base" }],
            ...dependents("cfg", "cfg", generator)
        });
        const leaf = path.join("included", "leaf", "base.json");
        write(leaf, { version: 6, configurePresets: [base] });
        await expectListing("dependent");
        base.environment!.CMT_LISTING_REVISION = "after";
        write(leaf, { version: 6, configurePresets: [base] });
        await expectListing("dependent", "after");
    });

    test("Lists dependents of a user configure preset in release order", async () => {
        root({ configurePresets: [configure("other")] });
        user({ configurePresets: [configure("cfg")], ...dependents("cfg") });
        await expectListing("dependent");
    });

    test("Lists user dependents of a project configure preset in release order", async () => {
        root({ configurePresets: [configure("cfg")] });
        user(dependents("cfg"));
        await expectListing("configure");
    });

    test("Lists user dependents of a configure preset inheriting from the project in release order", async () => {
        root({ configurePresets: [configure("parent")] });
        user({ configurePresets: [{ name: "cfg", inherits: "parent" }], ...dependents("cfg", "parent") });
        await expectListing("configure");
    });
});
