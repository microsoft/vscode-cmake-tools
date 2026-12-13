import { handleCoverageInfoFiles } from "@cmt/coverage";
import * as vscode from "vscode";
import { expect, getTestResourceFilePath } from "@test/util";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";

suite('Coverage Handling', () => {
    async function readRunnerCoverage(contents: string): Promise<{ coverage: vscode.FileCoverage; details: vscode.FileCoverageDetail[] }> {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-lcov-test-'));
        const file = path.join(directory, 'coverage.info');
        const published: vscode.FileCoverage[] = [];
        const coverageData = new WeakMap<vscode.FileCoverage, vscode.FileCoverageDetail[]>();
        const run = { addCoverage: (coverage: vscode.FileCoverage) => {
            published.push(coverage);
        } } as vscode.TestRun;
        try {
            fs.writeFileSync(file, contents);
            await handleCoverageInfoFiles(run, [file], coverageData, true);
            expect(published).to.have.length(1);
            return { coverage: published[0], details: coverageData.get(published[0])! };
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    }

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

    test('runner coverage accepts function details that match their summary', async () => {
        const { coverage, details } = await readRunnerCoverage([
            'SF:/tmp/functions.cpp',
            'FN:10,calculate',
            'FNDA:2,calculate',
            'FNF:1',
            'FNH:1',
            'DA:10,2',
            'LF:1',
            'LH:1',
            'end_of_record'
        ].join('\n'));

        expect(coverage.declarationCoverage?.covered).to.equal(1);
        expect(coverage.declarationCoverage?.total).to.equal(1);
        const declarations = details.filter((detail): detail is vscode.DeclarationCoverage => 'name' in detail);
        expect(declarations.map(declaration => [declaration.name, declaration.executed])).to.deep.equal([['calculate', 2]]);
    });

    test('runner coverage preserves multiple LLVM template-instantiation details for grouped summaries', async () => {
        const { coverage, details } = await readRunnerCoverage([
            'SF:/tmp/solution.hpp',
            'FN:8,??$add@HH@@YAHAEBH0@Z',
            'FN:8,??$add@HN@@YANAEBHAEBN@Z',
            'FN:8,??$add@FF@@YAHAEBF0@Z',
            'FNDA:1,??$add@HH@@YAHAEBH0@Z',
            'FNDA:1,??$add@HN@@YANAEBHAEBN@Z',
            'FNDA:1,??$add@FF@@YAHAEBF0@Z',
            'FNF:1',
            'FNH:1',
            'DA:8,3',
            'DA:9,3',
            'DA:10,3',
            'BRF:0',
            'BRH:0',
            'LF:3',
            'LH:3',
            'end_of_record'
        ].join('\n'));

        expect(coverage.declarationCoverage?.covered).to.equal(1);
        expect(coverage.declarationCoverage?.total).to.equal(1);
        const declarations = details.filter((detail): detail is vscode.DeclarationCoverage => 'name' in detail);
        expect(declarations.map(declaration => declaration.name)).to.deep.equal([
            '??$add@HH@@YAHAEBH0@Z',
            '??$add@HN@@YANAEBHAEBN@Z',
            '??$add@FF@@YAHAEBF0@Z'
        ]);
        expect(declarations.map(declaration => declaration.executed)).to.deep.equal([1, 1, 1]);
    });

    test('runner coverage accepts multiple hit details and zero-hit function groups', async () => {
        const multipleHits = await readRunnerCoverage([
            'SF:/tmp/functions.cpp',
            'FN:10,calculate<int>',
            'FN:10,calculate<double>',
            'FNDA:3,calculate<int>',
            'FNDA:2,calculate<double>',
            'FNF:1',
            'FNH:1',
            'DA:10,5',
            'LF:1',
            'LH:1',
            'end_of_record'
        ].join('\n'));
        const multipleHitDeclarations = multipleHits.details.filter((detail): detail is vscode.DeclarationCoverage => 'name' in detail);
        expect(multipleHits.coverage.declarationCoverage?.covered).to.equal(1);
        expect(multipleHits.coverage.declarationCoverage?.total).to.equal(1);
        expect(multipleHitDeclarations.map(declaration => declaration.executed)).to.deep.equal([3, 2]);

        const zeroHits = await readRunnerCoverage([
            'SF:/tmp/functions.cpp',
            'FN:10,uncovered',
            'FNDA:0,uncovered',
            'FNF:1',
            'FNH:0',
            'DA:10,0',
            'LF:1',
            'LH:0',
            'end_of_record'
        ].join('\n'));
        const zeroHitDeclarations = zeroHits.details.filter((detail): detail is vscode.DeclarationCoverage => 'name' in detail);
        expect(zeroHits.coverage.declarationCoverage?.covered).to.equal(0);
        expect(zeroHits.coverage.declarationCoverage?.total).to.equal(1);
        expect(zeroHitDeclarations.map(declaration => declaration.executed)).to.deep.equal([0]);
    });

    test('runner coverage rejects malformed or unsafe function values', async () => {
        for (const contents of [
            'SF:/tmp/functions.cpp\nFN:0,calculate\nFNDA:1,calculate\nFNF:1\nFNH:1\nDA:10,1\nLF:1\nLH:1\nend_of_record\n',
            'SF:/tmp/functions.cpp\nFN:10,calculate\nFNDA:-1,calculate\nFNF:1\nFNH:1\nDA:10,1\nLF:1\nLH:1\nend_of_record\n',
            'SF:/tmp/functions.cpp\nFN:10,calculate\nFNDA:1,calculate\nFNF:999999999999999999999999\nFNH:1\nDA:10,1\nLF:1\nLH:1\nend_of_record\n',
            'SF:/tmp/functions.cpp\nFN:10,calculate\nFNDA:1,calculate\nFNF:1\nFNH:2\nDA:10,1\nLF:1\nLH:1\nend_of_record\n',
            'SF:/tmp/functions.cpp\nFN:10,calculate\nFNDA:not-a-number,calculate\nFNF:1\nFNH:1\nDA:10,1\nLF:1\nLH:1\nend_of_record\n',
            'SF:/tmp/functions.cpp\nFN:10,\nFNDA:1,\nFNF:1\nFNH:1\nDA:10,1\nLF:1\nLH:1\nend_of_record\n'
        ]) {
            let error: unknown;
            try {
                await readRunnerCoverage(contents);
            } catch (e) {
                error = e;
            }
            expect(error, contents).to.be.instanceOf(Error);
        }
    });

    test('runner coverage still rejects line and branch summary/detail mismatches', async () => {
        for (const contents of [
            'SF:/tmp/lines.cpp\nDA:10,1\nLF:2\nLH:1\nend_of_record\n',
            'SF:/tmp/lines.cpp\nDA:10,1\nLF:1\nLH:0\nend_of_record\n',
            'SF:/tmp/branches.cpp\nDA:10,1\nBRDA:10,0,0,1\nBRDA:10,0,1,0\nBRF:1\nBRH:1\nLF:1\nLH:1\nend_of_record\n',
            'SF:/tmp/branches.cpp\nDA:10,1\nBRDA:10,0,0,1\nBRDA:10,0,1,0\nBRF:2\nBRH:0\nLF:1\nLH:1\nend_of_record\n'
        ]) {
            let error: unknown;
            try {
                await readRunnerCoverage(contents);
            } catch (e) {
                error = e;
            }
            expect(error, contents).to.be.instanceOf(Error);
        }
    });
});
