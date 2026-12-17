import { CMakeExecutable } from '@cmt/cmakeExecutable';
import { ConfigurationReader } from '@cmt/config';
import * as fileApi from '@cmt/drivers/cmakeFileApi';
import { CMakeFileApiDriver, CMakePreconditionProblemSolver } from '@cmt/drivers/drivers';
import { CMakeGenerator, Kit } from '@cmt/kits/kit';
import { expect } from 'chai';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';

import { makeCodeModelDriverTestsuite } from '@test/unit-tests/driver/driver-codemodel-tests';
import { makeDriverTestsuite } from '@test/unit-tests/driver/driver-test';

async function cmakeFileApiDriverFactory(cmake: CMakeExecutable, config: ConfigurationReader, kit: Kit | null, workspaceFolder: string, preconditionHandler: CMakePreconditionProblemSolver, preferredGenerators: CMakeGenerator[]) {
    const d: CMakeFileApiDriver = await CMakeFileApiDriver.create(cmake, config, workspaceFolder || "", false, false, kit, null, null, null, null, null, workspaceFolder, preconditionHandler, preferredGenerators);
    return d;
}

function driverSupportsCMake(cmake: CMakeExecutable) {
    return cmake.isFileApiModeSupported ?? false;
}

makeDriverTestsuite('FileAPI', cmakeFileApiDriverFactory, driverSupportsCMake);
makeCodeModelDriverTestsuite('FileAPI', cmakeFileApiDriverFactory, driverSupportsCMake);

suite('CMake FileAPI driver code model updates', () => {
    teardown(() => sinon.restore());

    // Only the members that reading the code model uses.
    function readingDriver(binaryDir: string): CMakeFileApiDriver {
        return Object.create(CMakeFileApiDriver.prototype, {
            _binaryDir: { value: binaryDir, writable: true },
            _codeModelChanged: { value: new vscode.EventEmitter() },
            toolchainWarningProvided: { value: true, writable: true },
            codeModelReads: { value: 0, writable: true },
            publishedCodeModelRead: { value: 0, writable: true }
        });
    }

    // Two reads of the same build directory: the older one waits in loadCMakeFiles until the newer one has ended.
    async function overlappingReads(newerReplyExists: boolean) {
        const older = { configurations: [{ name: 'older' }] };
        const newer = { configurations: [{ name: 'newer' }] };
        const index = {
            cmake: { generator: { name: 'Ninja' } },
            objects: [{ kind: 'cache', jsonFile: 'cache.json' }, { kind: 'codemodel', jsonFile: 'codemodel.json' }, { kind: 'cmakeFiles', jsonFile: 'cmakeFiles.json' }]
        } as any;
        const indexFiles = sinon.stub(fileApi, 'loadIndexFile');
        indexFiles.onFirstCall().resolves(index);
        indexFiles.onSecondCall().resolves(newerReplyExists ? index : null);
        sinon.stub(fileApi, 'loadCacheContent').resolves(new Map());
        sinon.stub(fileApi, 'loadConfigurationTargetMap').resolves(new Map());
        const codeModels = [older, newer];
        sinon.stub(fileApi, 'loadExtCodeModelContent').callsFake(async () => codeModels.shift() as any);
        let resumeOlder!: (files: string[]) => void;
        const olderAtCMakeFiles = new Promise<void>(paused => {
            const cmakeFiles = sinon.stub(fileApi, 'loadCMakeFiles');
            cmakeFiles.onFirstCall().callsFake(() => {
                paused();
                return new Promise<string[]>(resume => resumeOlder = resume);
            });
            cmakeFiles.onSecondCall().resolves(['newer.cmake']);
        });
        const driver = readingDriver(path.join(os.tmpdir(), 'build'));
        const published: any[] = [];
        driver.onCodeModelChanged(codeModel => published.push(codeModel));

        const olderRead = (driver as any).updateCodeModel();
        await olderAtCMakeFiles;
        await (driver as any).updateCodeModel();
        // A target that only the newer code model has can be selected here.
        resumeOlder(['older.cmake']);
        await olderRead;
        return { driver, published, older, newer };
    }

    test('A read that started before the newest published one is dropped, even if it ends later', async () => {
        const { driver, published, newer } = await overlappingReads(true);

        expect(published).to.deep.equal([newer]);
        expect(driver.codeModelContent).to.equal(newer);
        expect(driver.cmakeFiles).to.deep.equal(['newer.cmake']);
    });

    test('A read is still published if the read that started after it found no reply', async () => {
        const { driver, published, older } = await overlappingReads(false);

        expect(published).to.deep.equal([older]);
        expect(driver.codeModelContent).to.equal(older);
        expect(driver.cmakeFiles).to.deep.equal(['older.cmake']);
    });

    test('A code model is published with the build directory it was read from, even if the active one changed meanwhile', async () => {
        let resumeRead!: (content: any) => void;
        const readStarted = new Promise<void>(started => {
            sinon.stub(fileApi, 'loadExtCodeModelContent').callsFake(() => {
                started();
                return new Promise(resolve => resumeRead = resolve);
            });
        });
        sinon.stub(fileApi, 'loadIndexFile').resolves({
            cmake: { generator: { name: 'Ninja' } },
            objects: [{ kind: 'cache', jsonFile: 'cache.json' }, { kind: 'codemodel', jsonFile: 'codemodel.json' }]
        } as any);
        sinon.stub(fileApi, 'loadCacheContent').resolves(new Map());
        sinon.stub(fileApi, 'loadConfigurationTargetMap').resolves(new Map());
        const buildB = path.join(os.tmpdir(), 'build-b');
        const buildA = path.join(os.tmpdir(), 'build-a');
        const driver = readingDriver(buildB);
        const published: string[] = [];
        driver.onCodeModelChanged(() => published.push(driver.codeModelBinaryDir));

        const update = (driver as any).updateCodeModel();
        await readStarted;
        // Like selecting a configure preset with another build directory while the reply of build-b is read.
        (driver as any)._binaryDir = buildA;
        resumeRead({ configurations: [] });
        await update;

        expect(published).to.deep.equal([buildB]);
    });
});
