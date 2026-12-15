import { setCMakeDebuggerAvailableContext } from '@cmt/cmakeExecutable';
import { expect } from 'chai';
import * as sinon from 'sinon';
import * as vscode from 'vscode';

suite('cmake:cmakeDebuggerAvailable context', () => {
    const sandbox = sinon.createSandbox();
    let executeCommand: sinon.SinonStub;

    const debuggerContextCalls = () => executeCommand.getCalls().filter(c =>
        c.args[0] === 'setContext' && c.args[1] === 'cmake:cmakeDebuggerAvailable');

    setup(async () => {
        executeCommand = sandbox.stub(vscode.commands, 'executeCommand').resolves(undefined);

        // initialize available context to known state
        await setCMakeDebuggerAvailableContext(false);
        executeCommand.resetHistory();
    });

    teardown(() => sandbox.restore());

    test('sends setContext once for repeated identical values', async () => {
        const debuggerAvailableValue = true;

        await setCMakeDebuggerAvailableContext(debuggerAvailableValue);
        await setCMakeDebuggerAvailableContext(debuggerAvailableValue);
        await setCMakeDebuggerAvailableContext(debuggerAvailableValue);

        const calls = debuggerContextCalls();
        expect(calls).to.have.lengthOf(1);
        expect(calls[0].args[2]).to.equal(debuggerAvailableValue);
    });

    test('sends setContext again when the value changes', async () => {
        await setCMakeDebuggerAvailableContext(true);
        await setCMakeDebuggerAvailableContext(false);

        expect(debuggerContextCalls().map(c => c.args[2])).to.deep.equal([true, false]);
    });

    test('retries after a failed setContext', async () => {
        executeCommand.onFirstCall().rejects(new Error('rpc failed'));

        await setCMakeDebuggerAvailableContext(true).catch(() => {});
        await setCMakeDebuggerAvailableContext(true);

        expect(debuggerContextCalls().map(c => c.args[2])).to.deep.equal([true, true]);
    });

    test('resends the previous value after a failed change', async () => {
        executeCommand.onFirstCall().rejects(new Error('rpc failed'));

        await setCMakeDebuggerAvailableContext(true).catch(() => {});
        await setCMakeDebuggerAvailableContext(false);

        expect(debuggerContextCalls().map(c => c.args[2])).to.deep.equal([true, false]);
    });
});
