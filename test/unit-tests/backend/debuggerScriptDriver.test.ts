import { expect } from 'chai';
import * as sinon from 'sinon';
import * as cmake from '@cmt/cmakeExecutable';
import * as extension from '@cmt/extension';
import * as proc from '@cmt/proc';
import { executeScriptWithDebugger } from '@cmt/debug/cmakeDebugger/debuggerScriptDriver';
import { CMakeOutputConsumer, StateMessage } from '@cmt/diagnostics/cmake';

suite('CMake script debugger startup', () => {
    setup(() => {
        sinon.stub(extension, 'extensionManager').value({
            getActiveProject: () => ({
                getCMakePathofProject: async () => 'cmake',
                workspaceContext: { config: {} }
            })
        });
        sinon.stub(cmake, 'getCMakeExecutableInformation').resolves({
            path: 'cmake', isDebuggerSupported: true
        } as cmake.CMakeExecutable);
    });

    teardown(() => sinon.restore());

    for (const retc of [0, 1, null, "rejected"] as const) {
        test(`stops waiting when CMake exits before readiness (code ${retc})`, async () => {
            const clock = sinon.useFakeTimers();
            const ready = sinon.spy();
            const stopped = sinon.spy();
            sinon.stub(proc, 'execute').returns({
                child: undefined,
                result: retc === 'rejected'
                    ? Promise.reject(new Error('Could not start CMake'))
                    : Promise.resolve({ retc, stdout: '', stderr: '' })
            });
            const run = executeScriptWithDebugger('test.cmake', [], new Map(), {
                pipeName: 'pipe', debuggerIsReady: ready, debuggerStoppedDueToPreconditions: stopped
            }, ['--']);
            await clock.tickAsync(100);
            expect(stopped.calledOnce).to.equal(true);
            expect(ready.called).to.equal(false);
            await run;
        });
    }

    test('honors a ready message received before exit', async () => {
        const ready = sinon.spy();
        const stopped = sinon.spy();
        sinon.stub(proc, 'execute').callsFake((_command, _args, output) => {
            (output as CMakeOutputConsumer).stateMessages.push(StateMessage.WaitingForDebuggerClient);
            return { child: undefined, result: Promise.resolve({ retc: 0, stdout: '', stderr: '' }) };
        });
        await executeScriptWithDebugger('test.cmake', [], new Map(), {
            pipeName: 'pipe', debuggerIsReady: ready, debuggerStoppedDueToPreconditions: stopped
        });
        expect(ready.calledOnce).to.equal(true);
        expect(stopped.called).to.equal(false);
    });
});
