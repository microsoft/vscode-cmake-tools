/**
 * Module for controlling and working with Kits.
 */ /** */

import rollbar from '@cmt/rollbar';

import * as util from '@cmt/util';
import * as json5 from 'json5';
import * as path from 'path';
import * as vscode from 'vscode';
import * as kitsController from '@cmt/kits/kitsController';

import CMakeProject from '@cmt/cmakeProject';
import * as expand from '@cmt/expand';
import { VSInstallation, vsInstallations, getHostTargetArchString, varsForVSInstallation, generatorPlatformFromVSArch } from '@cmt/installs/visualStudio';
import * as logging from '@cmt/logging';
import paths, { PathWithTrust } from '@cmt/paths';
import { fs } from '@cmt/pr';
import * as proc from '@cmt/proc';
import { loadSchema } from "@cmt/schema";
import { TargetTriple, findTargetTriple, parseTargetTriple, computeTargetTriple } from '@cmt/triple';
import { compare, dropNulls, Ordering, versionLess } from "@cmt/util";
import * as nls from 'vscode-nls';
import { Environment, EnvironmentUtils } from "@cmt/environmentVariables";
import { getCMakeExecutableInformation } from "@cmt/cmakeExecutable";

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();

const log = logging.createLogger('kit');

/**
 * Special kit types and names
 */
export enum SpecialKits {
    ScanForKits = '__scanforkits__',
    Unspecified = '__unspec__',
    ScanSpecificDir = '__scan_specific_dir__',
}
export const SpecialKitsCount: number = 2;
export type UnspecifiedKit = SpecialKits.Unspecified;

type ProgressReporter = vscode.Progress<{ message?: string }>;

/**
 * The path to the user-local kits file.
 */
export const USER_KITS_FILEPATH = path.join(paths.dataDir, 'cmake-tools-kits.json');

/**
 * The old path where kits were stored. Upgraded in 1.1.3
 */
export const OLD_USER_KITS_FILEPATH = path.join(process.platform === 'win32' ? paths.roamingDataDir : paths.dataDir, 'cmake-tools.json');

/**
 * Representation of a CMake generator, along with a toolset and platform
 */
export interface CMakeGenerator {
    name: string;
    toolset?: string;
    platform?: string;
}

type CompilerVendorEnum = 'Clang' | 'ClangCl' | 'GCC' | 'MSVC';

export interface KitDetect {
    /**
     * The vendor name of the kit
     */
    vendor?: CompilerVendorEnum;

    /**
     * The triple the kit
     */
    triple?: string;

    /**
     * The version of the kit
     */
    version?: string;

    /**
     * The version of the C runtime for the kit
     * In most case it's equal to version, but for `Clang for MSVC`
     * The Clang version are version
     * The MSVC version are versionRuntime
     */
    versionRuntime?: string;
}

export interface Kit extends KitDetect {
    /**
     * The name of the kit
     */
    name: string;

    /**
     * A description of the kit
     */
    description?: string;

    /**
     * The preferred CMake generator for this kit
     */
    preferredGenerator?: CMakeGenerator;

    /**
     * Additional settings to pass to CMake.
     * Values can be strings, booleans, numbers, or string arrays.
     * String arrays are joined with semicolons to form CMake lists.
     * Strings are passed through verbatim; semicolons in strings keep their
     * natural CMake list-separator semantics.
     */
    cmakeSettings?: { [key: string]: string | string[] | boolean | number };

    /**
     * Additional environment variables for the kit
     */
    environmentVariables?: Environment;

    /**
     * The language compilers.
     *
     * The key `lang` is the language, as in `CMAKE_<lang>_COMPILER`.
     * The corresponding value is a path to a compiler for that language.
     */
    compilers?: { [lang: string]: string };

    /**
     * The visual studio name. This corresponds to the installationId returned by `vswhere`.
     */
    visualStudio?: string;

    /**
     * The architecture for the kit. This is used when asking for the architecture
     * from the dev environment batch file.
     */
    visualStudioArchitecture?: string;

    /**
     * Arguments to vcvarsall.bat.
     * This is used for:
     *  [platform_type]: {empty} | store | uwp
     *  [winsdk_version] : full Windows 10 SDK number (e.g. 10.0.10240.0) or "8.1" to use the Windows 8.1 SDK.
     *  [vc_version] : {none} for latest installed VC++ compiler toolset |
     *                 "14.0" for VC++ 2015 Compiler Toolset |
     *                 "14.xx" for the latest 14.xx.yyyyy toolset installed (e.g. "14.11") |
     *                 "14.xx.yyyyy" for a specific full version number (e.g. "14.11.25503")
     *  [spectre_mode] : {none} for libraries without spectre mitigations |
     *                   "spectre" for libraries with spectre mitigations
     *
     */
    visualStudioArguments?: string[];

    /**
     * Filename of a shell script which sets environment variables for the kit
     */
    environmentSetupScript?: string;

    /**
     * Path to a CMake toolchain file.
     */
    toolchainFile?: string;

    /**
     * If `true`, keep this kit around even if it seems out-of-date
     */
    keep?: boolean;

    /**
     * If `true`, this kit comes from a trusted path.
     */
    isTrusted: boolean;
}

interface CompilerVersion {
    vendor: CompilerVendorEnum;
    detectedName: string;
    fullVersion: string;
    version: string;
    target: TargetTriple;
    threadModel?: string;
    installedDir?: string;
}

export async function getCompilerVersion(vendor: CompilerVendorEnum, binPath: string, pr?: ProgressReporter): Promise<CompilerVersion | null> {
    log.debug(localize('testing.compiler.binary', 'Testing {0} binary: {1}', vendor, binPath));
    if (pr) {
        pr.report({ message: localize('getting.compiler.version', 'Getting {0} version for {1}', vendor, binPath) });
    }
    const exec = await proc.execute(binPath, ['-v'], undefined, { overrideLocale: true, timeout: 60000 }).result;
    if (exec.retc !== 0 && !exec.stderr) {
        log.debug(localize('bad.compiler.binary', 'Bad {0} binary ("-v" returns {1}): {2}', vendor, exec.retc, binPath));
        return null;
    }
    let version_re: RegExp;
    let version_match_index;
    if (vendor === 'Clang' || vendor === 'ClangCl') {
        version_re = /^(?:Apple LLVM|.*clang) version ([^\s-]+)(?:[\s-]|$)/mgi;
        version_match_index = 1;
    } else {
        version_re = /^gcc(-| )version (.*?) .*/mgi;
        version_match_index = 2;
    }

    let target: TargetTriple | undefined;
    let version: string = "";
    let fullVersion: string = "";
    const lines = exec.stderr.trim().split('\n');
    for (const line of lines) {
        const version_match = version_re.exec(line);
        if (version_match !== null && version === '') {
            version = version_match[version_match_index];
            fullVersion = line;
        }
        const target_triple_match = findTargetTriple(line);
        if (target_triple_match !== null) {
            target = parseTargetTriple(target_triple_match);
        }
    }
    if (version === '' || target === undefined) {
        log.debug(localize('bad.compiler.binary.output', 'Bad {0} binary. {1} reports version: {2} output: {3}', vendor, `"${binPath} -v"`, version, exec.stderr));
        return null;
    }
    const thread_model_mat = /Thread model:\s+(.*)/.exec(exec.stderr);
    let threadModel: string | undefined;
    if (thread_model_mat) {
        threadModel = thread_model_mat[1];
    }
    const install_dir_mat = /InstalledDir:\s+(.*)/.exec(exec.stderr);
    let installedDir: string | undefined;
    if (install_dir_mat && vendor === 'Clang') {
        installedDir = install_dir_mat[1];
    }
    let detectedName = `${vendor} ${version} ${target.triple}`;
    if (isMsys(binPath)) {
        // Add the MSYS environment to the name, so that we can distinguish between different MSYS environments
        const msysEnvDirName = path.dirname(path.dirname(binPath));
        detectedName += ` (${path.basename(msysEnvDirName)})`;
    }
    log.debug(localize('detected.compiler', 'Detected {0} compiler: {1}', vendor, binPath));
    return {
        vendor,
        detectedName,
        fullVersion,
        version,
        target,
        threadModel,
        installedDir
    };
}

/**
 * Detects the compiler vendor from the compiler binary path.
 * @param compilerPath Path to the compiler binary
 * @returns The detected vendor or undefined if not detected
 */
function detectVendorFromBinaryPath(compilerPath: string): CompilerVendorEnum | undefined {
    const binBasename = path.basename(compilerPath, '.exe').toLowerCase();
    // Check for clang-cl first (before clang) to avoid false matches
    if (binBasename === 'clang-cl' || binBasename.startsWith('clang-cl-')) {
        return 'ClangCl';
    }
    if (binBasename === 'clang' || binBasename.startsWith('clang-')) {
        return 'Clang';
    }
    if (binBasename === 'gcc' || binBasename.startsWith('gcc-') ||
        binBasename.endsWith('-gcc') || /-gcc-\d/.test(binBasename)) {
        return 'GCC';
    }
    return undefined;
}

export async function getKitDetect(kit: Kit): Promise<KitDetect> {
    const c_bin = kit?.compilers?.C;
    /* Special handling of visualStudio */
    if (kit.visualStudio) {
        const vs = await getVSInstallForKit(kit);
        if (!vs) {
            return kit;
        }
        // Determine if the compiler is clang-cl based on binary name using helper function
        const detectedVendor = c_bin ? detectVendorFromBinaryPath(c_bin) : undefined;
        const clangVendor: CompilerVendorEnum = detectedVendor === 'ClangCl' ? 'ClangCl' : 'Clang';
        let version: CompilerVersion | null = null;
        if (c_bin) {
            version = await getCompilerVersion(clangVendor, c_bin);
        }
        let targetArch = kit.preferredGenerator?.platform ?? kit.visualStudioArchitecture ?? 'i686';
        if (targetArch === 'win32') {
            targetArch = 'i686';
        }
        const triple = `${targetArch}-pc-windows-msvc`;
        let versionCompiler = vs.installationVersion;
        let vendor: CompilerVendorEnum;
        if (version !== null) {
            vendor = clangVendor;
            versionCompiler = version.version;
        } else {
            vendor = `MSVC`;
        }
        return {
            vendor,
            triple,
            version: versionCompiler,
            versionRuntime: vs.installationVersion
        };
    } else {
        let vendor: CompilerVendorEnum | undefined;
        if (kit.name.startsWith('GCC ')) {
            vendor = 'GCC';
        } else if (kit.name.startsWith('Clang ')) {
            vendor = 'Clang';
        } else if (kit.name.startsWith('Clang-cl')) {
            vendor = 'ClangCl';
        }
        // Fallback: detect vendor from compiler binary path if name pattern doesn't match
        if (vendor === undefined && c_bin) {
            vendor = detectVendorFromBinaryPath(c_bin);
        }
        if (vendor === undefined) {
            return kit;
        }

        let version: CompilerVersion | null = null;
        if (c_bin) {
            version = await getCompilerVersion(vendor, c_bin);
        }
        if (!version) {
            // Return at least the vendor information even when version detection fails
            return {
                ...kit,
                vendor
            };
        }
        return {
            vendor,
            triple: computeTargetTriple(version.target),
            version: version.version,
            versionRuntime: version.version
        };
    }
}

function isMsys(bin: string): boolean {
    const isWin32 = process.platform === 'win32';
    const isMsys = isWin32 && bin.toLowerCase().includes('msys');
    return isMsys;
}

function isMingw(bin: string): boolean {
    const isWin32 = process.platform === 'win32';
    const isMingw = isWin32 && (
        bin.toLowerCase().includes('mingw') ||
        isMsys(bin)
    );
    return isMingw;
}

async function asMingwKit(bin: string, kit: Kit): Promise<Kit> {
    // Attempt to derive the MSYS environment name from the compiler prefix.
    // See https://www.msys2.org/docs/environments/
    const PREFIX_TO_ENVIRONMENT = new Map<string, string>([
        ['/usr', 'MSYS'],
        ['/ucrt64', 'UCRT64'],
        ['/clang64', 'CLANG64'],
        ['/clangarm64', 'CLANGARM64'],
        ['/clang32', 'CLANG32'],
        ['/mingw64', 'MINGW64'],
        ['/mingw32', 'MINGW32']
    ]);

    const binParentPath = path.dirname(bin);
    const prefixPath = path.dirname(binParentPath);
    const msysPrefix = '/' + path.basename(prefixPath);
    const msysEnvironment = PREFIX_TO_ENVIRONMENT.get(msysPrefix);
    const mingwMakePath = path.join(binParentPath, 'mingw32-make.exe');
    const mingwMakeExists = await fs.exists(mingwMakePath);

    // binParentPath may not already be in the PATH (for instance, scanning
    // was done from the "additionalCompilerSearchDirs" property). In addition,
    // in order to prevent problems during cmake configuration, we should make
    // sure that the MSYS paths are set before the rest of the path. In
    // particular, this can be a problem for setups with multiple MSYS
    // installations. In order to limit the scope of the environment variable,
    // we only override the PATH if the MSYS environment is known.
    if (msysEnvironment === undefined) {
        kit.environmentVariables = { CMT_MINGW_PATH: `${binParentPath}` };
    } else {
        const msysBasePath = path.dirname(prefixPath);
        const msysBinPath = path.join(msysBasePath, 'usr', 'bin');
        kit.environmentVariables = {
            CMT_MINGW_PATH: `${binParentPath}`,
            MSYSTEM: `${msysEnvironment}`,
            MSYSTEM_PREFIX: `${msysPrefix}`,
            PATH: `${binParentPath}` + ';' + `${msysBinPath}` + ';${env:PATH}'
        };
    }

    if (mingwMakeExists) {
        // Check for working mingw32-make
        const execMake = await proc.execute(mingwMakePath, ['-v'], null, { environment: { PATH: kit.environmentVariables['CMT_MINGW_PATH'] }, timeout: 30000 }).result;
        if (execMake.retc !== 0) {
            log.debug(localize('bad.mingw32-make.binary', 'Bad mingw32-make binary ({0} returns non-zero): {1}', "\"-v\"", bin));
        } else {
            kit.preferredGenerator = { name: 'MinGW Makefiles' };
        }
    }

    return kit;
}

/**
 * Convert a binary (by path) to a CompilerKit. This checks if the named binary
 * is a GCC or Clang compiler and gets its version. If it is not a compiler,
 * returns `null`.
 * @param bin Path to a binary
 * @param isTrusted True iff the binary is in a trusted path. Default true.
 * @returns A CompilerKit, or null if `bin` is not a known compiler
 */
export async function kitIfCompiler(bin: string, isTrusted: boolean = true, pr?: ProgressReporter): Promise<Kit | null> {
    const fname = path.basename(bin);
    // Check by filename what the compiler might be. This is just heuristic.
    const gcc_regex = /^((\w+-)*)gcc(-\d+(\.\d+(\.\d+)?)?)?(\.exe)?$/;
    const clang_regex = /^clang(-\d+(\.\d+(\.\d+)?)?)?(\.exe)?$/;
    const clang_cl_regex = /^clang\-cl(-\d+(\.\d+(\.\d+)?)?)?(\.exe)?$/;
    const gcc_res = gcc_regex.exec(fname);
    const clang_res = clang_regex.exec(fname);
    const clang_cl_res = clang_cl_regex.exec(fname);

    if (gcc_res) {
        const version = isTrusted ? await getCompilerVersion('GCC', bin, pr) : null;
        if (isTrusted && version === null) {
            return null;
        }
        const gccCompilers: { [lang: string]: string } = {};
        const gxx_fname1 = fname.replace(/gcc/, 'g++');
        const gxx_bin1 = path.join(path.dirname(bin), gxx_fname1);
        if (await fs.exists(gxx_bin1)) {
            // Names like x86_64-pc-linux-gnu-gcc-11.1.0
            gccCompilers.C = bin;
            // Names like x86_64-pc-linux-gnu-g++-11.1.0
            gccCompilers.CXX = gxx_bin1;
        } else {
            const fname2 = fname.replace(/gcc(-\d+(\.\d+(\.\d+)?)?)/, 'gcc');
            const bin2 = path.join(path.dirname(bin), fname2);
            const gxx_fname2 = fname2.replace(/gcc/, 'g++');
            const gxx_bin2 = path.join(path.dirname(bin), gxx_fname2);
            // Ensure the version is match
            const version2 = (isTrusted && await fs.exists(bin2)) ? await getCompilerVersion('GCC', bin2, pr) : null;
            const version_is_match = version2 === null ? false : version === null ? false : version2.fullVersion === version.fullVersion;
            // For the kits with only `x86_64-pc-linux-gnu-gcc` provided:
            // We will have bin2 === bin1 because the regex did not make a replacement,
            // then version_match will be true, but no C++ compiler will be found,
            // so we will correctly skip setting the CXX compiler.
            if (version_is_match) {
                // Names like x86_64-pc-linux-gnu-gcc
                gccCompilers.C = bin2;
            } else {
                // Names like x86_64-pc-linux-gnu-gcc-11.1.0
                gccCompilers.C = bin;
            }
            if (version_is_match && await fs.exists(gxx_bin2)) {
                // Names like x86_64-pc-linux-gnu-g++
                gccCompilers.CXX = gxx_bin2;
            }
        }
        const gccKit: Kit = {
            name: version?.detectedName ?? localize('unknown.gcc.kit.untrusted', "Unknown GCC kit (untrusted path)"),
            compilers: gccCompilers,
            isTrusted
        };

        if (isTrusted && isMingw(bin)) {
            return asMingwKit(bin, gccKit);
        } else {
            return gccKit;
        }

    } else if (clang_res || clang_cl_res) {
        const version = isTrusted ? await getCompilerVersion('Clang', bin, pr) : null;
        if (isTrusted) {
            if (version === null) {
                return null;
            }

            if (version.target && version.target.triple.includes('msvc') &&
                version.installedDir && version.installedDir.includes("Microsoft Visual Studio")) {
                // Skip MSVC ABI compatible Clang installations (bundled within VS), which will be handled in 'scanForClangForMSVCKits()' later.
                // But still process any Clang installations outside VS (right in Program Files for example), even if their version
                // mentions msvc.
                return null;
            }
            if (version.target && version.target.triple.includes('msvc') && clang_cl_res && isMingw(bin)) {
                // Skip clang-cl.exe from mingw, as it won't work (correct access to MSVC environment is not granted).
                // TODO: handle this case correctly at some point.
                return null;
            }
        }

        const clangCompilers: { [lang: string]: string } = {};
        const clangxx_fname = clang_cl_res ? fname : fname.replace(/^clang/, 'clang++');
        const clangxx_bin1 = path.join(path.dirname(bin), clangxx_fname);
        log.debug(localize('detected.clang.compiler', 'Detected Clang compiler: {0}', bin));
        if (await fs.exists(clangxx_bin1)) {
            // Names like clang-13
            clangCompilers.C = bin;
            // Names like clang++-13
            clangCompilers.CXX = clangxx_bin1;
        } else {
            const fname2 = clang_cl_res ? fname.replace(/clang\-cl(-\d+(\.\d+(\.\d+)?)?)/, 'clang-cl') : fname.replace(/clang(-\d+(\.\d+(\.\d+)?)?)/, 'clang');
            const bin2 = path.join(path.dirname(bin), fname2);
            const clangxx_fname2 = clang_cl_res ? fname : fname2.replace(/clang/, 'clang++');
            const clangxx_bin2 = path.join(path.dirname(bin), clangxx_fname2);
            // Ensure the version is match
            const version2 = (isTrusted && await fs.exists(bin2)) ? await getCompilerVersion('Clang', bin2, pr) : null;
            const version_is_match = version2 === null ? false : version === null ? false : version2.fullVersion === version.fullVersion;
            // For the kits with only `clang` provided:
            // We will have bin2 === bin1 because the regex did not make a replacement,
            // then version_match will be true, but no C++ compiler will be found,
            // so we will correctly skip setting the CXX compiler.
            if (version_is_match) {
                // Names like clang
                clangCompilers.C = bin2;
            } else {
                // Names like clang-13
                clangCompilers.C = bin;
            }
            if (version_is_match && await fs.exists(clangxx_bin2)) {
                // Names like clang++
                clangCompilers.CXX = clangxx_bin2;
            }
        }
        const clangKit: Kit = {
            name: (clang_cl_res ? version?.detectedName.replace(/^Clang/, 'Clang-cl') : version?.detectedName)
                ?? localize('unknown.clang.kit.untrusted', "Unknown Clang kit (untrusted path)"),
            compilers: clangCompilers,
            isTrusted
        };

        if (isTrusted && isMingw(bin)) {
            return asMingwKit(bin, clangKit);
        } else {
            return clangKit;
        }
    } else {
        return null;
    }
}

async function scanDirectory<Ret>(dir: string, mapper: (filePath: string) => Promise<Ret | null>): Promise<Ret[]> {
    if (util.isTestMode() && process.platform === 'win32' && dir.indexOf('AppData') > 0 && dir.indexOf('Local') > 0) {
        // This folder causes problems with tests on Windows.
        log.debug(localize('skipping.scan.of.appdata', 'Skipping scan of %LocalAppData% folder'));
        return [];
    }
    if (!await fs.exists(dir)) {
        log.debug(localize('skipping.scan.of.not.existing.path', 'Skipping scan of not existing path {0}', dir));
        return [];
    }

    log.debug(localize('scanning.directory.for.compilers', 'Scanning directory {0} for compilers', dir));
    try {
        const stat = await fs.stat(dir);
        if (!stat.isDirectory()) {
            console.log('Skipping scan of non-directory', dir);
            return [];
        }
    } catch (ce) {
        const e = ce as NodeJS.ErrnoException;
        log.warning(localize('failed.to.scan', 'Failed to scan {0} by exception: {1}', dir, util.errorToString(e)));
        if (e.stack) {
            log.debug(e.stack);
        }
        if (e.code === 'ENOENT') {
            return [];
        }
        throw e;
    }

    // Get files in the directory
    let bins: string[];
    try {
        bins = (await fs.readdir(dir)).map(f => path.join(dir, f));
    } catch (ce) {
        const e = ce as NodeJS.ErrnoException;
        if (e.code === 'EACCES' || e.code === 'EPERM') {
            return [];
        }
        console.log('unexpected file system error');
        console.log(e);
        return [];
    }

    const prs = await Promise.all(bins.map(b => mapper(b)));
    return dropNulls(prs);
}

/**
 * Scans a directory for compiler binaries.
 * @param dir Directory containing candidate binaries
 * @param isTrusted True iff the directory is a trusted path. Default true.
 * @returns A list of CompilerKits found
 */
export async function scanDirForCompilerKits(dir: string, isTrusted: boolean = true, pr?: ProgressReporter): Promise<Kit[]> {
    const kits = await scanDirectory(dir, async bin => {
        log.trace(localize('checking.file.for.compiler.features', 'Checking file for compiler features: {0}', bin));
        try {
            const kit: Kit | null = await kitIfCompiler(bin, isTrusted, pr);
            if (kit?.compilers) {
                log.trace(`Kit found: ${kit.name}`);
                log.trace(`        C: ${kit.compilers['C']}`);
                log.trace(`      CXX: ${kit.compilers['CXX']}`);
            }
            return kit;
        } catch (ce) {
            const e = ce as NodeJS.ErrnoException;
            log.warning(localize('filed.to.check.binary', 'Failed to check binary {0} by exception: {1}', bin, util.errorToString(e)));
            if (e.stack) {
                log.debug(e.stack);
            }
            if (e.code === 'EACCES') {
                // The binary may not be executable by this user...
                return null;
            } else if (e.code === 'ENOENT') {
                // This will happen on Windows if we try to "execute" a directory
                return null;
            } else if (e.code === 'UNKNOWN' && process.platform === 'win32') {
                // This is when file is not executable (in windows)
                return null;
            }
            const stat = await fs.stat(bin);
            log.debug('File infos: ',
                'Mode',
                stat.mode,
                'isFile',
                stat.isFile(),
                'isDirectory',
                stat.isDirectory(),
                'isSymbolicLink',
                stat.isSymbolicLink());
            rollbar.exception(localize('failed.to.scan.kit', 'Failed to scan a kit file'), e, { bin, exception: e.code, stat });
            return null;
        }
    });
    log.debug(localize('founds.kits.in.directory', 'Found {0} kits in directory {1}', kits.length, dir));
    return kits;
}

/**
 * Construct the Kit.visualStudio property (legacy)
 *
 * @param inst The VSInstallation to use
 */
function legacyKitVSName(inst: VSInstallation): string {
    return `VisualStudio.${parseInt(inst.installationVersion)}.0`;
}

/**
 * Construct the Kit.visualStudio property.
 *
 * @param inst The VSInstallation to use
 */
function kitVSName(inst: VSInstallation): string {
    return `${inst.instanceId}`;
}

/**
 * Construct the Visual Studio version string.
 *
 * @param inst The VSInstallation to use
 */
export function vsVersionName(inst: VSInstallation): string {
    if (!inst.catalog) {
        return inst.instanceId;
    }
    const end = inst.catalog.productDisplayVersion.indexOf('[');
    return end < 0 ? inst.catalog.productDisplayVersion : inst.catalog.productDisplayVersion.substring(0, end - 1);
}

/**
 * Construct the display name (this will be paired with an
 * arch later to construct the Kit.name property).
 *
 * @param inst The VSInstallation to use
 */
export function vsDisplayName(inst: VSInstallation): string {
    if (inst.displayName) {
        if (inst.channelId) {
            const index = inst.channelId.lastIndexOf('.');
            if (index > 0) {
                return `${inst.displayName} ${inst.channelId.substr(index + 1)}`;
            }
        }
        return inst.displayName;
    }
    return inst.instanceId;
}

/**
 * Construct the Kit.name property.
 *
 * @param inst The VSInstallation to use
 * @param hostArch The architecture of the toolset host (e.g. x86, x64|amd64)
 * @param targetArch The architecture of the toolset target (e.g. win32|x86, x64|amd64, arm, arm64)
 */
function vsKitName(inst: VSInstallation, hostArch: string, targetArch?: string): string {
    // We still keep the amd64 alias for x64, only in the name of the detected VS kits,
    // for compatibility reasons. Switching to 'x64' means leaving
    // orphaned 'amd64' kits around ("Scan for kits" does not delete them yet)
    // and also it may require a new kit selection.
    // VS toolsets paths on disk, vcvarsall.bat parameters and CMake arguments are all x64 now.
    // We can revise later whether to change to 'x64' in the VS kit name as well and how to mitigate it.
    return `${vsDisplayName(inst)} - ${getHostTargetArchString(hostArch, targetArch, true)}`;
}

export type MsvcHostArches = 'x86' | 'x64' | 'ARM64';

/**
 * Possible msvc host architectures
 */
export const MSVC_HOST_ARCHES: MsvcHostArches[] = ['x86', 'x64'];

/**
 * Gets the environment variables set by a shell script.
 * @param kit The kit to get the environment variables for
 */
export async function getShellScriptEnvironment(kit: Kit, opts?: expand.ExpansionOptions): Promise<Environment | undefined> {
    console.assert(kit.environmentSetupScript);
    const filename = Math.random().toString() + (process.platform === 'win32' ? '.bat' : '.sh');
    const script_filename = `vs-cmt-${filename}`;
    const environment_filename = script_filename + '.env';

    // writeFile and unlink don't need quotes (they work just fine with an unquoted path with space)
    // but they might fail sometimes if quotes are present, so remove for now any surrounding quotes
    // that may have been defined by the user (the command prompt experience makes it very likely
    // for the user to use quotes when defining an environment variable with a space containing path).
    let tmpDir: string = paths.tmpDir;
    if (!tmpDir) {
        console.log(`TEMP dir is not set. Shell script "${script_filename}" will not run.`);
        return;
    }

    tmpDir = tmpDir.trim();
    if (tmpDir.startsWith('"') && tmpDir.endsWith('"')) {
        tmpDir = tmpDir.substring(1, tmpDir.length - 1);
    }

    const script_path = path.join(tmpDir, script_filename);
    const environment_path = path.join(tmpDir, environment_filename); // path of temp file in which the script writes the env vars to

    let script = '';

    let environmentSetupScript = kit.environmentSetupScript!.trim();
    if (opts) {
        environmentSetupScript = await expand.expandString(environmentSetupScript, opts);
    }

    // If the string doesn't start with a quote, assume it is a path to a script file, so we quote it in case there are spaces in the path.
    // Otherwise, assume it is in form of `"script path" [arg ...]`, we will not add extra quotes, to avoid breaking the command.
    if (!environmentSetupScript.startsWith('"')) {
        environmentSetupScript = `"${environmentSetupScript}"`;
    }

    if (process.platform === 'win32') { // windows
        script += `call ${environmentSetupScript}\r\n`; // call the user batch script
        script += `set >> "${environment_path}"`; // write env vars to temp file
    } else { // non-windows
        // Ensure a failing setup script aborts so we don't silently capture an unmodified environment.
        script += 'set -e\n';
        script += `source ${environmentSetupScript}\n`; // run the user shell script
        // Use an absolute path so PATH modifications in the setup script don't break env capture.
        script += `/usr/bin/printenv > "${environment_path}"`; // write env vars to temp file
    }
    try {
        await fs.unlink(environment_path); // delete the temp file if it exists
    } catch (error) {}
    await fs.writeFile(script_path, script); // write batch file

    const res = process.platform === 'win32'
        ? await proc.execute(script_path, [], null, { silent: true }).result
        : await proc.execute('/bin/bash', [script_path], null, { shell: false, silent: true }).result;
    await fs.unlink(script_path); // delete script file
    const output = (res.stdout) ? res.stdout + (res.stderr || '') : res.stderr;

    if (res.retc !== 0) {
        log.error(localize('error.running.setup.script', 'Error running {0} with: {1}', kit.environmentSetupScript, output));
        return;
    }

    let env = '';
    try {
        /* When the script failed, envpath would not exist */
        env = await fs.readFile(environment_path, 'utf8');
        await fs.unlink(environment_path);
    } catch (error) {
        log.error(error as Error);
    }
    if (!env || env === '') {
        console.log(`Error running ${kit.environmentSetupScript} with:`, output);
        return;
    }

    // split and trim env vars, and exclude ${variables}
    const filter: RegExp = /\$\{.+?\}/;
    const vars = env.split('\n').map(line => line.trim()).filter(line => (line.length !== 0 && !line.match(filter))).reduce<Environment>((acc, line) => {
        const match = /(\w+)=?(.*)/.exec(line);
        if (match) {
            acc[match[1]] = match[2];
        } else {
            log.error(localize('error.parsing.environment', 'Error parsing environment variable: {0}', line));
        }
        return acc;
    }, EnvironmentUtils.create());
    log.debug(localize('ok.running', 'OK running {0}, env vars: {1}', kit.environmentSetupScript, JSON.stringify(vars)));
    return vars;
}

/**
 * Preferred CMake VS generators by VS version
 */
const VsGenerators: { [key: string]: string } = {
    10: 'Visual Studio 10 2010',
    11: 'Visual Studio 11 2012',
    VS120COMNTOOLS: 'Visual Studio 12 2013',
    12: 'Visual Studio 12 2013',
    VS140COMNTOOLS: 'Visual Studio 14 2015',
    14: 'Visual Studio 14 2015',
    15: 'Visual Studio 15 2017',
    16: 'Visual Studio 16 2019',
    17: 'Visual Studio 17 2022',
    18: 'Visual Studio 18 2026'
};

/**
 * Get the CMake generator name for a given Visual Studio major version.
 * @param version The major version string (e.g., '17', '18')
 * @returns The CMake generator name, or undefined if the version is not recognized
 */
export function vsGeneratorForVersion(version: string): string | undefined {
    return VsGenerators[version];
}

/**
 * Get the preferred CMake generator for a Visual Studio kit.
 * This is useful for kits that were scanned before a VS version was added to the VsGenerators mapping.
 * @param kit The Visual Studio kit
 * @returns The preferred generator, or undefined if the kit is not a VS kit or the VS version is not recognized
 */
export async function getVsKitPreferredGenerator(kit: Kit): Promise<CMakeGenerator | undefined> {
    if (!kit.visualStudio || !kit.visualStudioArchitecture) {
        return undefined;
    }

    // If the kit already has a preferredGenerator, return it
    if (kit.preferredGenerator) {
        return kit.preferredGenerator;
    }

    // Try to derive the preferredGenerator from the VS installation
    const vsInstall = await getVSInstallForKit(kit);
    if (!vsInstall) {
        return undefined;
    }

    const version = /^(\d+)+./.exec(vsInstall.installationVersion);
    if (!version) {
        return undefined;
    }

    const generatorName = VsGenerators[version[1]];
    if (!generatorName) {
        return undefined;
    }

    const majorVersion = parseInt(vsInstall.installationVersion);
    const hostArch = kit.visualStudioArchitecture;
    const host: string = hostArch.toLowerCase().replace(/ /g, "").startsWith("host=") ? hostArch : "host=" + hostArch;

    return {
        name: generatorName,
        platform: generatorPlatformFromVSArch[hostArch] as string || hostArch,
        toolset: majorVersion < 15 ? undefined : host
    };
}

/**
 * Try to get a VSKit from a VS installation and architecture
 * @param inst A VS installation from vswhere
 * @param hostArch The host architecture
 * @param targetArch The target architecture
 */
async function tryCreateNewVCEnvironment(inst: VSInstallation, hostArch: string, targetArch: string, pr?: ProgressReporter): Promise<Kit | null> {
    const name = vsKitName(inst, hostArch, targetArch);
    log.debug(localize('checking.for.kit', 'Checking for kit: {0}', name));
    if (pr) {
        pr.report({ message: localize('checking', 'Checking {0}', name) });
    }
    const variables = await varsForVSInstallation(inst, hostArch, targetArch);
    if (!variables) {
        return null;
    }

    const kit: Kit = {
        name,
        visualStudio: kitVSName(inst),
        visualStudioArchitecture: hostArch,
        isTrusted: true
    };

    const version = /^(\d+)+./.exec(inst.installationVersion);
    log.debug(localize('detected.kit.for.version', 'Detected VsKit for version'));
    log.debug(` DisplayName: ${name}`);
    log.debug(` InstanceId: ${inst.instanceId}`);
    log.debug(` InstallVersion: ${inst.installationVersion}`);
    const majorVersion = parseInt(inst.installationVersion);
    if (version) {
        const generatorName: string | undefined = VsGenerators[version[1]];
        const host: string = hostArch.toLowerCase().replace(/ /g, "").startsWith("host=") ? hostArch : "host=" + hostArch;
        if (generatorName) {
            log.debug(` ${localize('generator.present', 'Generator Present: {0}', generatorName)}`);
            kit.preferredGenerator = {
                name: generatorName,
                platform: generatorPlatformFromVSArch[targetArch] as string || targetArch,
                // CMake generator toolsets support also different versions (via -T version=).
                toolset: majorVersion < 15 ? undefined : host
            };
        }
        log.debug(` ${localize('selected.preferred.generator.name', 'Selected Preferred Generator Name: {0} {1}', generatorName, JSON.stringify(kit.preferredGenerator))}`);
    }

    return kit;
}

/**
 * Scans the system for Visual C++ installations using vswhere
 */
export async function scanForVSKits(pr?: ProgressReporter): Promise<Kit[]> {
    const installs = await vsInstallations();

    // Exclude ARM64 host checking on x86 and x64 since they cannot act as an arm64 host.
    const hostArches: MsvcHostArches[] = (util.getHostArchitecture() === 'arm64') ?
        [...MSVC_HOST_ARCHES, 'ARM64'] :
        MSVC_HOST_ARCHES;

    const prs = installs.map(async (inst): Promise<Kit[]> => {
        const ret = [] as Kit[];
        const targetArches: string[] = ['x86', 'x64', 'arm', 'arm64'];
        const version = util.tryParseVersion(inst.installationVersion);

        // ARM64 support as a host was added in Visual Studio 2022 17.4 and above,
        // so we'll avoid checking it on anything lower.
        const vsVersionSupportsArm64 = (version?.major === 17 && version.minor >= 4) || (version && version.major > 17);

        const sub_prs: Promise<Kit | null>[] = [];
        hostArches.forEach(hostArch => {
            if (hostArch === 'ARM64' && !vsVersionSupportsArm64) {
                return;
            }

            targetArches.forEach(targetArch => {
                sub_prs.push(tryCreateNewVCEnvironment(inst, hostArch, targetArch, pr));
            });
        });

        const maybe_kits = await Promise.all(sub_prs);
        maybe_kits.map(k => k ? ret.push(k) : null);
        return ret;
    });

    const vs_kits = await Promise.all(prs);
    return ([] as Kit[]).concat(...vs_kits);
}

async function scanDirForClangForMSVCKits(dir: PathWithTrust, vsInstalls: VSInstallation[], cmakePath?: string): Promise<Kit[]> {
    const kits = await scanDirectory(dir.path, async (binPath): Promise<Kit[] | null> => {
        const isClangGnuCli = (path.basename(binPath, '.exe') === 'clang');
        const isClangMsvcCli = (path.basename(binPath, '.exe') === 'clang-cl');
        if (!isClangGnuCli && !isClangMsvcCli) {
            return null;
        }

        const clangVendor: CompilerVendorEnum = isClangMsvcCli ? 'ClangCl' : 'Clang';
        const version = dir.isTrusted ? await getCompilerVersion(clangVendor, binPath) : null;
        if (dir.isTrusted && version === null) {
            return null;
        }

        let clang_cli = '(MSVC CLI)';

        // Clang for MSVC ABI with GNU CLI (command line interface) is supported in CMake 3.15.0+
        if (isClangGnuCli) {
            if (cmakePath === undefined) {
                log.info(localize("failed.to.scan.for.kits", "Unable to scan for GNU CLI Clang kits: CMake Path is undefined"));
                return null;
            } else {
                // Probe from the workspace folder so directory-based version managers (mise, asdf,
                // vfox, ...) can resolve the cmake shim; otherwise the child inherits the extension
                // host's process.cwd(), which may be outside the workspace and fail to resolve.
                const cmake_executable = await getCMakeExecutableInformation(cmakePath, undefined, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
                if (undefined === cmake_executable.version) {
                    return null;
                } else {
                    if (versionLess(cmake_executable.version, '3.15.0')) {
                        // Could not find a supported CMake version
                        return null;
                    }
                }
            }
            // Found a supported CMake version
            clang_cli = '(GNU CLI)';
        }

        const clangKits: Kit[] = [];
        for (const vs of vsInstalls) {
            const install_name = vsDisplayName(vs);
            const vsArch = (version?.target && version.target.triple.includes('i686-pc')) ? 'x86' : 'x64';
            const archForKitName = vsArch === 'x86' ? 'x86' : 'amd64';
            const clangArchPath = (vsArch === "x64") ? "x64\\" : "";
            const clangKitName: string = `Clang ${version?.version} ${clang_cli} - ${archForKitName} for MSVC ${vs.installationVersion} (${install_name})`;
            const clangExists = async () => {
                const exists = binPath.startsWith(`${vs.installationPath}\\VC\\Tools\\Llvm\\${clangArchPath}bin`) && await util.checkFileExists(util.lightNormalizePath(binPath));
                return exists;
            };
            if (isClangGnuCli) {
                if (await clangExists()) {
                    clangKits.push({
                        name: clangKitName,
                        visualStudio: kitVSName(vs),
                        visualStudioArchitecture: vsArch,
                        compilers: {
                            C: binPath,
                            CXX: binPath
                        },
                        isTrusted: dir.isTrusted
                    });
                }
            } else {
                const installationVersion = /^(\d+)+./.exec(vs.installationVersion);
                const generatorName: string | undefined = installationVersion ? VsGenerators[installationVersion[1]] : undefined;
                if (generatorName) {
                    if (await clangExists()) {
                        clangKits.push({
                            name: clangKitName,
                            visualStudio: kitVSName(vs),
                            visualStudioArchitecture: vsArch,
                            preferredGenerator: {
                                name: generatorName,
                                platform: generatorPlatformFromVSArch[vsArch] as string || vsArch,
                                toolset: `ClangCL,host=${vsArch}`
                            },
                            compilers: {
                                C: binPath,
                                CXX: binPath
                            },
                            isTrusted: dir.isTrusted
                        });
                    }
                }
            }
        }

        return clangKits;
    });
    return ([] as Kit[]).concat(...kits);
}

export async function scanForClangForMSVCKits(searchPaths: PathWithTrust[], cmakePath?: string): Promise<Promise<Kit[]>[]> {
    const vs_installs = await vsInstallations();
    const results = searchPaths.map(p => scanDirForClangForMSVCKits(p, vs_installs, cmakePath));
    return results;
}

async function getVSInstallForKit(kit: Kit): Promise<VSInstallation | undefined> {
    if (process.platform !== "win32") {
        return undefined;
    }

    console.assert(kit.visualStudio);
    console.assert(kit.visualStudioArchitecture);

    const installs = await vsInstallations();
    const match = (inst: VSInstallation) =>
        // old Kit format
        (legacyKitVSName(inst) === kit.visualStudio) ||
        // new Kit format
        (kitVSName(inst) === kit.visualStudio) ||
        // Clang for VS kit format
        (!!kit.compilers && kit.name.indexOf("Clang") >= 0 && kit.name.indexOf(vsDisplayName(inst)) >= 0);

    const inst = installs.find(match);
    if (!inst) {
        log.warning(localize('vs.instance.not.found.run.scan.kits',
            'VS installation instance not found for kit "{0}" - ({1}). It is recommended you re-scan the kits and also remove any user-local entries that are not present anymore on the system.',
            kit.name, kit?.visualStudio));
    }

    return inst;
}

export async function getVSKitEnvironment(kit: Kit): Promise<Environment | null> {
    const requested = await getVSInstallForKit(kit);
    if (!requested) {
        return null;
    }

    return varsForVSInstallation(requested, kit.visualStudioArchitecture!, kit.preferredGenerator?.platform, undefined, kit.visualStudioArguments);
}

/**
 * kit.environmentVariables have higher priority, we expand `Environment` with
 * `environmentSetupScript` first, then expand and update `Environment` with`environmentVariables`
 * @param kit The kit for evaluate `Environment`
 * @param opts The expand options for evaluate `Environment`
 * @returns `Environment`
 */
export async function effectiveKitEnvironment(kit: Kit, opts?: expand.ExpansionOptions): Promise<Environment> {
    const inheritedPath = process.env.PATH ?? '';
    const shell_vars = kit.environmentSetupScript ? await getShellScriptEnvironment(kit, opts) : undefined;
    const host_env = shell_vars ?? process.env;
    let env = EnvironmentUtils.create(host_env);
    const kit_env = EnvironmentUtils.create(kit.environmentVariables);
    const getVSKitEnv = process.platform === 'win32' && kit.visualStudio && kit.visualStudioArchitecture;
    if (!getVSKitEnv) {
        const expandOptions: expand.ExpansionOptions = opts ? { ...opts, envOverride: host_env, penvOverride: host_env } : {
            vars: {} as expand.KitContextVars,
            envOverride: host_env,
            penvOverride: host_env
        };
        for (const env_var of Object.keys(kit_env)) {
            env[env_var] = await expand.expandString(kit_env[env_var], expandOptions);
        }

        if (process.platform === 'win32') {
            const path_list: string[] = [];
            const cCompiler = kit.compilers?.C;
            /* Force add the compiler executable dir to the PATH env */
            if (cCompiler) {
                path_list.push(path.dirname(cCompiler));
            }
            const mingwPath = env['CMT_MINGW_PATH'];
            if (mingwPath) {
                path_list.push(mingwPath);
            }
            if (env.hasOwnProperty('PATH')) {
                // since mingwPath is at the front of path_list, we shouldn't need to remove other mingw from env['PATH']
                path_list.push(env['PATH'] ?? '');
                env['PATH'] = path_list.join(';');
            }
        }
    } else {
        const vs_vars = await getVSKitEnvironment(kit);
        env = EnvironmentUtils.merge([env, vs_vars]);
        if (vs_vars?.PATH && shell_vars?.PATH) {
            // Merge after cmd.exe has finished so a long PATH cannot disrupt VS setup, and MSVC tools stay first.
            const mergedPaths = [vs_vars.PATH];
            const seen = new Set([inheritedPath, vs_vars.PATH].flatMap(value => value.split(path.delimiter).map(util.platformNormalizePath)));
            for (const entry of shell_vars.PATH.split(path.delimiter)) {
                if (!entry.trim()) {
                    continue;
                }
                const normalized = util.platformNormalizePath(entry);
                if (normalized && !seen.has(normalized)) {
                    seen.add(normalized);
                    mergedPaths.push(entry);
                }
            }
            env.PATH = mergedPaths.join(path.delimiter);
        }
        const expandOptions: expand.ExpansionOptions = opts ? { ...opts, envOverride: env, penvOverride: env } : {
            vars: {} as expand.KitContextVars,
            envOverride: env,
            penvOverride: env
        };
        for (const env_var of Object.keys(kit_env)) {
            env[env_var] = await expand.expandString(kit_env[env_var], expandOptions);
        }
    }
    log.debug(localize('kit.env', 'The environment for kit {0}: {1}', `'${kit.name}'`, JSON.stringify(env, null, 2)));
    return env;
}

export async function findCLCompilerPath(env?: Environment): Promise<string | null> {
    if (!env) {
        return null;
    }
    const path_val = env['PATH'];
    if (!path_val) {
        return null;
    }
    const path_ext = env['PATHEXT'];
    if (!path_ext) {
        return null;
    }
    for (const dir of path_val.split(';')) {
        for (const ext of path_ext.split(';')) {
            const fname = `cl${ext}`;
            const testpath = path.join(dir, fname);
            const stat = await fs.tryStat(testpath);
            if (stat && !stat.isDirectory()) {
                return testpath;
            }
        }
    }
    return null;
}

export interface KitScanOptions {
    ignorePath?: boolean;
    scanDirs?: string[];
    useDefaultScanDirs?: boolean;
}

/**
 * Search for Kits available on the platform.
 * @returns A list of Kits.
 */
export async function scanForKits(cmakePath?: string, opt?: KitScanOptions) {
    log.debug(localize('scanning.for.kits.on.system', 'Scanning for Kits on system'));
    const prog = {
        location: vscode.ProgressLocation.Notification,
        title: localize('scanning.for.kits', 'Scanning for kits')
    };

    const untrusted_paths = new Set<string>();

    const result = await vscode.window.withProgress(prog, async pr => {
        const isWin32 = process.platform === 'win32';

        pr.report({ message: localize('scanning.for.cmake.kits', 'Scanning for CMake kits...') });

        // Maps paths to booleans indicating if the path is trusted.
        const scan_paths = new Map<string, boolean>();
        function addScanPath(path: string, trusted: boolean, paths?: Map<string, boolean>) {
            if (opt?.useDefaultScanDirs === false && !opt.scanDirs?.includes(path)) {
                return;
            }
            const normalizedPath = util.lightNormalizePath(path);
            const map = paths ?? scan_paths;
            map.set(normalizedPath, map.get(normalizedPath) || trusted);
        }

        // Search directories on `PATH` for compiler binaries
        if (process.env.hasOwnProperty('PATH')) {
            if (opt && opt.ignorePath) {
                log.debug(localize('skip.scan.path', 'Skipping scan of PATH'));
            } else {
                const sep = isWin32 ? ';' : ':';
                for (const dir of (process.env.PATH as string).split(sep)) {
                    // Directories on PATH are considered trusted
                    addScanPath(dir, true);
                }
            }
        }

        if (opt?.scanDirs) {
            for (const dir of opt.scanDirs) {
                addScanPath(dir, true);
            }
        }

        // Search them all in parallel
        let kit_promises = [] as Promise<Kit[]>[];

        // Default installation locations
        paths.windows.defaultCompilerPaths.LLVM.forEach(p => addScanPath(p.path, p.isTrusted));
        paths.windows.defaultCompilerPaths.MSYS2.forEach(p => addScanPath(p.path, p.isTrusted));

        const compiler_kits = Array.from(scan_paths).map(path_el => scanDirForCompilerKits(path_el[0], path_el[1], pr));
        kit_promises = kit_promises.concat(compiler_kits);

        if (isWin32) {
            // Prepare clang-cl search paths
            const clang_paths = new Map<string, boolean>();

            // LLVM_ROOT environment variable location
            if (process.env.hasOwnProperty('LLVM_ROOT')) {
                const llvm_root = path.normalize(process.env.LLVM_ROOT as string + "\\bin");
                addScanPath(llvm_root, true, clang_paths);
            }

            // PATH environment variable locations
            scan_paths.forEach((isTrusted, path) => addScanPath(path, isTrusted, clang_paths));

            // Paths provided by the user
            for (const path of opt?.scanDirs ?? []) {
                addScanPath(path, true, clang_paths);
            }

            // LLVM bundled in VS locations
            const vs_installs = await vsInstallations();
            const bundled_clang_paths: string[] = [];
            vs_installs.forEach(vs_install => {
                bundled_clang_paths.push(vs_install.installationPath + "\\VC\\Tools\\Llvm\\bin");
                bundled_clang_paths.push(vs_install.installationPath + "\\VC\\Tools\\Llvm\\x64\\bin");
            });
            bundled_clang_paths.forEach(path_el => addScanPath(path_el, true, clang_paths));

            // Scan for kits
            const vs_kits = scanForVSKits(pr);
            kit_promises.push(vs_kits);
            const clang_kits = await scanForClangForMSVCKits(
                // eslint-disable-next-line arrow-body-style
                Array.from(clang_paths).map(([path, isTrusted]) => {
                    return { path, isTrusted };
                }), cmakePath);
            kit_promises = kit_promises.concat(clang_kits);
        }

        const arrays = await Promise.all(kit_promises);
        const kits = ([] as Kit[]).concat(...arrays);
        kits.map(k => log.info(localize(
            'found.kit',
            'Found Kit ({0}): {1}',
            k.isTrusted ? localize('trusted', 'trusted') : localize('untrusted', 'untrusted'),
            k.name)));

        scan_paths.forEach((isTrusted, path) => !isTrusted ? untrusted_paths.add(path) : undefined);

        return kits;
    });

    const untrustedKits = result.filter(kit => !kit.isTrusted);
    if (untrustedKits.length > 0) {
        void vscode.window.showWarningMessage<{ action: 'yes' | 'no'; title: string }>(
            localize(
                'untrusted.kits.found',
                'Compiler kits may be present in these directories: {0}. Would you like to scan and execute potential compilers in these directories by adding them to "cmake.additionalCompilerSearchDirs"?',
                Array.from(untrusted_paths).toString()),
            { action: 'yes', title: localize('yes', 'Yes') },
            { action: 'no', title: localize('no', 'No') }).then(async action => {
            if (action?.action === 'yes') {
                const settings = vscode.workspace.getConfiguration('cmake');
                const additionalCompilerSearchDirs = settings.get<string[]>('additionalCompilerSearchDirs', []);
                additionalCompilerSearchDirs.push(...Array.from(untrusted_paths));
                await settings.update('additionalCompilerSearchDirs', additionalCompilerSearchDirs, vscode.ConfigurationTarget.Global);
                await vscode.commands.executeCommand('cmake.scanForKits');
            }
        });
    }

    return result.filter(kit => kit.isTrusted);
}

// Guard to prevent concurrent calls from multiple projects in the same workspace.
let scanForKitsInProgress = false;

/**
 * Possible outcomes for the kit scan decision logic.
 * - 'scan': A version mismatch was detected and scanning is enabled; proceed with scanning.
 * - 'skip-and-update-version': A version mismatch was detected but scanning is disabled; update the saved version without scanning.
 * - 'blocked-by-concurrent': A version mismatch was detected but another scan is already in progress.
 * - 'no-action': The saved version matches the current version, or we're in test mode.
 */
export type ScanForKitsAction = 'scan' | 'skip-and-update-version' | 'blocked-by-concurrent' | 'no-action';

/**
 * Pure decision function for whether to scan for kits.
 * Extracted for testability from scanForKitsIfNeeded.
 */
export function determineScanForKitsAction(
    kitsVersionSaved: number | undefined,
    kitsVersionCurrent: number,
    enableAutomaticKitScan: boolean,
    isScanInProgress: boolean,
    isAlreadyScanning: boolean,
    isTestMode: boolean
): ScanForKitsAction {
    if ((!kitsVersionSaved || kitsVersionSaved !== kitsVersionCurrent) && !isTestMode) {
        if (isScanInProgress || isAlreadyScanning) {
            return 'blocked-by-concurrent';
        }
        if (!enableAutomaticKitScan) {
            return 'skip-and-update-version';
        }
        return 'scan';
    }
    return 'no-action';
}

// Rescan if the kits versions (extension context state var versus value defined for this release) don't match.
export async function scanForKitsIfNeeded(project: CMakeProject): Promise<boolean> {
    const kitsVersionSaved = project.workspaceContext.state.extensionContext.globalState.get<number>('kitsVersionSaved');
    const kitsVersionCurrent = 2;

    const action = determineScanForKitsAction(
        kitsVersionSaved,
        kitsVersionCurrent,
        project.workspaceContext.config.enableAutomaticKitScan,
        scanForKitsInProgress,
        kitsController.KitsController.isScanningForKits(),
        util.isTestMode()
    );

    if (action === 'no-action' || action === 'blocked-by-concurrent') {
        return false;
    }

    scanForKitsInProgress = true;
    try {
        if (action === 'skip-and-update-version') {
            // Respect the user's preference to disable automatic kit scanning.
            await project.workspaceContext.state.extensionContext.globalState.update('kitsVersionSaved', kitsVersionCurrent);
            return false;
        }

        // action === 'scan'
        log.info(localize('silent.kits.rescan', 'Detected kits definition version change from {0} to {1}. Silently scanning for kits.', kitsVersionSaved, kitsVersionCurrent));
        await kitsController.KitsController.scanForKits(await project.getCMakePathofProject(), {
            removeStaleCompilerKits: project.workspaceContext.config.removeStaleKitsOnScan
        });
        await project.workspaceContext.state.extensionContext.globalState.update('kitsVersionSaved', kitsVersionCurrent);
        return true;
    } finally {
        scanForKitsInProgress = false;
    }
}

/**
 * Generates a string description of a kit. This is shown to the user.
 * @param kit The kit to generate a description for
 */
export async function descriptionForKit(kit: Kit, shortVsName: boolean = false): Promise<string> {
    if (kit.description) {
        return kit.description;
    }
    if (kit.toolchainFile) {
        return localize('kit.for.toolchain.file', 'Kit for toolchain file {0}', kit.toolchainFile);
    }
    if (kit.visualStudio) {
        if (kit.compilers) {
            // Clang for MSVC
            const compilers = Object.keys(kit.compilers).map(k => `${k} = ${kit.compilers![k]}`);
            return localize('using.compilers', 'Using compilers: {0}', compilers.join(', '));
        } else if (shortVsName) {
            const hostTargetArch = getHostTargetArchString(kit.visualStudioArchitecture!, kit.preferredGenerator?.platform);
            if (kit.preferredGenerator) {
                return localize('using.compilers.for.VS', 'Using compilers for {0} ({1} architecture)', kit.preferredGenerator?.name, hostTargetArch);
            } else {
                return localize('using.compilers.for.VS2', 'Using compilers for Visual Studio ({0} architecture)', hostTargetArch);
            }
        } else {
            // MSVC
            const vs_install = await getVSInstallForKit(kit);
            if (vs_install) {
                const hostTargetArch = getHostTargetArchString(kit.visualStudioArchitecture!, kit.preferredGenerator?.platform);
                return localize('using.compilers.for.VS', 'Using compilers for {0} ({1} architecture)', vsVersionName(vs_install), hostTargetArch);
            }
            return '';
        }
    }
    if (kit.compilers) {
        const compilers = Object.keys(kit.compilers).map(k => `${k} = ${kit.compilers![k]}`);
        return localize('using.compilers', 'Using compilers: {0}', compilers.join(', '));
    }
    if (kit.name === SpecialKits.ScanForKits) {
        return localize('search.for.compilers', 'Search for compilers on this computer');
    }
    if (kit.name === SpecialKits.Unspecified) {
        return localize('unspecified.let.cmake.guess', 'Unspecified (Let CMake guess what compilers and environment to use)');
    }
    if (kit.name === SpecialKits.ScanSpecificDir) {
        return localize('search.for.compilers.in.dir', 'Search recursively for compilers in a specific directory (max depth: 5)');
    }

    return '';
}

export async function readKitsFile(filePath: string, workspaceFolder?: string, expansionOptions?: expand.ExpansionOptions): Promise<Kit[] | undefined> {
    const fileStats = await fs.tryStat(filePath);
    if (!fileStats) {
        log.debug(localize('not.reading.nonexistent.kit', 'Not reading non-existent kits file: {0}', filePath));
        return [];
    }
    if (!fileStats.isFile()) {
        log.debug(localize('not.reading.invalid.path', 'Not reading invalid kits file: {0}', filePath));
        return [];
    }
    log.debug(localize('reading.kits.file', 'Reading kits file {0}', filePath));
    const content_str = await fs.readFile(filePath);
    // If the file is empty or whitespace-only, it's likely being written to (non-atomic write race).
    // Return undefined so callers can retain their previous kits in memory.
    if (!content_str.trim()) {
        log.debug(localize('kits.file.empty', 'Kits file {0} is empty, likely mid-write. Skipping parse.', filePath));
        return undefined;
    }
    let kits_raw: object[] = [];
    try {
        kits_raw = json5.parse(content_str.toLocaleString());
    } catch (e) {
        log.error(localize('failed.to.parse', 'Failed to parse {0}: {1}', path.basename(filePath), util.errorToString(e)));
        if (e instanceof Error && e.stack) {
            log.debug(e.stack);
        }
        return undefined;
    }
    const validator = await loadSchema('./schemas/kits-schema.json');
    const is_valid = validator(kits_raw);
    if (!is_valid) {
        const errors = validator.errors!;
        log.error(localize('invalid.file.error', 'Invalid kit contents {0} ({1}):', path.basename(filePath), filePath));
        for (const err of errors) {
            log.error(` >> ${err.instancePath}: ${err.message}`);
        }
        return [];
    }
    const kits = (kits_raw as Kit[]).map(kit => {
        // Serialized kits are trusted for backwards compatibility if not otherwise specified.
        kit.isTrusted = kit.isTrusted === undefined ? true : kit.isTrusted;
        return kit;
    });
    log.info(localize('successfully.loaded.kits', 'Successfully loaded {0} kits from {1}', kits.length, filePath));

    const expandedKits: Kit[] = [];
    if (!expansionOptions) {
        expansionOptions = {
            vars: {
                buildKit: '${buildKit}',
                buildType: '${buildType}',
                buildKitVendor: '${buildKitVendor}',
                buildKitTriple: '${buildKitTriple}',
                buildKitVersion: '${buildKitVersion}',
                buildKitHostOs: '${buildKitVendor}',
                buildKitTargetOs: '${buildKitTargetOs}',
                buildKitTargetArch: '${buildKitTargetArch}',
                buildKitVersionMajor: '${buildKitVersionMajor}',
                buildKitVersionMinor: '${buildKitVersionMinor}',
                generator: '${generator}',
                userHome: paths.userHome,
                workspaceFolder: workspaceFolder ? workspaceFolder : '${workspaceFolder}',
                workspaceFolderBasename: workspaceFolder ? path.basename(workspaceFolder) : '${workspaceFolderBasename}',
                sourceDir: '${sourceDir}',
                workspaceHash: '${workspaceHash}',
                workspaceRoot: workspaceFolder ? workspaceFolder : '${workspaceRoot}',
                workspaceRootFolderName: workspaceFolder ? path.basename(workspaceFolder) : '${workspaceRootFolderName}'
            }
        };
    }
    for (const kit of dropNulls(kits)) {
        expansionOptions.vars.buildKit = kit.name;
        if (kit.toolchainFile) {
            kit.toolchainFile = await expand.expandString(kit.toolchainFile, expansionOptions);
        }
        if (kit.compilers) {
            for (const lang in kit.compilers) {
                kit.compilers[lang] = await expand.expandString(kit.compilers[lang], expansionOptions);
            }
        }
        expandedKits.push(kit);
    }
    return expandedKits;
}

/**
 * Get the path to a workspace-specific cmake-kits.json for a given worksapce directory
 * @param dirPath The directory of a workspace
 */
export function kitsPathForWorkspaceDirectoryPath(dirPath: string): string {
    return path.join(dirPath, '.vscode/cmake-kits.json');
}

/**
 * Get the path to the workspace-specific cmake-kits.json for a given WorkspaceFolder object
 * @param ws The workspace folder
 */
export function kitsPathForWorkspaceFolder(ws: vscode.WorkspaceFolder): string {
    return kitsPathForWorkspaceDirectoryPath(ws.uri.fsPath);
}

/**
 * Get the kits declared for the given workspace directory. Looks in `.vscode/cmake-kits.json`.
 * @param workspaceFolder The path to a VSCode workspace directory
 */
export async function kitsForWorkspaceDirectory(workspaceFolder: string): Promise<Kit[]> {
    const ws_kits_file = path.join(workspaceFolder, '.vscode/cmake-kits.json');
    return await readKitsFile(ws_kits_file, workspaceFolder) ?? [];
}

/**
 * Get the kits defined by the user in the files pointed by "cmake.additionalKits".
 */
export async function getAdditionalKits(project: CMakeProject): Promise<Kit[]> {
    const opts: expand.ExpansionOptions = await project.getExpansionOptions();
    const expandedAdditionalKitFiles: string[] = await project.getExpandedAdditionalKitFiles();

    let additionalKits: Kit[] = [];
    for (const kitFile of expandedAdditionalKitFiles) {
        const kits = await readKitsFile(kitFile, project.workspaceContext.folder.uri.fsPath, opts);
        if (kits) {
            additionalKits = additionalKits.concat(kits);
        }
    }
    return additionalKits;
}

export function kitChangeNeedsClean(newKit: Kit, oldKit: Kit | null): boolean {
    if (!oldKit) {
        // First kit? We never clean
        log.debug(localize('clean.not.needed', 'Clean not needed: No prior Kit selected'));
        return false;
    }
    const important_params = (k: Kit) => ({
        compilers: k.compilers,
        vs: k.visualStudio,
        vsArch: k.visualStudioArchitecture,
        vsArgs: k.visualStudioArguments,
        tc: k.toolchainFile,
        preferredGeneratorName: k.preferredGenerator ? k.preferredGenerator.name : null,
        preferredGeneratorPlatform: k.preferredGenerator && k.preferredGenerator.platform ? k.preferredGenerator.platform : null,
        preferredGeneratorToolset: k.preferredGenerator && k.preferredGenerator.toolset ? k.preferredGenerator.toolset : null
    });
    const new_imp = important_params(newKit);
    const old_imp = important_params(oldKit);
    if (compare(new_imp, old_imp) !== Ordering.Equivalent) {
        log.debug(localize('clean.needed', 'Need clean: Kit changed'));
        return true;
    } else {
        return false;
    }
}
