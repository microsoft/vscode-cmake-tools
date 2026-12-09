import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as nls from 'vscode-nls';
import { CMakeDriver } from '@cmt/drivers/drivers';
import { CoverageRunner } from '@cmt/config';
import { expandString } from '@cmt/expand';
import { EnvironmentUtils } from '@cmt/environmentVariables';
import * as logging from '@cmt/logging';
import * as proc from '@cmt/proc';
import * as util from '@cmt/util';

nls.config({ messageFormat: nls.MessageFormat.bundle, bundleFormat: nls.BundleFormat.standalone })();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();
const log = logging.createLogger('coverage-runner');

export interface CoverageRunnerResult {
    ctestExitCode: number | null;
    collectorExitCode: number;
}

function isRunnerResult(value: unknown): value is CoverageRunnerResult {
    if (!value || typeof value !== 'object') {
        return false;
    }
    const result = value as Partial<CoverageRunnerResult>;
    return (result.ctestExitCode === null || Number.isInteger(result.ctestExitCode))
        && Number.isInteger(result.collectorExitCode);
}

/**
 * Runs one CTest invocation through the configured coverage runner.
 * The result file belongs to this invocation and is never reused.
 */
export async function executeCoverageRunner(
    driver: CMakeDriver, runner: CoverageRunner, ctestPath: string, ctestArgs: string[],
    testNames: string[], cancellation: vscode.CancellationToken, consumer: proc.OutputConsumer
): Promise<CoverageRunnerResult | undefined> {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cmake-tools-coverage-'));
    const resultFile = path.join(directory, 'result.json');
    try {
        if (typeof runner.command !== 'string' || !runner.command.trim()
            || (runner.args !== undefined && (!Array.isArray(runner.args) || !runner.args.every(arg => typeof arg === 'string')))) {
            throw new Error(localize('coverage.runner.invalid.configuration', 'Invalid coverage runner configuration.'));
        }
        const command = await expandString(runner.command, driver.expansionOptions);
        const args = await Promise.all((runner.args ?? []).map(arg => expandString(arg, driver.expansionOptions)));
        const environment = EnvironmentUtils.merge([
            await driver.getCTestCommandEnvironment(),
            {
                CMAKE_TOOLS_COVERAGE_RESULT: resultFile,
                CMAKE_TOOLS_COVERAGE_TEST_NAMES: JSON.stringify(testNames)
            }
        ]);
        if (cancellation.isCancellationRequested) {
            return undefined;
        }

        const child = driver.executeCommand(command, [...args, ctestPath, ...ctestArgs], consumer,
            { environment, cwd: driver.binaryDir });
        let termination: Promise<void> | undefined;
        const terminate = () => {
            if (child.child && child.child.exitCode === null && child.child.signalCode === null && !termination) {
                termination = util.termProc(child.child, true).then(() => {}, error => {
                    log.error(localize('coverage.runner.termination.failed', 'Failed to terminate the coverage runner: {0}', String(error)));
                });
            }
        };
        const cancellationHandler = cancellation.onCancellationRequested(terminate);
        try {
            // Handle cancellation between the initial check and registration.
            if (cancellation.isCancellationRequested) {
                terminate();
            }
            const result = await child.result;
            if (cancellation.isCancellationRequested) {
                return undefined;
            }
            if (result.retc !== 0) {
                throw new Error(localize('coverage.runner.process.failed', 'Coverage runner exited with code {0}: {1}', String(result.retc), result.stderr));
            }
            let value: unknown;
            try {
                value = JSON.parse(await fs.promises.readFile(resultFile, 'utf8'));
            } catch (error) {
                throw new Error(localize('coverage.runner.result.unreadable', 'Coverage runner did not produce a readable result: {0}', String(error)));
            }
            if (!isRunnerResult(value)) {
                throw new Error(localize('coverage.runner.result.invalid', 'Coverage runner produced an invalid result.'));
            }
            if (cancellation.isCancellationRequested) {
                return undefined;
            }
            return value;
        } finally {
            cancellationHandler.dispose();
            await termination;
        }
    } finally {
        try {
            await fs.promises.unlink(resultFile);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                log.warning(localize('coverage.runner.cleanup.failed', 'Could not remove coverage runner result: {0}', String(error)));
            }
        }
        try {
            await fs.promises.rmdir(directory);
        } catch (error) {
            log.warning(localize('coverage.runner.cleanup.failed', 'Could not remove coverage runner result: {0}', String(error)));
        }
    }
}
