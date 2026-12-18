import { CMakeExecutable } from '@cmt/cmakeExecutable';
import { ConfigurationReader } from '@cmt/config';
import * as fileApi from '@cmt/drivers/cmakeFileApi';
import { CMakeFileApiDriver, CMakePreconditionProblemSolver } from '@cmt/drivers/drivers';
import { CMakeGenerator, Kit } from '@cmt/kits/kit';
import * as pr from '@cmt/pr';
import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';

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
    let root: string;
    let drivers: CMakeFileApiDriver[];
    setup(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-replies-'));
        drivers = [];
    });
    teardown(() => {
        sinon.restore();
        drivers.forEach(driver => driver.dispose());
        fs.rmSync(root, { recursive: true, force: true });
    });

    // Index files are named like CMake names them, so that a newer reply sorts last.
    const olderReply = '2026-01-01T10-00-00-0000';
    const newerReply = '2026-01-01T10-00-01-0000';
    // The reply objects are named after their reply, which the stubbed loaders return as the code model and CMake files.
    const replyOf = (file: string) => path.basename(file).replace(/^[A-Za-z]+-/, '').replace(/\.json$/, '');

    // A build directory whose File API reply the test writes, like a configure: the new index replaces the old one. A
    // build directory that was replaced can get an index file whose name doesn't sort after the old one.
    function buildTree(name: string) {
        const binaryDir = path.join(root, name);
        const replyDir = path.join(binaryDir, '.cmake', 'api', 'v1', 'reply');
        fs.mkdirSync(replyDir, { recursive: true });
        const removeReplies = () => fs.readdirSync(replyDir).forEach(file => fs.rmSync(path.join(replyDir, file)));
        const removeReplyDirectory = () => fs.rmSync(replyDir, { recursive: true, force: true });
        const writeReply = (reply: string, indexName: string = reply) => {
            removeReplies();
            fs.writeFileSync(path.join(replyDir, `index-${indexName}.json`), JSON.stringify({
                cmake: { generator: { name: 'Ninja' } },
                objects: ['cache', 'codemodel', 'cmakeFiles'].map(kind => ({ kind, jsonFile: `${kind}-${reply}.json` }))
            }));
        };
        return { binaryDir, writeReply, removeReplies, removeReplyDirectory };
    }

    function stubReplyObjects() {
        sinon.stub(fileApi, 'loadCacheContent').resolves(new Map());
        sinon.stub(fileApi, 'loadConfigurationTargetMap').resolves(new Map());
        return {
            codeModel: sinon.stub(fileApi, 'loadExtCodeModelContent').callsFake(async (_replyPath: string, file: string) => ({ configurations: [{ name: replyOf(file) }] }) as any),
            cmakeFiles: sinon.stub(fileApi, 'loadCMakeFiles').callsFake(async (file: string) => [replyOf(file)])
        };
    }

    // Pauses a read at the point where the test calls wait() until the test calls open().
    function pause() {
        let reached!: () => void;
        let open!: () => void;
        const isReached = new Promise<void>(resolve => reached = resolve);
        const isOpen = new Promise<void>(resolve => open = resolve);
        return { reached: isReached, open, wait: async () => {
            reached();
            await isOpen;
        } };
    }

    function driverFor(binaryDir: string) {
        const driver: CMakeFileApiDriver = new (CMakeFileApiDriver as any)({}, ConfigurationReader.create(), root, false, root, async () => false);
        (driver as any)._binaryDir = binaryDir;
        drivers.push(driver);
        const published: string[] = [];
        driver.onCodeModelChanged(codeModel => published.push((codeModel?.configurations[0] as any)?.name));
        return { driver, published, read: (dir?: string): Promise<boolean> => (driver as any).updateCodeModel(dir) };
    }

    test('An older reply does not replace a newer one of the same build directory, even if its read ends later', async () => {
        const { cmakeFiles } = stubReplyObjects();
        const older = pause();
        cmakeFiles.onFirstCall().callsFake(async (file: string) => {
            await older.wait();
            return [replyOf(file)];
        });
        const tree = buildTree('build');
        const { driver, published, read } = driverFor(tree.binaryDir);

        tree.writeReply(olderReply);
        const olderRead = read();
        await older.reached;
        tree.writeReply(newerReply);
        await read();
        // A target that only the newer code model has can be selected here.
        older.open();
        await olderRead;

        expect(published).to.deep.equal([newerReply]);
        expect(driver.cmakeFiles).to.deep.equal([newerReply]);
    });

    test('A reply is still published if a later read of its build directory finds no reply', async () => {
        const { cmakeFiles } = stubReplyObjects();
        const older = pause();
        cmakeFiles.onFirstCall().callsFake(async (file: string) => {
            await older.wait();
            return [replyOf(file)];
        });
        const tree = buildTree('build');
        const { published, read } = driverFor(tree.binaryDir);

        tree.writeReply(olderReply);
        const olderRead = read();
        await older.reached;
        tree.removeReplies();
        expect(await read()).to.equal(false);
        older.open();
        await olderRead;

        expect(published).to.deep.equal([olderReply]);
    });

    test('A read that finds a newer reply is published, even if it started before the read that published the older one', async () => {
        stubReplyObjects();
        const delayed = pause();
        const indexFiles = sinon.stub(fileApi, 'loadIndexFile').callThrough();
        indexFiles.onFirstCall().callsFake(async (replyPath: string) => {
            // Delayed before it picks the newest index file of the reply folder.
            await delayed.wait();
            return indexFiles.wrappedMethod(replyPath);
        });
        const tree = buildTree('build');
        const { driver, published, read } = driverFor(tree.binaryDir);

        tree.writeReply(olderReply);
        const delayedRead = read();
        await delayed.reached;
        await read();
        tree.writeReply(newerReply);
        delayed.open();
        await delayedRead;

        expect(published).to.deep.equal([olderReply, newerReply]);
        expect(driver.cmakeFiles).to.deep.equal([newerReply]);
    });

    test('A reply of another build directory does not keep the reply of the active one from being published', async () => {
        const { cmakeFiles } = stubReplyObjects();
        const active = pause();
        cmakeFiles.onFirstCall().callsFake(async (file: string) => {
            await active.wait();
            return [replyOf(file)];
        });
        const activeTree = buildTree('build-a');
        const otherTree = buildTree('build-b');
        const { driver, published, read } = driverFor(activeTree.binaryDir);
        activeTree.writeReply(olderReply);
        // The other build directory has a later reply.
        otherTree.writeReply(newerReply);

        const activeRead = read();
        await active.reached;
        // Like a configure task for another preset, which builds into another build directory.
        await read(otherTree.binaryDir);
        active.open();
        await activeRead;

        expect(published).to.deep.equal([newerReply, olderReply]);
        expect(driver.codeModelBinaryDir).to.equal(activeTree.binaryDir);
    });

    test('A fresh reply is published after the build directory was replaced, even if its index file name sorts first', async () => {
        stubReplyObjects();
        const tree = buildTree('build');
        const { published, read } = driverFor(tree.binaryDir);

        tree.writeReply(newerReply);
        await read();
        // The build directory is replaced and configured again.
        tree.writeReply('fresh', olderReply);
        await read();
        // The build directory is deleted, a read finds no reply, and the next configure writes another fresh reply.
        tree.removeReplies();
        expect(await read()).to.equal(false);
        tree.writeReply('refreshed', '2026-01-01T09-00-00-0000');
        await read();

        expect(published).to.deep.equal([newerReply, 'fresh', 'refreshed']);
    });

    test('A reply replaced by one with the same index file name while it was read does not come back', async () => {
        const { cmakeFiles } = stubReplyObjects();
        const replaced = pause();
        cmakeFiles.onFirstCall().callsFake(async (file: string) => {
            await replaced.wait();
            return [replyOf(file)];
        });
        const tree = buildTree('build');
        const { driver, published, read } = driverFor(tree.binaryDir);

        tree.writeReply('old', olderReply);
        const oldRead = read();
        await replaced.reached;
        // The build directory is replaced, and the fresh reply's index file has the same name.
        tree.writeReply('fresh', olderReply);
        await read();
        replaced.open();
        await oldRead;

        expect(published).to.deep.equal(['fresh']);
        expect(driver.cmakeFiles).to.deep.equal(['fresh']);
    });

    test('A read checks its reply again if another read published while it checked', async () => {
        stubReplyObjects();
        const checked = pause();
        const checks = sinon.stub(fileApi, 'getIndexFileState').callThrough();
        checks.onFirstCall().callsFake(async (replyPath: string, indexFile: any) => {
            const state = await checks.wrappedMethod(replyPath, indexFile);
            await checked.wait();
            return state;
        });
        const tree = buildTree('build');
        const { published, read } = driverFor(tree.binaryDir);

        tree.writeReply('old', olderReply);
        const oldRead = read();
        // The old reply was still current when the read checked it.
        await checked.reached;
        tree.writeReply('fresh', newerReply);
        await read();
        checked.open();
        await oldRead;

        expect(published).to.deep.equal(['fresh']);
    });

    test('An older read does not replace the code model of a newer reply after the reply directory was deleted', async () => {
        const { cmakeFiles } = stubReplyObjects();
        const older = pause();
        cmakeFiles.onFirstCall().callsFake(async (file: string) => {
            await older.wait();
            return [replyOf(file)];
        });
        const tree = buildTree('build');
        const { driver, published, read } = driverFor(tree.binaryDir);

        tree.writeReply(olderReply);
        const olderRead = read();
        await older.reached;
        tree.writeReply(newerReply);
        await read();
        // Like a clean configure, which deletes the reply directory before CMake writes the next reply.
        tree.removeReplyDirectory();
        older.open();
        await olderRead;

        expect(published).to.deep.equal([newerReply]);
        expect(driver.cmakeFiles).to.deep.equal([newerReply]);
    });

    test('A read whose reply directory was deleted is still published if only another build directory published meanwhile', async () => {
        const { cmakeFiles } = stubReplyObjects();
        const active = pause();
        cmakeFiles.onFirstCall().callsFake(async (file: string) => {
            await active.wait();
            return [replyOf(file)];
        });
        const activeTree = buildTree('build-a');
        const otherTree = buildTree('build-b');
        const { published, read } = driverFor(activeTree.binaryDir);
        activeTree.writeReply(olderReply);
        otherTree.writeReply(newerReply);

        const activeRead = read();
        await active.reached;
        await read(otherTree.binaryDir);
        activeTree.removeReplyDirectory();
        active.open();
        await activeRead;

        expect(published).to.deep.equal([newerReply, olderReply]);
    });

    for (const [listing, when] of [[1, 'to pick its index file'], [2, 'to check its index file again']] as const) {
        test(`A read publishes nothing and does not fail if the reply directory is deleted right after the read lists it ${when}`, async () => {
            stubReplyObjects();
            const tree = buildTree('build');
            const { driver, published, read } = driverFor(tree.binaryDir);
            tree.writeReply(olderReply);
            await read();
            tree.writeReply(newerReply);
            let listings = 0;
            const readdir = sinon.stub(pr.fs, 'readdir').callsFake((async (replyPath: string) => {
                const files = await (readdir as any).wrappedMethod(replyPath);
                if (++listings === listing) {
                    tree.removeReplyDirectory();
                }
                return files;
            }) as any);

            expect(await read()).to.equal(false);
            expect(published).to.deep.equal([olderReply]);
            expect(driver.cmakeFiles).to.deep.equal([olderReply]);
        });
    }

    test('A code model is published with the build directory it was read from, even if the active one changed meanwhile', async () => {
        const { codeModel } = stubReplyObjects();
        const reading = pause();
        codeModel.onFirstCall().callsFake(async (_replyPath: string, file: string) => {
            await reading.wait();
            return { configurations: [{ name: replyOf(file) }] } as any;
        });
        const treeB = buildTree('build-b');
        const treeA = buildTree('build-a');
        treeB.writeReply(olderReply);
        const { driver, read } = driverFor(treeB.binaryDir);
        const publishedDirs: string[] = [];
        driver.onCodeModelChanged(() => publishedDirs.push(driver.codeModelBinaryDir));

        const update = read();
        await reading.reached;
        // Like selecting a configure preset with another build directory while the reply of build-b is read.
        (driver as any)._binaryDir = treeA.binaryDir;
        reading.open();
        await update;

        expect(publishedDirs).to.deep.equal([treeB.binaryDir]);
    });
});
