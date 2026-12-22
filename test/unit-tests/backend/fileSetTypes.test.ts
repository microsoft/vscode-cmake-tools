import * as path from 'path';
import { expect } from 'chai';
import { Uri } from 'vscode';
import { CommandInvocation, SourceList } from '@cmt/cmakeListsModifier';
import { CMakeParser } from '@cmt/cmakeParser';
import { createMockDocument } from './vscode-mock';

suite('Modify Lists file set types', () => {
    function accepts(args: string, file: string): boolean {
        const doc = createMockDocument(`target_sources(example ${args})`, path.resolve('project', 'CMakeLists.txt')) as any;
        const ast = new CMakeParser(doc).parseDocument().invocations[0];
        const invocation = new CommandInvocation(doc, ast);
        const lists = SourceList.fromCommandInvocation(undefined as any, invocation, { name: 'example' } as any, {} as any);
        expect(lists).to.have.length(1);
        const selectable = lists[0].canContain(Uri.file(path.resolve('project', file)));
        if (selectable) {
            expect(lists[0].quickPickItem(file).payload).to.equal(lists[0]);
        }
        return selectable;
    }

    test('HEADERS excludes module interfaces', () => {
        for (const set of ['HEADERS', 'api TYPE HEADERS']) {
            const args = `PUBLIC FILE_SET ${set} BASE_DIRS include FILES include/a.h`;
            expect(accepts(args, 'include/b.hpp')).to.equal(true);
            expect(accepts(args, 'include/b.cppm')).to.equal(false);
            expect(accepts(args, 'include/b.cpp')).to.equal(false);
        }
    });

    test('CXX_MODULES excludes headers and respects the scope restriction', () => {
        for (const set of ['CXX_MODULES', 'modules TYPE CXX_MODULES']) {
            const args = `FILE_SET ${set} BASE_DIRS include FILES include/a.cppm`;
            expect(accepts('PUBLIC ' + args, 'include/b.ixx')).to.equal(true);
            expect(accepts('PRIVATE ' + args, 'include/b.hpp')).to.equal(false);
            expect(accepts('INTERFACE ' + args, 'include/b.ixx')).to.equal(false);
        }
    });

    for (const set of ['existing', 'existing TYPE ${var}']) {
        test(`Unresolved file set ${set} remains selectable`, () => {
            const args = `PUBLIC FILE_SET ${set} BASE_DIRS include FILES include/a.hpp`;
            expect(accepts(args, 'include/b.hpp')).to.equal(true);
            expect(accepts(args, 'include/b.cppm')).to.equal(true);
            expect(accepts(args, 'include/b.cpp')).to.equal(false);
            expect(accepts(args, 'other/b.hpp')).to.equal(false);
        });
    }

    test('Plain source lists still accept all three file kinds', () => {
        for (const file of ['b.hpp', 'b.cppm', 'b.cpp']) {
            expect(accepts('PRIVATE a.cpp', file)).to.equal(true);
        }
    });
});
