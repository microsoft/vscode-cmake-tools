/* eslint-disable no-unused-expressions */
import { CMakeExecutable, getCMakeExecutableInformation } from '@cmt/cmakeExecutable';
import { ConfigureTrigger } from '@cmt/cmakeProject';
import { ConfigurationReader } from '@cmt/config';
import * as chai from 'chai';
import { expect } from 'chai';
import * as chaiString from 'chai-string';
import * as fs from 'fs';
import * as path from 'path';
import { CMakeFileApiDriver } from '@cmt/drivers/cmakeFileApiDriver';
import { CMakeServerDriver } from '@cmt/drivers/cmakeServerDriver';

chai.use(chaiString);

import { Kit, CMakeGenerator, SpecialKits } from '@cmt/kits/kit';
import { CMakePreconditionProblems, CMakeDriver, CMakePreconditionProblemSolver, ConfigureFailure, NoGeneratorError, ConfigureResultType } from '@cmt/drivers/cmakeDriver';
import * as pr from '@cmt/pr';
import * as util from '@cmt/util';
import * as sinon from 'sinon';

const here = __dirname;
function getTestRootFilePath(filename: string): string {
    return path.normalize(path.join(here, '../../../..', filename));
}

function cleanupBuildDir(build_dir: string): boolean {
    fs.rmSync(build_dir, { recursive: true, force: true });
    return !fs.existsSync(build_dir);
}

function replyDirectory(binaryDir: string): string {
    return path.join(binaryDir, '.cmake', 'api', 'v1', 'reply');
}

/** Writes a reply index file with this name, a copy of the newest index-*.json file. */
function copyReplyIndex(binaryDir: string, fileName: string) {
    const replyDir = replyDirectory(binaryDir);
    const index = fs.readdirSync(replyDir).filter(file => file.startsWith('index-')).sort().pop()!;
    fs.copyFileSync(path.join(replyDir, index), path.join(replyDir, fileName));
}

/**
 * Adds a File API reply index, index-*.json for a successful generation or error-*.json for a failed one, that is newer
 * than the others: the current index has the greatest file name after that prefix (cmake-file-api(7)).
 */
function addReplyIndex(binaryDir: string, prefix: 'index' | 'error') {
    const newest = fs.readdirSync(replyDirectory(binaryDir)).map(file => /^(?:index|error)-(.+\.json)$/.exec(file)?.[1]).filter((name): name is string => !!name).sort().pop()!;
    copyReplyIndex(binaryDir, `${prefix}-${newest.slice(0, -'.json'.length)}~.json`);
}

/** Makes `fs.readdir` of '@cmt/pr' call `listReplyDirectory` instead for the reply directory of `binaryDir`. */
function stubReplyDirectoryListing(binaryDir: string, listReplyDirectory: () => Promise<string[]>): sinon.SinonStub {
    const replyDir = util.platformNormalizePath(replyDirectory(binaryDir));
    const readdir = pr.fs.readdir as (dir: fs.PathLike, ...args: any[]) => Promise<any>;
    return sinon.stub(pr.fs as any, 'readdir').callsFake((dir: fs.PathLike, ...args: any[]) =>
        util.platformNormalizePath(String(dir)) === replyDir ? listReplyDirectory() : readdir(dir, ...args));
}

export function makeDriverTestsuite(driverName: string, driver_generator: (cmake: CMakeExecutable, config: ConfigurationReader, kit: Kit | null, workspaceFolder: string, preconditionHandler: CMakePreconditionProblemSolver, preferredGenerators: CMakeGenerator[], failedConfigureBinaryDirs?: Map<string, ConfigureFailure>) => Promise<CMakeDriver>, driverSupportsCMake: (cmake: CMakeExecutable) => boolean) {
    let driver: CMakeDriver | null = null;

    suite(`CMake ${driverName} driver tests`, () => {
        const cmakePath: string = process.env.CMAKE_EXECUTABLE ? process.env.CMAKE_EXECUTABLE : 'cmake';
        const defaultWorkspaceFolder = getTestRootFilePath('test/unit-tests/driver/workspace/test_project');
        const emptyWorkspaceFolder = getTestRootFilePath('test/unit-tests/driver/workspace/empty_project');
        const badCommandWorkspaceFolder = getTestRootFilePath('test/unit-tests/driver/workspace/bad_command');

        let ninjaKitDefault: Kit;
        if (process.platform === 'win32') {
            ninjaKitDefault = {
                name: 'Visual Studio Community 2022 - amd64',
                visualStudio: 'VisualStudio.17.0',
                visualStudioArchitecture: 'x64',
                preferredGenerator: { name: 'Ninja' }
            } as Kit;
        } else {
            ninjaKitDefault = { name: 'GCC', compilers: { C: 'gcc', CXX: 'g++' }, preferredGenerator: { name: 'Ninja' }, isTrusted: true } as Kit;
        }
        let secondaryKit: Kit;
        if (process.platform === 'win32') {
            secondaryKit = {
                name: 'Visual Studio Community 2022 - amd64',
                visualStudio: 'VisualStudio.17.0',
                visualStudioArchitecture: 'x64',
                preferredGenerator: { name: 'Visual Studio 17 2022', platform: 'x64' }
            } as Kit;
        } else {
            secondaryKit = { name: 'GCC', compilers: { C: 'gcc', CXX: 'g++' }, preferredGenerator: { name: 'Unix Makefiles' }, isTrusted: true } as Kit;
        }

        setup(async function (this: Mocha.Context, done) {
            driver = null;

            if (!cleanupBuildDir(path.join(defaultWorkspaceFolder, 'build'))) {
                done('Default build folder still exists');
            }

            if (!cleanupBuildDir(path.join(emptyWorkspaceFolder, 'build'))) {
                done('Empty project build folder still exists');
            }

            if (!cleanupBuildDir(path.join(badCommandWorkspaceFolder, 'build'))) {
                done('Bad command build folder still exists');
            }
            done();
        });

        teardown(async function (this: Mocha.Context) {
            this.timeout(20000);
            if (driver) {
                return driver.asyncDispose();
            }
        });

        test(`All target for ${ninjaKitDefault.name}`, async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            const allTargetName = driver.allTargetName;

            expect(allTargetName).to.eq('all');

        }).timeout(60000 * 2);

        test('Check binary dir', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            expect(driver.binaryDir).to.endsWith('test/unit-tests/driver/workspace/test_project/build');
        }).timeout(60000);

        test('Configure fails', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, badCommandWorkspaceFolder, async () => true, []);
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(1);
        }).timeout(300000); // Increased from 90s → 180s → 300s; macOS-26 arm64 runners can take >3min for this cmake configure-and-fail subprocess

        test('A failed configure is remembered for its build directory', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            const buildDirectoryA = config.buildDirectory(false);
            const binaryDirB = path.join(defaultWorkspaceFolder, 'build-b');
            cleanupBuildDir(binaryDirB);
            try {
                driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
                expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
                expect(await driver.checkLastConfigureFailed()).to.be.false;

                // CMake stops with an error for a missing initial cache file, also in an already configured build directory.
                const missingCacheFile = path.join(defaultWorkspaceFolder, 'missing-initial-cache.cmake');
                expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.not.eq(0);
                expect(await driver.checkLastConfigureFailed()).to.be.true;

                // Another build directory is not affected, and configuring it does not clear the failure of the first one.
                config.updatePartial({ buildDirectory: binaryDirB }, false);
                await driver.refreshSettings();
                expect(await driver.checkLastConfigureFailed()).to.be.false;
                expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
                expect(await driver.checkLastConfigureFailed()).to.be.false;

                config.updatePartial({ buildDirectory: buildDirectoryA }, false);
                await driver.refreshSettings();
                expect(await driver.checkLastConfigureFailed()).to.be.true;
                expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
                expect(await driver.checkLastConfigureFailed()).to.be.false;
            } finally {
                cleanupBuildDir(binaryDirB);
            }
        }).timeout(300000);

        test('A failed configure is still known after a generator change starts a new driver', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            // The CMake project gives every driver it starts the same record of failed configures.
            const failedConfigureBinaryDirs = new Map<string, ConfigureFailure>();
            const startDriver = (kit: Kit) => driver_generator(executable, config, kit, defaultWorkspaceFolder, async () => true, [], failedConfigureBinaryDirs);
            const buildDirectoryA = config.buildDirectory(false);
            const binaryDirB = path.join(defaultWorkspaceFolder, 'build-b');
            cleanupBuildDir(binaryDirB);
            try {
                driver = await startDriver(ninjaKitDefault);
                expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
                const missingCacheFile = path.join(defaultWorkspaceFolder, 'missing-initial-cache.cmake');
                expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.not.eq(0);
                expect(await driver.checkLastConfigureFailed()).to.be.true;

                // Another build directory with another generator, in a new driver: not blocked by that failure.
                await driver.asyncDispose();
                config.updatePartial({ buildDirectory: binaryDirB }, false);
                driver = await startDriver(secondaryKit);
                expect(await driver.checkLastConfigureFailed()).to.be.false;

                // Back to the first build directory and generator in another new driver: the failure is still known.
                await driver.asyncDispose();
                config.updatePartial({ buildDirectory: buildDirectoryA }, false);
                driver = await startDriver(ninjaKitDefault);
                expect(await driver.checkLastConfigureFailed()).to.be.true;
                expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
                expect(await driver.checkLastConfigureFailed()).to.be.false;
            } finally {
                cleanupBuildDir(binaryDirB);
            }
        }).timeout(300000);

        test('A configure that runs while a new driver starts updates the record too', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            // A first configure that fails leaves a CMake cache but no File API reply.
            driver = await driver_generator(executable, config, ninjaKitDefault, badCommandWorkspaceFolder, async () => true, []);
            if (!(driver instanceof CMakeFileApiDriver)) {
                this.skip();
            }
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.not.eq(0);
            expect(fs.existsSync(driver.cachePath)).to.be.true;
            await driver.asyncDispose();

            // With configure on open, the File API driver configures such a build directory as it starts.
            const failedConfigureBinaryDirs = new Map<string, ConfigureFailure>();
            config.updatePartial({ configureOnOpen: true }, false);
            driver = await driver_generator(executable, config, ninjaKitDefault, badCommandWorkspaceFolder, async () => true, [], failedConfigureBinaryDirs);
            expect(await driver.checkLastConfigureFailed()).to.be.true;
        }).timeout(300000);

        test('A build that generates the build directory again clears its failed configure', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            if (!(driver instanceof CMakeFileApiDriver)) {
                this.skip();
            }
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            const missingCacheFile = path.join(defaultWorkspaceFolder, 'missing-initial-cache.cmake');
            expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.not.eq(0);
            expect(await driver.checkLastConfigureFailed()).to.be.true;

            // Ninja runs CMake again during the build when CMakeCache.txt is newer than build.ninja.
            const replyDir = path.join(driver.binaryDir, '.cmake', 'api', 'v1', 'reply');
            const replyIndexes = () => fs.readdirSync(replyDir).filter(file => file.startsWith('index-'));
            const indexesBeforeBuild = replyIndexes();
            const now = new Date();
            fs.utimesSync(driver.cachePath, now, now);
            expect(await driver.build([driver.allTargetName])).to.be.eq(0);
            expect(replyIndexes()).to.not.deep.equal(indexesBeforeBuild);
            expect(await driver.checkLastConfigureFailed()).to.be.false;
        }).timeout(300000);

        test('A build that does not generate the build directory again keeps its failed configure', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            if (!(driver instanceof CMakeFileApiDriver)) {
                this.skip();
            }
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            // The first configure stores the compilers it found in CMakeCache.txt, and the next one writes the compiler
            // arguments of the kit back (the Linux and macOS test kit has them), which makes Ninja run CMake again during
            // the build. Configure once more so that the failed configure below leaves CMakeCache.txt unchanged.
            expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            const missingCacheFile = path.join(defaultWorkspaceFolder, 'missing-initial-cache.cmake');
            expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.not.eq(0);
            expect(await driver.checkLastConfigureFailed()).to.be.true;

            const replyDir = path.join(driver.binaryDir, '.cmake', 'api', 'v1', 'reply');
            const replyIndexes = () => fs.readdirSync(replyDir).filter(file => file.startsWith('index-'));
            const indexesBeforeBuild = replyIndexes();
            expect(await driver.build([driver.allTargetName])).to.be.eq(0);
            expect(replyIndexes(), 'the build ran CMake again').to.deep.equal(indexesBeforeBuild);
            expect(await driver.checkLastConfigureFailed()).to.be.true;
        }).timeout(300000);

        test('A failed generation after a newer successful one keeps the failed configure', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            if (!(driver instanceof CMakeFileApiDriver)) {
                this.skip();
            }
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            const missingCacheFile = path.join(defaultWorkspaceFolder, 'missing-initial-cache.cmake');
            expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.not.eq(0);

            // Since CMake 4.1, a failed generation writes an error index and keeps the older index of the last success.
            addReplyIndex(driver.binaryDir, 'index');
            addReplyIndex(driver.binaryDir, 'error');
            expect(await driver.checkLastConfigureFailed()).to.be.true;

            addReplyIndex(driver.binaryDir, 'index');
            expect(await driver.checkLastConfigureFailed()).to.be.false;
            addReplyIndex(driver.binaryDir, 'error');
            expect(await driver.checkLastConfigureFailed()).to.be.true;
        }).timeout(300000);

        test('A reply folder that cannot be read keeps the failed configure', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            if (!(driver instanceof CMakeFileApiDriver)) {
                this.skip();
            }
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            const missingCacheFile = path.join(defaultWorkspaceFolder, 'missing-initial-cache.cmake');
            const failedExitCode = (await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode;
            expect(failedExitCode).to.not.be.oneOf([0, -1]);
            const binaryDir = driver.binaryDir;
            const unreadable = stubReplyDirectoryListing(binaryDir, async () => {
                throw Object.assign(new Error(`EPERM: operation not permitted, scandir '${replyDirectory(binaryDir)}'`), { code: 'EPERM' });
            });
            try {
                // The configure still returns the result of CMake, and the failure is recorded.
                expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.be.eq(failedExitCode);
                expect(await driver.checkLastConfigureFailed()).to.be.true;
            } finally {
                unreadable.restore();
            }

            // Without the reply index from the time of the failure, a newer successful generation cannot be told apart.
            addReplyIndex(binaryDir, 'index');
            expect(await driver.checkLastConfigureFailed()).to.be.true;
            expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            expect(await driver.checkLastConfigureFailed()).to.be.false;
        }).timeout(300000);

        test('A failed configure recorded while the reply folder is read is kept', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            if (!(driver instanceof CMakeFileApiDriver)) {
                this.skip();
            }
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            const missingCacheFile = path.join(defaultWorkspaceFolder, 'missing-initial-cache.cmake');
            expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.not.eq(0);

            // The next reading of the reply folder is held, and then returns a listing with a successful generation newer
            // than that failure.
            const binaryDir = driver.binaryDir;
            addReplyIndex(binaryDir, 'index');
            const olderListing = fs.readdirSync(replyDirectory(binaryDir));
            let release = () => {};
            const held = new Promise<void>(resolve => release = resolve);
            let readings = 0;
            const delayed = stubReplyDirectoryListing(binaryDir, async () => {
                if (readings++ === 0) {
                    await held;
                    return olderListing;
                }
                return fs.readdirSync(replyDirectory(binaryDir));
            });
            try {
                const check = driver.checkLastConfigureFailed();
                // Meanwhile CMake generates the build directory once more, and then another configure fails.
                addReplyIndex(binaryDir, 'index');
                expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.not.eq(0);
                release();
                expect(await check).to.be.true;
            } finally {
                release();
                delayed.restore();
            }
            expect(await driver.checkLastConfigureFailed()).to.be.true;
        }).timeout(300000);

        test('The current reply index is the one with the greatest file name after its prefix', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            if (!(driver instanceof CMakeFileApiDriver)) {
                this.skip();
            }
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);

            // error-<name>~.json is newer than index-<name>~-.json because '-' sorts before '.'.
            const binaryDir = driver.binaryDir;
            const index = fs.readdirSync(replyDirectory(binaryDir)).find(file => file.startsWith('index-'))!;
            const name = index.slice('index-'.length, -'.json'.length);
            copyReplyIndex(binaryDir, `error-${name}~.json`);
            copyReplyIndex(binaryDir, `index-${name}~-.json`);
            expect(await driver.checkLastConfigureFailed()).to.be.true;
        }).timeout(300000);

        test('An error index and a success index with the same name keep the failed configure', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            if (!(driver instanceof CMakeFileApiDriver)) {
                this.skip();
            }
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            const missingCacheFile = path.join(defaultWorkspaceFolder, 'missing-initial-cache.cmake');
            expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.not.eq(0);

            const binaryDir = driver.binaryDir;
            const index = fs.readdirSync(replyDirectory(binaryDir)).find(file => file.startsWith('index-'))!;
            const name = index.slice('index-'.length, -'.json'.length);
            copyReplyIndex(binaryDir, `index-${name}~.json`);
            copyReplyIndex(binaryDir, `error-${name}~.json`);
            // The order of the listing must not decide, so it lists the success indexes first.
            const successFirst = stubReplyDirectoryListing(binaryDir, async () =>
                fs.readdirSync(replyDirectory(binaryDir)).sort((a, b) => Number(a.startsWith('error-')) - Number(b.startsWith('error-'))));
            try {
                expect(await driver.checkLastConfigureFailed()).to.be.true;
            } finally {
                successFirst.restore();
            }
        }).timeout(300000);

        test('Two checks that overlap still see a newer failed generation', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            if (!(driver instanceof CMakeFileApiDriver)) {
                this.skip();
            }
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            const missingCacheFile = path.join(defaultWorkspaceFolder, 'missing-initial-cache.cmake');
            expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.not.eq(0);

            // The first check reads an older listing with a newer successful generation and clears the failure. The second
            // check read the record before that, and its listing has an even newer failed generation.
            const binaryDir = driver.binaryDir;
            addReplyIndex(binaryDir, 'index');
            const olderListing = fs.readdirSync(replyDirectory(binaryDir));
            addReplyIndex(binaryDir, 'error');
            let releaseFirst = () => {};
            let releaseSecond = () => {};
            const firstHeld = new Promise<void>(resolve => releaseFirst = resolve);
            const secondHeld = new Promise<void>(resolve => releaseSecond = resolve);
            let readings = 0;
            const held = stubReplyDirectoryListing(binaryDir, async () => {
                const reading = ++readings;
                if (reading === 1) {
                    await firstHeld;
                    return olderListing;
                }
                if (reading === 2) {
                    await secondHeld;
                }
                return fs.readdirSync(replyDirectory(binaryDir));
            });
            try {
                const firstCheck = driver.checkLastConfigureFailed();
                const secondCheck = driver.checkLastConfigureFailed();
                releaseFirst();
                expect(await firstCheck).to.be.false;
                releaseSecond();
                expect(await secondCheck).to.be.true;
            } finally {
                releaseFirst();
                releaseSecond();
                held.restore();
            }
            expect(await driver.checkLastConfigureFailed()).to.be.true;
        }).timeout(300000);

        test('Two checks that overlap in the other order still see a newer failed generation', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            if (!(driver instanceof CMakeFileApiDriver)) {
                this.skip();
            }
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            const missingCacheFile = path.join(defaultWorkspaceFolder, 'missing-initial-cache.cmake');
            expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.not.eq(0);

            // The first check reads an older listing with a newer successful generation and finishes after the second
            // check, whose listing has an even newer failed generation.
            const binaryDir = driver.binaryDir;
            addReplyIndex(binaryDir, 'index');
            const olderListing = fs.readdirSync(replyDirectory(binaryDir));
            addReplyIndex(binaryDir, 'error');
            let releaseFirst = () => {};
            const firstHeld = new Promise<void>(resolve => releaseFirst = resolve);
            let readings = 0;
            const held = stubReplyDirectoryListing(binaryDir, async () => {
                if (++readings === 1) {
                    await firstHeld;
                    return olderListing;
                }
                return fs.readdirSync(replyDirectory(binaryDir));
            });
            try {
                const firstCheck = driver.checkLastConfigureFailed();
                expect(await driver.checkLastConfigureFailed()).to.be.true;
                releaseFirst();
                expect(await firstCheck).to.be.true;
            } finally {
                releaseFirst();
                held.restore();
            }
            expect(await driver.checkLastConfigureFailed()).to.be.true;
        }).timeout(300000);

        test('A check held while the driver switches to another build directory keeps the failure of the first one', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            const buildDirectoryA = config.buildDirectory(false);
            const binaryDirB = path.join(defaultWorkspaceFolder, 'build-b');
            cleanupBuildDir(binaryDirB);
            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            if (!(driver instanceof CMakeFileApiDriver)) {
                this.skip();
            }
            const switchTo = async (buildDirectory: string) => {
                config.updatePartial({ buildDirectory }, false);
                await driver!.refreshSettings();
            };
            try {
                expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
                const binaryDirA = driver.binaryDir;
                // B is generated after A, so its reply index is newer than those of A.
                await switchTo(binaryDirB);
                expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
                await switchTo(buildDirectoryA);
                const missingCacheFile = path.join(defaultWorkspaceFolder, 'missing-initial-cache.cmake');
                expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.not.eq(0);

                // A check of A is held while A fails again and the driver switches to B.
                let release = () => {};
                const held = new Promise<void>(resolve => release = resolve);
                let readings = 0;
                const holdA = stubReplyDirectoryListing(binaryDirA, async () => {
                    const listing = fs.readdirSync(replyDirectory(binaryDirA));
                    if (++readings === 1) {
                        await held;
                    }
                    return listing;
                });
                try {
                    const check = driver.checkLastConfigureFailed();
                    expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.not.eq(0);
                    await switchTo(binaryDirB);
                    release();
                    expect(await check).to.be.false;
                } finally {
                    release();
                    holdA.restore();
                }

                await switchTo(buildDirectoryA);
                expect(await driver.checkLastConfigureFailed()).to.be.true;
            } finally {
                cleanupBuildDir(binaryDirB);
            }
        }).timeout(300000);

        test('A check that keeps seeing its build directory change asks to run the tests again', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            const buildDirectoryA = config.buildDirectory(false);
            const binaryDirB = path.join(defaultWorkspaceFolder, 'build-b');
            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            if (!(driver instanceof CMakeFileApiDriver)) {
                this.skip();
            }
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);

            // Every reading of a reply folder switches the driver to the other build directory.
            const replyDirs = [driver.binaryDir, binaryDirB].map(dir => util.platformNormalizePath(replyDirectory(dir)));
            const readdir = pr.fs.readdir as (dir: fs.PathLike, ...args: any[]) => Promise<any>;
            let switching = false;
            let toB = true;
            const switchingListing = sinon.stub(pr.fs as any, 'readdir').callsFake(async (dir: fs.PathLike, ...args: any[]) => {
                if (switching || !replyDirs.includes(util.platformNormalizePath(String(dir)))) {
                    return readdir(dir, ...args);
                }
                switching = true;
                try {
                    config.updatePartial({ buildDirectory: toB ? binaryDirB : buildDirectoryA }, false);
                    toB = !toB;
                    await driver!.refreshSettings();
                } finally {
                    switching = false;
                }
                return [];
            });
            try {
                const error = await driver.checkLastConfigureFailed().then(() => undefined, (e: Error) => e);
                expect(error).to.be.an.instanceOf(Error);
                expect(error!.message).to.include('Run the tests again');
            } finally {
                switchingListing.restore();
            }
        }).timeout(300000);

        test('Build', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            expect(await driver.build([driver.allTargetName])).to.be.eq(0);

            expect(driver.executableTargets.length).to.be.eq(2);
            const targetInTopLevelBuildDir = driver.executableTargets.find(t => t.name === 'TestBuildProcess');
            expect(targetInTopLevelBuildDir).to.not.undefined;
            expect(fs.existsSync(targetInTopLevelBuildDir!.path)).to.be.true;

            const targetInRuntimeOutputDir = driver.executableTargets.find(t => t.name === 'TestBuildProcessOtherOutputDir');
            expect(targetInRuntimeOutputDir).to.not.undefined;
            expect(fs.existsSync(targetInRuntimeOutputDir!.path)).to.be.true;
        }).timeout(90000);

        test('Configure fails on invalid preferred generator', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            const kit = { name: 'GCC', preferredGenerator: { name: 'invalid Name' } } as Kit;

            try {
                await driver_generator(executable, config, kit, defaultWorkspaceFolder, async () => true, []);
                expect(false, 'configure did not detect the invalid generator').to.be.true;
            } catch (e) {
                if (!(e instanceof NoGeneratorError)) {
                    expect(false, `configure threw the wrong Error type: ${typeof (e)}`).to.be.true;
                }
            }
        }).timeout(60000);

        test('Test compiler name reporting for telemetry', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }
            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);

            // getCompilerNameForTelemetry is a private instance method; access it via `any`
            // (as other unit tests do) to validate the telemetry name-masking rules directly.
            const nameForTelemetry = (compilerPathOrName: string): string =>
                (driver as any).getCompilerNameForTelemetry(compilerPathOrName);

            // A few path examples that would exercise through the telemetry reporting rules:
            // - any name that is not recognized is reported as "other"
            // - any architecture reference found in either suffix or prefix is appended to the telemetry filtered name
            //   (architecture specific keywords being arm, arm64, eabi and aarch64)
            // - include a few of the compiler names that are substrings of others
            expect(nameForTelemetry("drive/folder/path/aarch64_clang++")).to.be.eq("clang++-aarch64");
            expect(nameForTelemetry("drive/folder/path/clang_eabi")).to.be.eq("clang-eabi");
            expect(nameForTelemetry("drive/folder/path/cl.exe")).to.be.eq("cl");
            expect(nameForTelemetry("drive/folder/path/arm-xlc++")).to.be.eq("xlc++-arm");
            expect(nameForTelemetry("drive/folder/path/other-prefix-gcc")).to.be.eq("gcc");
            expect(nameForTelemetry("drive/folder/path/cc-other-suffix")).to.be.eq("cc");
            expect(nameForTelemetry("drive/folder/path/unknown-arm64-compiler")).to.be.eq("other-arm64");
        }).timeout(90000);

        test('Set kit without a preferred generator', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);

            // Set kit without a preferred generator
            await driver.setKit({ name: 'GCC', isTrusted: true }, []);
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            const kit1 = driver.cmakeCacheEntries?.get('CMAKE_GENERATOR')!.value;

            // Set kit with a list of two default preferred generators, for comparison
            await driver.setKit({ name: 'GCC', isTrusted: true }, [{ name: 'Ninja' }, { name: 'Unix Makefiles' }]);
            expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            const kit2 = driver.cmakeCacheEntries?.get('CMAKE_GENERATOR')!.value;

            expect(kit1).to.be.equal(kit2);
        }).timeout(90000);

        test('Try build on empty dir', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            let called = false;
            const checkPreconditionHelper = async (e: CMakePreconditionProblems) => {
                expect(e).to.be.eq(CMakePreconditionProblems.MissingCMakeListsFile);
                called = true;
                return false;
            };
            driver = await driver_generator(executable, config, ninjaKitDefault, emptyWorkspaceFolder, checkPreconditionHelper, []);
            expect((await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(-2);
            expect(called).to.be.true;
        }).timeout(60000);

        test('No parallel configuration', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            let called = false;
            const checkPreconditionHelper = async (e: CMakePreconditionProblems) => {
                expect(e).to.be.eq(CMakePreconditionProblems.ConfigureIsAlreadyRunning);
                called = true;
                return false;
            };
            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, checkPreconditionHelper, []);
            const configure1 = driver.configure(ConfigureTrigger.runTests, []);
            const configure2 = driver.configure(ConfigureTrigger.runTests, []);

            expect((await configure1).exitCode).to.be.equal(0);
            expect((await configure2).exitCode).to.be.equal(-1);
            expect(called).to.be.true;
        }).timeout(90000);

        test('No parallel clean configuration', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            let called = false;
            const checkPreconditionHelper = async (e: CMakePreconditionProblems) => {
                expect(e).to.be.eq(CMakePreconditionProblems.ConfigureIsAlreadyRunning);
                called = true;
                return false;
            };
            driver
                = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, checkPreconditionHelper, []);
            const configure1 = driver.cleanConfigure(ConfigureTrigger.runTests, []);
            const configure2 = driver.cleanConfigure(ConfigureTrigger.runTests, []);

            expect((await configure1).exitCode).to.be.equal(0);
            expect((await configure2).exitCode).to.be.equal(-1);
            expect(called).to.be.true;
        }).timeout(90000);

        test('No parallel builds', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            let called = false;
            const checkPreconditionHelper = async (e: CMakePreconditionProblems) => {
                if (e === CMakePreconditionProblems.BuildIsAlreadyRunning) {
                    called = true;
                }
                return false;
            };
            driver
                = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, checkPreconditionHelper, []);
            expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.be.equal(0);
            const build1 = driver.build([driver.allTargetName]);
            const build2 = driver.build([driver.allTargetName]);

            expect(await build1).to.be.equal(0);
            expect(await build2).to.be.equal(-1);
            expect(called).to.be.true;
        }).timeout(90000);

        test('No build parallel to configure', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            let called = false;
            const checkPreconditionHelper = async (e: CMakePreconditionProblems) => {
                if (e === CMakePreconditionProblems.ConfigureIsAlreadyRunning) {
                    called = true;
                }
                return false;
            };
            driver
                = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, checkPreconditionHelper, []);
            expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.be.equal(0);
            const configure = driver.configure(ConfigureTrigger.runTests, []);
            const build = driver.build([driver.allTargetName]);

            expect(await configure).to.be.deep.equal({ exitCode: 0, resultType: ConfigureResultType.NormalOperation });
            expect(await build).to.be.equal(-1);
            expect(called).to.be.true;
        }).timeout(90000);

        test('No configure parallel to build', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            let called = false;
            const checkPreconditionHelper = async (e: CMakePreconditionProblems) => {
                if (e === CMakePreconditionProblems.BuildIsAlreadyRunning) {
                    called = true;
                }
                return false;
            };
            driver
                = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, checkPreconditionHelper, []);
            expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.be.equal(0);
            const build = driver.build([driver.allTargetName]);
            const configure = driver.configure(ConfigureTrigger.runTests, []);

            expect(await build).to.be.equal(0);
            expect((await configure).exitCode).to.be.equal(-1);
            expect(called).to.be.true;
        }).timeout(90000);

        test('No build parallel to clean configuration', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            let called = false;
            const checkPreconditionHelper = async (e: CMakePreconditionProblems) => {
                if (e === CMakePreconditionProblems.ConfigureIsAlreadyRunning) {
                    called = true;
                }
                return false;
            };
            driver
                = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, checkPreconditionHelper, []);
            const configure = driver.cleanConfigure(ConfigureTrigger.runTests, []);
            const build = driver.build([driver.allTargetName]);

            expect(await configure).to.be.deep.equal({ exitCode: 0, resultType: ConfigureResultType.NormalOperation });
            expect(await build).to.be.equal(-1);
            expect(called).to.be.true;
        }).timeout(90000);

        test('No clean configuration parallel to build', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            let called = false;
            const checkPreconditionHelper = async (e: CMakePreconditionProblems) => {
                if (e === CMakePreconditionProblems.BuildIsAlreadyRunning) {
                    called = true;
                }
                return false;
            };
            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, checkPreconditionHelper, []);
            expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.be.equal(0);
            const build = driver.build([driver.allTargetName]);
            const configure = (await driver.cleanConfigure(ConfigureTrigger.runTests, [])).exitCode;

            expect(await build).to.be.equal(0);
            expect(configure).to.be.equal(-1);
            expect(called).to.be.true;
        }).timeout(90000);

        test('Test pre-configured workspace', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, secondaryKit, defaultWorkspaceFolder, async () => true, []);
            await driver.cleanConfigure(ConfigureTrigger.runTests, []);
            await driver.asyncDispose();

            driver = null;
            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);

            const expFileApi = driver instanceof CMakeFileApiDriver;
            const expSrv = driver instanceof CMakeServerDriver;
            expect(!expFileApi || !expSrv); // mutually exclusive

            // Configure with a different generator should overwrite the previous Ninja generator
            // for fileApi and not for cmakeServer communication modes.
            const kitBaseline = expFileApi ? ninjaKitDefault : secondaryKit;
            expect(driver.generatorName).to.be.eq(kitBaseline.preferredGenerator!.name);
            expect(driver.cmakeCacheEntries.get('CMAKE_GENERATOR')!.value).to.be.eq(kitBaseline.preferredGenerator!.name);
        }).timeout(60000);

        test('Test generator switch', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            await driver.cleanConfigure(ConfigureTrigger.runTests, []);
            expect(driver.cmakeCacheEntries.get('CMAKE_GENERATOR')!.value).to.be.eq('Ninja');

            // Change the generator from Ninja to 'Visual Studio 17 2022'/'Unix Makefiles'.
            if (process.platform === 'win32') {
                await driver.setKit(secondaryKit, [{ name: 'Visual Studio 17 2022', platform: 'x64' }]);
            } else {
                await driver.setKit(secondaryKit, [{ name: 'Unix Makefiles' }]);
            }

            expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.be.eq(0);
            expect(driver.cmakeCacheEntries.get('CMAKE_GENERATOR')!.value).to.be.not.eq('Ninja');

            if (process.platform === 'win32') {
                expect(driver.allTargetName).to.eq('ALL_BUILD');
            } else {
                expect(driver.allTargetName).to.eq('all');
            }

        }).timeout(90000);

        for (const [command, label] of [['cleanConfigure', 'Clean configure'], ['fullCleanConfigure', 'Full clean configure']] as const) {
            test(`${label} applies edited platform and toolset settings (#1334)`, async function () {
                if (process.platform !== 'win32') {
                    this.skip();
                }
                const config = ConfigurationReader.create();
                try {
                    const executable = await getCMakeExecutableInformation(cmakePath);
                    if (!driverSupportsCMake(executable)) {
                        this.skip();
                    }

                    config.updatePartial({ generator: 'Visual Studio 17 2022', platform: 'x64', toolset: null });
                    driver = await driver_generator(executable, config, { name: SpecialKits.Unspecified, isTrusted: true },
                        defaultWorkspaceFolder, async () => true, []);
                    const configuredDriver = driver;
                    const generatorOptions = () => ['CMAKE_GENERATOR_PLATFORM', 'CMAKE_GENERATOR_TOOLSET']
                        .map(key => configuredDriver.cmakeCacheEntries.get(key)?.value);

                    expect((await driver.configure(ConfigureTrigger.runTests, [])).exitCode).to.eq(0);
                    expect(generatorOptions()).to.deep.eq(['x64', '']);

                    config.updatePartial({ platform: 'Win32', toolset: 'host=x64' });
                    expect((await driver[command](ConfigureTrigger.runTests, [])).exitCode).to.eq(0);
                    expect(generatorOptions()).to.deep.eq(['Win32', 'host=x64']);

                    config.updatePartial({ platform: null, toolset: null });
                    expect((await driver[command](ConfigureTrigger.runTests, [])).exitCode).to.eq(0);
                    expect(generatorOptions()).to.deep.eq(['', '']);
                } finally {
                    config.dispose();
                }
            }).timeout(180000);
        }

        test('Test Visual Studio kit with wrong all target name', async function () {
            if (process.platform !== 'win32') {
                return;
            }
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, secondaryKit, defaultWorkspaceFolder, async () => true, []);
            await driver.cleanConfigure(ConfigureTrigger.runTests, []);
            expect(await driver.build(['all'])).to.be.eq(0, 'Automatic correction of all target failed');
        }).timeout(90000);

        test('Test Ninja kit with wrong all target name', async function () {
            if (process.platform !== 'win32') {
                return;
            }
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            await driver.cleanConfigure(ConfigureTrigger.runTests, []);
            expect(await driver.build(['ALL_BUILD'])).to.be.eq(0, 'Automatic correction of ALL_BUILD target failed');
        }).timeout(90000);

        test('Test extra arguments on configure', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            await driver.configure(ConfigureTrigger.runTests, ['-DEXTRA_ARGS_TEST=Hallo']);
            expect(driver.cmakeCacheEntries.get('extraArgsEnvironment')?.value).to.be.eq('Hallo');
        }).timeout(90000);

        test('Test extra arguments on clean and configure', async function () {
            const config = ConfigurationReader.create();
            const executable = await getCMakeExecutableInformation(cmakePath);
            if (!driverSupportsCMake(executable)) {
                this.skip();
            }

            driver = await driver_generator(executable, config, ninjaKitDefault, defaultWorkspaceFolder, async () => true, []);
            await driver.cleanConfigure(ConfigureTrigger.runTests, ['-DEXTRA_ARGS_TEST=Hallo']);
            expect(driver.cmakeCacheEntries.get('extraArgsEnvironment')?.value).to.be.eq('Hallo');
        }).timeout(90000);
    });
}
