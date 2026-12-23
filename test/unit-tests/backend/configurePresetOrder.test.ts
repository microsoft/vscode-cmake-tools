import { expect } from 'chai';
import { CMakeProject } from '@cmt/cmakeProject';
import { CMakeDriver } from '@cmt/drivers/drivers';
import { BuildDirectoryDeletionError, ConfigureResultType } from '@cmt/drivers/cmakeDriver';
import { ConfigurePreset } from '@cmt/presets/preset';
import { Strand } from '@cmt/strand';

/**
 * Tests that overlapping calls to CMakeProject.setConfigurePreset are applied in
 * the order they were made (#5242). The real setConfigurePreset runs against a
 * project whose preset expansion, driver and saved state are replaced by fakes,
 * so that each request can be made to finish at a chosen time.
 */

interface Gate {
    promise: Promise<void>;
    open(): void;
}

function gate(): Gate {
    let open!: () => void;
    const promise = new Promise<void>(resolve => open = resolve);
    return { promise, open };
}

type Expand = (name: string) => Promise<ConfigurePreset>;

// Each preset is only expanded once its gate is opened, so a test can make an
// earlier request take longer than a later one.
function expandAfter(gates: Map<string, Gate>): Expand {
    return async (name: string) => {
        await gates.get(name)?.promise;
        return { name, generator: 'Ninja', binaryDir: `/build/${name}` };
    };
}

function createProject(expand: Expand, applyToDriver?: (preset: ConfigurePreset | null) => Promise<void>) {
    const applied: string[] = [];
    const saved: (string | null)[] = [];
    let active: ConfigurePreset | null = null;

    const driver = {
        async setConfigurePreset(preset: ConfigurePreset | null) {
            await applyToDriver?.(preset);
            active = preset;
            applied.push(preset?.name ?? 'null');
        }
    } as unknown as CMakeDriver;

    let current: ConfigurePreset | null = null;
    const project: CMakeProject = Object.create(CMakeProject.prototype, {
        configurePresetStrand: { value: new Strand() },
        _useCMakePresets: { value: true, writable: true },
        isDisposed: { value: false, writable: true },
        resetPresets: { value: async () => {} },
        _cmakeDriver: { value: Promise.resolve(driver), writable: true },
        _configurePreset: {
            value: {
                get value() {
                    return current;
                },
                set: (preset: ConfigurePreset | null) => current = preset
            }
        },
        statusMessage: { value: { set: () => {} } },
        folderName: { value: 'project' },
        isMultiProjectFolder: { value: false },
        workspaceContext: {
            value: {
                state: {
                    setConfigurePresetName: async (_folder: string, name: string | null) => {
                        saved.push(name);
                    }
                }
            }
        },
        getCMakePathofProject: { value: async () => 'cmake' },
        expandConfigPresetbyName: { value: expand }
    });

    return { project, applied, saved, active: () => active };
}

// The project's private state that the tests change, as setUseCMakePresets and dispose would.
interface ProjectState {
    _useCMakePresets: boolean;
    isDisposed: boolean;
}

suite('Configure preset changes are applied in request order (#5242)', () => {
    test('an earlier request that finishes late does not replace a later one', async () => {
        const slow = gate();
        const { project, applied, saved, active } = createProject(expandAfter(new Map([['restored', slow]])));

        // A presets file change reapplies "restored" while a workflow switches to "workflow".
        const first = project.setConfigurePreset('restored');
        const second = project.setConfigurePreset('workflow');

        // Let the later request run as far as it can before the earlier one is unblocked.
        await new Promise(resolve => setTimeout(resolve, 10));
        slow.open();
        await Promise.all([first, second]);

        expect(applied).to.deep.equal(['restored', 'workflow']);
        expect(saved).to.deep.equal(['restored', 'workflow']);
        expect(active()?.name).to.equal('workflow');
        expect(project.configurePreset?.name).to.equal('workflow');
    });

    test('the last of several overlapping requests is the one left active and saved', async () => {
        const gates = new Map([['a', gate()], ['b', gate()], ['c', gate()]]);
        const { project, applied, saved, active } = createProject(expandAfter(gates));

        const requests = ['a', 'b', 'c'].map(name => project.setConfigurePreset(name));
        // Unblock in reverse order of the requests.
        for (const name of ['c', 'b', 'a']) {
            gates.get(name)!.open();
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        await Promise.all(requests);

        expect(applied).to.deep.equal(['a', 'b', 'c']);
        expect(saved).to.deep.equal(['a', 'b', 'c']);
        expect(active()?.name).to.equal('c');
    });

    test('a request that fails does not block the requests after it', async () => {
        const { project, applied, saved, active } = createProject(async name => {
            if (name === 'broken') {
                throw new Error('expansion failed');
            }
            return { name, generator: 'Ninja', binaryDir: `/build/${name}` };
        });

        const failed = project.setConfigurePreset('broken').then(() => undefined, (error: Error) => error.message);
        const next = project.setConfigurePreset('good');

        expect(await failed).to.equal('expansion failed');
        await next;
        expect(applied).to.deep.equal(['good']);
        expect(saved).to.deep.equal(['good']);
        expect(active()?.name).to.equal('good');
    });
    test('a change still queued when the project switches to kits is dropped', async () => {
        const slow = gate();
        const { project, applied, saved, active } = createProject(expandAfter(new Map([['running', slow]])));

        const first = project.setConfigurePreset('running');
        const queued = project.setConfigurePreset('queued');

        // Switch to kits while the first change is still running and the second is waiting its turn.
        await new Promise(resolve => setTimeout(resolve, 5));
        (project as unknown as ProjectState)._useCMakePresets = false;
        slow.open();
        await first;

        expect(await queued).to.equal(undefined);
        expect(applied).to.deep.equal(['running']);
        expect(saved).to.deep.equal(['running']);
        expect(active()?.name).to.equal('running');
    });

    test('a change still queued when the project is disposed is dropped', async () => {
        const slow = gate();
        const { project, applied, saved } = createProject(expandAfter(new Map([['running', slow]])));

        const first = project.setConfigurePreset('running');
        const queued = project.setConfigurePreset('queued');

        // Dispose while the first change is still running and the second is waiting its turn.
        await new Promise(resolve => setTimeout(resolve, 5));
        (project as unknown as ProjectState).isDisposed = true;
        slow.open();
        await first;

        expect(await queued).to.equal(undefined);
        expect(applied).to.deep.equal(['running']);
        expect(saved).to.deep.equal(['running']);
    });

    test('a refused build directory cleanup still returns its result through the queue', async () => {
        const { project, applied, saved } = createProject(
            async name => ({ name, generator: 'Ninja', binaryDir: `/build/${name}` }),
            async () => {
                throw BuildDirectoryDeletionError.refused('The build directory contains the source folder.');
            }
        );

        const result = await project.setConfigurePreset('workflow');

        expect(result?.resultType).to.equal(ConfigureResultType.BuildDirectoryDeletionRefused);
        expect(result?.exitCode).to.equal(-1);
        expect(applied).to.deep.equal([]);
        expect(saved).to.deep.equal([]);
    });
});
