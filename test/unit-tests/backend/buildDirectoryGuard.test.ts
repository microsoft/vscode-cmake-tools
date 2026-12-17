import { checkBuildDirectoryDeletion } from '@cmt/drivers/buildDirectoryGuard';
import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

suite('[buildDirectoryGuard]', () => {
    test('protects the root and source and workspace folders, including ancestors', async () => {
        const protectedDirectories = ['/project/source', '/another/workspace'];
        const inspect = (directory: string) => checkBuildDirectoryDeletion(directory, protectedDirectories, { realpath: value => value }, path.posix);
        expect((await inspect('/')).kind).to.equal('root');
        for (const directory of ['/project/source', '/project', '/another/workspace', '/another']) {
            expect((await inspect(directory)).kind, directory).to.equal('protected');
        }
        expect((await inspect('/project/source/build')).kind).to.equal('allowed');
        expect((await inspect('/project/sour')).kind).to.equal('allowed');
    });

    test('does not resolve a path relative to the process or current Windows drive', async () => {
        const resolved: string[] = [];
        const recordResolution = (value: string) => {
            resolved.push(value);
            return value;
        };
        for (const directory of ['', '.', 'build']) {
            expect((await checkBuildDirectoryDeletion(directory, ['/source'], { realpath: recordResolution }, path.posix)).kind).to.equal('unresolved');
        }
        for (const directory of ['C:build', '\\build']) {
            expect((await checkBuildDirectoryDeletion(directory, ['C:\\source'], { realpath: recordResolution }, path.win32)).kind).to.equal('unresolved');
        }
        expect(resolved).to.deep.equal([]);
    });

    test('refuses when the build directory or a protected directory cannot be canonicalized', async () => {
        for (const unreadable of ['/project/build', '/project/source', '/another/workspace']) {
            const result = await checkBuildDirectoryDeletion('/project/build', ['/project/source', '/another/workspace'], {
                realpath: value => {
                    if (value === unreadable) {
                        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
                    }
                    return value;
                }
            }, path.posix);
            expect(result).to.deep.equal({ kind: 'unresolved', path: unreadable });
        }
    });

    test('refuses Windows case and 8.3 aliases and an extended UNC share root', async () => {
        const source = 'C:\\Project Source';
        const workspace = 'C:\\Work Space';
        const paths = new Map([
            ['C:\\PROJEC~1', 'c:\\project source'],
            ['C:\\WORKSP~1', 'c:\\WORK SPACE'],
            ['C:\\WORK SPACE', 'C:\\WORK SPACE']
        ]);
        for (const target of paths.keys()) {
            const result = await checkBuildDirectoryDeletion(target, [source, workspace], { realpath: value => paths.get(value) ?? value }, path.win32);
            expect(result.kind, target).to.equal('protected');
        }
        expect((await checkBuildDirectoryDeletion('\\\\?\\UNC\\server\\share', [source], { realpath: value => value }, path.win32)).kind).to.equal('root');
    });

    suite('Windows WSL UNC paths', () => {
        const current = '\\\\wsl.localhost\\Ubuntu\\project';
        const legacy = '\\\\wsl$\\Ubuntu\\project';
        const fileSystem = { realpath: (value: string) => value };

        test('refuses to remove the same directory through either WSL authority', async () => {
            expect((await checkBuildDirectoryDeletion(legacy, [current], fileSystem, path.win32)).kind).to.equal('protected');
            expect((await checkBuildDirectoryDeletion(current, [legacy], fileSystem, path.win32)).kind).to.equal('protected');
        });

        test('protects descendants across the WSL authorities without conflating distros or prefixes', async () => {
            expect((await checkBuildDirectoryDeletion(legacy, [path.win32.join(current, 'source')], fileSystem, path.win32)).kind).to.equal('protected');
            expect((await checkBuildDirectoryDeletion(current, [path.win32.join(current, 'source')], fileSystem, path.win32)).kind).to.equal('protected');
            for (const unrelated of ['\\\\wsl.localhost\\Debian\\project\\source', '\\\\wsl.localhost\\Ubuntu\\project-extra', '\\\\server\\Ubuntu\\project']) {
                expect((await checkBuildDirectoryDeletion(legacy, [unrelated], fileSystem, path.win32)).kind).to.equal('allowed');
            }
        });
    });

    test('allows Windows case-distinct directories only with same-parent directory entries and distinct identities', async () => {
        const build = 'C:\\workspace\\project';
        const source = 'C:\\workspace\\Project';
        const parent = path.win32.dirname(build);
        const directories = [
            { name: 'project', isDirectory: () => true },
            { name: 'Project', isDirectory: () => true }
        ];
        const directoryIdentity = (value: string) => {
            if (value === build) {
                return { dev: BigInt(22), ino: BigInt('9007199254740992') };
            }
            if (value === source) {
                return { dev: BigInt(22), ino: BigInt('9007199254740993') };
            }
            throw new Error('Unexpected identity lookup');
        };
        const readDirectory = (value: string) => {
            expect(value).to.equal(parent);
            return directories;
        };
        const fileSystem = { realpath: (value: string) => value, directoryIdentity, readDirectory };
        const protectedPath = path.win32.join(source, 'leaf');
        const inspect = (fileSystemOverride: typeof fileSystem, operand = build, protectedDirectory = protectedPath) =>
            checkBuildDirectoryDeletion(operand, [protectedDirectory], fileSystemOverride, path.win32);
        expect((await inspect(fileSystem)).kind).to.equal('allowed');
        expect((await inspect({
            ...fileSystem, readDirectory: () => [directories[1]]
        })).kind).to.equal('protected');
        expect((await inspect({
            ...fileSystem, directoryIdentity: () => directoryIdentity(source)
        })).kind).to.equal('protected');
        expect((await inspect({
            ...fileSystem, directoryIdentity: value => ({ ...directoryIdentity(value), dev: BigInt(value === build ? 22 : 23) })
        })).kind).to.equal('protected');
        expect((await inspect({
            ...fileSystem, directoryIdentity: () => {
                throw new Error('Unavailable file ID');
            }
        })).kind).to.equal('protected');
        expect((await inspect({
            ...fileSystem, readDirectory: () => [directories[0], { name: 'Project', isDirectory: () => false }]
        })).kind).to.equal('protected');
        expect((await inspect({
            ...fileSystem, readDirectory: () => directories, directoryIdentity: value => directoryIdentity(value.endsWith('project') ? build : source)
        }, '\\\\wsl$\\Ubuntu\\project', '\\\\wsl.localhost\\Ubuntu\\Project')).kind).to.equal('protected');
    });

    test('protects POSIX aliases of a source ancestor even when realpath does not recognize the alias', async () => {
        const fileSystem = {
            realpath: (value: string) => value,
            identity: (value: string) => value === '/build-alias' ? '/project' : value
        };
        const result = await checkBuildDirectoryDeletion('/build-alias', ['/project/source'], fileSystem, path.posix);
        expect(result).to.deep.equal({ kind: 'protected', path: '/project/source' });
    });

    test('refuses a real junction or symlink to the source and distinguishes missing from dangling', async () => {
        const fixture = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-build-dir-guard-')));
        try {
            const source = path.join(fixture, 'source');
            const build = path.join(fixture, 'build');
            const missing = path.join(fixture, 'missing');
            const alias = path.join(fixture, 'alias');
            const dangling = path.join(fixture, 'dangling');
            fs.mkdirSync(source);
            fs.mkdirSync(build);
            const leaf = path.join(source, 'leaf');
            fs.mkdirSync(leaf);
            const linkType = process.platform === 'win32' ? 'junction' : 'dir';
            fs.symlinkSync(source, alias, linkType);
            fs.symlinkSync(missing, dangling, linkType);
            expect((await checkBuildDirectoryDeletion(alias, [source])).kind).to.equal('protected');
            expect((await checkBuildDirectoryDeletion(path.join(alias, 'leaf'), [leaf])).kind).to.equal('protected');
            expect((await checkBuildDirectoryDeletion(build, [source])).kind).to.equal('allowed');
            expect((await checkBuildDirectoryDeletion(missing, [source])).kind).to.equal('absent');
            expect((await checkBuildDirectoryDeletion(dangling, [source])).kind).to.equal('unresolved');
            expect(await checkBuildDirectoryDeletion(build, [source, dangling])).to.deep.equal({ kind: 'unresolved', path: dangling });
            expect((await checkBuildDirectoryDeletion(build, [source, missing])).kind, 'an absent protected folder must not block cleanup').to.equal('allowed');
            expect(await checkBuildDirectoryDeletion(source, [missing, source])).to.deep.equal({ kind: 'protected', path: source });
        } finally {
            process.stdout.write(`Removing verified test fixture ${fixture}\n`);
            fs.rmSync(fixture, { recursive: true, force: true });
        }
    });

    test('protects case aliases and allows case-distinct siblings according to the filesystem', async () => {
        const fixture = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-build-dir-case-')));
        try {
            const source = path.join(fixture, 'Source');
            const otherCase = path.join(fixture, 'source');
            const leaf = path.join(source, 'leaf');
            fs.mkdirSync(leaf, { recursive: true });
            if (fs.existsSync(otherCase)) {
                expect((await checkBuildDirectoryDeletion(otherCase, [leaf])).kind).to.equal('protected');
            } else {
                fs.mkdirSync(otherCase);
                expect((await checkBuildDirectoryDeletion(otherCase, [leaf])).kind).to.equal('allowed');
            }
        } finally {
            process.stdout.write(`Removing verified test fixture ${fixture}\n`);
            fs.rmSync(fixture, { recursive: true, force: true });
        }
    });

    for (const [name, aliasRoot] of [['/var', '/var'], ['the APFS Data volume', '/System/Volumes/Data/private/var']]) {
        test(`protects the macOS spelling under ${name}`, async function () {
            if (process.platform !== 'darwin' || !fs.existsSync(aliasRoot)) {
                this.skip();
            }
            const fixture = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-build-dir-macos-')));
            try {
                const relativeToVar = path.relative('/private/var', fixture);
                const alias = path.join(aliasRoot, relativeToVar);
                if (relativeToVar.startsWith('..') || path.isAbsolute(relativeToVar) || !fs.existsSync(alias)) {
                    this.skip();
                }
                const leaf = path.join(fixture, 'leaf');
                fs.mkdirSync(leaf);
                expect((await checkBuildDirectoryDeletion(alias, [leaf])).kind).to.equal('protected');
            } finally {
                process.stdout.write(`Removing verified test fixture ${fixture}\n`);
                fs.rmSync(fixture, { recursive: true, force: true });
            }
        });
    }
});
