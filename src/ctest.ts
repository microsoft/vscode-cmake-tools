import { DirectoryContext } from '@cmt/workspace';
import * as fs_ from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as xml2js from 'xml2js';
import * as zlib from 'zlib';

import { CMakeDriver, ExecutableTarget } from '@cmt/drivers/drivers';
import { CodeModelContent } from '@cmt/drivers/codeModel';
import * as logging from '@cmt/logging';
import { fs } from '@cmt/pr';
import * as util from '@cmt/util';
import * as nls from 'vscode-nls';
import { testArgs, TestPreset } from '@cmt/presets/preset';
import { expandString, ExpansionOptions } from '@cmt/expand';
import * as proc from '@cmt/proc';
import { ProjectController } from '@cmt/projectController';
import { extensionManager } from '@cmt/extension';
import { CMakeProject } from '@cmt/cmakeProject';
import { handleCoverageInfoFiles } from '@cmt/coverage';
import { CoverageRunnerError, CoverageRunnerResult, executeCoverageRunner } from '@cmt/coverageRunner';
import { CommandResult } from 'vscode-cmake-tools';
import { FailurePattern, FailurePatternsConfig } from '@cmt/config';

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();

const log = logging.createLogger('ctest');

const magicKey = 'ctest.magic.key';
// Used as magic value
let sessionNum = 0;

// Session-scoped set: tracks which workspaces (by settings.json identity) have already been prompted
// about neverDebugTestsWithLaunchConfiguration. Each workspace gets prompted at most once per session.
const promptedNeverDebugWithLaunchWorkspaces = new Set<string>();

// Placeholder in the test explorer when test preset is not selected
const testPresetRequired = '_test_preset_required_';

interface SiteAttributes {}

type TestStatus = ('failed' | 'notrun' | 'passed');

type DriverMapT = Map<string, { driver: CMakeDriver; ctestPath: string; ctestArgs: string[]; tests: vscode.TestItem[] }>;

type TestInfoT =
    | { driver: CMakeDriver; ctestPath: string; ctestArgs: string[]; error?: undefined }
    | { error: string };

export interface TestMeasurement {
    type: string;
    name: string;
    value: any;
}

export interface Test {
    status: TestStatus;
    fullCommandLine: string;
    fullName: string;
    name: string;
    path: string;
    measurements: Map<string, TestMeasurement>;
    output: string;
}

export interface TestingData {
    // Fill out when we need all the attributes
    testList: string[];
    test: Test[];
}

export interface SiteData {
    $: SiteAttributes;
    testing: TestingData;
}

export interface CTestResults { site: SiteData }

// CTest reports the reason a test finished in its "Completion Status" measurement.
const DISABLED_COMPLETION_STATUS = "Disabled";
const SKIP_REGEX_COMPLETION_STATUS = "SKIP_REGULAR_EXPRESSION_MATCHED";
const SKIP_RETURN_CODE_COMPLETION_STATUS_PREFIX = "SKIP_RETURN_CODE=";

/**
 * A test is "disabled" (e.g. a GoogleTest DISABLED_ test, or one with the CTest DISABLED
 * property) when CTest reports it as "Not Run (Disabled)": status "notrun" with a
 * "Completion Status" of "Disabled". Such tests are intentionally not executed and must
 * not be treated as failures. See issue #4267.
 */
function isDisabledTest(test: Test): boolean {
    return test.status === 'notrun' && test.measurements.get("Completion Status")?.value === DISABLED_COMPLETION_STATUS;
}

export enum RunCTestHelperEntryPoint {
    TestExplorer, // Test Explorer integration
    RunTests // Run tests command
}

interface EncodedMeasurementValue {
    $: { encoding?: BufferEncoding; compression?: string };
    _?: string;
}

interface MessyResults {
    Site: {
        $: {};
        Testing: {
            TestList: { Test: string[] }[];
            EndDateTime: string[];
            EndTestTime: string[];
            ElapsedMinutes: string[];
            Test: {
                $: { Status: TestStatus };
                FullCommandLine: string[];
                FullName: string[];
                Name: string[];
                Path: string[];
                Results?: {
                    NamedMeasurement?:
                    { $: { type: string; name: string }; Value: string[] }[];
                    Measurement?: { Value: [EncodedMeasurementValue | string] }[];
                }[];
            }[];
        }[];
    };
}

interface LegacyCTestInfo {
    id: number;
    name: string;
}

interface CTestInfo {
    backtraceGraph: {
        commands: string[];
        files: string[];
        nodes: {
            file: number;
            command?: number;
            line?: number;
            parent?: number;
        }[];
    };
    kind: string; // ctestInfo
    tests: {
        backtrace?: number;
        command?: string[];
        name: string;
        properties?: { name: string; value: string | string[] }[];
    }[];
    version: { major: number; minor: number };
}

/* The preRunCoverageTarget and postRunCoverageTarget are optional user
configured targets that are run before and after the tests when a "Run with
Coverage" test execution is triggered. These cae be used to zero the
coverage counters, filter coverage results etc. */
interface ProjectCoverageConfig {
    project: CMakeProject;
    driver: CMakeDriver;
    preRunCoverageTarget: string | null;
    postRunCoverageTarget: string | null;
    coverageInfoFiles: string[];
}

export function searchOutputForFailures(patterns: FailurePatternsConfig, output: string): vscode.TestMessage[] {
    output = util.normalizeLF(output);
    const messages = [];
    patterns = Array.isArray(patterns) ? patterns : [patterns];
    for (let pattern of patterns) {
        pattern = typeof pattern === 'string' ? { regexp: pattern } : pattern;
        pattern.file ??= 1;
        pattern.line ??= 2;
        pattern.message ??= 3;

        try {
            for (const match of output.matchAll(RegExp(pattern.regexp, "g"))) {
                if (pattern.file && match[pattern.file]) {
                    messages.push(matchToTestMessage(pattern, match));
                }
            }
        } catch (e) {
            console.error(e);
        }
    }
    return messages;
}

/**
 * Finds the minimal regex fragments to match targets from the superset.
 * If a target is a prefix of a forbidden string, it returns an exact match.
 * Otherwise, it returns a minimal prefix.
 *
 * @param superset : the list of all individual test names (individual and or group names)
 * @param targets : the list of test names (individual and or group names) we want to match.
 * @returns : the list of regex fragments to match the targets without matching any other test from the superset
 */
export function getMinimalRegexFragments(superset: string[], targets: string[]): string[] {
    interface TrieNode {
        children: Map<string, TrieNode>;
        forbiddenCount: number;
    }

    const targetSet = new Set(targets);
    const forbidden = superset.filter(s => !targetSet.has(s));

    if (targets.length === 0) {
        return [];
    }
    // If we don't know the full set of tests (empty superset), we cannot safely compute
    // minimal unique prefixes: the trie would be empty and every target would collapse to
    // a one-character (or match-everything) prefix, causing a single-test run to execute
    // the entire suite. Fall back to exact, anchored matches for the specific targets.
    if (superset.length === 0) {
        return targets.map(t => `^${util.escapeStringForRegex(t)}$`);
    }
    if (forbidden.length === 0) {
        return ["^."];
    }

    const root: TrieNode = { children: new Map(), forbiddenCount: 0 };

    // 1. Build Trie with forbidden strings
    for (const s of forbidden) {
        let current = root;
        for (const char of s) {
            if (!current.children.has(char)) {
                current.children.set(char, { children: new Map(), forbiddenCount: 0 });
            }
            current = current.children.get(char)!;
            current.forbiddenCount++;
        }
    }

    const fragmentSet = new Set<string>();

    // 2. Identify the optimal regex fragment for each target
    for (const target of targets) {
        let current = root;
        let prefix = "";
        let foundUnique = false;

        for (const char of target) {
            prefix += char;
            const next = current.children.get(char);

            if (!next || next.forbiddenCount === 0) {
                // Safe unique prefix found
                fragmentSet.add(`^${util.escapeStringForRegex(prefix)}`);
                foundUnique = true;
                break;
            }
            current = next;
        }

        // 3. The "Swallowed" Target Case
        // Target is a prefix of a forbidden string (e.g., "Test" vs "Test.1")
        if (!foundUnique) {
            fragmentSet.add(`^${util.escapeStringForRegex(target)}$`);
        }
    }

    // 4. Remove redundant fragments
    // Sort by length: "Test\." (length 6) comes before "Test\.x\.1" (length 10)
    const sorted = Array.from(fragmentSet).sort((a, b) => a.length - b.length);
    const minimalFragments: string[] = [];

    for (const fragment of sorted) {
        // If we already have a prefix that covers this fragment, skip it.
        // Note: 'existing' only matches 'fragment' if it's a true prefix (no $ anchor)
        const isRedundant = minimalFragments.some(existing => {
            if (existing.endsWith('$')) {
                return false; // Exact matches can't cover other things
            }
            return fragment.startsWith(existing);
        });

        if (!isRedundant) {
            minimalFragments.push(fragment);
        }
    }

    return minimalFragments;
}

function matchToTestMessage(pat: FailurePattern, match: RegExpMatchArray): vscode.TestMessage {
    const file = match[pat.file as number];
    const line = pat.line ? parseLineMatch(match[pat.line]) : 0;
    const message = pat.message && match[pat.message]?.trim() || 'Test Failed';
    const actual = pat.actual ? match[pat.actual] : undefined;
    const expected = pat.expected ? match[pat.expected] : undefined;

    const testMessage = new vscode.TestMessage(util.normalizeCRLF(message));
    testMessage.location = new vscode.Location(
        vscode.Uri.file(file), new vscode.Position(line, 0)
    );
    testMessage.expectedOutput = expected;
    testMessage.actualOutput = actual;
    return testMessage;
}

function parseLineMatch(line: string | null) {
    const i = parseInt(line || '');
    if (i) {
        return i - 1;
    }
    return 0;
}

function parseXmlString<T>(xml: string): Promise<T> {
    return new Promise((resolve, reject) => {
        xml2js.parseString(xml, (err, result) => {
            if (err) {
                reject(err);
            } else {
                resolve(result);
            }
        });
    });
}

function decodeOutputMeasurement(node: EncodedMeasurementValue | string | undefined): string {
    if (node === undefined) {
        return '';
    }
    if (typeof node === 'string') {
        return node;
    }
    const raw = node._ ?? '';
    let buffer = node.$.encoding ? Buffer.from(raw, node.$.encoding) : Buffer.from(raw, 'utf-8');
    if (node.$.compression) {
        try {
            buffer = zlib.unzipSync(buffer as Uint8Array);
        } catch {
            // If decompression fails, keep the raw decoded bytes rather than dropping the output entirely.
        }
    }
    return buffer.toString('utf-8');
}

function cleanupResultsXml(messy: MessyResults): CTestResults {
    const testingHead = messy.Site.Testing[0];
    if (testingHead.TestList.length === 1 && (testingHead.TestList[0] as any as string) === '') {
        // XML parsing is obnoxious. This condition means that there are no tests,
        // but CTest is still enabled.
        return {
            site: {
                $: messy.Site.$,
                testing: {
                    testList: [],
                    test: []
                }
            }
        };
    }
    return {
        site: {
            $: messy.Site.$,
            testing: {
                testList: testingHead.TestList[0].Test,
                test: testingHead.Test.map((test): Test => {
                    const measurements = new Map<string, TestMeasurement>();
                    const results = test.Results?.[0];
                    for (const namedMeasurement of results?.NamedMeasurement ?? []) {
                        measurements.set(namedMeasurement.$.name, {
                            type: namedMeasurement.$.type,
                            name: namedMeasurement.$.name,
                            value: decodeOutputMeasurement(namedMeasurement.Value?.[0])
                        });
                    }
                    return {
                        fullName: test.FullName[0],
                        fullCommandLine: test.FullCommandLine[0],
                        name: test.Name[0],
                        path: test.Path[0],
                        status: test.$.Status,
                        measurements,
                        output: decodeOutputMeasurement(results?.Measurement?.[0]?.Value?.[0])
                    };
                })
            }
        }
    };
}

export async function readTestResultsFile(testXml: string): Promise<CTestResults | undefined> {
    try {
        const content = (await fs.readFile(testXml)).toString();
        const data = await parseXmlString(content) as MessyResults;
        const clean = cleanupResultsXml(data);
        return clean;
    } catch {
        return undefined;
    }
}

/**
 * Builds the failure message for a test that CTest did not report as passed and that has an
 * "Exit Value" measurement. CTest writes a companion "Exit Code" measurement next to it: for an
 * ordinary non zero exit it is "Failed", but when the test was killed by a signal or timed out it
 * names the cause ("SEGFAULT", "Timeout", "ILLEGAL", ...) while "Exit Value" is typically 0, which
 * would read like success. In that case the message names the "Exit Code" status instead.
 */
export function getTestFailureMessage(testName: string, output: string, exitValue: string, exitStatus: string | undefined): string {
    if (exitStatus !== undefined && exitStatus !== 'Failed' && exitStatus !== 'Completed' && !/^-?\d+$/.test(exitStatus)) {
        return localize('test.failed.with.signal', '{0}\nTest {1} failed with {2} (exit value {3}).', output, testName, exitStatus, exitValue);
    }
    return localize('test.failed.with.exit.code', '{0}\nTest {1} failed with exit code {2}.', output, testName, exitValue);
}

export class CTestOutputLogger extends proc.CommandConsumer {
    override output(line: string) {
        log.info(line);
        super.output(line);
    }
    override error(line: string) {
        log.error(line);
        super.error(line);
    }
}

// A test item and its parent test suite item in the test explorer
interface TestAndParentSuite {
    test: vscode.TestItem;
    parentSuite: vscode.TestItem;
}

type TestsType = "CTestInfo" | "LegacyCTest";

interface ConfigItem extends vscode.QuickPickItem {
    label: string;
    config: vscode.DebugConfiguration;
    detail: string;
    // Undefined for workspace launch config
    folder?: vscode.WorkspaceFolder;
}

/**
 * A test-case declaration (`TEST_CASE("name")` and the related doctest/Catch2 macros, see
 * `parseDoctestCases`) found in a source file.
 */
interface TestCaseDeclaration {
    file: string;
    line: number;
    name: string;
    normalizedName: string;
}

/**
 * The test-case declarations parsed from source files during one test discovery run.
 *
 * Locating a test that has no `DEF_SOURCE_LINE` property means reading and parsing the sources of
 * its executable, and every test of that executable considers the same files. Sharing the parsed
 * declarations between those tests keeps discovery at one read per source file instead of one per
 * test and source file, which froze the extension host for minutes on large suites (#5093).
 */
class TestCaseDeclarationCache {
    private readonly byFile = new Map<string, TestCaseDeclaration[]>();
    private readonly byExecutable = new Map<string, TestCaseDeclaration[]>();

    /**
     * The declarations in `file`, or none when the file does not exist or cannot be read.
     */
    inFile(file: string): TestCaseDeclaration[] {
        let declarations = this.byFile.get(file);
        if (declarations === undefined) {
            declarations = parseTestCaseDeclarations(file);
            this.byFile.set(file, declarations);
        }
        return declarations;
    }

    /**
     * The declarations in all sources of the test executable at `executable`, in source order.
     */
    inSourcesOf(executable: string, target: { sourceDir: string; sources: string[] }): TestCaseDeclaration[] {
        let declarations = this.byExecutable.get(executable);
        if (declarations === undefined) {
            declarations = [];
            for (const source of target.sources) {
                declarations.push(...this.inFile(path.resolve(target.sourceDir, source)));
            }
            this.byExecutable.set(executable, declarations);
        }
        return declarations;
    }
}

function parseTestCaseDeclarations(file: string): TestCaseDeclaration[] {
    try {
        if (!fs_.existsSync(file)) {
            return [];
        }
        return parseDoctestCases(fs_.readFileSync(file, 'utf8')).map(testCase => ({ file, ...testCase }));
    } catch (e) {
        log.trace(localize('failed.to.parse.test.case.declarations', 'Failed to parse test-case declarations in {0}: {1}', file, String(e)));
        return [];
    }
}

function parseDoctestCases(content: string): { name: string; normalizedName: string; line: number }[] {
    const parsedCases: { name: string; normalizedName: string; line: number }[] = [];
    const doctestQuotedRegex = /\b(?:TEST_CASE(?:_FIXTURE)?|TEST_CASE_TEMPLATE(?:_DEFINE|_INVOKE)?|TEMPLATE_TEST_CASE(?:_SIG)?|SCENARIO)\s*\(\s*"((?:\\"|[^"])*)"/g;
    const doctestRawRegex = /\b(?:TEST_CASE(?:_FIXTURE)?|TEST_CASE_TEMPLATE(?:_DEFINE|_INVOKE)?|TEMPLATE_TEST_CASE(?:_SIG)?|SCENARIO)\s*\(\s*R"([A-Za-z0-9_]*)\((.*?)\)\1"/gs;

    const addCase = (name: string, index: number) => {
        const trimmed = name.trim();
        if (!trimmed) {
            return;
        }

        parsedCases.push({
            name: trimmed,
            normalizedName: normalizeDiscoveredTestName(trimmed),
            line: content.slice(0, index).split(/\r\n|\r|\n/).length
        });
    };

    let match: RegExpExecArray | null;
    while ((match = doctestQuotedRegex.exec(content)) !== null) {
        addCase(match[1], match.index);
    }
    while ((match = doctestRawRegex.exec(content)) !== null) {
        addCase(match[2], match.index);
    }

    return parsedCases;
}

function normalizeDiscoveredTestName(testName: string): string {
    return testName
        .toLowerCase()
        .replace(/^\s*scenario:\s*/, '')
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .replace(/\s+/g, ' ');
}

/**
 * Finds the declaration a discovered test most likely corresponds to. The name CTest reports may
 * carry a prefix, suffix or tags on top of the declared name, so the exact name is tried first, then
 * the normalized name, then containment of one normalized name in the other, and finally the
 * declaration sharing the most name tokens. Within each step the earliest declaration in source order wins.
 */
function findTestCaseDeclaration(declarations: TestCaseDeclaration[], testName: string): TestCaseDeclaration | undefined {
    if (declarations.length === 0) {
        return undefined;
    }

    const exactMatch = declarations.find(declaration => declaration.name === testName);
    if (exactMatch) {
        return exactMatch;
    }

    const normalizedTarget = normalizeDiscoveredTestName(testName);

    const normalizedExactMatch = declarations.find(declaration => declaration.normalizedName === normalizedTarget);
    if (normalizedExactMatch) {
        return normalizedExactMatch;
    }

    const normalizedContainsMatch = declarations.find(declaration =>
        normalizedTarget.includes(declaration.normalizedName) || declaration.normalizedName.includes(normalizedTarget)
    );
    if (normalizedContainsMatch) {
        return normalizedContainsMatch;
    }

    // Final fallback: choose the closest fuzzy match by token overlap.
    const targetTokens = new Set(normalizedTarget.split(' ').filter(token => token.length > 0));
    let bestMatch: TestCaseDeclaration | undefined;
    let bestScore = 0;
    for (const declaration of declarations) {
        const declarationTokens = declaration.normalizedName.split(' ').filter(token => token.length > 0);
        if (declarationTokens.length === 0 || targetTokens.size === 0) {
            continue;
        }

        let overlap = 0;
        for (const token of declarationTokens) {
            if (targetTokens.has(token)) {
                overlap++;
            }
        }

        if (overlap > bestScore) {
            bestScore = overlap;
            bestMatch = declaration;
        }
    }

    return bestMatch;
}

export class CTestDriver implements vscode.Disposable {
    /**
     * @param projectController Required for test explorer to work properly. Setting as optional to avoid breaking tests.
     */
    constructor(readonly ws: DirectoryContext, private readonly projectController?: ProjectController) {}

    private _testingEnabled: boolean = false;
    get testingEnabled(): boolean {
        return this._testingEnabled;
    }
    set testingEnabled(v: boolean) {
        this._testingEnabled = v;
        this.testingEnabledEmitter.fire(v);
    }

    private readonly testingEnabledEmitter = new vscode.EventEmitter<boolean>();
    readonly onTestingEnabledChanged = this.testingEnabledEmitter.event;

    private coverageData = new WeakMap<vscode.FileCoverage, vscode.FileCoverageDetail[]>();

    dispose() {
        this.testingEnabledEmitter.dispose();
        this.testsChangedEmitter.dispose();
    }

    /**
     * Holds the most recent test informations
     */
    private _tests: CTestInfo | undefined;
    get tests(): CTestInfo | undefined {
        return this._tests;
    }
    set tests(v: CTestInfo | undefined) {
        this._tests = v;
        this.testsChangedEmitter.fire(v);
    }

    /**
     * Holds the most recent test information if the cmake version is less than 3.14
     */
    private _legacyTests: LegacyCTestInfo[] | undefined;
    get legacyTests(): LegacyCTestInfo[] | undefined {
        return this._legacyTests;
    }
    set legacyTests(v: LegacyCTestInfo[] | undefined) {
        this._legacyTests = v;
        this.testsChangedEmitter.fire(undefined);
    }

    private readonly testsChangedEmitter = new vscode.EventEmitter<CTestInfo | undefined>();
    readonly onTestsChanged = this.testsChangedEmitter.event;

    private testItemCollectionToArray(collection: vscode.TestItemCollection): vscode.TestItem[] {
        if (!collection) {
            return [];
        }
        const items: vscode.TestItem[] = [];
        collection.forEach(item => items.push(item));
        return items;
    };

    /**
     * Check whether any of the user's ctestArgs or ctestDefaultArgs contain ${testName}.
     */
    private hasTestNameVariable(): boolean {
        const allArgs = [...this.ws.config.ctestDefaultArgs, ...this.ws.config.ctestArgs];
        return allArgs.some(arg => arg.includes('${testName}'));
    }

    private async getCTestArgs(driver: CMakeDriver, customizedTask: boolean = false, testPreset?: TestPreset, testName?: string): Promise<string[] | undefined> {
        let ctestArgs: string[];
        const opts: ExpansionOptions = testName !== undefined
            ? { ...driver.expansionOptions, vars: { ...driver.expansionOptions.vars, testName } }
            : driver.expansionOptions;

        // When testName is not provided, filter out args containing ${testName} to avoid
        // passing literal "${testName}" to ctest (e.g., during test discovery or batch runs).
        // Also removes the preceding flag arg (e.g., "--output-log") to avoid dangling flags.
        const testNamePlaceholder = '${testName}';
        const filterTestNameArgs = (args: string[]): string[] => {
            if (testName !== undefined) {
                return args;
            }
            const filtered: string[] = [];
            for (let i = 0; i < args.length; i++) {
                if (args[i].includes(testNamePlaceholder)) {
                    // Also remove preceding flag arg if it starts with '-'
                    if (filtered.length > 0 && filtered[filtered.length - 1].startsWith('-')) {
                        filtered.pop();
                    }
                } else {
                    filtered.push(args[i]);
                }
            }
            return filtered;
        };

        const initialArgs = await Promise.all(filterTestNameArgs(this.ws.config.ctestDefaultArgs).map(async (value) => expandString(value, opts)));
        const additionalArgs = await Promise.all(filterTestNameArgs(this.ws.config.ctestArgs).map(async (value) => expandString(value, opts)));

        ctestArgs = initialArgs.slice(0);

        if (customizedTask && testPreset) {
            // don't include testsToRun here because we don't support this out of the customized task.
            ctestArgs = ctestArgs.concat(testArgs(testPreset));
        } else if (!customizedTask && driver.useCMakePresets) {
            if (!driver.testPreset) {
                // Test explorer doesn't handle errors well, so we need to deal with them ourselves
                return undefined;
            }
            // Add a few more args so we can show the result in status bar
            ctestArgs = ctestArgs.concat(testArgs(driver.testPreset));

            // When no test preset exists (the default scenario) we can still deduce the -C (or --build-config) ctest argument
            // out of the driver current build type, which takes into consideration all calculations about single/multi-config
            // and the current user selection of build type.
            if (driver.testPreset.name === "__defaultTestPreset__") {
                ctestArgs = ['-C', driver.currentBuildType].concat(ctestArgs);
            }
        } else {
            const configuration = driver.currentBuildType;
            const jobs = await expandString(this.ws.config.numCTestJobs, opts);
            ctestArgs = [`-j${jobs}`, '-C', configuration].concat(ctestArgs);
        }

        ctestArgs = ctestArgs.concat(additionalArgs);

        return ctestArgs;
    }

    public async runCTest(driver: CMakeDriver, customizedTask: boolean = false, testPreset?: TestPreset, consumer?: proc.CommandConsumer, specificTestsToRun?: string[], cancellationToken?: vscode.CancellationToken, isAutomatic: boolean = false): Promise<CommandResult> {
        if (!customizedTask) {
            // We don't want to focus on log channel when running tasks.
            log.showChannel(undefined, isAutomatic);
        }

        if (this.ws.config.testExplorerIntegrationEnabled) {
            if (!testExplorer) {
                await this.refreshTests(driver);
            }

            if (!testExplorer) {
                log.info(localize('test.explorer.not.enabled', 'ctest integration disabled. Please see the `cmake.ctest.testExplorerIntegrationEnabled` setting.'));
                return { exitCode: -1 };
            }

            const tests = this.testItemCollectionToArray(testExplorer.items);
            const run = testExplorer.createTestRun(new vscode.TestRunRequest());
            try {
                const ctestArgs = await this.getCTestArgs(driver, customizedTask, testPreset);
                const combinedToken = util.createCombinedCancellationToken(run.token, cancellationToken);
                return await this.runCTestHelper(tests, run, combinedToken, driver, undefined, ctestArgs, customizedTask, consumer, specificTestsToRun);
            } finally {
                // Always finalize the run so the Test Explorer spinner clears even if a step above throws.
                // Note: we intentionally do NOT swallow the error here — task/workflow callers rely on the
                // rejection propagating (the CodeLens handler awaits and logs it).
                run.end();
            }
        } else {
            return vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Window,
                    title: localize('ctest.testing.progress.title', 'Testing'),
                    cancellable: true
                },
                async (progress, cancel) => {
                    const combinedToken = util.createCombinedCancellationToken(cancel, cancellationToken);
                    progress.report({ message: localize('running.tests', 'Running tests') });
                    return this.runCTestDirectly(driver, customizedTask, combinedToken, testPreset, consumer, specificTestsToRun);
                }
            );
        }
    }

    private async runCTestDirectly(driver: CMakeDriver, customizedTask: boolean = false, cancellationToken: vscode.CancellationToken, testPreset?: TestPreset, consumer?: proc.CommandConsumer, testsToRun?: string[]): Promise<CommandResult> {
        // below code taken from #3032 PR (before changes in how tests are run)
        const ctestpath = await this.ws.getCTestPath(driver.cmakePathFromPreset);
        if (ctestpath === null) {
            log.info(localize('ctest.path.not.set', 'CTest path is not set'));
            return { exitCode: -2 };
        }

        // Pass testName when exactly one test is targeted
        const singleTestName = testsToRun && testsToRun.length === 1 ? testsToRun[0] : undefined;
        if (singleTestName === undefined && this.hasTestNameVariable() && testsToRun && testsToRun.length > 1) {
            log.warning(localize('testName.not.supported.multiple', '${testName} variable in ctest args is not supported when running multiple tests. The variable will not be expanded.'));
        }
        const ctestArgs = await this.getCTestArgs(driver, customizedTask, testPreset, singleTestName) || [];
        if (testsToRun && testsToRun.length > 0) {
            // If specific tests were requested but none of them match a discovered test, ctest
            // would run with a filter that matches nothing and still exit 0 ("No tests were
            // found!!!"), which callers (e.g. the API/Copilot) would misread as success. Only
            // treat this as a failure when tests exist but the requested ones weren't found.
            const availableTests = this.getTestNamesForSourceDir(driver.sourceDir) || [];
            if (availableTests.length > 0 && !testsToRun.some(t => availableTests.includes(t))) {
                const message = localize('ctest.no.matching.tests', 'None of the requested test(s) matched a discovered test: {0}. Nothing was run. Try refreshing the tests.', testsToRun.join(', '));
                log.warning(message);
                return { exitCode: -1, stdout: consumer?.stdout, stderr: message };
            }
            ctestArgs.push("-R");
            const superset = availableTests;
            const testsNamesRegex = getMinimalRegexFragments(superset, testsToRun).join('|');
            ctestArgs.push(testsNamesRegex);
        }

        if (!driver.testPreset && driver.useCMakePresets) {
            log.error('test.preset.not.set', 'Test preset is not set');
            return { exitCode: -3 };
        }

        const testResults = await this.runCTestImpl(driver, ctestpath, ctestArgs, cancellationToken, customizedTask, consumer);

        const returnValue: CommandResult = { exitCode: 0, stdout: consumer?.stdout, stderr: consumer?.stderr };
        if (testResults) {
            for (let i = 0; i < testResults.site.testing.test.length; i++) {
                const test = testResults.site.testing.test[i];
                // Disabled tests are reported by CTest as "notrun" but are intentionally not
                // executed, so they must not fail the run (issue #4267).
                if (isDisabledTest(test)) {
                    continue;
                }
                const status = test.status;
                if (status === "notrun" || status === "failed") {
                    returnValue.exitCode = -1;
                    break;
                }
            }
        }

        return returnValue;
    }

    private ctestsEnqueued(tests: vscode.TestItem[], run: vscode.TestRun) {
        for (const test of tests) {
            if (test.children.size > 0) {
                const children = this.testItemCollectionToArray(test.children);
                this.ctestsEnqueued(children, run);
            } else {
                run.enqueued(test);
            }
        }
    }

    private ctestErrored(test: vscode.TestItem, run: vscode.TestRun, message: vscode.TestMessage): void {
        if (test.children.size > 0) {
            const children = this.testItemCollectionToArray(test.children);
            for (const child of children) {
                this.ctestErrored(child, run, message);
            }
        } else {
            if (test.uri && test.range) {
                message.location = new vscode.Location(test.uri, test.range);
            } else {
                log.error(message.message);
            }
            run.errored(test, message);
        }
    }

    private ctestFailed(test: vscode.TestItem, run: vscode.TestRun, message: vscode.TestMessage, duration?: number): void {
        if (test.uri && test.range) {
            message.location = new vscode.Location(test.uri, test.range);
        } else {
            log.info(message.message);
        }
        const outputMessages = searchOutputForFailures(
            this.ws.config.ctestFailurePatterns as FailurePatternsConfig,
            // string cast OK; never passed TestMessage with MarkdownString message
            message.message as string
        );
        const messages = outputMessages.length ? outputMessages : message;
        run.failed(test, messages, duration);
    }

    /**
     * Marks a started test for which CTest produced no matching result (e.g. the test executable was
     * not built, so CTest reported "Not Run", or the run matched no tests). Without this, VS Code
     * leaves the test with an empty output stream and shows a bare "The test case did not report any
     * output." Here we attach an actionable reason to both the test output and its error state.
     */
    private reportMissingTestResult(test: vscode.TestItem, run: vscode.TestRun): void {
        const reason = localize('test.did.not.run',
            "Test '{0}' did not run and produced no output. The test executable may not have been built — build the test target, then run the test again.",
            test.id);
        run.appendOutput(util.normalizeCRLF(reason) + '\r\n',
            (test.uri && test.range) ? new vscode.Location(test.uri, test.range.end) : undefined, test);
        this.ctestErrored(test, run, new vscode.TestMessage(reason));
    }

    /**
     * Retrieve the driver from the test in argument
     *
     * @param test : test to retrieve the driver from
     * @returns : the driver
     */
    private async getProjectDriver(test: vscode.TestItem): Promise<CMakeDriver> {
        const folder = this.getTestRootFolder(test);
        const project = await this.projectController?.getProjectForFolder(folder);
        if (!project) {
            throw new Error(localize('no.project.found', 'No project found for folder {0}', folder));
        }
        const _driver = await project.getCMakeDriverInstance();
        if (!_driver) {
            throw new Error(localize('no.driver.found', 'No driver found for folder {0}', folder));
        }
        return _driver;
    }

    /**
     * Resolve the driver, ctest path, and ctest args for a given test. Each provided value is returned as-is, omitted values are looked up.
     *
     */
    private async resolveTestRunInfo(test: vscode.TestItem, driver?: CMakeDriver, ctestPath?: string, ctestArgs?: string[], customizedTask: boolean = false): Promise<TestInfoT> {
        let _driver: CMakeDriver;
        if (driver) {
            _driver = driver;
        } else {
            try {
                _driver = await this.getProjectDriver(test);
            } catch (err: any) {
                return { error: err.message };
            }
        }

        const _ctestPath = ctestPath || await this.ws.getCTestPath(_driver.cmakePathFromPreset);
        if (!_ctestPath) {
            return { error: localize('ctest.path.not.set', 'CTest path is not set') };
        }

        const _ctestArgs = ctestArgs || await this.getCTestArgs(_driver, customizedTask);
        if (!_ctestArgs) {
            return { error: localize('ctest.args.not.found', 'Could not get test arguments') };
        }

        return { driver: _driver, ctestPath: _ctestPath, ctestArgs: _ctestArgs };
    }

    /**
     * Recursively collect all tests informations among all the test suite tree and store them in the driverMap
     *
     */
    private async fillDriverMap(tests: vscode.TestItem[], run: vscode.TestRun, cancellation: vscode.CancellationToken, driverMap?: DriverMapT, driver?: CMakeDriver, ctestPath?: string, ctestArgs?: string[], testsToRun?: string[], customizedTask: boolean = false): Promise<void> {
        const _driverMap: DriverMapT = driverMap ?? new Map();
        const _testInfoByPath = new Map<string, TestInfoT>(); // every test in the same root has the same info, so cache for repeat calls

        /**
         * Loop through the tests and get the driver, ctestPath, ctestArgs for each test. Construct a map for each soure directory, mapping drivers to tests.
         */
        for (const test of tests) {
            const root = this.getTestRootFolder(test);

            let info = _testInfoByPath.get(root);
            if (info === undefined) {
                info = await this.resolveTestRunInfo(test, driver, ctestPath, ctestArgs, customizedTask);
                _testInfoByPath.set(root, info);
            }

            if (info.error !== undefined) {
                this.ctestErrored(test, run, { message: info.error });
                continue;
            }

            const { driver: _driver, ctestPath: _ctestPath, ctestArgs: _ctestArgs } = info;

            if (test.children.size > 0) {
                // If test has children then it is a suite, so we need to recursively call this function
                const children = this.testItemCollectionToArray(test.children);
                await this.fillDriverMap(children, run, cancellation, _driverMap, _driver, _ctestPath, _ctestArgs, testsToRun, customizedTask);
            } else if (testsToRun === undefined || testsToRun?.includes(test.id)) {
                // If test has no children, it is a leaf of the test suite hierarchy so add its characteristics to the driver map
                const existing = _driverMap.get(_driver.sourceDir);
                if (existing) {
                    existing.tests.push(test);
                } else {
                    _driverMap.set(_driver.sourceDir, { driver: _driver, ctestPath: _ctestPath, ctestArgs: _ctestArgs, tests: [test] });
                }
            }
        }
    };

    private async runCTestHelper(tests: vscode.TestItem[], run: vscode.TestRun, cancellation: vscode.CancellationToken, driver?: CMakeDriver, ctestPath?: string, ctestArgs?: string[], customizedTask: boolean = false, consumer?: proc.CommandConsumer, testsToRun?: string[], entryPoint: RunCTestHelperEntryPoint = RunCTestHelperEntryPoint.RunTests, coverageErrors?: Map<string, string[]>): Promise<CommandResult> {
        let returnCode: number = 0;
        const driverMap = new Map<string, { driver: CMakeDriver; ctestPath: string; ctestArgs: string[]; tests: vscode.TestItem[] }>();

        await this.fillDriverMap(tests, run, cancellation, driverMap, driver, ctestPath, ctestArgs, testsToRun, customizedTask);

        if (testsToRun && testsToRun.length > 0 && driverMap.size === 0) {
            // A specific set of tests was requested (e.g. from the inline CodeLens or
            // programmatically via the API/Copilot) but none of them matched a discovered test id.
            // Surface this so a "nothing ran" outcome is not silently reported as success.
            const message = localize('ctest.no.matching.tests', 'None of the requested test(s) matched a discovered test: {0}. Nothing was run. Try refreshing the tests.', testsToRun.join(', '));
            log.warning(message);
            // Only fail when tests exist but the requested ones weren't found. If no tests are
            // discovered at all, don't force a failure here (a zero-test project is not this error).
            const availableTests = this.getTestNames() ?? [];
            if (availableTests.length > 0) {
                return { exitCode: -1, stdout: consumer?.stdout, stderr: message };
            }
        }

        if (!this.ws.config.ctestAllowParallelJobs) {
            const usesTestName = this.hasTestNameVariable();
            for (const driver of driverMap.values()) {
                // Sort tests alphabetically by label to match the Test Explorer display order.
                driver.tests.sort((a, b) => (a.label).localeCompare(b.label));
                for (const test of driver.tests) {
                    if (cancellation && cancellation.isCancellationRequested) {
                        run.skipped(test);
                        continue;
                    }

                    run.started(test);

                    // Re-expand args with ${testName} when the variable is used
                    const baseArgs = usesTestName
                        ? (await this.getCTestArgs(driver.driver, customizedTask, undefined, test.id) || [])
                        : driver.ctestArgs;
                    const superset = this.getTestNamesForSourceDir(driver.driver.sourceDir) || [];
                    const _ctestArgs = baseArgs.concat('-R', getMinimalRegexFragments(superset, [test.id]).join('|'));

                    const testResults = await this.runCTestForCoverage(driver.driver, driver.ctestPath, _ctestArgs, [test.id], cancellation, customizedTask, consumer, coverageErrors);
                    if (testResults.failed) {
                        returnCode = -1;
                    }

                    if (cancellation && cancellation.isCancellationRequested) {
                        run.skipped(test);
                        continue;
                    }

                    if (testResults.results) {
                        const testResult = testResults.results.site.testing.test.find(t => t.name === test.id);
                        if (testResult) {
                            returnCode = this.testResultsAnalysis(testResult, test, returnCode, run);
                        } else {
                            // Started, but CTest reported no result for it (e.g. the executable was not
                            // built, or the run matched nothing). Surface a clear reason instead of an
                            // empty "did not report any output".
                            this.reportMissingTestResult(test, run);
                            returnCode = -1;
                        }
                    } else if (testResults.error) {
                        this.ctestErrored(test, run, new vscode.TestMessage(testResults.error));
                    } else {
                        this.reportMissingTestResult(test, run);
                        returnCode = -1;
                    }
                }
            }
        } else {
            /**
             * For each unique driver (i.e., driver.sourceDir), run the tests.
             */
            const usesTestName = this.hasTestNameVariable();
            for (const driver of driverMap.values()) {
                const uniqueDriver: CMakeDriver = driver.driver;
                const uniqueCtestPath: string = driver.ctestPath;

                // If we have the test explorer enabled and this method was called from a test explorer entry point,
                // then there may be a scenario when the user requested only a subset of tests to be ran.
                // In this case, we should specifically use the -R flag to select the exact tests.
                // Otherwise, we can leave it to the -T flag to run all tests.
                let targetTests: vscode.TestItem[] | undefined;
                const allTestNamesForDriver = this.getTestNamesForSourceDir(uniqueDriver.sourceDir);
                if (entryPoint === RunCTestHelperEntryPoint.TestExplorer && testExplorer && allTestNamesForDriver && allTestNamesForDriver.length !== driver.tests.length) {
                    targetTests = driver.tests;
                } else if (testsToRun && testsToRun.length > 0) {
                    targetTests = driver.tests.filter(t => testsToRun.includes(t.id));
                }

                const effectiveTestCount = targetTests ? targetTests.length : driver.tests.length;

                // When ${testName} is used and exactly one test is targeted, expand with its name
                let uniqueCtestArgs: string[];
                if (usesTestName && effectiveTestCount === 1) {
                    const singleTestName = targetTests ? targetTests[0].id : driver.tests[0].id;
                    uniqueCtestArgs = await this.getCTestArgs(uniqueDriver, customizedTask, undefined, singleTestName) || [];
                } else if (usesTestName && effectiveTestCount > 1) {
                    log.warning(localize('testName.not.supported.parallel', '${testName} variable in ctest args is not supported when running multiple tests in parallel. The variable will not be expanded.'));
                    uniqueCtestArgs = driver.ctestArgs.slice();
                } else {
                    uniqueCtestArgs = driver.ctestArgs.slice();
                }

                // Check if the user (or us programmatically) have already added a -j flag. If not, add it by default for parallel jobs.
                if (uniqueCtestArgs.filter(arg => arg.startsWith("-j")).length === 0) {
                    uniqueCtestArgs.push(`-j${this.ws.config.numCTestJobs}`);
                }

                if (targetTests) {
                    uniqueCtestArgs.push("-R");
                    const superset = allTestNamesForDriver || [];
                    const targets = targetTests.map(t => {
                        run.started(t);
                        return t.id;
                    });
                    uniqueCtestArgs.push(getMinimalRegexFragments(superset, targets).join('|'));
                }

                const testResults = await this.runCTestForCoverage(uniqueDriver, uniqueCtestPath, uniqueCtestArgs, (targetTests ?? driver.tests).map(test => test.id), cancellation, customizedTask, consumer, coverageErrors);
                if (testResults.failed) {
                    returnCode = -1;
                }

                if (cancellation.isCancellationRequested && coverageErrors
                    && uniqueDriver.config.coverageRunner !== null && uniqueDriver.config.coverageRunner !== undefined) {
                    for (const test of targetTests ?? driver.tests) {
                        run.skipped(test);
                    }
                    continue;
                }

                if (testResults.results) {
                    for (let i = 0; i < testResults.results.site.testing.test.length; i++) {
                        const _test = driver.tests.find(t => t.id === testResults.results!.site.testing.test[i].name);
                        if (_test === undefined) {
                            continue; // This should never happen, we just constructed this list. For now, simply ignore and keep going.
                        }

                        if (cancellation && cancellation.isCancellationRequested) {
                            run.skipped(_test);
                            continue;
                        }

                        returnCode = this.testResultsAnalysis(testResults.results.site.testing.test[i], _test, returnCode, run);
                    }
                }

                // Mark any explicitly targeted test that CTest did not report (e.g. an unbuilt
                // executable) so it doesn't silently show "did not report any output". This only
                // applies when we selected specific tests via -R; when running all (or a
                // preset-filtered set) an unreported test may be intentionally excluded, so we must
                // not assume it is missing.
                if ((targetTests || testResults.error) && !(cancellation && cancellation.isCancellationRequested)) {
                    const reported = new Set((testResults.results?.site.testing.test ?? []).map(t => t.name));
                    for (const t of targetTests ?? driver.tests) {
                        if (!reported.has(t.id)) {
                            if (testResults.error) {
                                this.ctestErrored(t, run, new vscode.TestMessage(testResults.error));
                            } else {
                                this.reportMissingTestResult(t, run);
                            }
                            returnCode = -1;
                        }
                    }
                }
            }
        }

        return { exitCode: returnCode, stdout: consumer?.stdout, stderr: consumer?.stderr };
    };

    private async runCTestForCoverage(driver: CMakeDriver, ctestPath: string, ctestArgs: string[], testNames: string[],
        cancellation: vscode.CancellationToken, customizedTask: boolean, consumer?: proc.CommandConsumer,
        coverageErrors?: Map<string, string[]>): Promise<{ results?: CTestResults; failed: boolean; error?: string }> {
        if (!coverageErrors || driver.config.coverageRunner === null || driver.config.coverageRunner === undefined) {
            return { results: await this.runCTestImpl(driver, ctestPath, ctestArgs, cancellation, customizedTask, consumer), failed: false };
        }

        const runner = driver.config.coverageRunner;
        const errors = coverageErrors.get(driver.sourceDir) ?? [];
        coverageErrors.set(driver.sourceDir, errors);
        try {
            const previousPath = await this.currentCTestResultsPath(driver);
            const previousStat = previousPath ? await fs.tryStat(previousPath) : null;
            let outcome: CoverageRunnerResult | undefined;
            let runnerFailed = false;
            try {
                outcome = await executeCoverageRunner(driver, runner, ctestPath, ctestArgs, testNames,
                    cancellation, consumer ?? new CTestOutputLogger());
            } catch (error) {
                if (cancellation.isCancellationRequested) {
                    throw error;
                }
                if (!(error instanceof CoverageRunnerError)) {
                    throw error;
                }
                if (!error.outcome) {
                    const message = localize('coverage.runner.failed', 'Coverage runner failed: {0}', String(error));
                    errors.push(message);
                    try {
                        const resultsPath = await this.currentCTestResultsPath(driver);
                        const currentStat = resultsPath ? await fs.tryStat(resultsPath) : null;
                        if (resultsPath && currentStat && (resultsPath !== previousPath || !previousStat
                            || currentStat.mtimeMs !== previousStat.mtimeMs || currentStat.ctimeMs !== previousStat.ctimeMs
                            || currentStat.size !== previousStat.size)) {
                            const xml = await parseXmlString<MessyResults>((await fs.readFile(resultsPath)).toString());
                            if (xml.Site?.Testing?.[0]?.EndTestTime?.[0] && xml.Site.Testing[0].EndDateTime?.[0]) {
                                return { results: cleanupResultsXml(xml), failed: true, error: message };
                            }
                        }
                    } catch (readError) {
                        log.warning(localize('coverage.ctest.results.recovery.failed', 'Could not recover CTest results after the coverage runner failed: {0}', String(readError)));
                    }
                    return { failed: true, error: message };
                }
                runnerFailed = true;
                errors.push(localize('coverage.runner.failed', 'Coverage runner failed: {0}', String(error)));
                outcome = error.outcome;
            }
            if (!outcome) {
                return { failed: true };
            }
            if (outcome.collectorExitCode !== null && outcome.collectorExitCode !== 0) {
                errors.push(localize('coverage.collector.failed', 'Coverage collector failed with exit code {0}.', outcome.collectorExitCode));
            }
            if (outcome.ctestExitCode === null) {
                const error = localize('coverage.ctest.not.started', 'The coverage runner could not complete CTest.');
                errors.push(error);
                return { failed: true, error };
            }
            log.info(localize('ctest.finished.with.code', 'CTest finished with return code {0}', outcome.ctestExitCode));
            const resultsPath = await this.currentCTestResultsPath(driver);
            const currentStat = resultsPath ? await fs.tryStat(resultsPath) : null;
            if (!resultsPath || !currentStat) {
                const error = localize('coverage.ctest.results.absent', 'CTest did not produce test results during the coverage run.');
                errors.push(error);
                return { failed: true, error };
            }
            const results = await readTestResultsFile(resultsPath);
            if (!results) {
                const error = localize('coverage.ctest.results.invalid', 'CTest produced invalid test results during the coverage run.');
                errors.push(error);
                return { failed: true, error };
            }
            if (outcome.ctestExitCode !== 0 && !results.site.testing.test.some(test => test.status !== 'passed' && !isDisabledTest(test))) {
                errors.push(localize('coverage.ctest.failed', 'CTest failed with exit code {0}, without reporting a failing test.', outcome.ctestExitCode));
            }
            return { results, failed: runnerFailed || outcome.ctestExitCode !== 0 || outcome.collectorExitCode !== 0 };
        } catch (error) {
            if (cancellation.isCancellationRequested) {
                return { failed: true };
            }
            const message = localize('coverage.runner.failed', 'Coverage runner failed: {0}', String(error));
            errors.push(message);
            return { failed: true, error: message };
        }
    }

    private async currentCTestResultsPath(driver: CMakeDriver): Promise<string | undefined> {
        const tagFile = path.join(driver.binaryDir, 'Testing', 'TAG');
        if (!await fs.exists(tagFile)) {
            return undefined;
        }
        const tag = (await fs.readFile(tagFile)).toString().split('\n')[0].trim();
        return tag ? path.join(driver.binaryDir, 'Testing', tag, 'Test.xml') : undefined;
    }

    private testResultsAnalysis(testResult: Test, test: vscode.TestItem, returnCode: number, run: vscode.TestRun) {
        let foundTestResult = false;
        let havefailures = false;
        let duration: number | undefined;
        const testName = testResult.name;
        if (testName === test.id) {
            foundTestResult = true;
            const durationStr = testResult.measurements.get("Execution Time")?.value;
            duration = durationStr ? parseFloat(durationStr) * 1000 : undefined;
        }

        let output = testResult.output;
        // https://code.visualstudio.com/api/extension-guides/testing#test-output
        output = util.normalizeCRLF(output);
        if (test.uri && test.range) {
            run.appendOutput(output, new vscode.Location(test.uri, test.range.end), test);
        } else {
            run.appendOutput(output, undefined, test);
        }

        if (testResult.status !== 'passed' && !havefailures) {
            const failureDurationStr = testResult.measurements.get("Execution Time")?.value;
            const failureDuration = failureDurationStr ? parseFloat(failureDurationStr) * 1000 : undefined;
            const exitCode = testResult.measurements.get("Exit Value")?.value;
            const exitStatus = testResult.measurements.get("Exit Code")?.value;
            const completionStatus = testResult.measurements.get("Completion Status")?.value;

            // A test can replace its "Completion Status" by printing <CTestDetails>...</CTestDetails>, so a
            // skip reason only means CTest skipped the test when it also reports the test as "notrun".
            let skipped = false;
            if (testResult.status === 'notrun'
                && (completionStatus === SKIP_REGEX_COMPLETION_STATUS
                    || completionStatus?.startsWith(SKIP_RETURN_CODE_COMPLETION_STATUS_PREFIX)
                    || completionStatus === DISABLED_COMPLETION_STATUS)) {
                run.skipped(test);
                skipped = true;
            } else if (exitCode !== undefined) {
                this.ctestFailed(
                    test,
                    run,
                    new vscode.TestMessage(getTestFailureMessage(testName, output, exitCode, exitStatus)),
                    failureDuration
                );
            } else if (completionStatus !== undefined) {
                this.ctestErrored(
                    test,
                    run,
                    new vscode.TestMessage(localize('test.failed.with.completion.status', 'Test {0} failed with completion status "{1}".', testName, completionStatus))
                );
            } else {
                this.ctestErrored(
                    test,
                    run,
                    new vscode.TestMessage(localize('test.failed', 'Test {0} failed. Please check output for more information.', testName))
                );
            }

            havefailures = true;
            // A skipped/disabled test is not a failure and must not taint the overall run
            // result (issue #4267).
            if (!skipped) {
                returnCode = -1;
            }
        }
        if (!foundTestResult && !havefailures) {
            this.ctestFailed(test, run, new vscode.TestMessage(localize('test.results.not.found', 'Test results not found.')));

            havefailures = true;
            returnCode = -1;
        }

        if (!havefailures) {
            run.passed(test, duration);
        }
        return returnCode;
    }

    private async runCTestImpl(driver: CMakeDriver, ctestPath: string, ctestArgs: string[], cancellationToken: vscode.CancellationToken, _customizedTask: boolean = false, consumer?: proc.CommandConsumer): Promise<CTestResults | undefined> {
        const child = driver.executeCommand(
            ctestPath, ctestArgs,
            ((consumer) ? consumer : new CTestOutputLogger()),
            { environment: await driver.getCTestCommandEnvironment(), cwd: driver.binaryDir });

        const cancellationHandler = cancellationToken.onCancellationRequested(async () => {
            if (child.child) {
                await util.termProc(child.child);
            }
            log.info(localize('ctest.run.cancelled', 'CTest run was cancelled'));
        });

        const res = await child.result;

        // Dispose of the cancellation handler so that it doesn't get sticky for other tests.
        cancellationHandler?.dispose();

        if (res.retc === null) {
            log.info(localize('ctest.run.terminated', 'CTest run was terminated'));
        } else {
            log.info(localize('ctest.finished.with.code', 'CTest finished with return code {0}', res.retc));
        }

        const tagFile = path.join(driver.binaryDir, 'Testing', 'TAG');
        const tag = (await fs.exists(tagFile)) ? (await fs.readFile(tagFile)).toString().split('\n')[0].trim() : null;
        const tagDir = tag ? path.join(driver.binaryDir, 'Testing', tag) : null;
        const resultsFile = tagDir ? path.join(tagDir, 'Test.xml') : null;
        if (resultsFile && await fs.exists(resultsFile)) {
            // TODO: Should we handle the case where resultsFiles doesn't exist?
            console.assert(tagDir);
            return readTestResultsFile(resultsFile);
        }

        return undefined;
    }

    /**
     * Builds a map from normalized executable paths to source file information
     * by looking at the code model content from the CMake driver.
     */
    private buildExecutableToSourcesMap(codeModelContent: CodeModelContent | null): Map<string, { sourceDir: string; sources: string[] }> {
        const map = new Map<string, { sourceDir: string; sources: string[] }>();
        if (!codeModelContent) {
            return map;
        }
        for (const config of codeModelContent.configurations) {
            for (const project of config.projects) {
                for (const target of project.targets) {
                    if (target.artifacts && target.fileGroups && target.sourceDirectory) {
                        // Collect compilable (non-generated) source files from file groups
                        const sources: string[] = [];
                        for (const fg of target.fileGroups) {
                            if (fg.language && !fg.isGenerated && fg.sources) {
                                sources.push(...fg.sources);
                            }
                        }
                        if (sources.length > 0) {
                            for (const artifact of target.artifacts) {
                                const normalizedArtifact = util.platformNormalizePath(artifact);
                                map.set(normalizedArtifact, { sourceDir: target.sourceDirectory, sources });
                            }
                        }
                    }
                }
            }
        }
        return map;
    }

    /**
     * Resolves the source file and line number for a single CTest test entry.
     * Uses a 4-step priority:
     *  1) DEF_SOURCE_LINE test property (written by CMake's `gtest_discover_tests()`)
     *  2) A matching test-case declaration in the sources of the test executable (doctest, Catch2, ...)
     *  3) The first source of the test executable, from the code model
     *  4) Backtrace graph (falls back to CMakeLists.txt)
     *
     * `declarationCache` is shared by all tests of one discovery run so that no source file is read more than once.
     */
    private resolveTestSourceLocation(
        test: CTestInfo['tests'][0],
        executableToSources: Map<string, { sourceDir: string; sources: string[] }> | undefined,
        backtraceGraph: CTestInfo['backtraceGraph'] | undefined,
        declarationCache: TestCaseDeclarationCache
    ): { file?: string; line?: number } {
        let file: string | undefined;
        let line: number | undefined;

        // 1. Use DEF_SOURCE_LINE CMake test property
        const defSourceLineProperty = test.properties?.filter(p => p.name === "DEF_SOURCE_LINE")[0];
        if (defSourceLineProperty && defSourceLineProperty.value && typeof defSourceLineProperty.value === 'string') {
            const match = defSourceLineProperty.value.match(/(.*):(\d+)/);
            if (match && match[1] && match[2]) {
                file = match[1];
                line = parseInt(match[2]);
                if (isNaN(line)) {
                    line = undefined;
                    file = undefined;
                }
            }
        }

        // 2. Look for the test's declaration in the sources of its executable
        if (!file) {
            const declaration = this.tryResolveTestSourceFromExecutableSources(test, executableToSources, declarationCache);
            if (declaration) {
                return declaration;
            }
        }

        // 3. Match test executable to CMake target sources
        if (!file && test.command && test.command.length > 0 && executableToSources) {
            const testExe = util.platformNormalizePath(test.command[0]);
            const targetInfo = executableToSources.get(testExe);
            if (targetInfo && targetInfo.sources.length > 0) {
                file = path.resolve(targetInfo.sourceDir, targetInfo.sources[0]);
                line = 1;
            }
        }

        // 4. Backtrace graph (falls back to CMakeLists.txt)
        if (!file && backtraceGraph) {
            const nodes = backtraceGraph.nodes;
            if (test.backtrace !== undefined && nodes[test.backtrace] !== undefined) {
                let node = nodes[test.backtrace];
                while (node.parent !== undefined && nodes[node.parent].command !== undefined) {
                    node = nodes[node.parent];
                }
                file = backtraceGraph.files[node.file];
                line = node.line;
            }
        }

        // For doctest and similar frameworks, CTest may only resolve the source file
        // and default the line to 1. If we have a concrete source file, try to find a
        // matching TEST_CASE("name") declaration in that file so each test gets its own range.
        if (file && (line === undefined || line === 1)) {
            line = findTestCaseDeclaration(declarationCache.inFile(file), test.name)?.line ?? line;
        }

        return { file, line };
    }

    private tryResolveTestSourceFromExecutableSources(
        test: CTestInfo['tests'][0],
        executableToSources: Map<string, { sourceDir: string; sources: string[] }> | undefined,
        declarationCache: TestCaseDeclarationCache
    ): { file: string; line: number } | undefined {
        if (!test.command || test.command.length === 0 || !executableToSources) {
            return undefined;
        }

        const testExe = util.platformNormalizePath(test.command[0]);
        const targetInfo = executableToSources.get(testExe);
        if (!targetInfo) {
            return undefined;
        }

        const declaration = findTestCaseDeclaration(declarationCache.inSourcesOf(testExe, targetInfo), test.name);
        return declaration ? { file: declaration.file, line: declaration.line } : undefined;
    }

    private createTestItemAndSuiteTree(testName: string, testExplorerRoot: vscode.TestItem, initializedTestExplorer: vscode.TestController, uri?: vscode.Uri): TestAndParentSuite {
        let parentSuiteItem = testExplorerRoot;
        let testLabel = testName;

        function limited_split(regexString: string, subject: string, maxCount: number): string[] {
            if (maxCount === 0) {
                maxCount = Number.MAX_SAFE_INTEGER;
            }
            const delimiterRegExp = new RegExp(regexString, 'g');
            const parts = [];
            let lastStart = 0;
            while (parts.length < maxCount) {
                const match = delimiterRegExp.exec(subject);
                if (match === null) { // Remove match.indices check
                    break;
                }

                parts.push(subject.substring(lastStart, match.index!));
                lastStart = match.index! + match[0].length;
            }

            parts.push(subject.substring(lastStart));
            return parts;
        }

        // If a suite delimiter is set, create a suite tree
        if (this.ws.config.testSuiteDelimiter) {
            const parts = limited_split(this.ws.config.testSuiteDelimiter, testName, this.ws.config.testSuiteDelimiterMaxOccurrence);
            testLabel = parts.pop() || testName; // The last part is the test label

            // Create a suite item for each suite ID part if it doesn't exist yet at that tree level
            for (const suiteId of parts) {
                let suiteItem = parentSuiteItem.children.get(suiteId);
                if (!suiteItem) {
                    suiteItem = initializedTestExplorer.createTestItem(suiteId, suiteId);
                    parentSuiteItem.children.add(suiteItem);
                }
                parentSuiteItem = suiteItem;
            }
        }
        const existing = parentSuiteItem.children.get(testName);
        let testItem: vscode.TestItem;
        if (existing && existing.uri?.toString() === uri?.toString()) {
            testItem = existing;
            if (testItem.label !== testLabel) {
                testItem.label = testLabel;
            }
        } else {
            // Create or recreate testItem if the uri is stale or it does not already exist
            testItem = initializedTestExplorer.createTestItem(testName, testLabel, uri);
        }
        return { test: testItem, parentSuite: parentSuiteItem };
    }

    async refreshTestsInTestExplorer(driver: CMakeDriver, ctestArgs: string[] | undefined, testType: TestsType): Promise<void> {
        const sourceDir = util.platformNormalizePath(driver.sourceDir);

        const initializedTestExplorer = this.ensureTestExplorerInitialized();
        const testExplorerRoot = initializedTestExplorer.items.get(sourceDir);
        if (!testExplorerRoot) {
            log.error(localize('folder.not.found.in.test.explorer', 'Folder is not found in Test Explorer: {0}', sourceDir));
            return;
        }

        // Keep track of all currently active test ids to remove the invalid ones afterwards
        const activeTestIDs = new Set<string>();

        if (!ctestArgs) {
            // Happens when testPreset is not selected
            const testItem = initializedTestExplorer.createTestItem(testPresetRequired, localize('test.preset.required', 'Select a test preset to discover tests'));
            testExplorerRoot.children.replace([testItem]);
            return;
        }

        if (testType === "LegacyCTest" && this.legacyTests !== undefined) {
            // Legacy CTest tests
            for (const test of this.legacyTests) {
                testExplorerRoot.children.add(initializedTestExplorer.createTestItem(test.name, test.name));
                activeTestIDs.add(test.name);
            }
        } else if (testType === "CTestInfo" && this.tests !== undefined) {
            if (this.tests && this.tests.kind === 'ctestInfo') {
                // Build a map from executable paths to source files using the code model
                const executableToSources = this.buildExecutableToSourcesMap(driver.codeModelContent);
                const declarationCache = new TestCaseDeclarationCache();

                this.tests.tests.forEach(test => {
                    const { file: testDefFile, line: testDefLine } = this.resolveTestSourceLocation(test, executableToSources, this.tests!.backtraceGraph, declarationCache);

                    const testAndParentSuite = this.createTestItemAndSuiteTree(test.name, testExplorerRoot, initializedTestExplorer, testDefFile ? vscode.Uri.file(testDefFile) : undefined);
                    const testItem = testAndParentSuite.test;
                    const parentSuiteItem = testAndParentSuite.parentSuite;

                    if (testDefLine !== undefined) {
                        testItem.range = new vscode.Range(new vscode.Position(testDefLine - 1, 0), new vscode.Position(testDefLine - 1, 0));
                    } else {
                        testItem.range = undefined;
                    }

                    const testTags: vscode.TestTag[] = [];
                    if (test.properties) {
                        for (const property of test.properties) {
                            if (property.name === "LABELS") {
                                if (util.isString(property.value)) {
                                    testTags.push(new vscode.TestTag(property.value));
                                } else {
                                    testTags.push(...property.value.map(v => new vscode.TestTag(v)));
                                }
                            }
                        }
                    }

                    if (testTags.length !== 0) {
                        testItem.tags = [...testItem.tags, ...testTags];
                    }
                    parentSuiteItem.children.add(testItem);
                    activeTestIDs.add(testItem.id);
                });
            };
        }

        const removeDeletedTests = (collection: vscode.TestItemCollection) => {
            collection.forEach((item: vscode.TestItem, collection: vscode.TestItemCollection) => {
                if (item.children.size > 0) {
                    removeDeletedTests(item.children);
                }
                if (item.children.size === 0 && !activeTestIDs.has(item.id)) {
                    collection.delete(item.id);
                }
            });
        };

        removeDeletedTests(testExplorerRoot.children);
    }

    /**
     * Extracts test information from CMake. If it doesn't hit an error when executing, it will update the tests using the given handler.
     * @param driver Driver to execute cmake with.
     * @param ctestPath Path to the ctest executable.
     * @param ctestArgs Arguments to pass to ctest. This will include the -N or --show-only=json-v1 argument based on the cmake version.
     * @param updateTests Callback to update the tests. Using a callback allows us to handle both the legacy CTest format and the new CTestInfo format.
     * @returns The exit code of the ctest command.
     */
    async extractTestsCommand(driver: CMakeDriver, ctestPath: string, ctestArgs: string[], updateTests: (result: proc.ExecutionResult) => Promise<void>): Promise<number> {
        const result = await driver.executeCommand(ctestPath, ctestArgs, undefined, { cwd: driver.binaryDir, silent: true, environment: await driver.getCTestCommandEnvironment() }).result;
        if (result.retc !== 0) {
            // There was an error running CTest. Odd...
            log.error(localize('ctest.error', 'There was an error running ctest to determine available test executables'));
            return result.retc || -3;
        }

        await updateTests(result);
        return 0;
    }

    /**
     * Refreshes our cached list of tests and updates the test explorer (if enabled).
     * @brief Refresh the list of CTest tests
     * @returns 0 when successful
     */
    async refreshTests(driver: CMakeDriver): Promise<number> {
        const refreshTestExplorer = driver.config.testExplorerIntegrationEnabled && !(util.isTestMode() && !util.overrideTestModeForTestExplorer());

        // TODO: There's no way to mark tests as outdated now.
        const ctestFile = path.join(driver.binaryDir, 'CTestTestfile.cmake');
        if (!(await fs.exists(ctestFile))) {
            this.testingEnabled = false;
            return -1;
        }
        this.testingEnabled = true;

        const ctestpath = await this.ws.getCTestPath(driver.cmakePathFromPreset);
        if (ctestpath === null) {
            log.info(localize('ctest.path.not.set', 'CTest path is not set'));
            return -2;
        }

        const ctestArgs = await this.getCTestArgs(driver);

        // The difference between the following two branches is dependent on the cmake version.
        // first branch is for CMake versions < 3.14, second branch is for CMake versions >= 3.14
        // The branches are needed because test information is provided in different formats.
        if (!driver.cmake.version || util.versionLess(driver.cmake.version, { major: 3, minor: 14, patch: 0 })) {
            return this.extractTestsCommand(driver, ctestpath, ['-N', ...(ctestArgs ?? [])], async (result) => {
                const tests = result.stdout?.split('\n')
                    .map(l => l.trim())
                    .filter(l => /^Test\s*#(\d+):\s(.*)/.test(l))
                    .map(l => /^Test\s*#(\d+):\s(.*)/.exec(l)!)
                    .map(([, id, tname]) => ({ id: parseInt(id!), name: tname! })) ?? [];

                this.legacyTests = tests;

                if (refreshTestExplorer && this.legacyTests) {
                    await this.refreshTestsInTestExplorer(driver, ctestArgs, "LegacyCTest");
                }
            });
        } else {
            return this.extractTestsCommand(driver, ctestpath, ['--show-only=json-v1', ...(ctestArgs ?? [])], async (result) => {
                try {
                    this.tests = JSON.parse(result.stdout.slice(result.stdout.indexOf("{"))) ?? undefined;
                } catch {
                    this.tests = undefined;
                }

                if (refreshTestExplorer && this.tests) {
                    await this.refreshTestsInTestExplorer(driver, ctestArgs, "CTestInfo");
                }
            });
        }
    }

    getTestNames(): string[] | undefined {
        // Prefer the new CTestInfo format if available, this is the case for CMake 3.14 and later.
        if (this.tests !== undefined) {
            return this.tests.tests.map(test => test.name);
        } else if (this.legacyTests !== undefined) {
            return this.legacyTests.map(test => test.name);
        }

        return undefined;
    }

    /**
     * Returns all leaf test names for a specific project (sourceDir) from the test explorer tree.
     * In multi-project workspaces, this ensures the superset used for regex computation
     * contains only tests belonging to the correct project, avoiding overly broad matches.
     */
    private getTestNamesForSourceDir(sourceDir: string): string[] | undefined {
        if (!testExplorer) {
            return this.getTestNames();
        }
        const normalizedSourceDir = util.platformNormalizePath(sourceDir);
        const projectRoot = testExplorer.items.get(normalizedSourceDir);
        if (!projectRoot) {
            return this.getTestNames();
        }
        const names: string[] = [];
        const collectLeafNames = (item: vscode.TestItem) => {
            if (item.children.size === 0) {
                names.push(item.id);
            } else {
                item.children.forEach(child => collectLeafNames(child));
            }
        };
        projectRoot.children.forEach(child => collectLeafNames(child));
        return names.length > 0 ? names : this.getTestNames();
    }

    /**
     * Returns test information suitable for the project outline view.
     * Each entry maps a test name to its executable path and optionally
     * the resolved source file path for click-to-navigate.
     */
    getTestsForOutline(codeModelContent?: CodeModelContent | null): { name: string; executablePath: string; sourceFilePath?: string; sourceFileLine?: number }[] {
        if (this.tests) {
            const executableToSources = codeModelContent ? this.buildExecutableToSourcesMap(codeModelContent) : undefined;
            const declarationCache = new TestCaseDeclarationCache();

            function hasCommand(arr: CTestInfo['tests'][0]): arr is (CTestInfo['tests'][0] & { command: string[] }) {
                return !!arr.command?.length;
            }

            return this.tests.tests
                .filter(hasCommand)
                .map(test => {
                    const { file: sourceFilePath, line: sourceFileLine } = this.resolveTestSourceLocation(test, executableToSources, this.tests!.backtraceGraph, declarationCache);

                    return {
                        name: test.name,
                        executablePath: test.command[0],
                        sourceFilePath,
                        sourceFileLine
                    };
                });
        }
        return [];
    }

    /**
     * Returns the executable path, arguments, working directory, and environment for a given test name.
     * Used by cmakeProject to auto-generate debug configurations without requiring launch.json.
     */
    getTestInfo(testName: string): { program: string; args: string[]; workingDirectory: string; environment: { [key: string]: string } } | undefined {
        const program = this.testProgram(testName);
        if (!program) {
            return undefined;
        }
        return {
            program,
            args: this.testArgs(testName),
            workingDirectory: this.testWorkingDirectory(testName),
            environment: this.testEnvironment(testName)
        };
    }

    clearTests(driver: CMakeDriver) {
        // NOTE: We expect the testExplorer to be undefined when the cmake.ctest.testExplorerIntegrationEnabled is disabled.
        if (!testExplorer) {
            return;
        }
        const sourceDir = util.platformNormalizePath(driver.sourceDir);
        const testExplorerRoot = testExplorer.items.get(sourceDir);
        if (!testExplorerRoot) {
            log.error(localize('folder.not.found.in.test.explorer', 'Folder is not found in Test Explorer: {0}', sourceDir));
            return;
        }
        testExplorerRoot.children.replace([]);
    }

    /**
     * Filters out duplicate tests, i.e., both the parent and child are requested
     */
    private uniqueTests(tests: readonly vscode.TestItem[]): vscode.TestItem[] {
        const parents = new Set<string>();
        tests.forEach(t => {
            if (!t.parent) {
                parents.add(t.id);
            }
        });
        const uniqueTests: vscode.TestItem[] = [];
        tests.forEach(t => {
            if (!t.parent || !parents.has(t.parent.id)) {
                uniqueTests.push(t);
            }
        });
        return uniqueTests;
    }

    /**
     * This function checks if tests require test presets already have a test preset selected.
     * Check is done by looking for magic test item testPresetRequired. When test preset is not selected, there will
     * be one and only one such test item under that folder.
     * When test preset is not selected, this function will prompt for test preset selection. Changing test preset triggers
     * test explorer refresh.
     *
     * Returns false if any test preset wasn't selected already. This means either test explorer is going to be refreshed,
     * or user cancelled the selection. So we shouldn't proceed in most cases.
     */
    private async checkTestPreset(tests: vscode.TestItem[]): Promise<boolean> {
        let presetMayChange = false;
        for (const test of tests) {
            if (test.id === testPresetRequired) {
                const folder = this.getTestRootFolder(test);
                const project = await this.projectController?.getProjectForFolder(folder);
                if (!project) {
                    log.error(localize('no.project.found', 'No project found for folder {0}', folder));
                    return false;
                }
                await vscode.commands.executeCommand('cmake.selectTestPreset', project.workspaceFolder);
                presetMayChange = true;
            }
        }

        if (presetMayChange) {
            return false;
        }
        return true;
    }

    private async handleCoverageOnProjects(run: vscode.TestRun, projectCoverageConfigs: ProjectCoverageConfig[]): Promise<boolean> {
        // Currently only LCOV coverage info files are supported
        let succeeded = true;
        for (const projectCoverageConfig of projectCoverageConfigs) {
            if (projectCoverageConfig.coverageInfoFiles.length === 0) {
                log.warning(localize('test.noCoverageInfoFiles', 'No coverage info files for CMake project {0}. No coverage data will be analyzed for this project.', projectCoverageConfig.project.sourceDir));
                continue;
            }
            try {
                const expandedCoverageInfoFiles = await Promise.all(projectCoverageConfig.coverageInfoFiles.map(async (coverageInfoFile: string) => expandString(coverageInfoFile, projectCoverageConfig.driver.expansionOptions)));
                const runner = projectCoverageConfig.driver.config.coverageRunner;
                await handleCoverageInfoFiles(run, expandedCoverageInfoFiles, this.coverageData, runner !== null && runner !== undefined);
            } catch (error) {
                if (projectCoverageConfig.driver.config.coverageRunner === null || projectCoverageConfig.driver.config.coverageRunner === undefined) {
                    throw error;
                }
                const message = localize('coverage.output.failed', 'Could not process coverage output: {0}', String(error));
                log.error(message);
                run.appendOutput(util.normalizeCRLF(message) + '\r\n');
                void vscode.window.showErrorMessage(message);
                succeeded = false;
            }
        }
        return succeeded;
    }

    private async coverageCTestHelper(tests: vscode.TestItem[], run: vscode.TestRun, cancellation: vscode.CancellationToken): Promise<number> {
        const projectRoots = new Set<string>();
        for (const test of tests) {
            projectRoots.add(this.getTestRootFolder(test));
        }

        const projectCoverageConfigs: ProjectCoverageConfig[] = [];
        for (const folder of projectRoots) {
            const project = await this.projectController?.getProjectForFolder(folder);
            if (project) {
                const driver = await project.getCMakeDriverInstance();
                if (driver) {
                    projectCoverageConfigs.push({
                        project: project, driver: driver, preRunCoverageTarget: driver.config.preRunCoverageTarget, postRunCoverageTarget: driver.config.postRunCoverageTarget, coverageInfoFiles: driver.config.coverageInfoFiles
                    });
                }
            }
        }

        for (const projectCoverageConfig of projectCoverageConfigs) {
            if (projectCoverageConfig.preRunCoverageTarget) {
                log.info(localize('test.buildingPreRunCoverageTarget', 'Building the preRunCoverageTarget for project {0} before running tests with coverage.', projectCoverageConfig.project.sourceDir));
                const rc = await projectCoverageConfig.project.build([projectCoverageConfig.preRunCoverageTarget]);
                if (rc.exitCode !== 0) {
                    log.error(localize('test.preRunCoverageTargetFailure', 'Building the preRunCoverageTarget \'{0}\' on project in {1} failed. Skipping running tests.', projectCoverageConfig.preRunCoverageTarget, projectCoverageConfig.project.sourceDir));
                    // Note: the caller (runTestHandler) owns run.end() via its finally block.
                    return rc.exitCode;
                }
            }
        }
        const coverageErrors = new Map<string, string[]>();
        const runResult = await this.runCTestHelper(tests, run, cancellation, undefined, undefined, undefined, false, undefined, undefined, RunCTestHelperEntryPoint.TestExplorer, coverageErrors);
        if (cancellation.isCancellationRequested && projectCoverageConfigs.some(config => config.driver.config.coverageRunner !== null && config.driver.config.coverageRunner !== undefined)) {
            return -1;
        }
        const messages = [...coverageErrors.values()].flat();
        if (messages.length > 0) {
            const message = messages.join('\n');
            log.error(message);
            run.appendOutput(util.normalizeCRLF(message) + '\r\n');
            void vscode.window.showErrorMessage(message);
        }
        const successfulProjects = projectCoverageConfigs.filter(config => !(coverageErrors.get(config.driver.sourceDir)?.length));
        for (const projectCoverageConfig of successfulProjects) {
            if (projectCoverageConfig.postRunCoverageTarget) {
                log.info(localize('test.buildingPostRunCoverageTarget', 'Building the postRunCoverageTarget \'{0}\' for project {1} after the tests have run with coverage.', projectCoverageConfig.postRunCoverageTarget, projectCoverageConfig.project.sourceDir));
                const rc = await projectCoverageConfig.project.build([projectCoverageConfig.postRunCoverageTarget]);
                if (rc.exitCode !== 0) {
                    log.error(localize('test.postRunCoverageTargetFailure', 'Building target postRunCoverageTarget on project in {0} failed. Skipping handling of coverage data.', projectCoverageConfig.project.sourceDir));
                    return rc.exitCode;
                }
            }
        }

        const outputSucceeded = await this.handleCoverageOnProjects(run, successfulProjects);
        return messages.length > 0 || !outputSucceeded ? -1 : runResult.exitCode;
    }

    private async runTestHandler(request: vscode.TestRunRequest, cancellation: vscode.CancellationToken, isCoverageRun = false) {
        // NOTE: We expect the testExplorer to be undefined when the cmake.ctest.testExplorerIntegrationEnabled is disabled.
        if (!testExplorer) {
            return;
        }

        // Helper to collect all leaf tests from a list of test items (suites or tests)
        function flattenTests(items: readonly vscode.TestItem[]): vscode.TestItem[] {
            const result: vscode.TestItem[] = [];
            function collect(item: vscode.TestItem) {
                if (item.children.size === 0) {
                    result.push(item);
                } else {
                    item.children.forEach(collect);
                }
            }
            items.forEach(collect);
            return result;
        }

        // Expand suites in include and exclude to all their leaf tests
        const requestedTests = request.include
            ? flattenTests(request.include)
            : this.testItemCollectionToArray(testExplorer.items).flatMap(item => flattenTests([item]));
        const excludeTests = request.exclude ? flattenTests(request.exclude) : [];
        const excludeSet = new Set(excludeTests.map(item => item.id));

        const filteredRequestedTests = requestedTests.filter(test => !excludeSet.has(test.id));
        const tests = this.uniqueTests(filteredRequestedTests);

        if (!await this.checkTestPreset(tests)) {
            return;
        }

        const run = testExplorer.createTestRun(request);
        try {
            this.ctestsEnqueued(tests, run);
            const buildSucceeded = await this.buildTests(tests, run);
            if (buildSucceeded) {
                if (isCoverageRun) {
                    await this.coverageCTestHelper(tests, run, cancellation);

                } else {
                    await this.runCTestHelper(tests, run, cancellation, undefined, undefined, undefined, false, undefined, undefined, RunCTestHelperEntryPoint.TestExplorer);
                }
            } else {
                log.info(localize('test.skip.run.build.failure', "Not running tests due to build failure."));
            }
        } catch (e) {
            log.error(localize('ctest.run.failed', 'Running tests failed: {0}', (e as Error)?.message ?? String(e)));
        } finally {
            // Always finalize the run so the Test Explorer spinner clears even if a step above throws.
            run.end();
        }
    };

    private async debugCTestHelper(tests: vscode.TestItem[], run: vscode.TestRun, cancellation: vscode.CancellationToken, useLaunchJson: boolean = true): Promise<number> {
        let returnCode: number = 0;

        if (!await this.checkTestPreset(tests)) {
            return -2;
        }

        for (const test of tests) {
            if (cancellation && cancellation.isCancellationRequested) {
                run.skipped(test);
                continue;
            }

            const folder = this.getTestRootFolder(test);
            const project = await this.projectController?.getProjectForFolder(folder);
            if (!project) {
                this.ctestErrored(test, run, { message: localize('no.project.found', 'No project found for folder {0}', folder) });
                continue;
            }

            if (test.children.size > 0) {
                // Shouldn't reach here now, but not hard to write so keeping it in case we want to have more complicated test hierarchies
                const children = this.testItemCollectionToArray(test.children);
                if (await this.debugCTestHelper(children, run, cancellation, useLaunchJson)) {
                    returnCode = -1;
                }
            } else {
                run.started(test);

                // Re-check the setting each iteration so mid-run changes are honored
                const shouldBypassQuickPick = !useLaunchJson || this.ws.config.ctestNeverDebugTestsWithLaunchConfiguration === true;

                if (!shouldBypassQuickPick) {
                    // Determine the workspace folder for this test's project
                    const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project.folderPath));

                    // Build the unified quick pick: "Debug without launch configuration" + any launch configs
                    const debugWithoutLaunchConfig: ConfigItem = {
                        label: localize('debug.without.launch.config', 'Debug without launch configuration'),
                        config: undefined as any,
                        detail: '',
                        picked: true
                    };

                    const launchConfigs = workspaceFolder ? this.getLaunchConfigs(workspaceFolder) : [];

                    let selectedLaunchConfig: ConfigItem | undefined;

                    if (launchConfigs.length === 0) {
                        // No launch configs available — go directly to path A (debug without launch config)
                        selectedLaunchConfig = undefined;
                    } else {
                        // Check if cmake.ctest.debugLaunchTarget auto-selects a config
                        if (this.ws.config.ctestDebugLaunchTarget) {
                            const autoSelected = launchConfigs.find(x => x.label === this.ws.config.ctestDebugLaunchTarget);
                            if (autoSelected) {
                                selectedLaunchConfig = autoSelected;
                            }
                        }

                        if (!selectedLaunchConfig) {
                            const allItems: ConfigItem[] = [debugWithoutLaunchConfig, ...launchConfigs];
                            const chosen = await vscode.window.showQuickPick(allItems, {
                                placeHolder: localize('choose.debug.method', 'Choose how to debug the test.')
                            });
                            if (!chosen) {
                                // User cancelled — skip this test
                                run.skipped(test);
                                continue;
                            }
                            if (chosen !== debugWithoutLaunchConfig) {
                                selectedLaunchConfig = chosen;
                            }
                        }
                    }

                    if (selectedLaunchConfig) {
                        // Path B: debug with the selected launch configuration
                        if (workspaceFolder) {
                            await this.debugCTestImpl(workspaceFolder, test.id, cancellation, selectedLaunchConfig);
                        }
                    } else {
                        // Path A: debug without launch configuration
                        // Prompt to set the workspace setting if it hasn't been set yet (fire concurrently with debug session)
                        this.promptNeverDebugWithLaunch();
                        await this.debugWithoutLaunchConfig(project, test.id, cancellation);
                    }
                } else {
                    // Path A: debug without launch configuration (bypassed quick pick)
                    await this.debugWithoutLaunchConfig(project, test.id, cancellation);
                }

                // We have no way to get the result, so just mark it as skipped
                run.skipped(test);
            }
        }
        return returnCode;
    }

    private async debugWithoutLaunchConfig(project: CMakeProject, testId: string, cancellation: vscode.CancellationToken): Promise<void> {
        const session = await project.debugCTest(testId);
        if (session) {
            await new Promise<void>(resolve => {
                const disposable = vscode.debug.onDidTerminateDebugSession((s: vscode.DebugSession) => {
                    if (s.id === session.id) {
                        disposable.dispose();
                        resolve();
                    }
                });
                cancellation.onCancellationRequested(() => {
                    void vscode.debug.stopDebugging(session);
                });
            });
        }
    }

    private promptNeverDebugWithLaunch(): void {
        // Key by workspace identity: .code-workspace file for multi-root, or first folder for single-folder
        const workspaceKey = vscode.workspace.workspaceFile?.toString()
            ?? vscode.workspace.workspaceFolders?.[0]?.uri.toString()
            ?? '';

        // Only prompt if we haven't prompted for this workspace this session
        if (promptedNeverDebugWithLaunchWorkspaces.has(workspaceKey)) {
            return;
        }

        const inspection = vscode.workspace.getConfiguration('cmake.ctest', this.ws.folder?.uri).inspect<boolean>('neverDebugTestsWithLaunchConfiguration');
        const workspaceValue = inspection?.workspaceValue ?? inspection?.workspaceFolderValue;

        if (workspaceValue !== undefined) {
            // Already explicitly set in workspace — don't prompt
            return;
        }

        promptedNeverDebugWithLaunchWorkspaces.add(workspaceKey);

        const yes = localize('yes', 'Yes');
        const no = localize('no', 'No');
        void vscode.window.showInformationMessage(
            localize('never.debug.with.launch.prompt', 'Would you like to always debug tests without a launch configuration in this workspace?'),
            yes,
            no
        ).then(async (choice) => {
            if (choice === yes) {
                await vscode.workspace.getConfiguration('cmake.ctest', this.ws.folder?.uri).update('neverDebugTestsWithLaunchConfiguration', true, vscode.ConfigurationTarget.WorkspaceFolder);
            } else if (choice === no) {
                await vscode.workspace.getConfiguration('cmake.ctest', this.ws.folder?.uri).update('neverDebugTestsWithLaunchConfiguration', false, vscode.ConfigurationTarget.WorkspaceFolder);
            }
            // If dismissed, leave as null — don't prompt again this session
        });
    }

    private testProgram(testName: string): string {
        if (this.tests) {
            for (const test of this.tests.tests) {
                if (test.name === testName) {
                    return test.command?.[0] ?? '';
                }
            }
        } else if (this.legacyTests) {
            for (const test of this.legacyTests) {
                if (test.name === testName) {
                    return test.name;
                }
            }
        }
        return '';
    }

    private testWorkingDirectory(testName: string): string {
        const property = this.tests?.tests
            .find(test => test.name === testName)?.properties
            ?.find(prop => prop.name === 'WORKING_DIRECTORY');

        if (typeof (property?.value) === 'string') {
            return property.value;
        }
        return '';
    }

    private testArgs(testName: string): string[] {
        if (this.tests) {
            for (const test of this.tests.tests) {
                if (test.name === testName) {
                    return test.command?.slice(1) ?? [];
                }
            }
        }
        return [];
    }

    /**
     * Returns the ENVIRONMENT property from the CTest test properties for the given test.
     * CTest stores environment as `["KEY=VALUE", ...]`; this returns `{ KEY: "VALUE", ... }`.
     */
    private testEnvironment(testName: string): { [key: string]: string } {
        const env: { [key: string]: string } = {};
        const property = this.tests?.tests
            .find(test => test.name === testName)?.properties
            ?.find(prop => prop.name === 'ENVIRONMENT');

        if (property) {
            const entries = Array.isArray(property.value) ? property.value : [property.value];
            for (const entry of entries) {
                const eqIndex = entry.indexOf('=');
                if (eqIndex !== -1) {
                    const name = entry.substring(0, eqIndex);
                    const value = entry.substring(eqIndex + 1);
                    env[name] = value;
                }
            }
        }
        return env;
    }

    private replaceAllInObject<T>(obj: any, str: string, replace: string): T {
        const regex = new RegExp(util.escapeStringForRegex(str), 'g');
        if (util.isString(obj)) {
            obj = obj.replace(regex, replace);
        } else if (util.isArray(obj)) {
            for (let i = 0; i < obj.length; i++) {
                obj[i] = this.replaceAllInObject(obj[i], str, replace);
            }
        } else if (typeof obj === 'object') {
            for (const key of Object.keys(obj)) {
                obj[key] = this.replaceAllInObject(obj[key], str, replace);
            }
        }
        return obj;
    }

    private replaceArrayItems(obj: any, str: string, replace: string[]) {
        if (util.isArray(obj) && obj.length !== 0) {
            const result: any[] = [];
            for (let i = 0; i < obj.length; i++) {
                if (util.isArray(obj[i]) || typeof obj[i] === 'object') {
                    result.push(this.replaceArrayItems(obj[i], str, replace));
                } else if (util.isString(obj[i])) {
                    const replacedItem = this.replaceArrayItemsHelper(obj[i] as string, str, replace);
                    if (util.isArray(replacedItem)) {
                        result.push(...replacedItem);
                    } else {
                        result.push(replacedItem);
                    }
                } else {
                    result.push(obj[i]);
                }
            }
            return result;
        }
        if (typeof obj === 'object') {
            for (const key of Object.keys(obj)) {
                obj[key] = this.replaceArrayItems(obj[key], str, replace);
            }
            return obj;
        }
        return obj;
    }

    private replaceArrayItemsHelper(orig: string, str: string, replace: string[]): string | string[] {
        if (orig === str) {
            return replace;
        }
        return orig;
    }

    /**
     * Recursively replaces a string value that exactly matches `str` with an arbitrary replacement value.
     * Used for replacing placeholders like `${cmake.testEnvironment}` with an array of objects.
     */
    private replaceValueInObject<T>(obj: any, str: string, replace: any): T {
        if (util.isString(obj) && obj === str) {
            return replace;
        } else if (util.isArray(obj)) {
            for (let i = 0; i < obj.length; i++) {
                obj[i] = this.replaceValueInObject(obj[i], str, replace);
            }
        } else if (typeof obj === 'object' && obj !== null) {
            for (const key of Object.keys(obj)) {
                obj[key] = this.replaceValueInObject(obj[key], str, replace);
            }
        }
        return obj;
    }

    private getLaunchConfigs(workspaceFolder: vscode.WorkspaceFolder): ConfigItem[] {
        // Use inspect() to read configs from each scope separately, avoiding the
        // duplicates that get() produces when it merges all scopes together.
        const launchConfig = vscode.workspace.getConfiguration('launch', workspaceFolder.uri);
        const inspected = launchConfig.inspect<vscode.DebugConfiguration[]>('configurations');

        let allConfigItems: ConfigItem[] = [];

        // Folder-level configs (from .vscode/launch.json)
        if (inspected?.workspaceFolderValue) {
            allConfigItems = inspected.workspaceFolderValue.map(config => ({
                label: config.name, config, folder: workspaceFolder, detail: workspaceFolder.uri.fsPath
            }));
        }

        // Workspace-level configs (from .code-workspace file)
        if (inspected?.workspaceValue && vscode.workspace.workspaceFile) {
            allConfigItems = allConfigItems.concat(inspected.workspaceValue.map(config => ({
                label: config.name, config, detail: vscode.workspace.workspaceFile!.fsPath
            })));
        }

        return allConfigItems;
    }

    /**
     * The `${cmake.testProgram}`, `${cmake.testArgs}`, `${cmake.testWorkingDirectory}` and
     * `${cmake.testEnvironment}` placeholders are not real VS Code variables; they are only
     * meaningful for a specific CTest test. This returns true if the given launch configuration
     * references any of them.
     */
    public static configReferencesTestPlaceholders(config: vscode.DebugConfiguration): boolean {
        const marker = '${cmake.test';
        const scan = (value: unknown): boolean => {
            if (typeof value === 'string') {
                return value.includes(marker);
            }
            if (Array.isArray(value)) {
                return value.some(scan);
            }
            if (value && typeof value === 'object') {
                return Object.values(value as Record<string, unknown>).some(scan);
            }
            return false;
        };
        return scan(config);
    }

    /**
     * Substitute the `${cmake.test*}` placeholders in a launch configuration for the given test.
     */
    private applyTestPlaceholderSubstitutions(config: vscode.DebugConfiguration, testName: string): vscode.DebugConfiguration {
        config = this.replaceAllInObject<vscode.DebugConfiguration>(config, '${cmake.testProgram}', this.testProgram(testName));
        config = this.replaceAllInObject<vscode.DebugConfiguration>(config, '${cmake.testWorkingDirectory}', this.testWorkingDirectory(testName));

        // Replace cmake.testArgs wrapped in quotes, like `"${command:cmake.testArgs}"`, without any spaces in between,
        // since we need to replace the quotes as well.
        config = this.replaceArrayItems(config, '${cmake.testArgs}', this.testArgs(testName)) as vscode.DebugConfiguration;

        // Replace cmake.testEnvironment with the test's ENVIRONMENT property as an array of { name, value } objects.
        const testEnv = this.testEnvironment(testName);
        const testEnvArray = Object.entries(testEnv).map(([name, value]) => ({ name, value }));
        config = this.replaceValueInObject<vscode.DebugConfiguration>(config, '${cmake.testEnvironment}', testEnvArray);
        return config;
    }

    /**
     * Resolve the `${cmake.test*}` placeholders in a launch configuration that is started directly
     * from the Run and Debug view (i.e., via F5) rather than from the Test Explorer. Because that
     * entry point has no associated test, the user is prompted to pick one of the discovered CTest
     * tests. Returns the substituted configuration, or `undefined` to abort the launch (no tests
     * were found, or the user cancelled the pick).
     */
    public async resolveLaunchConfigurationForTest(config: vscode.DebugConfiguration, driver: CMakeDriver | null): Promise<vscode.DebugConfiguration | undefined> {
        if (!CTestDriver.configReferencesTestPlaceholders(config)) {
            return config;
        }

        // Refresh from the driver so that this.tests carries the full CTest information (in
        // particular each test's `command`, which is what ${cmake.testProgram} resolves to). The
        // Test Explorer may have only populated a lighter-weight view, so we cannot rely on
        // getTestNames() alone having usable program paths.
        if (driver) {
            await this.refreshTests(driver);
        }

        const testNames = this.getTestNames();
        log.debug(localize('ctest.launch.discovered.tests', 'CTest launch resolver discovered {0} test(s).', String(testNames?.length ?? 0)));
        if (testNames === undefined || testNames.length === 0) {
            void vscode.window.showErrorMessage(localize('ctest.launch.no.tests', 'This launch configuration resolves to a specific CTest test, but no tests were found. Configure and build your project so tests are discovered, then try again (or start debugging a test from the Test Explorer).'));
            return undefined;
        }

        let testName: string | undefined;
        if (testNames.length === 1) {
            testName = testNames[0];
        } else {
            testName = await vscode.window.showQuickPick(testNames.sort(), { placeHolder: localize('ctest.launch.pick.test', 'Select the CTest test to debug') });
        }

        if (testName === undefined) {
            return undefined;
        }

        const program = this.testProgram(testName);
        log.debug(localize('ctest.launch.resolved.program', 'CTest launch resolver resolved test \'{0}\' to program \'{1}\'.', testName, program));
        if (!program) {
            void vscode.window.showErrorMessage(localize('ctest.launch.no.program', 'Could not determine the executable for CTest test \'{0}\'. Build the test\'s target, then try again.', testName));
            return undefined;
        }

        return this.applyTestPlaceholderSubstitutions(config, testName);
    }

    private async debugCTestImpl(workspaceFolder: vscode.WorkspaceFolder, testName: string, cancellation: vscode.CancellationToken, preSelectedConfig?: ConfigItem): Promise<void> {
        const magicValue = sessionNum++;
        let chosenConfig: ConfigItem | undefined = preSelectedConfig;

        if (!chosenConfig) {
            const allConfigItems = this.getLaunchConfigs(workspaceFolder);
            if (allConfigItems.length === 0) {
                log.error(localize('no.launch.config', 'No launch configurations found.'));
                return;
            }

            if (allConfigItems.length === 1) {
                chosenConfig = allConfigItems[0];
            }
            if (!chosenConfig && this.ws.config.ctestDebugLaunchTarget) {
                chosenConfig = allConfigItems.find(x => x.label === this.ws.config.ctestDebugLaunchTarget);
            }

            if (!chosenConfig) {
                // TODO: we can remember the last choice once the CMake side panel work is done
                const chosen = await vscode.window.showQuickPick(allConfigItems, { placeHolder: localize('choose.launch.config', 'Choose a launch configuration to debug the test with.') });
                if (chosen) {
                    chosenConfig = chosen;
                } else {
                    return;
                }
            }
        }

        // Commands can't be used to replace array (i.e., args); and both test program and test args requires folder and
        // test name as parameters, which means one launch config for each test. So replacing them here is a better way.
        chosenConfig.config = this.applyTestPlaceholderSubstitutions(chosenConfig.config, testName);

        // Identify the session we started
        chosenConfig.config[magicKey] = magicValue;
        let onDidStartDebugSession: vscode.Disposable | undefined;
        let onDidTerminateDebugSession: vscode.Disposable | undefined;
        let sessionId: string | undefined;
        const started = new Promise<vscode.DebugSession>(resolve => {
            onDidStartDebugSession = vscode.debug.onDidStartDebugSession((session: vscode.DebugSession) => {
                if (session.configuration[magicKey] === magicValue) {
                    sessionId = session.id;
                    resolve(session);
                }
            });
        });

        const terminated = new Promise<void>(resolve => {
            onDidTerminateDebugSession = vscode.debug.onDidTerminateDebugSession((session: vscode.DebugSession) => {
                if (session.id === sessionId) {
                    resolve();
                }
            });
        }).finally(() => {
            log.info('debugSessionTerminated');
        });

        const debugStarted = await vscode.debug.startDebugging(chosenConfig.folder, chosenConfig.config!);
        if (debugStarted) {
            const session = await started;
            if (session) {
                cancellation.onCancellationRequested(() => {
                    void vscode.debug.stopDebugging(session);
                });
            }
            await terminated;
            if (onDidStartDebugSession) {
                onDidStartDebugSession.dispose();
            }
            if (onDidTerminateDebugSession) {
                onDidTerminateDebugSession.dispose();
            }
        }
    }

    private async debugTestHandler(request: vscode.TestRunRequest, cancellation: vscode.CancellationToken, useLaunchJson: boolean = true) {
        // NOTE: We expect the testExplorer to be undefined when the cmake.ctest.testExplorerIntegrationEnabled is disabled.
        if (!testExplorer) {
            return;
        }

        const requestedTests = request.include || this.testItemCollectionToArray(testExplorer.items);
        const tests = this.uniqueTests(requestedTests);

        const run = testExplorer.createTestRun(request);
        try {
            this.ctestsEnqueued(tests, run);
            const buildSucceeded = await this.buildTests(tests, run);
            if (buildSucceeded) {
                await this.debugCTestHelper(tests, run, cancellation, useLaunchJson);
            } else {
                log.info(localize('test.skip.debug.build.failure', "Not debugging tests due to build failure."));
            }
        } catch (e) {
            log.error(localize('ctest.run.failed', 'Running tests failed: {0}', (e as Error)?.message ?? String(e)));
        } finally {
            // Always finalize the run so the Test Explorer spinner clears even if a step above throws.
            run.end();
        }
    };

    private getTestRootFolder(test: vscode.TestItem): string {
        let currentTestItem = test;
        while (currentTestItem.parent !== undefined) {
            currentTestItem = currentTestItem.parent;
        }
        return currentTestItem.id;
    }

    /**
     * Determine and build all targets needed to rebuild the selected TestItems. Returns a false if anything goes
     * wrong, and returns an early success if build-before-run is disabled.
     */
    private async buildTests(tests: vscode.TestItem[], run: vscode.TestRun): Promise<boolean> {
        // If buildBeforeRun is set to false, we skip the build step
        if (!this.ws.config.buildBeforeRun) {
            return true;
        }

        const foundTarget = new Map<CMakeProject, Map<string, vscode.TestItem[]>>();
        for (const test of tests) {
            if (!await this.getTestTargets(test, foundTarget, run)) {
                return false;
            }
        }

        return this.buildTestTargets(foundTarget, run);
    }

    /**
     * Given the TestItem, determine the owning CMakeProject and build targets to build the tests. If the given
     * TestItem is a suite, then recurse. Information is passed back through the foundTarget parameter. A failure to
     * identify the project of the test will result in a ctest error and a false value being returned.
     */
    private async getTestTargets(test: vscode.TestItem, foundTarget: Map<CMakeProject, Map<string, vscode.TestItem[]>>, run: vscode.TestRun): Promise<boolean> {
        if (test.children.size > 0) {
            const children = this.testItemCollectionToArray(test.children);
            for (const child of children) {
                if (!await this.getTestTargets(child, foundTarget, run)) {
                    return false;
                }
            }
        } else {
            const folder = this.getTestRootFolder(test);
            const project = await this.projectController?.getProjectForFolder(folder);
            if (!project) {
                this.ctestErrored(test, run, { message: localize('no.project.found', 'No project found for folder {0}', folder) });
                return false;
            }
            // Every project in a multi-root workspace shares one Test Explorer, so the driver handling this run can
            // belong to a different project than the test. Read the program from the driver that discovered the test.
            const testProgram = project.cTestController.testProgram(test.id);
            if (!testProgram) {
                this.ctestErrored(test, run, { message: localize('test.program.not.found', 'Could not determine the test program for test {0}', test.id) });
                return false;
            }
            if (!foundTarget.has(project)) {
                foundTarget.set(project, new Map<string, vscode.TestItem[]>([[testProgram, [test]]]));
            } else {
                const prj = foundTarget.get(project)!;
                if (!prj.has(testProgram)) {
                    prj.set(testProgram, [test]);
                } else {
                    prj.get(testProgram)!.push(test);
                }
            }
        }
        return true;
    }

    /**
     * Build the targets provided in foundTarget. CMake will be invoked once per CMakeProject for efficiency. On error,
     * the associated tests will be flagged with a ctest error and a false value will be returned.
     */
    private async buildTestTargets(foundTarget: Map<CMakeProject, Map<string, vscode.TestItem[]>>, run: vscode.TestRun): Promise<boolean> {
        let overallSuccess = true;
        for (const [project, targets] of foundTarget) {
            // Precompute a lookup map from normalized executable path to target name, excluding install targets
            const execPathToName = this.executableTargetNamesByPath(await project.executableTargets);
            const accumulatedTestList: vscode.TestItem[] = [];
            const accumulatedTargets: string[] = [];
            let success: boolean = true;
            for (const [targetPath, testList] of targets) {
                const normalizedTargetPath = util.platformNormalizePath(targetPath);
                const targetName = execPathToName.get(normalizedTargetPath);
                if (targetName) {
                    accumulatedTargets.push(targetName);
                } else {
                    // Test command is not a known CMake executable target (e.g. python, mpiexec, cmake -E).
                    // Skip it from the targeted build list — it doesn't need to be built by CMake.
                    log.info(localize('test.target.not.resolved', 'Test program \'{0}\' is not a known CMake executable target; skipping from build.', targetPath));
                }
                accumulatedTestList.push(...testList);
            }
            if (accumulatedTargets.length === 0) {
                // No CMake targets to build — all tests use non-CMake commands.
                continue;
            }
            try {
                if (extensionManager !== undefined && extensionManager !== null) {
                    extensionManager.cleanOutputChannel();
                }
                const buildResult = await project.build(accumulatedTargets, false, false);
                if (buildResult.exitCode !== 0) {
                    log.error(localize('build.targets.failed.with.code', 'Building targets [{0}] failed with exit code {1}.', accumulatedTargets.join(', '), buildResult.exitCode));
                    success = false;
                }
            } catch (e) {
                log.error(localize('build.targets.threw', 'Building targets [{0}] threw an error: {1}', accumulatedTargets.join(', '), (e as Error)?.message ?? String(e)));
                success = false;
            }
            if (!success) {
                overallSuccess = false;
                accumulatedTestList.forEach(test => {
                    this.ctestErrored(test, run, { message: localize('build.failed', 'Build failed') });
                });
            }
        };
        return overallSuccess;
    }

    /**
     * Build a lookup from normalized executable output path to CMake target name, excluding install targets.
     */
    private executableTargetNamesByPath(executableTargets: ExecutableTarget[]): Map<string, string> {
        const execPathToName = new Map<string, string>();
        for (const target of executableTargets) {
            if (!target.isInstallTarget) {
                execPathToName.set(util.platformNormalizePath(target.path), target.name);
            }
        }
        return execPathToName;
    }

    /**
     * Resolve the CMake executable target(s) that must be built to run the given tests — the same mapping used by
     * buildTestTargets (test program path -> executableTargets name, install targets skipped). Test programs that
     * are not known CMake executable targets (e.g. python, cmake -E, or a nested ctest build-and-test) are skipped,
     * so callers can fall back to the default build target for those.
     */
    public getTestBuildTargets(testNames: string[], executableTargets: ExecutableTarget[]): string[] {
        const execPathToName = this.executableTargetNamesByPath(executableTargets);
        const targets = new Set<string>();
        for (const testName of testNames) {
            const program = this.testProgram(testName);
            if (!program) {
                continue;
            }
            const targetName = execPathToName.get(util.platformNormalizePath(program));
            if (targetName) {
                targets.add(targetName);
            }
        }
        return [...targets];
    }

    /**
     * Initializes the VS Code Test Controller if it is not already initialized.
     * Should only be called by refreshTests since it adds tests to the controller.
     */
    private ensureTestExplorerInitialized(): vscode.TestController {
        // NOTE: We expect the testExplorer to be undefined when the cmake.ctest.testExplorerIntegrationEnabled is disabled.
        if (!testExplorer) {
            testExplorer = vscode.tests.createTestController('cmake-tools.CTest', 'CTest');

            // Cast to any since this is not supported yet in the API we use.
            (testExplorer as any).refreshHandler = () => vscode.commands.executeCommand('cmake.refreshTestsAll');

            if (this.projectController) {
                for (const project of this.projectController.getAllCMakeProjects()) {
                    const folderPath = util.platformNormalizePath(project.sourceDir);
                    const folderName = path.basename(project.sourceDir);
                    const testItem = testExplorer.createTestItem(folderPath, folderName);
                    testExplorer.items.add(testItem);
                }
            }

            testExplorer.createRunProfile(
                localize('run.tests.profile', 'Run Tests'),
                vscode.TestRunProfileKind.Run,
                (request: vscode.TestRunRequest, cancellation: vscode.CancellationToken) => this.runTestHandler(request, cancellation),
                true
            );
            testExplorer.createRunProfile(
                localize('run.tests.with.coverage.profile', 'Run Tests with Coverage'),
                vscode.TestRunProfileKind.Coverage,
                (request: vscode.TestRunRequest, cancellation: vscode.CancellationToken) => this.runTestHandler(request, cancellation, true),
                true
            ).loadDetailedCoverage = async (_, fileCoverage) => this.coverageData.get(fileCoverage) ?? [];
            testExplorer.createRunProfile(
                localize('debug.tests.profile', 'Debug Tests'),
                vscode.TestRunProfileKind.Debug,
                (request: vscode.TestRunRequest, cancellation: vscode.CancellationToken) => {
                    if (request.include === undefined) {
                        return this.debugTestHandler(request, cancellation, true);
                    }

                    // Try to find the specific test controller, if we hit any errors, fall back to the default test handler.
                    // There are cases where our assumptions about include and uri are incorrect, so we need to handle those.
                    try {
                        const testProject = this.projectController!.getAllCMakeProjects().filter(
                            project => request.include![0].uri!.fsPath.includes(project.folderPath)
                        );
                        return testProject![0].cTestController.debugTestHandler(request, cancellation, true);
                    } catch (e) {
                        return this.debugTestHandler(request, cancellation, true);
                    }
                },
                true
            );

        }
        return testExplorer;
    }

    addTestExplorerRoot(folder: string) {
        // NOTE: We expect the testExplorer to be undefined when the cmake.ctest.testExplorerIntegrationEnabled is disabled.
        if (!testExplorer) {
            return;
        }

        const normalizedFolder = util.platformNormalizePath(folder);
        testExplorer.items.add(testExplorer.createTestItem(normalizedFolder, normalizedFolder));
    }

    removeTestExplorerRoot(folder: string) {
        // NOTE: We expect the testExplorer to be undefined when the cmake.ctest.testExplorerIntegrationEnabled is disabled.
        if (!testExplorer) {
            return;
        }

        const normalizedFolder = util.platformNormalizePath(folder);
        testExplorer.items.delete(normalizedFolder);
    }

    /**
     * If returning false, the test explorer is not available, and refreshTests can be called to construct it.
     * Since there's no way to reveal the explorer itself, this function reveals the first test in the test explorer.
     */
    async revealTestExplorer(): Promise<boolean> {
        // NOTE: We expect the testExplorer to be undefined when the cmake.ctest.testExplorerIntegrationEnabled is disabled.
        if (!testExplorer) {
            return false;
        }

        const tests = this.testItemCollectionToArray(testExplorer.items);
        if (tests.length === 0) {
            return false;
        }

        await vscode.commands.executeCommand('vscode.revealTestInExplorer', tests[0]);
        return true;
    }
}

// Only have one instance of the test controller
let testExplorer: vscode.TestController | undefined;

export function deIntegrateTestExplorer(): void {
    if (testExplorer) {
        testExplorer.dispose();
        testExplorer = undefined;
    }
}

/**
 * Resolves the `${cmake.test*}` placeholders in third-party debugger launch configurations (e.g.,
 * cppdbg, cppvsdbg, lldb) when they are started directly from the Run and Debug view (F5), so users
 * are not required to launch such configurations exclusively from the Test Explorer. When a
 * placeholder is present but no test context exists, the user is prompted to choose one of the
 * discovered CTest tests. Configurations that do not reference these placeholders (including those
 * already substituted by the Test Explorer flow) are returned unchanged.
 */
export class CTestLaunchConfigurationProvider implements vscode.DebugConfigurationProvider {
    constructor(private readonly projectController: ProjectController) {}

    async resolveDebugConfiguration(folder: vscode.WorkspaceFolder | undefined, debugConfiguration: vscode.DebugConfiguration, _token?: vscode.CancellationToken): Promise<vscode.DebugConfiguration | undefined | null> {
        const referencesPlaceholders = CTestDriver.configReferencesTestPlaceholders(debugConfiguration);
        if (!referencesPlaceholders) {
            return debugConfiguration;
        }
        log.debug(localize('ctest.launch.resolve.invoked', 'CTest launch resolver invoked for debug type \'{0}\'.', debugConfiguration.type));

        try {
            const project = folder
                ? await this.projectController.getProjectForFolder(folder.uri.fsPath)
                : this.projectController.getActiveCMakeProject();

            if (!project) {
                void vscode.window.showErrorMessage(localize('ctest.launch.no.project', 'Cannot resolve the CTest program for this launch configuration because no CMake project is associated with it.'));
                return undefined;
            }

            return await project.resolveCTestLaunchConfiguration(debugConfiguration);
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            log.error(localize('ctest.launch.resolve.failed', 'Failed to resolve the CTest launch configuration: {0}', message), e instanceof Error ? (e.stack ?? '') : '');
            void vscode.window.showErrorMessage(localize('ctest.launch.resolve.failed', 'Failed to resolve the CTest launch configuration: {0}', message));
            return undefined;
        }
    }
}
