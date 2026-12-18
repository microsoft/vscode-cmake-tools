import type { CancellationToken, Disposable, TaskExecution, tasks } from 'vscode';

type TaskStatus = number | 'unknown';

export async function waitForPreConfigureTask(
    events: Pick<typeof tasks, 'onDidEndTask' | 'onDidEndTaskProcess'>,
    start: () => PromiseLike<TaskExecution>,
    token?: CancellationToken
): Promise<TaskStatus | 'cancelled'> {
    const subscriptions: Disposable[] = [];
    // The task can end before executeTask returns the execution to match.
    const earlyEnds = new Map<TaskExecution, TaskStatus>();
    let execution: TaskExecution | undefined;
    let outcome: TaskStatus | 'cancelled' | undefined;
    let finish!: (status: TaskStatus | 'cancelled') => void;
    const result = new Promise<TaskStatus | 'cancelled'>(resolve => finish = resolve);
    const settle = (status: TaskStatus | 'cancelled') => {
        outcome = status;
        finish(status);
    };
    const taskEnded = (ended: TaskExecution, status: TaskStatus) => {
        if (outcome !== undefined) {
            return;
        }
        if (execution === ended) {
            settle(status);
        } else if (!execution && (status !== 'unknown' || !earlyEnds.has(ended))) {
            earlyEnds.set(ended, status);
        }
    };

    try {
        // VS Code reports process status before task end when it has a status to send.
        subscriptions.push(events.onDidEndTaskProcess(e => taskEnded(e.execution, e.exitCode ?? 'unknown')));
        subscriptions.push(events.onDidEndTask(e => taskEnded(e.execution, 'unknown')));
        if (token) {
            subscriptions.push(token.onCancellationRequested(() => {
                if (outcome === undefined) {
                    settle('cancelled');
                    execution?.terminate();
                }
            }));
            if (token.isCancellationRequested) {
                return 'cancelled';
            }
        }

        const startAndWait = async () => {
            execution = await start();
            if (outcome === 'cancelled') {
                execution.terminate();
            } else {
                const status = earlyEnds.get(execution);
                earlyEnds.clear();
                if (status !== undefined) {
                    settle(status);
                }
            }
            return result;
        };
        // Observe a late start after cancellation so its handle is still terminated.
        return await Promise.race([startAndWait(), result]);
    } finally {
        subscriptions.forEach(subscription => subscription.dispose());
        earlyEnds.clear();
    }
}
