import { realpath as nativeFsRealpath } from 'fs';
import { lstat, stat } from 'fs/promises';
import * as path from 'path';
import { promisify } from 'util';

type DirectoryIdentity = (directory: string) => string | Promise<string>;
interface GuardFileSystem {
    realpath(directory: string): string | Promise<string>;
    identity?: DirectoryIdentity;
}

const nativeFileSystem: GuardFileSystem = {
    realpath: promisify(nativeFsRealpath.native),
    identity: process.platform === 'win32' ? undefined : async directory => {
        const { dev, ino } = await stat(directory, { bigint: true });
        return `${dev}:${ino}`;
    }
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

function isRoot(directory: string, pathApi: path.PlatformPath): boolean {
    return pathApi.dirname(directory) === directory;
}

function isAncestorOrSame(ancestor: string, target: string, pathApi: path.PlatformPath): boolean {
    const windows = pathApi.sep === '\\';
    const relative = pathApi.relative(windows ? ancestor.toLowerCase() : ancestor, windows ? target.toLowerCase() : target);
    return !pathApi.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${pathApi.sep}`);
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
    pathApi: path.PlatformPath = path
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
    const identity = fileSystem.identity;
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

    for (const protectedDirectory of protectedDirectories) {
        try {
            const canonical = absoluteDirectory(protectedDirectory, pathApi)
                && absoluteDirectory(await fileSystem.realpath(protectedDirectory), pathApi);
            if (canonical) {
                if (isAncestorOrSame(resolved, canonical, pathApi)
                    || (identity && buildIdentity !== undefined && await matchesProtectedAncestor(identity, buildIdentity, canonical, pathApi))) {
                    return { kind: 'protected', path: canonical };
                }
                continue;
            }
        } catch (error) {
            if (isNotFound(error) && await entryIsAbsent(protectedDirectory)) {
                continue;
            }
        }
        return { kind: 'unresolved', path: protectedDirectory };
    }
    return { kind: 'allowed' };
}
