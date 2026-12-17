import { CTestDiscoveryFailure, refreshTestsTaskExitCode } from '@cmt/ctestDiscoveryResult';
import { expect } from 'chai';

suite('Refresh Tests task exit code', () => {
    test('treats a project without a CTest file as successful', () => {
        expect(refreshTestsTaskExitCode(CTestDiscoveryFailure.NoTestFile)).to.equal(0);
    });

    test('preserves the status of completed CTest discovery', () => {
        expect(refreshTestsTaskExitCode(0)).to.equal(0);
        expect(refreshTestsTaskExitCode(8)).to.equal(8);
    });

    test('maps discovery setup and execution failures to the task failure code', () => {
        expect(refreshTestsTaskExitCode(CTestDiscoveryFailure.CTestNotFound)).to.equal(-1);
        expect(refreshTestsTaskExitCode(CTestDiscoveryFailure.ExecutionFailed)).to.equal(-1);
    });
});
