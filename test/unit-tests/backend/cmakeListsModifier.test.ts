import { expect } from 'chai';
import {
    resolveNormalized, compareSortKeys, quoteArgument,
    CommandInvocation, topLevelInvocations, variableReferenceIdent, findPrecedingVariableAssignment,
    isGlobAssignment, globExpressionsOf, fileMatchesGlobAssignment,
    isInsideConditional, isSharedVariable, referencedAssignments, CMakeListsModifier
} from '@cmt/cmakeListsModifier';
import { platformNormalizePath, platformPathEquivalent, splitPath } from '@cmt/util';
import { CMakeParser, Token } from '@cmt/cmakeParser';
import { createMockDocument, Uri } from './vscode-mock';
import * as path from 'path';

function invocationsOf(text: string, filename: string = 'CMakeLists.txt'): CommandInvocation[] {
    const doc = createMockDocument(text, filename) as any;
    const ast = new CMakeParser(doc).parseDocument();
    return topLevelInvocations(ast.invocations.map(inv => new CommandInvocation(doc, inv)));
}

// Parses a single command invocation and returns its argument tokens
function singleInvocationArgs(text: string): Token[] {
    const doc = createMockDocument(text) as any;
    const ast = new CMakeParser(doc).parseDocument();
    expect(ast.invocations).to.have.lengthOf(1);
    return ast.invocations[0].args;
}

// Parses a single command invocation at a given lists path
function singleInvocationOf(text: string, filename: string = '/project/CMakeLists.txt'): CommandInvocation {
    const invocations = invocationsOf(text, filename);
    expect(invocations).to.have.lengthOf(1);
    return invocations[0];
}

suite('cmakeListsModifier pure functions', () => {

    suite('quoteArgument', () => {
        test('Returns plain string unchanged', () => {
            expect(quoteArgument('hello')).to.equal('hello');
        });

        test('Returns path without special chars unchanged', () => {
            expect(quoteArgument('src/main.cpp')).to.equal('src/main.cpp');
        });

        test('Quotes string with spaces', () => {
            expect(quoteArgument('hello world')).to.equal('"hello world"');
        });

        test('Quotes string with parentheses', () => {
            expect(quoteArgument('foo(bar)')).to.equal('"foo(bar)"');
        });

        test('Quotes string with hash', () => {
            expect(quoteArgument('foo#bar')).to.equal('"foo#bar"');
        });

        test('Escapes embedded quotes', () => {
            expect(quoteArgument('say "hi"')).to.equal('"say \\"hi\\""');
        });

        test('Escapes tabs', () => {
            expect(quoteArgument('a\tb')).to.equal('"a\\tb"');
        });

        test('Escapes carriage returns', () => {
            expect(quoteArgument('a\rb')).to.equal('"a\\rb"');
        });

        test('Escapes newlines', () => {
            expect(quoteArgument('a\nb')).to.equal('"a\\nb"');
        });

        test('Escapes backslash', () => {
            expect(quoteArgument('C:\\path')).to.equal('"C:\\\\path"');
        });

        test('Empty string is returned unchanged', () => {
            expect(quoteArgument('')).to.equal('');
        });

        test('String with only special chars is quoted', () => {
            expect(quoteArgument(' ')).to.equal('" "');
        });
    });

    suite('compareSortKeys', () => {
        test('Equal keys return 0', () => {
            expect(compareSortKeys([1, 2, 3], [1, 2, 3])).to.equal(0);
        });

        test('First differing numeric key determines order', () => {
            expect(compareSortKeys([1, 2], [1, 3])).to.be.lessThan(0);
            expect(compareSortKeys([1, 3], [1, 2])).to.be.greaterThan(0);
        });

        test('First differing string key determines order', () => {
            expect(compareSortKeys(['a', 'b'], ['a', 'c'])).to.be.lessThan(0);
            expect(compareSortKeys(['a', 'c'], ['a', 'b'])).to.be.greaterThan(0);
        });

        test('Shorter array is less when prefix matches', () => {
            expect(compareSortKeys([1, 2], [1, 2, 3])).to.be.lessThan(0);
            expect(compareSortKeys([1, 2, 3], [1, 2])).to.be.greaterThan(0);
        });

        test('Empty arrays are equal', () => {
            expect(compareSortKeys([], [])).to.equal(0);
        });

        test('Empty vs non-empty', () => {
            expect(compareSortKeys([], [1])).to.be.lessThan(0);
        });

        test('Mixed number and string keys', () => {
            // Numbers compared numerically, strings by localeCompare
            expect(compareSortKeys([0, 'a'], [0, 'b'])).to.be.lessThan(0);
            expect(compareSortKeys([1, 'z'], [0, 'a'])).to.be.greaterThan(0);
        });

        test('Negative numbers sort correctly', () => {
            expect(compareSortKeys([-5], [-3])).to.be.lessThan(0);
            expect(compareSortKeys([-1], [-10])).to.be.greaterThan(0);
        });
    });

    suite('resolveNormalized', () => {
        test('Resolves relative path against base', () => {
            const result = resolveNormalized('/project/src', 'main.cpp');
            const expected = platformNormalizePath(path.resolve('/project/src', 'main.cpp'));
            expect(result).to.equal(expected);
        });

        test('Absolute path ignores base', () => {
            const absPath = path.resolve('/absolute/path.cpp');
            const result = resolveNormalized('/project/src', absPath);
            expect(result).to.equal(platformNormalizePath(absPath));
        });

        test('Normalizes parent directory references', () => {
            const result = resolveNormalized('/project/src', '../include/header.h');
            const expected = platformNormalizePath(path.resolve('/project/src', '../include/header.h'));
            expect(result).to.equal(expected);
        });
    });

    suite('platformPathEquivalent', () => {
        test('Identical paths are equivalent', () => {
            expect(platformPathEquivalent('/project/src/main.cpp', '/project/src/main.cpp')).to.be.true;
        });

        test('Different paths are not equivalent', () => {
            expect(platformPathEquivalent('/project/src/a.cpp', '/project/src/b.cpp')).to.be.false;
        });

        if (process.platform === 'win32') {
            test('Case-insensitive comparison on Windows', () => {
                expect(platformPathEquivalent('C:\\Project\\Src\\Main.cpp', 'c:\\project\\src\\main.cpp')).to.be.true;
            });

            test('Forward and back slashes treated same on Windows', () => {
                expect(platformPathEquivalent('C:/project/src/main.cpp', 'C:\\project\\src\\main.cpp')).to.be.true;
            });
        }
    });

    suite('splitPath', () => {
        test('Splits simple path', () => {
            const parts = splitPath('a/b/c');
            expect(parts).to.have.length.greaterThan(0);
            expect(parts[parts.length - 1]).to.equal('c');
        });

        test('Empty string returns empty array', () => {
            expect(splitPath('')).to.deep.equal([]);
        });

        test('Dot returns empty array', () => {
            expect(splitPath('.')).to.deep.equal([]);
        });
    });

    suite('variableReferenceIdent', () => {
        test('Whole-token ${IDENT} reference resolves to IDENT', () => {
            const args = singleInvocationArgs('set(x ${MY_SOURCES})');
            expect(variableReferenceIdent(args[1])).to.equal('MY_SOURCES');
        });

        test('Bare word (no ${}) is not a reference', () => {
            const args = singleInvocationArgs('set(x MY_SOURCES)');
            expect(variableReferenceIdent(args[1])).to.be.undefined;
        });

        test('Partial/interpolated prefix${VAR} is not a reference', () => {
            const args = singleInvocationArgs('set(x prefix${MY_SOURCES})');
            expect(variableReferenceIdent(args[1])).to.be.undefined;
        });

        test('Partial/interpolated ${VAR}suffix is not a reference', () => {
            const args = singleInvocationArgs('set(x ${MY_SOURCES}suffix)');
            expect(variableReferenceIdent(args[1])).to.be.undefined;
        });

        test('Leading underscore identifier is valid', () => {
            const args = singleInvocationArgs('set(x ${_leading_underscore})');
            expect(variableReferenceIdent(args[1])).to.equal('_leading_underscore');
        });

        test('Identifier starting with a digit is not matched', () => {
            const args = singleInvocationArgs('set(x ${1invalid})');
            expect(variableReferenceIdent(args[1])).to.be.undefined;
        });
    });

    suite('findPrecedingVariableAssignment', () => {
        test('Resolves to a prior set()', () => {
            const invocations = invocationsOf('set(MY_SOURCES a.c b.c)\nadd_executable(demo ${MY_SOURCES})');
            const reference = invocations[1];
            const assignment = findPrecedingVariableAssignment('MY_SOURCES', invocations, reference);
            expect(assignment?.command).to.equal('set');
        });

        test('Resolves to a prior list(APPEND ...) when there is no set()', () => {
            const invocations = invocationsOf('list(APPEND MY_SOURCES a.c)\nadd_executable(demo ${MY_SOURCES})');
            const reference = invocations[1];
            const assignment = findPrecedingVariableAssignment('MY_SOURCES', invocations, reference);
            expect(assignment?.command).to.equal('list');
        });

        test('Picks the nearest of two reassignments', () => {
            const invocations = invocationsOf(
                'set(MY_SOURCES a.c)\nset(MY_SOURCES b.c)\nadd_executable(demo ${MY_SOURCES})');
            const reference = invocations[2];
            const assignment = findPrecedingVariableAssignment('MY_SOURCES', invocations, reference);
            expect(assignment).to.equal(invocations[1]);
        });

        test('Returns undefined when never assigned', () => {
            const invocations = invocationsOf('add_executable(demo ${MY_SOURCES})');
            const reference = invocations[0];
            expect(findPrecedingVariableAssignment('MY_SOURCES', invocations, reference)).to.be.undefined;
        });

        test('Returns undefined when the only assignment occurs after the reference', () => {
            const invocations = invocationsOf('add_executable(demo ${MY_SOURCES})\nset(MY_SOURCES a.c)');
            const reference = invocations[0];
            expect(findPrecedingVariableAssignment('MY_SOURCES', invocations, reference)).to.be.undefined;
        });

        test('Ignores assignments inside function()/endfunction() bodies', () => {
            const invocations = invocationsOf(
                'function(foo)\nset(MY_SOURCES a.c)\nendfunction()\nadd_executable(demo ${MY_SOURCES})');
            const reference = invocations[invocations.length - 1];
            expect(findPrecedingVariableAssignment('MY_SOURCES', invocations, reference)).to.be.undefined;
        });

        test('Ignores unrelated set(OTHER_VAR ...)', () => {
            const invocations = invocationsOf(
                'set(OTHER_VAR x.c)\nset(MY_SOURCES a.c)\nadd_executable(demo ${MY_SOURCES})');
            const reference = invocations[2];
            const assignment = findPrecedingVariableAssignment('MY_SOURCES', invocations, reference);
            expect(assignment).to.equal(invocations[1]);
        });

        test('Ignores list(REMOVE_ITEM MY_SOURCES ...) (not an assignment keyword)', () => {
            const invocations = invocationsOf(
                'list(REMOVE_ITEM MY_SOURCES a.c)\nadd_executable(demo ${MY_SOURCES})');
            const reference = invocations[1];
            expect(findPrecedingVariableAssignment('MY_SOURCES', invocations, reference)).to.be.undefined;
        });

        test('Resolves to a prior file(GLOB ...)', () => {
            const invocations = invocationsOf(
                'file(GLOB MY_SOURCES "src/*.cpp")\nadd_executable(demo ${MY_SOURCES})');
            const reference = invocations[1];
            const assignment = findPrecedingVariableAssignment('MY_SOURCES', invocations, reference);
            expect(assignment?.command).to.equal('file');
        });

        test('Resolves to a prior file(GLOB_RECURSE ...)', () => {
            const invocations = invocationsOf(
                'file(GLOB_RECURSE MY_SOURCES "*.cpp")\nadd_executable(demo ${MY_SOURCES})');
            const reference = invocations[1];
            const assignment = findPrecedingVariableAssignment('MY_SOURCES', invocations, reference);
            expect(assignment?.command).to.equal('file');
        });

        test('A later file(GLOB ...) wins over an earlier set() of the same variable', () => {
            const invocations = invocationsOf(
                'set(MY_SOURCES a.c)\nfile(GLOB MY_SOURCES "src/*.cpp")\nadd_executable(demo ${MY_SOURCES})');
            const reference = invocations[2];
            const assignment = findPrecedingVariableAssignment('MY_SOURCES', invocations, reference);
            expect(assignment).to.equal(invocations[1]);
        });

        test('A later set() wins over an earlier file(GLOB ...) of the same variable', () => {
            const invocations = invocationsOf(
                'file(GLOB MY_SOURCES "src/*.cpp")\nset(MY_SOURCES a.c)\nadd_executable(demo ${MY_SOURCES})');
            const reference = invocations[2];
            const assignment = findPrecedingVariableAssignment('MY_SOURCES', invocations, reference);
            expect(assignment).to.equal(invocations[1]);
        });

        test('Ignores unrelated file(COPY ...) calls', () => {
            const invocations = invocationsOf(
                'file(COPY MY_SOURCES DESTINATION out)\nadd_executable(demo ${MY_SOURCES})');
            const reference = invocations[1];
            expect(findPrecedingVariableAssignment('MY_SOURCES', invocations, reference)).to.be.undefined;
        });
    });

    suite('isGlobAssignment', () => {
        test('file(GLOB ...) is a glob assignment', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "src/*.cpp")');
            expect(isGlobAssignment(inv)).to.be.true;
        });

        test('file(GLOB_RECURSE ...) is a glob assignment', () => {
            const inv = singleInvocationOf('file(GLOB_RECURSE MY_SOURCES "*.cpp")');
            expect(isGlobAssignment(inv)).to.be.true;
        });

        test('set() is not a glob assignment', () => {
            const inv = singleInvocationOf('set(MY_SOURCES a.c)');
            expect(isGlobAssignment(inv)).to.be.false;
        });

        test('file(COPY ...) is not a glob assignment', () => {
            const inv = singleInvocationOf('file(COPY MY_SOURCES DESTINATION out)');
            expect(isGlobAssignment(inv)).to.be.false;
        });
    });

    suite('globExpressionsOf', () => {
        test('Single glob expression', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "src/*.cpp")');
            expect(globExpressionsOf(inv)).to.deep.equal(['src/*.cpp']);
        });

        test('Multiple glob expressions', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "src/*.cpp" "src/*.h")');
            expect(globExpressionsOf(inv)).to.deep.equal(['src/*.cpp', 'src/*.h']);
        });

        test('Skips LIST_DIRECTORIES <bool>', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES LIST_DIRECTORIES false "src/*.cpp")');
            expect(globExpressionsOf(inv)).to.deep.equal(['src/*.cpp']);
        });

        test('Skips RELATIVE <path>', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES RELATIVE src "src/*.cpp")');
            expect(globExpressionsOf(inv)).to.deep.equal(['src/*.cpp']);
        });

        test('Skips CONFIGURE_DEPENDS flag', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES CONFIGURE_DEPENDS "src/*.cpp")');
            expect(globExpressionsOf(inv)).to.deep.equal(['src/*.cpp']);
        });

        test('Skips all recognized options together', () => {
            const inv = singleInvocationOf(
                'file(GLOB_RECURSE MY_SOURCES LIST_DIRECTORIES false RELATIVE src CONFIGURE_DEPENDS "*.cpp")');
            expect(globExpressionsOf(inv)).to.deep.equal(['*.cpp']);
        });

        test('No expressions present', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES)');
            expect(globExpressionsOf(inv)).to.deep.equal([]);
        });
    });

    suite('fileMatchesGlobAssignment', () => {
        test('GLOB matches a file directly under the pattern directory', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "src/*.cpp")');
            const uri = Uri.file('/project/src/test.cpp');
            expect(fileMatchesGlobAssignment(uri as any, inv)).to.be.true;
        });

        test('GLOB does not match a file in a deeper subdirectory (non-recursive)', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "src/*.cpp")');
            const uri = Uri.file('/project/src/nested/test.cpp');
            expect(fileMatchesGlobAssignment(uri as any, inv)).to.be.false;
        });

        test('GLOB does not match a different extension', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "src/*.cpp")');
            const uri = Uri.file('/project/src/test.h');
            expect(fileMatchesGlobAssignment(uri as any, inv)).to.be.false;
        });

        test('GLOB_RECURSE matches a file in a nested subdirectory', () => {
            const inv = singleInvocationOf('file(GLOB_RECURSE MY_SOURCES "*.cpp")');
            const uri = Uri.file('/project/src/nested/test.cpp');
            expect(fileMatchesGlobAssignment(uri as any, inv)).to.be.true;
        });

        test('GLOB_RECURSE matches a file at the top level too', () => {
            const inv = singleInvocationOf('file(GLOB_RECURSE MY_SOURCES "*.cpp")');
            const uri = Uri.file('/project/test.cpp');
            expect(fileMatchesGlobAssignment(uri as any, inv)).to.be.true;
        });

        test('Matches if ANY of multiple glob expressions matches', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "src/*.cpp" "src/*.h")');
            const uri = Uri.file('/project/src/test.h');
            expect(fileMatchesGlobAssignment(uri as any, inv)).to.be.true;
        });

        test('Matches none of multiple glob expressions', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "src/*.cpp" "src/*.h")');
            const uri = Uri.file('/project/src/test.py');
            expect(fileMatchesGlobAssignment(uri as any, inv)).to.be.false;
        });

        test('Brace expansion is not CMake glob syntax, so it never covers the file', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "{new,other}.c")');
            expect(fileMatchesGlobAssignment(Uri.file('/project/new.c') as any, inv)).to.be.false;
        });

        test('`**` is not CMake glob syntax, so it never covers the file', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "**/*.c")');
            expect(fileMatchesGlobAssignment(Uri.file('/project/new.c') as any, inv)).to.be.false;
            expect(fileMatchesGlobAssignment(Uri.file('/project/src/new.c') as any, inv)).to.be.false;
        });

        test('Unknown variable references in the expression do not cover the file', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "${SRC_DIR}/*.c")');
            expect(fileMatchesGlobAssignment(Uri.file('/project/src/new.c') as any, inv)).to.be.false;
        });

        test('${CMAKE_CURRENT_SOURCE_DIR} prefix is resolved', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "${CMAKE_CURRENT_SOURCE_DIR}/src/*.c")');
            expect(fileMatchesGlobAssignment(Uri.file('/project/src/new.c') as any, inv)).to.be.true;
        });

        test('`?` and brackets match like CMake', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "file?.c" "[ab]x.c")');
            expect(fileMatchesGlobAssignment(Uri.file('/project/file1.c') as any, inv)).to.be.true;
            expect(fileMatchesGlobAssignment(Uri.file('/project/bx.c') as any, inv)).to.be.true;
            expect(fileMatchesGlobAssignment(Uri.file('/project/cx.c') as any, inv)).to.be.false;
        });

        test('GLOB_RECURSE with a directory searches below it only', () => {
            const inv = singleInvocationOf('file(GLOB_RECURSE MY_SOURCES "src/*.c")');
            expect(fileMatchesGlobAssignment(Uri.file('/project/src/a/b/new.c') as any, inv)).to.be.true;
            expect(fileMatchesGlobAssignment(Uri.file('/project/other/new.c') as any, inv)).to.be.false;
        });

        test('Hidden files are not known to be covered', () => {
            const inv = singleInvocationOf('file(GLOB MY_SOURCES "*.c")');
            expect(fileMatchesGlobAssignment(Uri.file('/project/.hidden.c') as any, inv)).to.be.false;
        });
    });

    suite('isInsideConditionalBlock', () => {
        const cases: [string, string][] = [['if', 'endif'], ['foreach', 'endforeach'], ['while', 'endwhile']];
        for (const [open, close] of cases) {
            test(`Assignment inside ${open}() is conditional`, () => {
                const invocations = invocationsOf(`${open}(FALSE)\nset(S a.c)\n${close}()\nadd_executable(demo \${S})`);
                const assignment = invocations.find(i => i.command === 'set')!;
                expect(isInsideConditional(assignment, invocations)).to.be.true;
            });
        }

        test('Assignment after the block closed is not conditional', () => {
            const invocations = invocationsOf('if(FALSE)\nendif()\nset(S a.c)');
            expect(isInsideConditional(invocations[2], invocations)).to.be.false;
        });

        test('Assignment inside a nested block is conditional', () => {
            const invocations = invocationsOf('if(A)\nif(B)\nendif()\nset(S a.c)\nendif()');
            expect(isInsideConditional(invocations[3], invocations)).to.be.true;
        });

        test('Top-level assignment is not conditional', () => {
            const invocations = invocationsOf('set(S a.c)\nadd_executable(demo ${S})');
            expect(isInsideConditional(invocations[0], invocations)).to.be.false;
        });
    });

    suite('isSharedVariable', () => {
        const commands = ['add_executable', 'add_library', 'target_sources'];

        test('A second target using the same list makes it shared', () => {
            const invocations = invocationsOf('set(S a.c)\nadd_executable(one ${S})\nadd_library(two ${S})');
            expect(isSharedVariable('S', invocations, invocations[1], commands)).to.be.true;
        });

        test('A list used by a single target is not shared', () => {
            const invocations = invocationsOf('set(S a.c)\nadd_executable(one ${S})\nadd_library(two b.c)');
            expect(isSharedVariable('S', invocations, invocations[1], commands)).to.be.false;
        });

        test('Other variables and non-source commands are ignored', () => {
            const invocations = invocationsOf('set(S a.c)\nadd_executable(one ${S})\nmessage(${S})\nadd_library(two ${T})');
            expect(isSharedVariable('S', invocations, invocations[1], commands)).to.be.false;
        });
    });

    suite('resolveVariableSectionCandidates', () => {
        // Calls the private method without a project: only paths that
        // resolve to a glob (or to nothing) need none.
        function resolve(text: string, variableSelection: string, file: string) {
            const invocations = invocationsOf(text, '/project/CMakeLists.txt');
            const reference = invocations[invocations.length - 1];
            const sourceList = { ownArgs: reference.ast.args.slice(1), invocation: reference };
            const modifier = Object.create(CMakeListsModifier.prototype);
            return modifier.resolveVariableSectionCandidates(
                sourceList, invocations, Uri.file(file), undefined,
                { variableSelection, targetSourceCommands: ['add_executable'] }, { name: 'demo' });
        }

        test('Nothing is resolved with variableSelection "never" (default)', () => {
            const result = resolve('file(GLOB S "*.c")\nadd_executable(demo ${S})', 'never', '/project/new.c');
            expect(result.globbed).to.be.false;
            expect(result.globInfos).to.be.empty;
            expect(result.candidates).to.be.empty;
        });

        test('The same glob is honored with variableSelection "auto"', () => {
            const result = resolve('file(GLOB S "*.c")\nadd_executable(demo ${S})', 'auto', '/project/new.c');
            expect(result.globbed).to.be.true;
        });

        test('A glob not known to cover the file leaves the direct edit to the caller', () => {
            const result = resolve('file(GLOB S "{new,other}.c")\nadd_executable(demo ${S})', 'auto', '/project/new.c');
            expect(result.globbed).to.be.false;
            expect(result.candidates).to.be.empty;
        });

        test('An assignment inside if() is not resolved', () => {
            const result = resolve('if(FALSE)\nfile(GLOB S "*.c")\nendif()\nadd_executable(demo ${S})', 'auto', '/project/new.c');
            expect(result.globbed).to.be.false;
            expect(result.candidates).to.be.empty;
        });
    });

    suite('referencedAssignments (removal)', () => {
        const text = 'set(S a.c)\nadd_executable(demo ${S} b.c)';

        test('Follows ${VAR} to its assignment with variableSelection "auto"', () => {
            const invocations = invocationsOf(text);
            const result = referencedAssignments(invocations[1], invocations, { variableSelection: 'auto' } as any);
            expect(result).to.have.lengthOf(1);
            expect(result[0].ident).to.equal('S');
            expect(result[0].assignment).to.equal(invocations[0]);
        });

        test('Does not follow ${VAR} with variableSelection "never" (default)', () => {
            const invocations = invocationsOf(text);
            expect(referencedAssignments(invocations[1], invocations, { variableSelection: 'never' } as any)).to.be.empty;
        });
    });
});
