export enum CTestDiscoveryFailure {
    NoTestFile = -1,
    CTestNotFound = -2,
    ExecutionFailed = -3
}

export function refreshTestsTaskExitCode(discoveryResult: number): number {
    if (discoveryResult === CTestDiscoveryFailure.NoTestFile) {
        return 0;
    }
    return discoveryResult >= 0 ? discoveryResult : -1;
}
