import { CMakeProject, ConfigureTrigger, ConfigureType } from '@cmt/cmakeProject';
import type { DebuggerInformation } from '@cmt/debug/cmakeDebugger/debuggerConfigureDriver';
import { ConfigureResult, ConfigureResultType } from '@cmt/drivers/cmakeDriver';
import { expect } from 'chai';
import * as os from 'os';
import * as sinon from 'sinon';
import * as vscode from 'vscode';

suite('Pre-configure task', () => {
    const sandbox = sinon.createSandbox();
    teardown(() => sandbox.restore());

    function deferred<T>() {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>(finish => resolve = finish);
        return { promise, resolve };
    }

    function fixture(usePresets: boolean, cached = false, delayHandle = false) {
        const task = { name: 'generate' } as vscode.Task;
        const execution = { task, terminate: sandbox.spy() };
        const unrelated = { task, terminate: sandbox.spy() };
        const handle = deferred<vscode.TaskExecution>();
        const started = deferred<void>();
        const processEnd = new vscode.EventEmitter<vscode.TaskProcessEndEvent>();
        const taskEnd = new vscode.EventEmitter<vscode.TaskEndEvent>();
        const subscriptions = new Set<vscode.Disposable>();
        const track = (subscription: vscode.Disposable) => {
            subscriptions.add(subscription);
            return new vscode.Disposable(() => {
                subscriptions.delete(subscription);
                subscription.dispose();
            });
        };
        const cancellation = new vscode.CancellationTokenSource();
        const progressCancellation = new vscode.CancellationTokenSource();
        sandbox.stub(vscode.tasks, 'onDidEndTaskProcess').callsFake(listener => track(processEnd.event(listener)));
        sandbox.stub(vscode.tasks, 'onDidEndTask').callsFake(listener => track(taskEnd.event(listener)));
        const fetch = sandbox.stub(vscode.tasks, 'fetchTasks').resolves([task]);
        const execute = sandbox.stub(vscode.tasks, 'executeTask').callsFake(() => {
            started.resolve();
            return delayHandle ? handle.promise : Promise.resolve(execution);
        });
        sandbox.stub(vscode.commands, 'executeCommand').resolves();
        sandbox.stub(vscode.window, 'withProgress').callsFake((_options, run) => run({ report() {} }, progressCancellation.token));
        const message = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
        const trackerDisposed = sandbox.spy();
        sandbox.stub(vscode.debug, 'registerDebugAdapterTrackerFactory').returns({ dispose: trackerDisposed });
        const debuggerStopped = sandbox.spy();
        const debuggerInformation = { debuggerStoppedDueToPreconditions: debuggerStopped } as unknown as DebuggerInformation;
        const configure = sandbox.stub().resolves({ exitCode: 0, resultType: ConfigureResultType.NormalOperation });
        const disposeProgress = sandbox.spy();
        const onProgress = sandbox.stub().returns({ dispose: disposeProgress });
        const driver = { shouldUseCachedConfiguration: () => cached, configure, onProgress };
        const startDriverOperation = sandbox.stub().returns({ dispose() {} });
        const folder = { uri: vscode.Uri.file(os.tmpdir()), name: 'pre-configure', index: 0 };
        const project: CMakeProject = Object.create(CMakeProject.prototype, {
            useCMakePresets: { value: usePresets },
            workspaceContext: { value: { folder, config: { preConfigureTask: task.name } } },
            sourceDir: { value: folder.uri.fsPath },
            configurePreset: { value: usePresets ? { name: 'preset' } : null },
            activeKit: { value: { name: 'kit' } },
            variantManager: { value: { hasInitialized: () => true, haveVariant: true } },
            maybeAutoSaveAll: { value: async () => true },
            getCMakeDriverInstance: { value: async () => driver },
            startDriverOperation: { value: startDriverOperation },
            cancelConfiguration: { value: async () => true },
            refreshCompileDatabase: { value: async () => {} },
            executePostConfigureTask: { value: async () => {} },
            refreshTestsAfterConfigure: { value: async () => {} },
            onReconfiguredEmitter: { value: { fire() {} } },
            _onConfigureResultEmitter: { value: { fire() {} } }
        });

        return {
            get pendingTaskListeners() {
                return subscriptions.size;
            },
            fetch, execute, started: started.promise, handle, cancellation, progressCancellation,
            execution, unrelated, processEnd, taskEnd, configure, startDriverOperation, message, debuggerStopped, trackerDisposed,
            onProgress, disposeProgress,
            run: (type = ConfigureType.Normal) => project.configureInternal(
                cached ? ConfigureTrigger.configureWithCache : ConfigureTrigger.api, [], type,
                type === ConfigureType.NormalWithDebugger ? debuggerInformation : undefined, cancellation.token
            ),
            close: async (configuring: Promise<ConfigureResult>) => {
                // Let the base implementation finish after a failed assertion without waiting for Mocha's timeout.
                handle.resolve(execution);
                await nextTurn();
                processEnd.fire({ execution, exitCode: 0 });
                taskEnd.fire({ execution });
                try {
                    await configuring;
                } finally {
                    cancellation.dispose();
                    progressCancellation.dispose();
                    taskEnd.dispose();
                    processEnd.dispose();
                }
            }
        };
    }

    const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
    const resultFromEvents = (configuring: Promise<ConfigureResult>) =>
        Promise.race([configuring, nextTurn().then(() => 'pending' as const)]);

    for (const usePresets of [true, false]) {
        const mode = usePresets ? 'presets' : 'kits';
        test(`${mode}: a task ending without a process status settles and does not configure`, async () => {
            const f = fixture(usePresets);
            const configuring = f.run(ConfigureType.NormalWithDebugger);
            try {
                await f.started;
                await nextTurn();
                f.processEnd.fire({ execution: f.unrelated, exitCode: 0 });
                f.taskEnd.fire({ execution: f.unrelated });
                expect(await resultFromEvents(configuring), 'unrelated task execution').to.equal('pending');
                f.taskEnd.fire({ execution: f.execution });
                const result = await resultFromEvents(configuring);
                expect(result, 'a dependency-only end must settle').not.to.equal('pending');
                expect((result as ConfigureResult).exitCode).not.to.equal(0);
                expect((result as ConfigureResult).stderr).to.contain('without a known exit status');
                expect(f.message.firstCall.args[0]).to.contain('without a known exit status');
                expect(f.debuggerStopped.calledOnce).to.equal(true);
                expect(f.trackerDisposed.calledOnce).to.equal(true);
                expect(f.configure.called || f.startDriverOperation.called).to.equal(false);
                expect(f.pendingTaskListeners).to.equal(0);
                expect(f.onProgress.callCount).to.equal(f.disposeProgress.callCount);
            } finally {
                await f.close(configuring);
            }
        });

        for (const exitCode of [0, 17]) {
            test(`${mode}: cached configure honors an early task exit status of ${exitCode}`, async () => {
                const f = fixture(usePresets, true, true);
                const configuring = f.run();
                try {
                    await f.started;
                    f.processEnd.fire({ execution: f.execution, exitCode });
                    f.taskEnd.fire({ execution: f.execution });
                    f.handle.resolve(f.execution);

                    const result = await resultFromEvents(configuring);
                    expect(result, 'trusted early process status').not.to.equal('pending');
                    expect((result as ConfigureResult).exitCode).to.equal(exitCode);
                    expect(f.configure.callCount).to.equal(exitCode === 0 ? 1 : 0);
                    expect(f.pendingTaskListeners).to.equal(0);
                } finally {
                    await f.close(configuring);
                }
            });
        }
    }

    for (const delayHandle of [true, false]) {
        test(`cancellation settles ${delayHandle ? 'before a cached configure gets' : 'after a debug configure gets'} the task handle`, async () => {
            const f = fixture(delayHandle, delayHandle, delayHandle);
            const configuring = f.run(delayHandle ? ConfigureType.Normal : ConfigureType.NormalWithDebugger);
            try {
                await f.started;
                await nextTurn();
                (delayHandle ? f.cancellation : f.progressCancellation).cancel();
                const result = await resultFromEvents(configuring);
                expect(result, 'cancellation must settle without an end event').not.to.equal('pending');
                expect((result as ConfigureResult).resultType).to.equal(ConfigureResultType.ForcedCancel);
                expect(f.execution.terminate.callCount).to.equal(delayHandle ? 0 : 1);
                if (delayHandle) {
                    f.handle.resolve(f.execution);
                    await nextTurn();
                }
                expect(f.execution.terminate.calledOnce).to.equal(true);
                expect(f.unrelated.terminate.called).to.equal(false);
                expect(f.configure.called || f.startDriverOperation.called).to.equal(false);
                expect(f.pendingTaskListeners).to.equal(0);
                if (!delayHandle) {
                    expect(f.debuggerStopped.calledOnce).to.equal(true);
                    expect(f.trackerDisposed.calledOnce).to.equal(true);
                }
            } finally {
                await f.close(configuring);
            }
        });
    }

    for (const exitCode of [0, 17]) {
        test(`a matching process end with status ${exitCode} does not need a second end event`, async () => {
            const f = fixture(false);
            const configuring = f.run();
            try {
                await f.started;
                await nextTurn();
                f.processEnd.fire({ execution: f.execution, exitCode });
                const result = await resultFromEvents(configuring);
                expect(result, 'a known process status must settle').not.to.equal('pending');
                expect((result as ConfigureResult).exitCode).to.equal(exitCode);
                expect(f.configure.callCount).to.equal(exitCode === 0 ? 1 : 0);
                expect(f.pendingTaskListeners).to.equal(0);
            } finally {
                await f.close(configuring);
            }
        });
    }

    test('Show Command Only does not fetch or execute the task', async () => {
        const f = fixture(true);
        const configuring = f.run(ConfigureType.ShowCommandOnly);
        try {
            expect((await configuring).exitCode).to.equal(0);
            expect(f.fetch.called || f.execute.called).to.equal(false);
            expect(f.configure.firstCall.args[6]).to.equal(true);
        } finally {
            await f.close(configuring);
        }
    });
});
