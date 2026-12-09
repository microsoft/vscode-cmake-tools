import { handleCoverageInfoFiles } from "@cmt/coverage";
import * as vscode from "vscode";
import { expect, getTestResourceFilePath } from "@test/util";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";

suite('Coverage Handling', () => {

    test('Coverage Info (LCOV)', async () => {
        const filesCoverages: vscode.FileCoverage[] = [];
        const testRun: vscode.TestRun = {
            name: '',
            token: {} as vscode.CancellationToken,
            isPersisted: false,
            enqueued: (_test: vscode.TestItem) => {},
            started: (_test: vscode.TestItem) => {},
            passed: (_test: vscode.TestItem, _duration: number) => {},
            failed: (_test: vscode.TestItem, _message: vscode.TestMessage | vscode.TestMessage[], _duration: number) => {},
            skipped: (_test: vscode.TestItem) => {},
            errored: (_test: vscode.TestItem, _message: vscode.TestMessage | vscode.TestMessage[], _duration: number) => {},
            appendOutput: (_output: string, _location?: vscode.Location, _test?: vscode.TestItem) => {},
            addCoverage: (fileCoverage: vscode.FileCoverage) => {
                filesCoverages.push(fileCoverage);
            },
            end: () => {},
            onDidDispose: (_listener: () => void): vscode.Disposable => new vscode.Disposable(() => {})
        };

        const coverageData = new WeakMap<vscode.FileCoverage, vscode.FileCoverageDetail[]>();
        await handleCoverageInfoFiles(testRun, [getTestResourceFilePath('lcov.info')], coverageData);
        expect(filesCoverages.length).to.eq(1);
        expect(filesCoverages[0].uri.fsPath).to.eq(path.join(path.sep, 'tmp', 'lcov', 'main.cpp'));
        const coverageDetail = coverageData.get(filesCoverages[0]);
        expect(coverageDetail).to.not.be.undefined;

        expect(coverageDetail![0].executed).to.eq(1);
        expect((coverageDetail![0].location as vscode.Position).line).to.eq(2);

        expect(coverageDetail![1].executed).to.eq(1);
        expect((coverageDetail![1].location as vscode.Position).line).to.eq(3);
    });

    test('runner coverage reports missing or empty LCOV output', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-lcov-test-'));
        const emptyFile = path.join(directory, 'empty.info');
        fs.writeFileSync(emptyFile, '');
        try {
            for (const file of [path.join(directory, 'missing.info'), emptyFile]) {
                let error: unknown;
                try {
                    await handleCoverageInfoFiles({} as vscode.TestRun, [file], new WeakMap(), true);
                } catch (e) {
                    error = e;
                }
                expect(error, file).to.be.instanceOf(Error);
            }
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    test('runner coverage rejects malformed records before publishing any file', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-lcov-test-'));
        const invalid = path.join(directory, 'invalid.info');
        const published: vscode.FileCoverage[] = [];
        const run = { name: '', addCoverage: (coverage: vscode.FileCoverage) => {
            published.push(coverage);
        } } as vscode.TestRun;
        try {
            for (const contents of [
                'SF:/tmp/test.cpp\nDA:1,not-a-number\nend_of_record\n',
                'SF:/tmp/test.cpp\nDA:1,1\n',
                'SF:\nDA:1,1\nend_of_record\n',
                'SF:/tmp/test.cpp\nBRDA:1,0,0,invalid\nend_of_record\n',
                'SF:/tmp/test.cpp\nend_of_record\n',
                'SF:/tmp/test.cpp\nDA:1,1\nLF:1\nLH:2\nend_of_record\n',
                'SF:/tmp/test.cpp\nDA:1,1\nLF:1\nLH:0\nend_of_record\n',
                'SF:/tmp/test.cpp\nDA:1,999999999999999999999999\nLF:1\nLH:1\nend_of_record\n'
            ]) {
                fs.writeFileSync(invalid, contents);
                let error: unknown;
                try {
                    await handleCoverageInfoFiles(run, [getTestResourceFilePath('lcov.info'), invalid], new WeakMap(), true);
                } catch (e) {
                    error = e;
                }
                expect(error, contents).to.be.instanceOf(Error);
                expect(published).to.be.empty;
            }
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});
