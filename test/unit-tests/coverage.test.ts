import { handleCoverageInfoFiles } from "@cmt/coverage";
import * as vscode from "vscode";
import { expect, getTestResourceFilePath } from "@test/util";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";

suite('Coverage Handling', () => {
    async function readCoverage(contents: string, strict = false): Promise<{ coverage: vscode.FileCoverage; details: vscode.FileCoverageDetail[] }> {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-lcov-test-'));
        const file = path.join(directory, 'coverage.info');
        const published: vscode.FileCoverage[] = [];
        const coverageData = new WeakMap<vscode.FileCoverage, vscode.FileCoverageDetail[]>();
        const run = { addCoverage: (coverage: vscode.FileCoverage) => {
            published.push(coverage);
        } } as vscode.TestRun;
        try {
            fs.writeFileSync(file, contents);
            await handleCoverageInfoFiles(run, [file], coverageData, strict);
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
        const published: vscode.FileCoverage[] = [];
        const run = { addCoverage: (coverage: vscode.FileCoverage) => {
            published.push(coverage);
        } } as vscode.TestRun;
        try {
            for (const contents of [undefined, '', 'SF:/tmp/empty.cpp\nend_of_record\n',
                'SF:/tmp/empty.cpp\nFNF:0\nFNH:0\nBRF:0\nBRH:0\nLF:0\nLH:0\nend_of_record\n']) {
                const file = contents === undefined ? path.join(directory, 'missing.info') : emptyFile;
                if (contents !== undefined) {
                    fs.writeFileSync(file, contents);
                }
                let error: unknown;
                try {
                    await handleCoverageInfoFiles(run, [getTestResourceFilePath('lcov.info'), file], new WeakMap(), true);
                } catch (e) {
                    error = e;
                }
                expect(error, file).to.be.instanceOf(Error);
                expect(published).to.be.empty;
            }
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    test('converts ordinary function coverage', async () => {
        const { coverage, details } = await readCoverage([
            'SF:/tmp/functions.cpp',
            'FN:10,calculate',
            'FNDA:2,calculate',
            'FNF:1',
            'FNH:1',
            'end_of_record'
        ].join('\n'));

        expect(coverage.declarationCoverage?.covered).to.equal(1);
        expect(coverage.declarationCoverage?.total).to.equal(1);
        const declarations = details.filter((detail): detail is vscode.DeclarationCoverage => 'name' in detail);
        expect(declarations.map(declaration => [declaration.name, declaration.executed, (declaration.location as vscode.Position).line]))
            .to.deep.equal([['calculate', 2, 9]]);
    });

    test('converts multiple hit and zero-hit functions', async () => {
        const { coverage, details } = await readCoverage([
            'SF:/tmp/functions.cpp',
            'FN:10,first',
            'FN:20,second',
            'FN:30,uncovered',
            'FNDA:3,first',
            'FNDA:2,second',
            'FNDA:0,uncovered',
            'FNF:3',
            'FNH:2',
            'end_of_record'
        ].join('\n'));

        expect(coverage.declarationCoverage?.covered).to.equal(2);
        expect(coverage.declarationCoverage?.total).to.equal(3);
        const declarations = details.filter((detail): detail is vscode.DeclarationCoverage => 'name' in detail);
        expect(declarations.map(declaration => [declaration.name, declaration.executed]))
            .to.deep.equal([['first', 3], ['second', 2], ['uncovered', 0]]);
    });

    test('converts LLVM grouped function details', async () => {
        const { coverage, details } = await readCoverage([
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
            'LF:4',
            'LH:4',
            'end_of_record'
        ].join('\n'));

        expect(coverage.declarationCoverage?.covered).to.equal(1);
        expect(coverage.declarationCoverage?.total).to.equal(1);
        expect(coverage.statementCoverage.covered).to.equal(4);
        expect(coverage.statementCoverage.total).to.equal(4);
        expect(details.filter(detail => !('name' in detail))).to.have.length(3);
        const declarations = details.filter((detail): detail is vscode.DeclarationCoverage => 'name' in detail);
        expect(declarations.map(declaration => declaration.name)).to.deep.equal([
            '??$add@HH@@YAHAEBH0@Z',
            '??$add@HN@@YANAEBHAEBN@Z',
            '??$add@FF@@YAHAEBF0@Z'
        ]);
        expect(declarations.map(declaration => declaration.executed)).to.deep.equal([1, 1, 1]);
    });

    test('runner coverage accepts zero-hit, detail-only and summary-only coverage', async () => {
        for (const contents of [
            'SF:/tmp/test.cpp\nDA:1,0\nLF:1\nLH:0\nend_of_record\n',
            'SF:/tmp/test.cpp\nDA:1,0\nend_of_record\n',
            'SF:/tmp/test.cpp\nLF:1\nLH:0\nend_of_record\n',
            'SF:/tmp/test.cpp\nBRDA:1,0,0,-\nBRF:1\nBRH:0\nend_of_record\n',
            'SF:/tmp/test.cpp\nFN:1,uncovered\nFNDA:0,uncovered\nFNF:1\nFNH:0\nend_of_record\n'
        ]) {
            await readCoverage(contents, true);
        }
    });

    test('runner coverage accepts a report with empty and nonempty source sections', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-lcov-test-'));
        const file = path.join(directory, 'coverage.info');
        const published: vscode.FileCoverage[] = [];
        const run = { addCoverage: (coverage: vscode.FileCoverage) => {
            published.push(coverage);
        } } as vscode.TestRun;
        try {
            fs.writeFileSync(file, 'SF:/tmp/empty.cpp\nend_of_record\nSF:/tmp/test.cpp\nDA:1,0\nLF:1\nLH:0\nend_of_record\n');
            await handleCoverageInfoFiles(run, [file], new WeakMap(), true);
            expect(published).to.have.length(2);
            expect(published[1].statementCoverage.total).to.equal(1);
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    test('runner coverage accepts differing line summaries and details', async () => {
        const { coverage, details } = await readCoverage(
            'SF:/tmp/test.cpp\nDA:1,1\nLF:2\nLH:2\nend_of_record\n', true);
        expect(coverage.statementCoverage.total).to.equal(2);
        expect(details).to.have.length(1);
    });
});
