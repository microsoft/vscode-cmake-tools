import { rejects } from 'node:assert/strict';
import { expect } from 'chai';
import * as path from 'path';
import * as sinon from 'sinon';
import { CMakeCache } from '@cmt/cache';
import { getDebugConfiguration } from '@cmt/debug/debugger';
import { CodeModelContent } from '@cmt/drivers/codeModel';
import { fs } from '@cmt/pr';
import * as proc from '@cmt/proc';

suite('Debugger compiler discovery', () => {
    const sandbox = sinon.createSandbox();
    const target = { name: 'app', path: 'app' };

    setup(() => {
        sandbox.stub(proc, 'execute').returns({
            child: undefined,
            result: Promise.resolve({ retc: 0, stdout: '', stderr: '' })
        });
    });

    teardown(() => sandbox.restore());

    async function debugConfig(cacheContents: string, toolchains?: CodeModelContent['toolchains']) {
        const cachePath = path.join(__dirname, 'CMakeCache.txt');
        sandbox.stub(fs, 'exists').withArgs(cachePath).resolves(true);
        sandbox.stub(fs, 'readFile').withArgs(cachePath).resolves(Buffer.from(cacheContents));
        const cache = await CMakeCache.fromPath(cachePath);
        return getDebugConfiguration(cache, target, 'linux', undefined, undefined, toolchains);
    }

    test('uses the File API when a toolchain sets the compiler without a cache entry', async () => {
        const config = await debugConfig('CMAKE_TOOLCHAIN_FILE:FILEPATH=toolchain.cmake\nCMAKE_LINKER:FILEPATH=ld', new Map([
            ['CXX', { path: 'g++-toolchain' }]
        ]));
        expect(config).to.include({ type: 'cppdbg', miDebuggerPath: 'gdb-toolchain', program: target.path });
    });

    test('uses the File API when the compiler paths disagree', async () => {
        const config = await debugConfig('CMAKE_CXX_COMPILER:FILEPATH=g++-cache', new Map([
            ['CXX', { path: 'g++-toolchain' }]
        ]));
        expect(config?.miDebuggerPath).to.equal('gdb-toolchain');
    });

    test('uses the cache for the higher-priority language when its reply is missing or invalid', async () => {
        const config = await debugConfig('CMAKE_CXX_COMPILER:FILEPATH=g++-cache', new Map([
            ['CXX', { path: 'CMAKE_CXX_COMPILER-NOTFOUND' }],
            ['C', { path: 'gcc-toolchain' }]
        ]));
        expect(config?.miDebuggerPath).to.equal('gdb-cache');
    });

    test('reports a missing compiler when neither source identifies one', async () => {
        await rejects(debugConfig('CMAKE_CXX_COMPILER:FILEPATH=', new Map([
            ['CXX', { path: 'CMAKE_CXX_COMPILER-NOTFOUND' }]
        ])), /No compiler found in the CMake File API toolchains or cache/);
    });

    for (const [label, toolchains] of [
        ['both sources agree', new Map([['CXX', { path: 'g++-cache' }]])],
        ['only the cache is available', undefined]
    ] as const) {
        test(`keeps the debugger when ${label}`, async () => {
            const config = await debugConfig('CMAKE_CXX_COMPILER:FILEPATH=g++-cache', toolchains);
            expect(config?.miDebuggerPath).to.equal('gdb-cache');
        });
    }
});
