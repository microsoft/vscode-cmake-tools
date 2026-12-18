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
        // Only the members that reading the code model uses.
        const driver: CMakeFileApiDriver = Object.create(CMakeFileApiDriver.prototype, {
            _binaryDir: { value: buildB, writable: true },
            _codeModelChanged: { value: new vscode.EventEmitter() },
            toolchainWarningProvided: { value: true, writable: true }
        });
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
