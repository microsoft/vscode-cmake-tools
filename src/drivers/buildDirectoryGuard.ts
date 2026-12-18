import { realpath as nativeFsRealpath } from 'fs';
import { lstat, readdir, stat } from 'fs/promises';
import { isIP } from 'net';
import { hostname } from 'os';
import * as path from 'path';
import { promisify } from 'util';

type DirectoryIdentity = (directory: string) => string | Promise<string>;
type FileId = { dev: bigint; ino: bigint };

interface GuardFileSystem {
    realpath(directory: string): string | Promise<string>;
    identity?: DirectoryIdentity;
    directoryIdentity?(directory: string): FileId | undefined | Promise<FileId | undefined>;
    readDirectory?(directory: string): readonly DirectoryEntry[] | Promise<readonly DirectoryEntry[]>;
}

interface DirectoryEntry {
    name: string;
    isDirectory(): boolean;
}

async function statIdentity(directory: string): Promise<string> {
    const { dev, ino } = await stat(directory, { bigint: true });
    return `${dev}:${ino}`;
}

const nativeFileSystem: GuardFileSystem = {
    realpath: promisify(nativeFsRealpath.native),
    identity: process.platform === 'win32' ? undefined : statIdentity,
    directoryIdentity: process.platform !== 'win32' ? undefined : async directory => {
        const entry = await lstat(directory, { bigint: true });
        return entry.isDirectory() ? entry : undefined;
    },
    readDirectory: process.platform !== 'win32' ? undefined : directory => readdir(directory, { withFileTypes: true })
};

type DeletionCheck =
    | { kind: 'allowed' | 'absent' }
    | { kind: 'unresolved' | 'root' | 'protected'; path: string };

function stripExtendedLengthPrefix(value: string, pathApi: path.PlatformPath): string {
    if (pathApi.sep !== '\\') {
        return value;
    }
    if (/^\\\\[?.]\\UNC\\/i.test(value)) {
        return `\\\\${value.slice(8)}`;
    }
    return /^\\\\[?.]\\/.test(value) ? value.slice(4) : value;
}

function absoluteDirectory(value: string, pathApi: path.PlatformPath): string | undefined {
    const spelling = stripExtendedLengthPrefix(value, pathApi);
    // On Windows a leading slash without a drive or share still depends on the current drive.
    if (!pathApi.isAbsolute(spelling) || (pathApi.sep === '\\' && pathApi.parse(spelling).root.length === 1)) {
        return undefined;
    }
    return pathApi.resolve(spelling);
}

export function isAbsoluteHostPath(value: string): boolean {
    return absoluteDirectory(value, path) !== undefined;
}

export async function readCacheForBuildDirectoryDeletion(cachePath: string, read: (file: string) => Promise<string>): Promise<string | undefined> {
    const entry = await lstat(cachePath).catch(error => {
        if (!isNotFound(error)) {
            throw error;
        }
        return undefined;
    });
    if (!entry) {
        return undefined;
    }
    const target = entry.isSymbolicLink() ? await stat(cachePath) : entry;
    if (!target.isFile()) {
        throw new Error('Not a regular file');
    }
    return read(cachePath);
}

function isRoot(directory: string, pathApi: path.PlatformPath): boolean {
    return pathApi.dirname(directory) === directory;
}

function isAncestorOrSame(ancestor: string, target: string, pathApi: path.PlatformPath): boolean {
    const relative = pathApi.relative(ancestor, target);
    return !pathApi.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${pathApi.sep}`);
}

function windowsComparisonRoot(root: string): string {
    return root.toLowerCase().replace(/^\\\\wsl\$\\/, '\\\\wsl.localhost\\');
}

const localHostname = hostname().toLowerCase().replace(/\.$/, '');

function isLocalUnc(directory: string): boolean {
    const host = /^\\\\([^\\]+)\\/.exec(stripExtendedLengthPrefix(directory, path.win32))?.[1]?.toLowerCase().replace(/\.$/, '');
    if (!host) {
        return false;
    }
    if (host === 'localhost' || host === localHostname || host === localHostname.split('.')[0] || host === '--1.ipv6-literal.net') {
        return true;
    }
    const address = host.replace(/^\[|\]$/g, '');
    const version = isIP(address);
    return (version === 4 && address.startsWith('127.'))
        || (version === 6 && /^[:0]+1$/.test(address));
}

function isUnverifiableWindowsAlias(first: string, second: string): boolean {
    const firstLocal = isLocalUnc(first);
    const secondLocal = isLocalUnc(second);
    // A local share can expose the same files as a drive or another local share.
    return (firstLocal && /^[a-z]:\\/i.test(second)) || (secondLocal && /^[a-z]:\\/i.test(first))
        || (firstLocal && secondLocal && windowsComparisonRoot(path.win32.parse(first).root) !== windowsComparisonRoot(path.win32.parse(second).root));
}

async function windowsContains(build: string, target: string, fileSystem: GuardFileSystem): Promise<boolean> {
    const pathApi = path.win32;
    const buildRoot = pathApi.parse(build).root;
    const targetRoot = pathApi.parse(target).root;
    if (windowsComparisonRoot(buildRoot) !== windowsComparisonRoot(targetRoot)) {
        return false;
    }
    const buildParts = build.slice(buildRoot.length).split('\\').filter(Boolean);
    const targetParts = target.slice(targetRoot.length).split('\\').filter(Boolean);
    if (buildParts.every((part, index) => part === targetParts[index])) {
        return true;
    }
    if (buildParts.length > targetParts.length || buildParts.some((part, index) => part.toLowerCase() !== targetParts[index].toLowerCase())) {
        return false;
    }
    const different = buildParts.findIndex((part, index) => part !== targetParts[index]);
    if (buildRoot !== targetRoot || !fileSystem.readDirectory || !fileSystem.directoryIdentity) {
        return true;
    }
    const parent = pathApi.join(buildRoot, ...buildParts.slice(0, different));
    const names = [buildParts[different], targetParts[different]];
    // Use only the first differing entries in the same canonical directory, not IDs across provider views.
    try {
        const entries = await fileSystem.readDirectory(parent);
        if (names.every(name => entries.some(entry => entry.name === name && entry.isDirectory()))) {
            const first = await fileSystem.directoryIdentity(pathApi.join(parent, names[0]));
            const second = await fileSystem.directoryIdentity(pathApi.join(parent, names[1]));
            return !first?.ino || !second?.ino || first.dev !== second.dev || first.ino === second.ino;
        }
    } catch {
        // Missing proof of distinct entries must not permit deletion.
    }
    return true;
}

async function matchesProtectedAncestor(identity: DirectoryIdentity, buildIdentity: string, directory: string, pathApi: path.PlatformPath): Promise<boolean> {
    for (let ancestor = directory; ; ancestor = pathApi.dirname(ancestor)) {
        if (await identity(ancestor) === buildIdentity) {
            return true;
        }
        if (isRoot(ancestor, pathApi)) {
            return false;
        }
    }
}

function isNotFound(error: unknown): boolean {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

async function entryIsAbsent(directory: string): Promise<boolean> {
    try {
        await lstat(directory);
        return false;
    } catch (error) {
        // A dangling link is an entry, but its target cannot be verified.
        return isNotFound(error);
    }
}

/**
 * Validate the exact path to be removed, not a lexically normalized path that can resolve
 * differently through a symlink. A missing entry is a no-op, not permission to delete.
 */
export async function checkBuildDirectoryDeletion(
    directory: string,
    protectedDirectories: readonly string[],
    fileSystem: GuardFileSystem = nativeFileSystem,
    pathApi: path.PlatformPath = path,
    readProtectedDirectory?: (resolvedBuildDirectory: string) => Promise<string | undefined>
): Promise<DeletionCheck> {
    const absolute = absoluteDirectory(directory, pathApi);
    if (!absolute) {
        return { kind: 'unresolved', path: directory };
    }
    if (isRoot(absolute, pathApi)) {
        return { kind: 'root', path: absolute };
    }

    let resolved: string | undefined;
    try {
        resolved = absoluteDirectory(await fileSystem.realpath(directory), pathApi);
    } catch (error) {
        if (isNotFound(error) && await entryIsAbsent(directory)) {
            return { kind: 'absent' };
        }
    }
    if (!resolved) {
        return { kind: 'unresolved', path: directory };
    }
    if (isRoot(resolved, pathApi)) {
        return { kind: 'root', path: resolved };
    }

    // POSIX aliases such as bind mounts can have different real paths but the same identity.
    const windows = pathApi.sep === '\\';
    const identity = windows ? undefined : fileSystem.identity;
    let buildIdentity: string | undefined;
    if (identity) {
        try {
            buildIdentity = await identity(resolved);
            const root = pathApi.parse(resolved).root;
            if (await identity(root) === buildIdentity) {
                return { kind: 'root', path: root };
            }
        } catch {
            return { kind: 'unresolved', path: directory };
        }
    }

    const build = resolved;
    const buildPath = absolute;
    async function checkProtectedDirectory(protectedDirectory: string): Promise<DeletionCheck | undefined> {
        try {
            const protectedPath = absoluteDirectory(protectedDirectory, pathApi);
            const canonical = protectedPath && absoluteDirectory(await fileSystem.realpath(protectedDirectory), pathApi);
            if (protectedPath && canonical) {
                if (windows && (isUnverifiableWindowsAlias(buildPath, protectedPath) || isUnverifiableWindowsAlias(build, canonical))) {
                    return { kind: 'unresolved', path: protectedDirectory };
                }
                const contains = windows ? await windowsContains(build, canonical, fileSystem) : isAncestorOrSame(build, canonical, pathApi);
                if (contains || (identity && buildIdentity !== undefined && await matchesProtectedAncestor(identity, buildIdentity, canonical, pathApi))) {
                    return { kind: 'protected', path: canonical };
                }
                return undefined;
            }
        } catch (error) {
            if (isNotFound(error) && await entryIsAbsent(protectedDirectory)) {
                return undefined;
            }
        }
        return { kind: 'unresolved', path: protectedDirectory };
    }

    for (const protectedDirectory of protectedDirectories) {
        const refusal = await checkProtectedDirectory(protectedDirectory);
        if (refusal) {
            return refusal;
        }
    }
    const recordedSource = await readProtectedDirectory?.(resolved);
    if (recordedSource !== undefined && !protectedDirectories.includes(recordedSource)) {
        const refusal = await checkProtectedDirectory(recordedSource);
        if (refusal) {
            return refusal;
        }
    }
    return { kind: 'allowed' };
}
