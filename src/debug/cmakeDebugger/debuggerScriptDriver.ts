import { CMakeOutputConsumer, StateMessage } from '@cmt/diagnostics/cmake';
import * as proc from '@cmt/proc';
import { DebuggerInformation } from '@cmt/debug/cmakeDebugger/debuggerConfigureDriver';
import { buildScriptDebuggerArgs } from '@cmt/debug/cmakeDebugger/debuggerScriptArgs';
import { getCMakeExecutableInformation } from '@cmt/cmakeExecutable';
import { extensionManager } from '@cmt/extension';
import * as logging from '@cmt/logging';
import * as nls from "vscode-nls";
import { EnvironmentUtils } from '@cmt/environmentVariables';

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();

const cmakeLogger = logging.createLogger('cmake');
const scriptLogger = logging.createLogger('cmake-script');

/**
 * Executes a CMake script with the debugger.
 *
 * @param scriptPath - The path to the CMake script to execute.
 * @param scriptArgs - An array of arguments to pass to the script.
 * @param scriptEnv - A map of environment variables to set for the script.
 * @param debuggerInformation - Information required to set up the debugger.
 * @param cmakeArgs - An array of arguments to pass to CMake itself, placed before `-P`.
 * @returns A promise that resolves when the script execution is complete.
 * @throws Will throw an error if the script execution fails.
 */
export async function executeScriptWithDebugger(scriptPath: string, scriptArgs: string[], scriptEnv: Map<string, string>, debuggerInformation: DebuggerInformation, cmakeArgs: string[] = []): Promise<void> {
    const outputConsumer: CMakeOutputConsumer = new CMakeOutputConsumer("", scriptLogger);

    // This is dependent on there being an active project. This feels reasonable since we're expecting them to be in a CMake project.
    // However, it could be safer to simply grab the cmake path directly from the settings.
    const cmakeProject = extensionManager?.getActiveProject();
    const cmakePath = await cmakeProject?.getCMakePathofProject();
    if (cmakeProject && cmakePath) {
        const cmakeExe = await getCMakeExecutableInformation(cmakePath, undefined, cmakeProject.folderPath);
        if (cmakeExe.isDebuggerSupported) {
            const concreteArgs = buildScriptDebuggerArgs(scriptPath, cmakeArgs, scriptArgs, `${debuggerInformation.pipeName}`, debuggerInformation.dapLog);

            cmakeLogger.info(localize('run.script', "Executing CMake script: {0}", scriptPath));

            const env = EnvironmentUtils.merge([process.env, EnvironmentUtils.create(scriptEnv)]);
            const commandShell = process.platform === 'win32' ? proc.determineShell(cmakeExe.path) : false;
            const configShell = cmakeProject.workspaceContext.config.shell;
            const shell = (commandShell || undefined) ?? configShell ?? undefined;
            const child = proc.execute(cmakeExe.path, concreteArgs, outputConsumer, { environment: env, shell, cwd: cmakeProject.folderPath || undefined });

            // CMake can exit before advertising its debugger pipe, even with exit code zero.
            let ended = false;
            const setEnded = () => {
                ended = true;
            };
            child.result.then(setEnded, setEnded);
            while (!outputConsumer.stateMessages.includes(StateMessage.WaitingForDebuggerClient)) {
                if (ended) {
                    debuggerInformation.debuggerStoppedDueToPreconditions(localize('cmake.ended.before.debugger', 'CMake ended before the debugger could connect.'));
                    return;
                }
                await new Promise(resolve => setTimeout(resolve, 50));
            }

            if (debuggerInformation.debuggerIsReady) {
                debuggerInformation.debuggerIsReady();
            }

            const result = await child.result;
            if (result.retc === 0) {
                cmakeLogger.info(localize('run.script.successful', "CMake script: {0} completed successfully.", scriptPath));
            } else {
                cmakeLogger.info(localize('run.script.failed', "CMake script: {0} completed unsuccessfully.", scriptPath));
                throw new Error("HEY");
            }
        } else {
            cmakeLogger.error(localize('run.script.cmakeDebugger.not.supported', "Cannot debug a script with this version of CMake, ensure you have CMake version 3.27 or later."));
        }
    }
}
