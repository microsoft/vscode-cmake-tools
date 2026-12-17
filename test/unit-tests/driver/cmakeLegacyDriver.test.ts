import { getCMakeExecutableInformation } from '@cmt/cmakeExecutable';
import { ConfigureTrigger } from '@cmt/cmakeProject';
import { ConfigurationReader } from '@cmt/config';
import { CMakeLegacyDriver } from '@cmt/drivers/cmakeLegacyDriver';
import { Kit } from '@cmt/kits/kit';
import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

const workspaceFolder = path.normalize(path.join(__dirname, '../../../..', 'test/unit-tests/driver/workspace/test_project'));

suite('CMake legacy driver tests', () => {
    const cmakePath: string = process.env.CMAKE_EXECUTABLE ? process.env.CMAKE_EXECUTABLE : 'cmake';
    const kit = (process.platform === 'win32'
        ? { name: 'Visual Studio Community 2022 - amd64', visualStudio: 'VisualStudio.17.0', visualStudioArchitecture: 'x64', preferredGenerator: { name: 'Ninja' } }
        : { name: 'GCC', compilers: { C: 'gcc', CXX: 'g++' }, preferredGenerator: { name: 'Ninja' }, isTrusted: true }) as Kit;
    const binaryDirA = path.join(workspaceFolder, 'build');
    const binaryDirB = path.join(workspaceFolder, 'build-task');
    let driver: CMakeLegacyDriver | null = null;
    const cleanup = () => [binaryDirA, binaryDirB].forEach(dir => fs.rmSync(dir, { recursive: true, force: true }));

    setup(cleanup);

    teardown(async function (this: Mocha.Context) {
        this.timeout(20000);
        await driver?.asyncDispose();
        driver = null;
        cleanup();
    });

    test('A configure task in another build tree neither marks nor clears the failure of the active one', async function () {
        const executable = await getCMakeExecutableInformation(cmakePath);
        driver = await CMakeLegacyDriver.create(executable, ConfigurationReader.create(), workspaceFolder, false, false, kit, null, null, null, null, null, workspaceFolder, async () => true, []);
        const missingCacheFile = path.join(workspaceFolder, 'missing-initial-cache.cmake');
        const configureTreeB = (args: string[]) => driver!.configure(ConfigureTrigger.taskProvider, args, undefined, undefined, undefined, false, false, undefined, { cwd: binaryDirB });
        fs.mkdirSync(binaryDirB, { recursive: true });

        // Without -B, CMake configures the working directory of the task, not the active build directory.
        expect((await configureTreeB(['-C', missingCacheFile])).exitCode).to.not.eq(0);
        expect(driver.lastConfigureFailed).to.be.false;

        expect((await driver.configure(ConfigureTrigger.runTests, ['-C', missingCacheFile])).exitCode).to.not.eq(0);
        expect(driver.lastConfigureFailed).to.be.true;
        expect((await configureTreeB([])).exitCode).to.be.eq(0);
        expect(driver.lastConfigureFailed).to.be.true;
    }).timeout(300000);
});
