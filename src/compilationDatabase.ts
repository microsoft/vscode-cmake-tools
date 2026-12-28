import * as shlex from '@cmt/shlex';
import { createLogger } from '@cmt/logging';
import { fs } from '@cmt/pr';
import * as util from '@cmt/util';
import * as nls from 'vscode-nls';

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();

const log = createLogger('compdb');

export interface CompileCommand {
    directory: string;
    file: string;
    output?: string;
    command: string; // The command string includes both commands and arguments (if any).
    arguments?: string[];
}

export class CompilationDatabase {
    private readonly infosByFilePath: Map<string, CompileCommand[]>;
    constructor(infos: CompileCommand[]) {
        this.infosByFilePath = infos.reduce(
            (acc, cur) => acc.set(util.platformNormalizePath(cur.file), [...(acc.get(util.platformNormalizePath(cur.file)) ?? []), {
                directory: cur.directory,
                file: cur.file,
                output: cur.output,
                command: cur.command,
                // compile_commands.json "command" entries are shell-escaped strings;
                // convert them to raw argv before runCompileCommand() spawns directly.
                arguments: cur.arguments ? cur.arguments : [...shlex.splitCommandLine(cur.command)]
            }]),
            new Map<string, CompileCommand[]>()
        );
    }

    get(fsPath: string, buildType?: string): CompileCommand | undefined {
        const infos = this.infosByFilePath.get(util.platformNormalizePath(fsPath)) ?? [];
        const matching = infos.filter(info => info.arguments?.some(arg => arg.endsWith(`CMAKE_INTDIR="${buildType}"`)));
        return matching.pop() ?? infos[infos.length - 1];
    }

    public static async fromFilePaths(databasePaths: string[]): Promise<CompilationDatabase | null> {
        const database: CompileCommand[] = [];

        for (const path of databasePaths) {
            if (!await fs.exists(path)) {
                continue;
            }

            const fileContent = await fs.readFile(path);
            try {
                const content = JSON.parse(fileContent.toString()) as CompileCommand[];
                database.push(...content);
            } catch (e) {
                log.warning(localize('error.parsing.compilation.database', 'Error parsing compilation database {0}: {1}', `"${path}"`, util.errorToString(e)));
                if (e instanceof Error && e.stack) {
                    log.debug(e.stack);
                }
                return null;
            }
        }

        if (database.length > 0) {
            return new CompilationDatabase(database);
        }

        return null;
    }

    public static toJson(database: CompilationDatabase | null): string {
        if (database === null) {
            return '[]';
        }

        return JSON.stringify([...database.infosByFilePath.values()].map(infos => infos[infos.length - 1]).map(({ file, command, directory }) => ({ file, command, directory })));
    }
}
