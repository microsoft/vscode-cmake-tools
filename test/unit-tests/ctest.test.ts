import { CTestDriver, readTestResultsFile, searchOutputForFailures, getMinimalRegexFragments, getTestFailureMessage } from "@cmt/ctest";
import { CodeModelContent } from "@cmt/drivers/codeModel";
import { expect, getTestResourceFilePath } from "@test/util";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import { Range, TestMessage, Uri } from "vscode";

suite('CTest test', () => {
    test('CTest discovery uses the selected test preset environment', async () => {
        const presetEnvironment = { CMAKE_TOOLS_TEST_ENV: 'preset-value' };
        let executionOptions: { environment?: Record<string, string | undefined>; cwd?: string; silent?: boolean } | undefined;
        let testsUpdated = false;
        const driver = {
            binaryDir: 'build',
            async getCTestCommandEnvironment() {
                return presetEnvironment;
            },
            executeCommand(_command: string, _args: string[], _consumer: unknown, options: typeof executionOptions) {
                executionOptions = options;
                return { result: Promise.resolve({ retc: 0, stdout: '', stderr: '' }) };
            }
        };
        const ctestDriver = new CTestDriver({} as any);

        const result = await ctestDriver.extractTestsCommand(
            driver as any,
            'ctest',
            ['--show-only=json-v1'],
            async () => {
                testsUpdated = true;
            }
        );

        expect(result).to.eq(0);
        expect(testsUpdated).to.eq(true);
        expect(executionOptions?.environment).to.equal(presetEnvironment);
    });

    test('Parse XML test results', async () => {
        const result = await readTestResultsFile(getTestResourceFilePath('TestResults.xml'));
        expect(result!.site.testing.testList.length).to.eq(2);
        expect(result!.site.testing.test[0].name).to.eq('test1');
        expect(result!.site.testing.test[0].status).to.eq('passed');
        expect(result!.site.testing.test[1].name).to.eq('test2');
        expect(result!.site.testing.test[1].status).to.eq('failed');
    });

    test('CTest enabled, but no tests', async () => {
        const result = await readTestResultsFile(getTestResourceFilePath('TestResults2.xml'));
        expect(result!.site.testing.testList.length).to.eq(0);
        expect(result!.site.testing.test.length).to.eq(0);
    });

    test('Bad test results file', async () => {
        const result = await readTestResultsFile(getTestResourceFilePath('TestCMakeCache.txt'));
        expect(result).to.eq(undefined);
    });

    test('Parse results with compressed output and missing/empty measurements (robustness)', async () => {
        const result = await readTestResultsFile(getTestResourceFilePath('TestResults3.xml'));
        // A single test lacking a <Measurement> must not throw and wipe ALL results.
        expect(result).to.not.eq(undefined);
        expect(result!.site.testing.test.length).to.eq(3);

        const byName = (name: string) => result!.site.testing.test.find(t => t.name === name)!;

        // base64 + (gzip-labelled) zlib-compressed output decodes correctly (e.g. fmt's large gtest output).
        expect(byName('compressed-test').output).to.eq('Compressed gtest output line 1\nCompressed line 2\n');

        // A "Not Run" test with no <Measurement> yields empty output rather than throwing.
        expect(byName('notrun-test').status).to.eq('notrun');
        expect(byName('notrun-test').output).to.eq('');

        // An empty <Value/> yields empty output.
        expect(byName('empty-output-test').output).to.eq('');
    });

    test('Parse results for a test killed by a signal and name the signal in the failure message', async () => {
        const result = await readTestResultsFile(getTestResourceFilePath('TestResults4.xml'));
        expect(result).to.not.eq(undefined);
        expect(result!.site.testing.test.length).to.eq(2);

        const byName = (name: string) => result!.site.testing.test.find(t => t.name === name)!;

        // CTest records the signal in "Exit Code" and leaves "Exit Value" at 0 for a crashed test.
        const crashed = byName('crashing_test');
        expect(crashed.status).to.eq('failed');
        expect(crashed.measurements.get('Exit Code')?.value).to.eq('SEGFAULT');
        expect(crashed.measurements.get('Exit Value')?.value).to.eq('0');
        expect(crashed.measurements.get('Completion Status')?.value).to.eq('Completed');

        // The message must name the signal instead of claiming the test "failed with exit code 0".
        const crashedMessage = getTestFailureMessage(crashed.name, crashed.output, crashed.measurements.get('Exit Value')!.value, crashed.measurements.get('Exit Code')?.value);
        expect(crashedMessage).to.contain('Test crashing_test failed with SEGFAULT');
        expect(crashedMessage).to.not.contain('exit code 0');

        // An ordinary failure ("Exit Code" is "Failed") keeps reporting the exit value.
        const failed = byName('failing_test');
        expect(failed.measurements.get('Exit Code')?.value).to.eq('Failed');
        const failedMessage = getTestFailureMessage(failed.name, failed.output, failed.measurements.get('Exit Value')!.value, failed.measurements.get('Exit Code')?.value);
        expect(failedMessage).to.contain('Test failing_test failed with exit code 1.');
    });

    test('Failure message falls back to the exit value without a descriptive Exit Code', () => {
        // Older CTest results (and ordinary failures) only carry a numeric exit value.
        expect(getTestFailureMessage('t', '', '2', undefined)).to.contain('Test t failed with exit code 2.');
        expect(getTestFailureMessage('t', '', '2', 'Failed')).to.contain('Test t failed with exit code 2.');
        expect(getTestFailureMessage('t', '', '2', 'Completed')).to.contain('Test t failed with exit code 2.');
        expect(getTestFailureMessage('t', '', '2', '2')).to.contain('Test t failed with exit code 2.');
        expect(getTestFailureMessage('t', '', '0', 'Timeout')).to.contain('Test t failed with Timeout');
        expect(getTestFailureMessage('t', '', '0', 'SEGFAULT')).to.contain('Test t failed with SEGFAULT');
    });

    suite('disabled tests are skipped, not failed (#4267)', () => {
        // A minimal fake vscode.TestItem: no children, no uri/range.
        const makeTestItem = (id: string) => ({ id, uri: undefined, range: undefined, children: { size: 0 } });

        // A fake vscode.TestRun that records which outcome was reported for each test.
        const makeRun = () => {
            const calls = { skipped: [] as string[], passed: [] as string[], errored: [] as string[], failed: [] as string[] };
            const run = {
                appendOutput: () => {},
                skipped: (t: any) => calls.skipped.push(t.id),
                passed: (t: any) => calls.passed.push(t.id),
                errored: (t: any) => calls.errored.push(t.id),
                failed: (t: any) => calls.failed.push(t.id)
            };
            return { run, calls };
        };

        test('CTest reports a disabled test as notrun with completion status "Disabled"', async () => {
            const result = await readTestResultsFile(getTestResourceFilePath('TestResults5.xml'));
            const disabled = result!.site.testing.test.find(t => t.name === 'Suite2.DoesntRun')!;
            expect(disabled.status).to.eq('notrun');
            expect(disabled.measurements.get('Completion Status')?.value).to.eq('Disabled');
        });

        test('A disabled test is marked skipped and does not fail the run', async () => {
            const result = await readTestResultsFile(getTestResourceFilePath('TestResults5.xml'));
            const disabled = result!.site.testing.test.find(t => t.name === 'Suite2.DoesntRun')!;
            const driver = new CTestDriver({} as any);
            const { run, calls } = makeRun();

            const returnCode = (driver as any).testResultsAnalysis(disabled, makeTestItem('Suite2.DoesntRun'), 0, run);

            expect(calls.skipped).to.deep.eq(['Suite2.DoesntRun']);
            expect(calls.errored).to.be.empty;
            expect(calls.failed).to.be.empty;
            expect(calls.passed).to.be.empty;
            // A disabled test must not taint the overall run result.
            expect(returnCode).to.eq(0);
        });

        test('Tests skipped by CTest properties are marked skipped from real XML results', async () => {
            const result = await readTestResultsFile(getTestResourceFilePath('TestResults6.xml'));
            const skippedTests = [
                { name: 'regex_skip', completionStatus: 'SKIP_REGULAR_EXPRESSION_MATCHED' },
                { name: 'return_code_skip', completionStatus: 'SKIP_RETURN_CODE=1' }
            ];
            const driver = new CTestDriver({} as any);

            for (const { name, completionStatus } of skippedTests) {
                const skipped = result!.site.testing.test.find(t => t.name === name)!;
                expect(skipped.status).to.eq('notrun');
                expect(skipped.measurements.get('Completion Status')?.value).to.eq(completionStatus);
                expect(skipped.measurements.has('Exit Value')).to.eq(false);

                const { run, calls } = makeRun();
                const returnCode = (driver as any).testResultsAnalysis(skipped, makeTestItem(name), 0, run);

                expect(calls.skipped).to.deep.eq([name]);
                expect(calls.errored).to.be.empty;
                expect(calls.failed).to.be.empty;
                expect(calls.passed).to.be.empty;
                expect(returnCode).to.eq(0);
            }
        });

        test('A failing test whose CTest details name a skip reason is still reported as failed', async () => {
            // Each test printed <CTestDetails>reason</CTestDetails>, which CTest reports as its "Completion Status".
            const result = await readTestResultsFile(getTestResourceFilePath('TestResults7.xml'));
            const failingTests = [
                { name: 'details_fail_disabled', completionStatus: 'Disabled' },
                { name: 'details_fail_skipcode', completionStatus: 'SKIP_RETURN_CODE=0' },
                { name: 'details_fail_regex', completionStatus: 'SKIP_REGULAR_EXPRESSION_MATCHED' }
            ];
            const driver = new CTestDriver({ config: { ctestFailurePatterns: [] } } as any);

            for (const { name, completionStatus } of failingTests) {
                const failing = result!.site.testing.test.find(t => t.name === name)!;
                expect(failing.status).to.eq('failed');
                expect(failing.measurements.get('Completion Status')?.value).to.eq(completionStatus);
                expect(failing.measurements.get('Exit Value')?.value).to.eq('1');

                const { run, calls } = makeRun();
                const returnCode = (driver as any).testResultsAnalysis(failing, makeTestItem(name), 0, run);

                expect(calls.failed).to.deep.eq([name]);
                expect(calls.skipped).to.be.empty;
                expect(calls.errored).to.be.empty;
                expect(calls.passed).to.be.empty;
                expect(returnCode).to.eq(-1);
            }
        });

        test('A test whose executable CTest cannot find is still reported as errored', async () => {
            const result = await readTestResultsFile(getTestResourceFilePath('TestResults7.xml'));
            const missing = result!.site.testing.test.find(t => t.name === 'missing')!;
            expect(missing.status).to.eq('notrun');
            expect(missing.measurements.get('Completion Status')?.value).to.eq('Unable to find executable');
            const driver = new CTestDriver({} as any);
            const { run, calls } = makeRun();

            const returnCode = (driver as any).testResultsAnalysis(missing, makeTestItem('missing'), 0, run);

            expect(calls.errored).to.deep.eq(['missing']);
            expect(calls.skipped).to.be.empty;
            expect(calls.failed).to.be.empty;
            expect(calls.passed).to.be.empty;
            expect(returnCode).to.eq(-1);
        });

        test('Without the Test Explorer, a failing test whose CTest details say "Disabled" still fails the run', async () => {
            const disabled = (await readTestResultsFile(getTestResourceFilePath('TestResults5.xml')))!.site.testing.test.find(t => t.name === 'Suite2.DoesntRun')!;
            const failing = (await readTestResultsFile(getTestResourceFilePath('TestResults7.xml')))!.site.testing.test.find(t => t.name === 'details_fail_disabled')!;
            const runDirectly = async (test: typeof failing) => {
                const driver = new CTestDriver({ config: { ctestDefaultArgs: [], ctestArgs: [] }, getCTestPath: async () => 'ctest' } as any);
                sinon.stub(driver as any, 'getCTestArgs').resolves([]);
                sinon.stub(driver as any, 'runCTestImpl').resolves({ site: { $: {}, testing: { testList: [test.fullName], test: [test] } } });
                return (await (driver as any).runCTestDirectly({ useCMakePresets: false }, false, undefined)).exitCode;
            };

            // A disabled test does not fail the run (#4267); a failing test only printed "Disabled" as its details.
            expect(await runDirectly(disabled)).to.eq(0);
            expect(await runDirectly(failing)).to.eq(-1);
        });

        test('An ordinary passing test is still reported as passed', async () => {
            const result = await readTestResultsFile(getTestResourceFilePath('TestResults5.xml'));
            const passing = result!.site.testing.test.find(t => t.name === 'Suite1.Test1')!;
            const driver = new CTestDriver({} as any);
            const { run, calls } = makeRun();

            const returnCode = (driver as any).testResultsAnalysis(passing, makeTestItem('Suite1.Test1'), 0, run);

            expect(calls.passed).to.deep.eq(['Suite1.Test1']);
            expect(calls.skipped).to.be.empty;
            expect(calls.errored).to.be.empty;
            expect(calls.failed).to.be.empty;
            expect(returnCode).to.eq(0);
        });
    });

    suite('running a test from another project in a workspace with several folders (#5097)', () => {
        const project2Program = '/project2/build/project2_tests';
        const makeProject2 = () => {
            const driver = new CTestDriver({} as any);
            (driver as any)._tests = { kind: 'ctestInfo', tests: [{ name: 'project2_test_case_1', command: [project2Program] }] };
            return { cTestController: driver };
        };
        const makeLeaf = () => {
            const root = { id: '/project2', parent: undefined, children: { size: 1 } };
            return { id: 'project2_test_case_1', parent: root, uri: undefined, range: undefined, children: { size: 0 } };
        };

        test('reads the test program from the driver of the project that owns the test', async () => {
            const project2 = makeProject2();
            const projectController = { getProjectForFolder: async (folder: string) => folder === '/project2' ? project2 : undefined };
            // project1's driver has no tests of project2, as when it created the shared Test Explorer first
            const project1Driver = new CTestDriver({} as any, projectController as any);
            const leaf = makeLeaf();
            const errored: string[] = [];
            const run = { appendOutput: () => {}, errored: (t: any) => errored.push(t.id) };
            const foundTarget = new Map<any, Map<string, any[]>>();

            const resolved = await (project1Driver as any).getTestTargets(leaf, foundTarget, run);

            expect(resolved).to.equal(true);
            expect(errored).to.deep.equal([]);
            expect(foundTarget.get(project2)?.get(project2Program)).to.deep.equal([leaf]);
        });
    });

    test('Find failure patterns in output', () => {
        const DEFAULT_MESSAGE = 'Test Failed';
        const output =
            '/path/to/file:47: the message\r\n'
            + 'expected wanted this\r\n'
            + 'actual got this\r\n'
            + '/only/required/field::\r\n'
            + '(42) other message: /path/to/other/file\r\n'
            + 'actually got one thing\r\n'
            + 'but wanted another\r\n';
        const results = searchOutputForFailures([
            {
                regexp: /(.*):(\d*): ?(.*)(?:\nexpected (.*))?(?:\nactual (.*))?/.source,
                expected: 4,
                actual: 5
            },
            {
                regexp: /\((\d*)\) ([^:]*):\s(.*)\nactually got (.*)\nbut wanted (.*)/.source,
                file: 3,
                message: 2,
                line: 1,
                actual: 4,
                expected: 5
            }
        ], output);
        expect(results.length).to.eq(3);
        const [result1, result2, result3] = results;
        assertMessageFields(result1, '/path/to/file', 46, 0, 'the message', 'wanted this', 'got this');
        assertMessageFields(result2, '/only/required/field', 0, 0, DEFAULT_MESSAGE, undefined, undefined);
        assertMessageFields(result3, '/path/to/other/file', 41, 0, 'other message', 'another', 'one thing');

        const result4 = searchOutputForFailures(/(.*):(\d+):/.source, output)[0];
        assertMessageFields(result4, '/path/to/file', 46, 0, DEFAULT_MESSAGE, undefined, undefined);

        const results2 = searchOutputForFailures([
            /\/only(.*)::/.source,
            /(.*):(\d+): (.*)/.source
        ], output);
        expect(results2.length).to.eq(2);
        const [result5, result6] = results2;
        assertMessageFields(result5, '/required/field', 0, 0, DEFAULT_MESSAGE, undefined, undefined);
        assertMessageFields(result6, '/path/to/file', 46, 0, 'the message', undefined, undefined);
    });

    test('Find GoogleTest failure patterns in output', () => {
        // Default patterns from package.json
        const defaultPatterns = [
            { regexp: '(.*?):(\\d+): *(?:error: *)(.*)' },
            { regexp: '(.*?)\\((\\d+)\\): *(?:error: *)(.*)' },
            { regexp: '(.*?):(\\d+): *(Failure.*)' }
        ];

        // GoogleTest failure format
        const gtestOutput = '/path/to/TestFile.cpp:135: Failure\nValue of: expr\n  Actual: true\nExpected: false\n';
        const gtestResults = searchOutputForFailures(defaultPatterns, gtestOutput);
        expect(gtestResults.length).to.eq(1);
        assertMessageFields(gtestResults[0], '/path/to/TestFile.cpp', 134, 0, 'Failure', undefined, undefined);

        // GCC/Clang error format still works (no regression)
        const gccOutput = '/path/to/file.cpp:10: error: undefined reference\n';
        const gccResults = searchOutputForFailures(defaultPatterns, gccOutput);
        expect(gccResults.length).to.eq(1);
        assertMessageFields(gccResults[0], '/path/to/file.cpp', 9, 0, 'undefined reference', undefined, undefined);

        // MSVC error format still works (no regression)
        const msvcOutput = '/project/file.cpp(20): error: something went wrong\n';
        const msvcResults = searchOutputForFailures(defaultPatterns, msvcOutput);
        expect(msvcResults.length).to.eq(1);
        assertMessageFields(msvcResults[0], '/project/file.cpp', 19, 0, 'something went wrong', undefined, undefined);

        // Lines without "Failure" or "error:" should not match
        const noMatchOutput = '[ RUN      ] MyTest.TestCase\n[  PASSED  ] 1 test.\n';
        const noMatchResults = searchOutputForFailures(defaultPatterns, noMatchOutput);
        expect(noMatchResults.length).to.eq(0);
    });

    function assertMessageFields(
        tm: TestMessage,
        file: string, line: number, column: number, message: string,
        expected: string | undefined, actual: string | undefined
    ): void {
        expect(tm.message).to.eq(message);
        expect(tm.location?.uri.path).to.eq(file);
        expect(tm.location?.range.start.line).to.eq(line);
        expect(tm.location?.range.start.character).to.eq(column);
        expect(tm.expectedOutput).to.eq(expected);
        expect(tm.actualOutput).to.eq(actual);
    }

    suite('getMinimalRegexFragments', () => {
        test('no targets', () => {
            const result = getMinimalRegexFragments(['A', 'B', 'C'], []);
            expect(result).to.deep.eq([]);
        });

        test('no forbidden strings', () => {
            const result = getMinimalRegexFragments(['A', 'B', 'C'], ['A', 'B', 'C']);
            expect(result).to.deep.eq(['^.']);
        });

        test('unique prefixes map correctly', () => {
            const superset = ['Test1', 'Test2', 'OtherTest'];
            // Target is a unique subset
            const result = getMinimalRegexFragments(superset, ['Test1', 'OtherTest']);
            // Test1 -> T e s t 1 (at '1', no other forbidden string shares this prefix since Test2 diverges at 1)
            // OtherTest -> O (matches nothing forbidden immediately)
            // wait, forbidden is ['Test2']
            // For 'Test1': prefix 'Test1' -> forbidden count 0. Wait, 'T' matches 'Test2', 'e', 's', 't', '1'. 'Test1' is the prefix!
            expect(result.length).to.eq(2);
            expect(result).to.include('^Test1');
            expect(result).to.include('^O');
        });

        test('swallowed target case (prefix of forbidden string)', () => {
            const superset = ['Test', 'Test.1', 'Test.2'];
            const targets = ['Test'];
            // Since 'Test' is a prefix of 'Test.1', it never finds a prefix that has forbiddenCount 0.
            // It parses all characters of 'Test' and then uses an end anchor.
            const result = getMinimalRegexFragments(superset, targets);
            expect(result).to.deep.eq(['^Test$']);
        });

        test('handles regex special characters properly', () => {
            const superset = ['Test[A]', 'Test[B]'];
            const targets = ['Test[A]'];
            // Forbidden is ['Test[B]']
            // 'Test[' is shared. 'Test[A' is unique.
            const result = getMinimalRegexFragments(superset, targets);
            expect(result).to.deep.eq(['^Test\\[A']);
        });

        test('removes redundant fragments', () => {
            // Targets: ['A', 'AB']
            // Forbidden: ['B']
            // 'A' -> 'A', AB -> 'A'
            // "A" covers "AB", so "AB" is redundant.
            const result = getMinimalRegexFragments(['A', 'AB', 'B'], ['A', 'AB']);
            // forbidden: 'B'. root has 'B'.
            // 'A' char 'A' -> forbidden 0 -> 'A'
            // 'AB' char 'A' -> forbidden 0 -> 'A'
            // result ['^A']
            expect(result).to.deep.eq(['^A']);
        });

        test('complex edge cases: nested suites, swallowed prefixes, special characters', () => {
            const superset = [
                'Suite',            // Target: gets swallowed by prefix sharing with forbidden
                'Suite.Test1',      // Target: logically nested
                'Suite.Test2',      // Target: logically nested
                'Suite.Test3',      // Forbidden
                'OtherSuite.Test1', // Target
                'OtherSuite.Test2', // Target
                'O[ther]',          // Forbidden: share 'O' prefix
                'A+B.Test',         // Target: gets swallowed + special chars
                'A+B.Test2'         // Forbidden
            ];

            const targets = [
                'Suite',
                'Suite.Test1',
                'Suite.Test2',
                'OtherSuite.Test1',
                'OtherSuite.Test2',
                'A+B.Test'
            ];

            const result = getMinimalRegexFragments(superset, targets);

            expect(result).to.have.members([
                '^Suite$',
                '^Suite\\.Test1',
                '^Suite\\.Test2',
                '^Ot',
                '^A\\+B\\.Test$'
            ]);
            expect(result.length).to.eq(5);
        });

        test('empty superset falls back to exact anchored matches (does not run all tests)', () => {
            // When the full set of tests is unknown (empty superset), a specific target must
            // not collapse to a match-everything regex; otherwise a single-test run (e.g. from
            // the inline CodeLens) would execute the entire suite.
            const result = getMinimalRegexFragments([], ['alpha']);
            expect(result).to.deep.eq(['^alpha$']);
        });

        test('empty superset exact-matches each of multiple targets', () => {
            const result = getMinimalRegexFragments([], ['alpha', 'beta']);
            expect(result).to.have.members(['^alpha$', '^beta$']);
        });

        test('empty superset escapes regex special characters', () => {
            const result = getMinimalRegexFragments([], ['A+B.Test']);
            expect(result).to.deep.eq(['^A\\+B\\.Test$']);
        });
    });

    suite('test source location resolution (#5093)', () => {
        // The sources of one test executable: a GoogleTest file, which declares no TEST_CASE, and two
        // doctest-style files. They are real files in a temporary directory so that the resolver reads them.
        const sources = ['gtest_a.cpp', 'doctest_b.cpp', 'doctest_c.cpp'];
        let sourceDir: string;
        let executable: string;
        let codeModel: CodeModelContent;

        setup(() => {
            sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-ctest-sources-'));
            fs.writeFileSync(path.join(sourceDir, 'gtest_a.cpp'), '#include <gtest/gtest.h>\nTEST(Suite, A) {}\n');
            fs.writeFileSync(path.join(sourceDir, 'doctest_b.cpp'), '#include <doctest.h>\n\nTEST_CASE("alpha beta") {}\n\nTEST_CASE("gamma") {}\n');
            fs.writeFileSync(path.join(sourceDir, 'doctest_c.cpp'), '#include <doctest.h>\nTEST_CASE("beta") {}\n');
            executable = path.join(sourceDir, 'tests.exe');
            codeModel = {
                configurations: [{
                    name: 'Debug',
                    projects: [{
                        name: 'project',
                        sourceDirectory: sourceDir,
                        targets: [{
                            name: 'tests',
                            type: 'EXECUTABLE',
                            sourceDirectory: sourceDir,
                            artifacts: [executable],
                            fileGroups: [{ language: 'CXX', isGenerated: false, sources }]
                        }]
                    }]
                }]
            };
        });

        teardown(() => {
            sinon.restore();
            fs.rmSync(sourceDir, { recursive: true, force: true });
        });

        // A driver holding the given tests, as `ctest --show-only=json-v1` reports them for the executable.
        const driverWithTests = (tests: { name: string; defSourceLine?: string }[]) => {
            const driver = new CTestDriver({} as any);
            driver.tests = {
                kind: 'ctestInfo',
                version: { major: 1, minor: 0 },
                backtraceGraph: { commands: [], files: [], nodes: [] },
                tests: tests.map(test => ({
                    name: test.name,
                    command: [executable],
                    backtrace: 0,
                    properties: test.defSourceLine ? [{ name: 'DEF_SOURCE_LINE', value: test.defSourceLine }] : []
                }))
            };
            return driver;
        };

        // The number of calls a spied fs function received for files under the temporary source directory.
        const callsForSources = (spy: sinon.SinonSpy) => spy.getCalls().filter(call => String(call.args[0]).startsWith(sourceDir)).length;

        test('DEF_SOURCE_LINE is used as-is, without reading any source file', () => {
            // "gamma" is declared in doctest_b.cpp, but DEF_SOURCE_LINE is authoritative and costs nothing.
            const defSourceLine = `${path.join(sourceDir, 'gtest_a.cpp')}:2`;
            const driver = driverWithTests([{ name: 'gamma', defSourceLine }]);
            const readFileSync = sinon.spy(fs, 'readFileSync');
            const existsSync = sinon.spy(fs, 'existsSync');

            const [gamma] = driver.getTestsForOutline(codeModel);

            expect(gamma.sourceFilePath).to.eq(path.join(sourceDir, 'gtest_a.cpp'));
            expect(gamma.sourceFileLine).to.eq(2);
            expect(callsForSources(readFileSync)).to.eq(0);
            expect(callsForSources(existsSync)).to.eq(0);
        });

        test('the sources of a test executable are read once per discovery, not once per test', () => {
            const driver = driverWithTests([{ name: 'alpha beta' }, { name: 'gamma' }, { name: 'beta' }]);
            const readFileSync = sinon.spy(fs, 'readFileSync');

            const [alphaBeta, gamma, beta] = driver.getTestsForOutline(codeModel);

            expect(alphaBeta.sourceFilePath).to.eq(path.join(sourceDir, 'doctest_b.cpp'));
            expect(alphaBeta.sourceFileLine).to.eq(3);
            expect(gamma.sourceFilePath).to.eq(path.join(sourceDir, 'doctest_b.cpp'));
            expect(gamma.sourceFileLine).to.eq(5);
            expect(beta.sourceFilePath).to.eq(path.join(sourceDir, 'doctest_c.cpp'));
            expect(beta.sourceFileLine).to.eq(2);
            // One read per source file, however many tests the executable has.
            expect(callsForSources(readFileSync)).to.eq(sources.length);
        });

        test('an exact declaration in a later source wins over a partial match in an earlier one', () => {
            // "beta" is contained in "alpha beta" (doctest_b.cpp, earlier in source order), but
            // doctest_c.cpp declares exactly "beta".
            const [beta] = driverWithTests([{ name: 'beta' }]).getTestsForOutline(codeModel);

            expect(beta.sourceFilePath).to.eq(path.join(sourceDir, 'doctest_c.cpp'));
            expect(beta.sourceFileLine).to.eq(2);
        });

        test('a test declared in none of the sources falls back to the first source of its executable', () => {
            const [suiteA] = driverWithTests([{ name: 'Suite.A' }]).getTestsForOutline(codeModel);

            expect(suiteA.sourceFilePath).to.eq(path.join(sourceDir, 'gtest_a.cpp'));
            expect(suiteA.sourceFileLine).to.eq(1);
        });

        test('a DEF_SOURCE_LINE at line 1 is refined to the declaration in that file', () => {
            const defSourceLine = `${path.join(sourceDir, 'doctest_c.cpp')}:1`;
            const readFileSync = sinon.spy(fs, 'readFileSync');

            const [beta] = driverWithTests([{ name: 'beta', defSourceLine }]).getTestsForOutline(codeModel);

            expect(beta.sourceFilePath).to.eq(path.join(sourceDir, 'doctest_c.cpp'));
            expect(beta.sourceFileLine).to.eq(2);
            expect(callsForSources(readFileSync)).to.eq(1);
        });
    });

    test("getTestsForOutline", () => {
        const ctestDriver = new CTestDriver({} as any);
        ctestDriver.tests = {
            backtraceGraph: {
                commands: [],
                files: [],
                nodes: []
            },
            kind: "ctestInfo",
            tests: [
                {
                    name: "a-target_NOT_BUILT",
                    properties: [
                        {
                            name: "WORKING_DIRECTORY",
                            value: "/tmp"
                        }
                    ]
                },
                {
                    command: [
                        "/tmp/another-target",
                        "--gtest_filter=Another.Test"
                    ],
                    name: "Another.Test",
                    properties: [
                        {
                            name: "DEF_SOURCE_LINE",
                            value: "/tmp/src.cpp:42"
                        }
                    ]
                },
                {
                    command: ["/tmp/yet-another-target"],
                    name: "YetAnother.Test"
                },
                {
                    command: [],
                    name: "YetAnother.Test2"
                },
                {
                    name: "no-exe_NOT_BUILT"
                }
            ],
            version: {
                major: 1,
                minor: 0
            }
        };
        expect(ctestDriver.getTestsForOutline()).to.deep.eq([
            {
                name: 'Another.Test',
                executablePath: '/tmp/another-target',
                sourceFilePath: '/tmp/src.cpp',
                sourceFileLine: 42
            },
            {
                name: "YetAnother.Test",
                executablePath: '/tmp/yet-another-target',
                sourceFilePath: undefined,
                sourceFileLine: undefined
            }
        ]);
    });

    suite('Test Explorer build before run', () => {
        async function buildSelection(selectedTests: string[], buildBeforeRun = true, exitCode = 0, defaultTargets?: string[]) {
            const programs = new Map([
                ['direct', path.join('build', 'test-app')],
                ['wrapped', path.join('tools', 'cmake')]
            ]);
            const cTestController = new CTestDriver({} as any);
            (cTestController as any)._tests = {
                kind: 'ctestInfo',
                tests: [
                    { name: 'direct', command: [programs.get('direct')] },
                    { name: 'wrapped', command: [programs.get('wrapped')] },
                    // CTest lists a test without a command until its executable is built.
                    { name: 'notBuilt' }
                ]
            };
            const build = sinon.stub().resolves({ exitCode });
            const project = {
                allTargetName: Promise.resolve('all'),
                build,
                executableTargets: Promise.resolve([{ name: 'test-app', path: programs.get('direct') }]),
                cTestController,
                getDefaultBuildTargets: async () => defaultTargets
            };
            const projectRoot = { id: 'project' };
            const tests = selectedTests.map(id => ({ id, parent: projectRoot, children: { size: 0 } }));
            const run = { errored: sinon.spy() };
            const driver = new CTestDriver(
                { config: { buildBeforeRun } } as any,
                { getProjectForFolder: async () => project } as any
            );
            const succeeded = await (driver as any).buildTests(tests, run);
            return { build, run, succeeded, tests };
        }

        test('builds the project default for a wrapped test', async () => {
            const { build, succeeded } = await buildSelection(['wrapped']);

            expect(succeeded).to.eq(true);
            expect(build.args).to.deep.eq([[undefined, false, false]]);
        });

        test('still builds only the selected executable target for a direct test', async () => {
            const { build } = await buildSelection(['direct']);

            expect(build.args).to.deep.eq([[['test-app'], false, false]]);
        });

        test('builds the pinned target and the directly selected test in a mixed selection', async () => {
            const { build } = await buildSelection(['wrapped', 'direct'], true, 0, ['pinned']);

            expect(build.args).to.deep.eq([[['pinned', 'test-app'], false, false]]);
        });

        test('includes the generator default in a mixed selection when the preset has no targets', async () => {
            const { build } = await buildSelection(['wrapped', 'direct']);

            expect(build.args).to.deep.eq([[['all', 'test-app'], false, false]]);
        });

        const presetsWithEmptyTargets: [string | string[], string[]][] = [
            [[''], ['all', 'test-app']],
            ['', ['all', 'test-app']],
            [['app', ''], ['app', 'test-app']]
        ];
        for (const [presetTargets, expected] of presetsWithEmptyTargets) {
            test(`leaves out the empty target names of a build preset with targets ${JSON.stringify(presetTargets)} in a mixed selection`, async () => {
                // CMakeProject.getDefaultBuildTargets returns the targets of the build preset, and a string as a list of one.
                const { build } = await buildSelection(['wrapped', 'direct'], true, 0, typeof presetTargets === 'string' ? [presetTargets] : presetTargets);

                expect(build.args).to.deep.eq([[expected, false, false]]);
            });
        }

        test('does not build a wrapped test when build-before-run is disabled', async () => {
            const { build, succeeded } = await buildSelection(['wrapped'], false);

            expect(succeeded).to.eq(true);
            expect(build.called).to.eq(false);
        });

        test('builds the project default for a test that CTest lists without a command', async () => {
            const { build, run, succeeded } = await buildSelection(['notBuilt']);

            expect(succeeded).to.eq(true);
            expect(run.errored.called).to.eq(false);
            expect(build.args).to.deep.eq([[undefined, false, false]]);
        });

        test('builds the pinned target and the directly selected test when another test has no command yet', async () => {
            const { build, run } = await buildSelection(['notBuilt', 'direct'], true, 0, ['pinned']);

            expect(run.errored.called).to.eq(false);
            expect(build.args).to.deep.eq([[['pinned', 'test-app'], false, false]]);
        });

        test('does not build a test without a command when build-before-run is disabled', async () => {
            const { build, succeeded } = await buildSelection(['notBuilt'], false);

            expect(succeeded).to.eq(true);
            expect(build.called).to.eq(false);
        });

        test('still reports a test that CTest does not list', async () => {
            const { build, run, succeeded, tests } = await buildSelection(['unknown']);

            expect(succeeded).to.eq(false);
            expect(run.errored.firstCall?.args[0]).to.eq(tests[0]);
            expect(build.called).to.eq(false);
        });

        test('reports a failed default build as a Test Explorer error', async () => {
            const { run, succeeded, tests } = await buildSelection(['wrapped'], true, 1);

            expect(succeeded).to.eq(false);
            expect(run.errored.firstCall?.args[0]).to.eq(tests[0]);
        });
    });

    suite('fillDriverMap resolves driver info once per project', () => {
        const sandbox = sinon.createSandbox();

        // Minimal fake vscode.TestItems: a project root node and leaf tests under it.
        const makeRoot = (id: string) => ({ id, parent: undefined, uri: undefined, range: undefined, children: { size: 1 } });
        const makeLeaf = (id: string, root: ReturnType<typeof makeRoot>) => ({
            id,
            parent: root,
            uri: Uri.file(`${root.id}/test.cpp`),
            range: new Range(0, 0, 0, 0),
            children: { size: 0 }
        });
        const makeLeaves = (root: ReturnType<typeof makeRoot>, count: number) =>
            Array.from({ length: count }, (_, i) => makeLeaf(`${root.id}_test_${i}`, root));

        // A fake CMake project whose driver is identified by its source directory.
        const makeProject = (sourceDir: string) => {
            const driver = { sourceDir, cmakePathFromPreset: undefined };
            return { driver, getCMakeDriverInstance: sandbox.stub().resolves(driver) };
        };

        let projects: Map<string, ReturnType<typeof makeProject>>;
        let getProjectForFolder: sinon.SinonStub;
        let getCTestPath: sinon.SinonStub;
        let getCTestArgs: sinon.SinonStub;
        let errored: string[];
        let run: any;
        let ctestDriver: CTestDriver;

        const fillDriverMap = async (tests: any[], driver?: any, ctestPath?: string, ctestArgs?: string[]) => {
            const driverMap = new Map<string, { driver: any; ctestPath: string; ctestArgs: string[]; tests: any[] }>();
            await (ctestDriver as any).fillDriverMap(tests, run, undefined, driverMap, driver, ctestPath, ctestArgs);
            return driverMap;
        };

        setup(() => {
            projects = new Map();
            getProjectForFolder = sandbox.stub().callsFake(async (folder: string) => projects.get(folder));
            getCTestPath = sandbox.stub().resolves('/usr/bin/ctest');
            errored = [];
            run = { appendOutput: () => {}, errored: (t: any) => errored.push(t.id) };
            ctestDriver = new CTestDriver({ getCTestPath } as any, { getProjectForFolder } as any);
            getCTestArgs = sandbox.stub(ctestDriver as any, 'getCTestArgs').resolves(['-T', 'test']);
        });

        teardown(() => sandbox.restore());

        test('looks up the driver, ctest path, and ctest args once for many tests in one project', async () => {
            const project = makeProject('/project1');
            projects.set('/project1', project);
            const tests = makeLeaves(makeRoot('/project1'), 50);

            const driverMap = await fillDriverMap(tests);

            expect(getProjectForFolder.callCount).to.eq(1);
            expect(project.getCMakeDriverInstance.callCount).to.eq(1);
            expect(getCTestPath.callCount).to.eq(1);
            expect(getCTestArgs.callCount).to.eq(1);
            expect([...driverMap.keys()]).to.deep.eq(['/project1']);
            expect(driverMap.get('/project1')!.tests).to.deep.eq(tests);
            expect(errored).to.be.empty;
        });

        test('looks up the driver once per project when tests from two projects are interleaved', async () => {
            const project1 = makeProject('/project1');
            const project2 = makeProject('/project2');
            projects.set('/project1', project1);
            projects.set('/project2', project2);
            const tests1 = makeLeaves(makeRoot('/project1'), 10);
            const tests2 = makeLeaves(makeRoot('/project2'), 10);
            const interleaved = tests1.flatMap((t, i) => [t, tests2[i]]);

            const driverMap = await fillDriverMap(interleaved);

            expect(getProjectForFolder.getCalls().map(c => c.args[0])).to.deep.eq(['/project1', '/project2']);
            expect(project1.getCMakeDriverInstance.callCount).to.eq(1);
            expect(project2.getCMakeDriverInstance.callCount).to.eq(1);
            expect(getCTestPath.callCount).to.eq(2);
            expect(getCTestArgs.callCount).to.eq(2);
            expect(driverMap.get('/project1')!.tests).to.deep.eq(tests1);
            expect(driverMap.get('/project2')!.tests).to.deep.eq(tests2);
            expect(errored).to.be.empty;
        });

        test('marks every test of a project whose lookup fails as errored, looking it up only once', async () => {
            // No project registered for '/missing', so getProjectDriver throws "No project found".
            const tests = makeLeaves(makeRoot('/missing'), 5);

            const driverMap = await fillDriverMap(tests);

            expect(getProjectForFolder.callCount).to.eq(1);
            expect(getCTestPath.callCount).to.eq(0);
            expect(getCTestArgs.callCount).to.eq(0);
            expect(errored).to.deep.eq(tests.map(t => t.id));
            expect(driverMap.size).to.eq(0);
        });

        test('a failed lookup for one project does not affect another project', async () => {
            const project1 = makeProject('/project1');
            projects.set('/project1', project1);
            const good = makeLeaves(makeRoot('/project1'), 3);
            const bad = makeLeaves(makeRoot('/missing'), 3);

            const driverMap = await fillDriverMap([...bad, ...good]);

            expect(getProjectForFolder.callCount).to.eq(2);
            expect(errored).to.deep.eq(bad.map(t => t.id));
            expect([...driverMap.keys()]).to.deep.eq(['/project1']);
            expect(driverMap.get('/project1')!.tests).to.deep.eq(good);
        });

        test('marks every test as errored once when the ctest path cannot be resolved', async () => {
            projects.set('/project1', makeProject('/project1'));
            getCTestPath.resolves(null);
            const tests = makeLeaves(makeRoot('/project1'), 4);

            const driverMap = await fillDriverMap(tests);

            expect(getProjectForFolder.callCount).to.eq(1);
            expect(getCTestPath.callCount).to.eq(1);
            expect(getCTestArgs.callCount).to.eq(0);
            expect(errored).to.deep.eq(tests.map(t => t.id));
            expect(driverMap.size).to.eq(0);
        });

        test('skips all lookups when the caller provides the driver, ctest path, and ctest args', async () => {
            const project = makeProject('/project1');
            const tests = makeLeaves(makeRoot('/project1'), 5);

            const driverMap = await fillDriverMap(tests, project.driver, '/opt/ctest', ['--provided']);

            expect(getProjectForFolder.callCount).to.eq(0);
            expect(getCTestPath.callCount).to.eq(0);
            expect(getCTestArgs.callCount).to.eq(0);
            expect(driverMap.get('/project1')).to.deep.include({ ctestPath: '/opt/ctest', ctestArgs: ['--provided'] });
            expect(driverMap.get('/project1')!.tests).to.deep.eq(tests);
        });
    });
});
