import { getCMakeExecutableInformation } from '@cmt/cmakeExecutable';
import { CMakeProject, ConfigureTrigger } from '@cmt/cmakeProject';
import { ConfigurationReader } from '@cmt/config';
import { CMakeDriver } from '@cmt/drivers/cmakeDriver';
import { CMakeFileApiDriver } from '@cmt/drivers/cmakeFileApiDriver';
import { BadHomeDirectoryError } from '@cmt/drivers/cmakeServerClient';
import { fs as cmakeFs } from '@cmt/pr';
import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';

suite('Build directory cleanup', () => {
    test('a delayed cache recovery refuses cleanup after the source directory changes', async () => {
        const source = path.join(os.tmpdir(), 'original-source');
        const build = path.join(os.tmpdir(), 'original-build');
        let currentSource = source;
        const project: CMakeProject = Object.create(CMakeProject.prototype, {
            driverStrand: { value: { execute: (work: () => unknown) => work() } },
            workspaceContext: { value: { config: { deleteBuildDirOnCleanConfigure: true } } },
            workspaceFolder: { value: { uri: vscode.Uri.file(source) } },
            useCMakePresets: { value: true },
            sourceDir: { get: () => currentSource },
            getCMakeExecutable: { value: async () => ({ isPresent: true }) },
            cmakeDriver: { value: Promise.resolve(null), writable: true },
            startNewCMakeDriver: {
                value: async () => {
                    throw new BadHomeDirectoryError('cached-source', source, path.join(build, 'CMakeCache.txt'));
                }
            }
        });
        const sandbox = sinon.createSandbox();
        try {
            let accept!: (choice: vscode.MessageItem) => void;
            const choice = new Promise<vscode.MessageItem>(resolve => accept = resolve);
            let action!: (result: string) => void;
            const outcome = new Promise<string>(resolve => action = resolve);
            const errorMessage = sandbox.stub(vscode.window, 'showErrorMessage');
            errorMessage.onFirstCall().returns(choice);
            errorMessage.onSecondCall().callsFake(async () => {
                action('refused');
                return undefined;
            });
            sandbox.stub(CMakeDriver, 'deleteBuildDirectory').callsFake(async () => action('attempted deletion'));
            const configure = sandbox.stub(project, 'configureInternal');
            expect(await project.getCMakeDriverInstance()).to.equal(null);
            currentSource = build;
            accept({ title: 'Clean Configure' });

            expect(await outcome).to.equal('refused');
            expect(configure.called).to.equal(false);
        } finally {
            sandbox.restore();
        }
    });

    for (const usePresets of [false, true]) {
        const mode = usePresets ? 'presets' : 'kits';
        for (const scenario of [
            { name: 'refuses a whole-directory clean of the source', inSource: true, staleGenerator: false },
            { name: 'cleans a generated build directory', inSource: false, staleGenerator: false },
            { name: 'allows cache-only generator cleanup but refuses a full clean of the source', inSource: true, staleGenerator: true }
        ]) {
            const { name, inSource, staleGenerator } = scenario;
            test(`${mode}: ${name}`, async function () {
                const cmake = await getCMakeExecutableInformation(process.env.CMAKE_EXECUTABLE || 'cmake');
                if (!cmake.isFileApiModeSupported) {
                    this.skip();
                }

                const fixture = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-clean-project-')));
                const source = path.join(fixture, 'source');
                const binary = inSource ? source : path.join(fixture, 'build');
                const config = ConfigurationReader.create();
                const sandbox = sinon.createSandbox();
                let deleteBuildDirectory = true;
                let driver: CMakeFileApiDriver | undefined;
                try {
                    fs.mkdirSync(binary, { recursive: true });
                    fs.mkdirSync(source, { recursive: true });
                    const cmakeLists = [
                        'cmake_minimum_required(VERSION 3.14)',
                        'project(CleanDirectory NONE)',
                        'file(APPEND "${CMAKE_SOURCE_DIR}/configure-count.txt" "configured\\n")'
                    ].join('\n');
                    fs.writeFileSync(path.join(source, 'CMakeLists.txt'), cmakeLists);
                    fs.writeFileSync(path.join(fixture, 'sibling.txt'), 'outside the deletion target');
                    const staleCache = 'CMAKE_GENERATOR:INTERNAL=Previous Generator\n';
                    if (staleGenerator) {
                        fs.writeFileSync(path.join(binary, 'CMakeCache.txt'), staleCache);
                        fs.mkdirSync(path.join(binary, 'CMakeFiles'));
                    }
                    sandbox.stub(config, 'buildDirectory').returns(binary);
                    sandbox.stub(config, 'configureOnOpen').get(() => staleGenerator);
                    sandbox.stub(config, 'deleteBuildDirOnCleanConfigure').get(() => deleteBuildDirectory);

                    driver = await CMakeFileApiDriver.create(
                        cmake, config, source, false, usePresets,
                        usePresets ? null : { name: 'Cleanup test', isTrusted: true },
                        usePresets ? { name: 'cleanup-test', binaryDir: binary, generator: 'Ninja' } : null,
                        null, null, null, null, source, async () => false, [{ name: 'Ninja' }]
                    );
                    const target = fs.realpathSync.native(driver.binaryDir);
                    expect(target, 'cleanup must target only the new fixture directory').to.equal(binary);
                    expect(path.dirname(target)).to.equal(fixture);
                    if (staleGenerator) {
                        expect(fs.existsSync(driver.cachePath), 'initialization must not unlink a protected cache').to.equal(true);
                        expect(fs.readFileSync(driver.cachePath, 'utf8')).to.equal(staleCache);
                    } else {
                        expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.equal(0);
                    }
                    let cache = fs.readFileSync(driver.cachePath, 'utf8');
                    const marker = path.join(binary, 'cleanup-marker.txt');
                    const cmakeFilesMarker = path.join(binary, 'CMakeFiles', 'cleanup-marker.txt');
                    fs.writeFileSync(marker, 'inside the deletion target');
                    fs.writeFileSync(cmakeFilesMarker, 'inside CMakeFiles');

                    process.stdout.write(`Checked disposable cleanup target ${target} under ${fixture}\n`);
                    const configure = sandbox.spy(driver, 'doConfigure');
                    if (!inSource && !usePresets) {
                        const remove = sandbox.stub(cmakeFs, 'rmdir').rejects(new Error('Build directory is busy'));
                        const failed = await driver.cleanConfigure(ConfigureTrigger.runTests, []);
                        expect(failed.exitCode).not.to.equal(0);
                        expect(driver.configInProgress()).to.equal(false);
                        expect(configure.called).to.equal(false);
                        expect(fs.existsSync(marker)).to.equal(true);
                        remove.restore();
                    }

                    const result = staleGenerator
                        ? await driver.configure(ConfigureTrigger.runTests, [])
                        : inSource && !usePresets
                            ? await driver.fullCleanConfigure(ConfigureTrigger.runTests, [])
                            : await driver.cleanConfigure(ConfigureTrigger.runTests, []);

                    if (staleGenerator) {
                        expect(result.exitCode, 'cache-only generator cleanup must let configure run').to.equal(0);
                        cache = fs.readFileSync(driver.cachePath, 'utf8');
                        expect(cache).to.contain('CMAKE_GENERATOR:INTERNAL=Ninja');
                        deleteBuildDirectory = false;
                        const fullClean = await driver.fullCleanConfigure(ConfigureTrigger.runTests, []);
                        expect(fullClean.exitCode).not.to.equal(0);
                    }

                    if (inSource) {
                        expect(fs.existsSync(marker), 'the source contents must survive cleanup refusal').to.equal(true);
                        expect(fs.existsSync(cmakeFilesMarker), 'refusal must not fall back to removing CMakeFiles').to.equal(true);
                        expect(fs.readFileSync(path.join(source, 'CMakeLists.txt'), 'utf8')).to.equal(cmakeLists);
                        expect(fs.readFileSync(driver.cachePath, 'utf8')).to.equal(cache);
                        if (!staleGenerator) {
                            expect(result.exitCode).not.to.equal(0);
                        }
                        expect(configure.callCount).to.equal(staleGenerator ? 1 : 0);
                    } else {
                        expect(fs.existsSync(marker), 'normal cleanup must remove the previous build tree').to.equal(false);
                        expect(fs.existsSync(cmakeFilesMarker)).to.equal(false);
                        expect(result.exitCode).to.equal(0);
                        expect(configure.calledOnce).to.equal(true);
                    }
                    expect(driver.configInProgress()).to.equal(false);
                    expect(fs.readFileSync(path.join(source, 'configure-count.txt'), 'utf8').trim().split(/\r?\n/)).to.deep.equal(
                        inSource ? ['configured'] : ['configured', 'configured']
                    );
                    expect(fs.existsSync(path.join(fixture, 'sibling.txt'))).to.equal(true);
                } finally {
                    await driver?.asyncDispose();
                    sandbox.restore();
                    config.dispose();
                    process.stdout.write(`Removing verified test fixture ${fixture}\n`);
                    fs.rmSync(fixture, { recursive: true, force: true });
                }
            });
        }
    }
});
