import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

interface GrammarPattern {
    include?: string;
    name?: string;
    match?: string;
    begin?: string;
    captures?: Record<string, { name: string }>;
}

interface GrammarRepositoryEntry {
    begin?: string;
    match?: string;
    name?: string;
    patterns?: GrammarPattern[];
}

interface CMakeGrammar {
    scopeName?: string;
    patterns: GrammarPattern[];
    repository: Record<string, GrammarRepositoryEntry>;
}

function loadGrammar(): CMakeGrammar {
    // The compiled tests live under out/test, while the grammar stays in the extension root.
    const testRoot = path.resolve(__dirname, '..', '..', '..');
    const extensionRoot = path.basename(testRoot) === 'out' ? path.dirname(testRoot) : testRoot;
    const grammarPath = path.join(extensionRoot, 'syntaxes', 'CMake.tmLanguage.json');
    return JSON.parse(fs.readFileSync(grammarPath, 'utf8')) as CMakeGrammar;
}

function includeOrder(patterns: GrammarPattern[], include: string): number {
    return patterns.findIndex(pattern => pattern.include === include);
}

function namedPattern(entry: GrammarRepositoryEntry, name: string): GrammarPattern {
    const pattern = entry.patterns?.find(candidate => candidate.name === name);
    expect(pattern, `expected a pattern scoped ${name}`).to.not.equal(undefined);
    return pattern!;
}

/**
 * A keyword list inside a command's argument list must only match a whole argument. Matching on
 * `\b` boundaries instead splits source files whose basename collides with a keyword, which is the
 * class of defect reported in #5083: `add_library(Log ...)` scoped the target name `Log` as the
 * `LOG` command, and a `\b`-bounded target-type keyword list would likewise split `interface.cpp`.
 */
function expectMatchesWholeArgumentsOnly(pattern: GrammarPattern, description: string) {
    expect(pattern.match, `${description} must exist`).to.be.a('string');
    expect(pattern.match, `${description} must not start on a \\b boundary`).to.not.match(/^\\b/);
    expect(pattern.match, `${description} must not end on a \\b boundary`).to.not.match(/\\b$/);
    expect(pattern.match, `${description} must be preceded by an argument boundary`).to.contain('(?<![^\\s(])');
    expect(pattern.match, `${description} must be followed by an argument boundary`).to.contain('(?![^\\s)])');
}

function toJavaScriptRegex(pattern: GrammarPattern): RegExp {
    expect(pattern.match, 'expected a regex pattern').to.be.a('string');
    const caseInsensitive = pattern.match!.includes('(?i:');
    return new RegExp(pattern.match!.replace(/\(\?i:/g, '(?:'), caseInsensitive ? 'i' : '');
}

suite('[CMake grammar highlighting]', () => {
    test('add_library/add_executable arguments are scoped by a dedicated rule (#5083)', () => {
        const grammar = loadGrammar();
        const scopedTargetCommand = grammar.repository.scopedTargetCommand;
        expect(scopedTargetCommand, 'expected a scopedTargetCommand rule').to.not.equal(undefined);

        // Must win over the generic command/property patterns, otherwise a target name such as
        // `Log` is scoped as the `LOG` command instead of as an ordinary argument.
        const scopedIndex = includeOrder(grammar.patterns, '#scopedTargetCommand');
        const genericIndex = includeOrder(grammar.patterns, '#commandProperties');
        expect(scopedIndex, '#scopedTargetCommand must be included').to.be.greaterThan(-1);
        expect(genericIndex, '#commandProperties must be included').to.be.greaterThan(-1);
        expect(scopedIndex).to.be.lessThan(genericIndex);

        expect(scopedTargetCommand.begin).to.contain('add_library');
        expect(scopedTargetCommand.begin).to.contain('add_executable');

        const keywordPattern = namedPattern(scopedTargetCommand, 'keyword.other.cmake');
        for (const keyword of ['STATIC', 'SHARED', 'MODULE', 'INTERFACE', 'OBJECT', 'ALIAS', 'IMPORTED']) {
            expect(keywordPattern.match).to.contain(keyword);
        }
        expectMatchesWholeArgumentsOnly(keywordPattern, 'add_library/add_executable target-type keywords');

        // Remaining arguments still fall through to the ordinary unquoted-argument rule.
        expect(scopedTargetCommand.patterns?.some(pattern => pattern.include === '#unquoted')).to.equal(true);
    });

    test('set_target_properties PROPERTIES and property names are scoped (#5083)', () => {
        const grammar = loadGrammar();
        const scopedSetTargetProperties = grammar.repository.scopedSetTargetPropertiesCommand;
        expect(scopedSetTargetProperties, 'expected a scopedSetTargetPropertiesCommand rule').to.not.equal(undefined);

        const scopedIndex = includeOrder(grammar.patterns, '#scopedSetTargetPropertiesCommand');
        const genericIndex = includeOrder(grammar.patterns, '#scopedPropertyCommand');
        expect(scopedIndex, '#scopedSetTargetPropertiesCommand must be included').to.be.greaterThan(-1);
        expect(scopedIndex).to.be.lessThan(genericIndex);

        expect(scopedSetTargetProperties.begin).to.contain('set_target_properties');

        const keywordPattern = namedPattern(scopedSetTargetProperties, 'keyword.other.cmake');
        expect(keywordPattern.match).to.contain('PROPERTIES');
        expectMatchesWholeArgumentsOnly(keywordPattern, 'the set_target_properties PROPERTIES keyword');

        const propertyNamePattern = namedPattern(scopedSetTargetProperties, 'support.type.property.cmake');
        // DEBUG_POSTFIX already worked and must keep working; EXPORT_FILE_NAME was reported missing.
        expect(propertyNamePattern.match).to.contain('DEBUG_POSTFIX');
        expect(propertyNamePattern.match).to.contain('EXPORT_FILE_NAME');
        expectMatchesWholeArgumentsOnly(propertyNamePattern, 'set_target_properties property names');

        expect(scopedSetTargetProperties.patterns?.some(pattern => pattern.include === '#unquoted')).to.equal(true);
    });

    test('the generic property command still recognizes PROPERTIES and EXPORT_FILE_NAME (#5083)', () => {
        const grammar = loadGrammar();
        const scopedPropertyCommand = grammar.repository.scopedPropertyCommand;
        expect(scopedPropertyCommand, 'expected a scopedPropertyCommand rule').to.not.equal(undefined);

        // set_tests_properties / set_source_files_properties / set_property go through this rule.
        const keywordPattern = namedPattern(scopedPropertyCommand, 'keyword.other.cmake');
        expect(keywordPattern.match).to.contain('PROPERTIES');

        const propertyNamePattern = namedPattern(scopedPropertyCommand, 'support.type.property.cmake');
        expect(propertyNamePattern.match).to.contain('EXPORT_FILE_NAME');
    });

    test('generic property commands only highlight whole property names (#5241)', () => {
        const rule = loadGrammar().repository.scopedPropertyCommand;
        const property = toJavaScriptRegex(namedPattern(rule, 'support.type.property.cmake'));

        for (const name of ['COMPILE_OPTIONS-custom', 'COMPILE_OPTIONS.extra', 'TIMEOUT-ish', 'custom-TIMEOUT']) {
            expect(` ${name} `, name).to.not.match(property);
        }
        expect('PROPERTY COMPILE_OPTIONS)').to.match(property);
        expect('PROPERTIES TIMEOUT 5').to.match(property);
    });

    test('top-level command properties only match whole arguments and still match standalone keywords (#5083)', () => {
        const grammar = loadGrammar();
        const commandProperties = grammar.repository.commandProperties;
        expect(commandProperties, 'expected a commandProperties rule').to.not.equal(undefined);
        expectMatchesWholeArgumentsOnly(commandProperties, 'top-level command property keywords');

        const expression = toJavaScriptRegex(commandProperties);
        for (const usage of ['WORKING_DIRECTORY', ' DESTINATION ', '(COMPONENT)', '\nTEST)']) {
            expect(usage).to.match(expression);
        }
        for (const collision of ['test.cpp', 'Log.cpp', 'SOURCE_DIR/file.txt', 'WORKING_DIRECTORY_suffix']) {
            expect(collision).to.not.match(expression);
        }
    });

    test('top-level properties only match whole arguments and still match standalone property names (#5083)', () => {
        const grammar = loadGrammar();
        const properties = grammar.repository.properties;
        expect(properties, 'expected a properties rule').to.not.equal(undefined);
        expectMatchesWholeArgumentsOnly(properties, 'top-level property names');

        const expression = toJavaScriptRegex(properties);
        for (const usage of ['TYPE', ' VALUE ', '(LANGUAGE)', '\nLOCATION)']) {
            expect(usage).to.match(expression);
        }
        for (const collision of ['type.cpp', 'value.h', 'LANGUAGE_server', 'LOCATION/file.txt']) {
            expect(collision).to.not.match(expression);
        }
    });

    test('top-level operators only match whole arguments and still match standalone operators (#5083)', () => {
        const grammar = loadGrammar();
        const operators = grammar.repository.operators;
        expect(operators, 'expected an operators rule').to.not.equal(undefined);
        expectMatchesWholeArgumentsOnly(operators, 'top-level operators');

        const expression = toJavaScriptRegex(operators);
        for (const usage of ['TARGET', ' PATH ', '(TEST)', '\nDEFINED)']) {
            expect(usage).to.match(expression);
        }
        for (const collision of ['test.cpp', 'target.h', 'PATH_suffix', 'DEFINED/file.txt']) {
            expect(collision).to.not.match(expression);
        }
    });

    test('argument keywords, operators and property names are case-sensitive (#4436)', () => {
        const grammar = loadGrammar();

        // Only command names are case-insensitive in CMake. `list(FILTER x include ...)` is an error and
        // `target_include_directories(t PUBLIC include)` passes a directory named `include`.
        // ExternalProject_Get_Property() keys are the exception, see the test below.
        for (const [name, entry] of Object.entries(grammar.repository)) {
            if (name === 'scopedExternalProjectGetPropertyCommand') {
                continue;
            }
            for (const pattern of entry.patterns ?? []) {
                if (pattern.match) {
                    expect(pattern.match, `${name} argument pattern ${pattern.name}`).to.not.contain('(?i:');
                }
            }
        }

        const cases: [GrammarPattern, string, string][] = [
            [grammar.repository.commandProperties, 'INCLUDE', 'include'],
            [grammar.repository.properties, 'NAME', 'name'],
            [grammar.repository.operators, 'STRING', 'string'],
            [grammar.repository.conditionalOperators, 'STREQUAL', 'strequal'],
            [namedPattern(grammar.repository.scopedSetCommand, 'keyword.other.cmake'), 'STRING', 'string'],
            [namedPattern(grammar.repository.scopedListCommand, 'keyword.other.cmake'), 'INCLUDE', 'include'],
            [namedPattern(grammar.repository.scopedExternalContentCommand, 'keyword.other.cmake'), 'BINARY_DIR', 'binary_dir']
        ];
        for (const [pattern, keyword, argument] of cases) {
            const expression = toJavaScriptRegex(pattern);
            expect(keyword).to.match(expression);
            expect(argument).to.not.match(expression);
        }
    });

    test('ExternalProject_Get_Property() keys are case-insensitive (#4436)', () => {
        const grammar = loadGrammar();
        const rule = grammar.repository.scopedExternalProjectGetPropertyCommand;
        const sharedRule = grammar.repository.scopedExternalContentCommand;
        const toBeginRegex = (entry: GrammarRepositoryEntry) => new RegExp(entry.begin!.replace(/\(\?i:/g, '(?:'), 'i');

        // CMake uppercases the keys before the lookup, and its ExternalProject module passes `binary_dir` and `stamp_dir`.
        expect('ExternalProject_Get_Property(foobar binary_dir)').to.match(toBeginRegex(rule));
        expect('ExternalProject_Get_Property(foobar binary_dir)').to.not.match(toBeginRegex(sharedRule));
        expect(includeOrder(grammar.patterns, '#scopedExternalProjectGetPropertyCommand')).to.be.greaterThan(-1);

        const keys = namedPattern(rule, 'keyword.other.cmake');
        const sharedKeys = namedPattern(sharedRule, 'keyword.other.cmake');
        expect(keys.match, 'the keys are the scopedExternalContentCommand keywords').to.equal(sharedKeys.match!.replace('(?:', '(?i:'));
        const expression = toJavaScriptRegex(keys);
        for (const key of ['binary_dir', 'stamp_dir', 'SOURCE_DIR', 'Install_Dir']) {
            expect(key).to.match(expression);
        }
        expect('foobar').to.not.match(expression);
    });

    test('literal built-in variables keep their spelling and case (#4431)', () => {
        const variables = toJavaScriptRegex(loadGrammar().repository.knownVariables);
        for (const name of ['CMAKE_ANDROID_API', 'CMAKE_ADD_CUSTOM_COMMAND_DEPENDS_EXPLICIT_ONLY',
            'CMAKE_Swift_NUM_THREADS', 'CTEST_TEST_PRESET', 'PROJECT_IS_TOP_LEVEL']) {
            expect('${' + name + '}').to.match(variables);
            expect(name.toLowerCase()).to.not.match(variables);
            expect(name + '_LOCAL').to.not.match(variables);
            expect('MY_' + name).to.not.match(variables);
        }
    });

    test('literal properties are shared by the relevant command scopes (#4431)', () => {
        const grammar = loadGrammar();
        const target = grammar.repository.scopedSetTargetPropertiesCommand.patterns!;
        const general = grammar.repository.scopedPropertyCommand.patterns!;
        for (const [rule, names] of [
            ['additionalTargetProperties', ['ALIASED_TARGET', 'ALIAS_GLOBAL', 'ANDROID_API', 'Swift_MODULE_NAME']],
            ['additionalProperties', ['COST', 'DISABLED', 'TESTS']]
        ] as const) {
            const property = grammar.repository[rule];
            expect(property.name).to.equal('support.type.property.cmake');
            expectMatchesWholeArgumentsOnly(property, rule);
            const expression = toJavaScriptRegex(property);
            for (const name of names) {
                expect('(' + name + ')').to.match(expression);
                expect(name.toLowerCase()).to.not.match(expression);
                expect(name + '.cpp').to.not.match(expression);
                expect('MY_' + name).to.not.match(expression);
            }
            expect(includeOrder(grammar.patterns, '#' + rule)).to.be.greaterThan(-1);
            expect(includeOrder(general, '#' + rule)).to.be.greaterThan(-1);
            expect(includeOrder(target, '#' + rule) >= 0).to.equal(rule === 'additionalTargetProperties');
        }
    });

    test('GLOBAL can name a rule property without replacing the scope keyword (#4431)', () => {
        const patterns = loadGrammar().repository.scopedPropertyCommand.patterns!;
        const pair = patterns.find(pattern => pattern.captures?.['2']?.name === 'support.type.property.cmake')!;
        const keyword = patterns.find(pattern => pattern.name === 'keyword.other.cmake')!;
        expect(patterns.indexOf(pair)).to.be.lessThan(patterns.indexOf(keyword));
        const expression = toJavaScriptRegex(pair);
        expect('get_property(v RULE r PROPERTY GLOBAL)').to.match(expression);
        expect('get_property(v GLOBAL PROPERTY RULES)').to.not.match(expression);
        expect('PROPERTY GLOBAL_CUSTOM').to.not.match(expression);
        expect('GLOBAL').to.match(toJavaScriptRegex(keyword));
    });

    test('built-in variable names are case-sensitive and keep their CMAKE_ prefix (#5235)', () => {
        const grammar = loadGrammar();
        const knownVariables = grammar.repository.knownVariables;
        expect(knownVariables, 'expected a knownVariables rule').to.not.equal(undefined);

        // CMake variable names are case-sensitive: `msvc` or `build_type` are user variables, not `MSVC` or
        // `CMAKE_BUILD_TYPE`, and CMake defines no `BUILD_TYPE` or `INSTALL_PREFIX` variable.
        expect(knownVariables.match, 'knownVariables must not ignore case').to.not.contain('(?i:');
        expect(knownVariables.match, 'the CMAKE_ prefix must not be optional').to.not.contain('(CMAKE_)?');

        const expression = toJavaScriptRegex(knownVariables);
        const wholeName = new RegExp(`^(?:${expression.source})$`, expression.flags);
        for (const name of ['MSVC', 'LINUX', 'APPLE', 'WIN32', 'UNIX', 'CMAKE_BUILD_TYPE', 'CMAKE_INSTALL_PREFIX',
            'CMAKE_MODULE_PATH', 'CMAKE_ARCHIVE_OUTPUT_DIRECTORY', 'CMAKE_DEBUG_POSTFIX', 'CMAKE_RELEASE_POSTFIX',
            'CMAKE_Fortran_FORMAT', 'CMAKE_GNUtoMS', 'CMAKE_CXX_COMPILER_VERSION', 'MyProject_SOURCE_DIR',
            'EXECUTABLE_OUTPUT_PATH', 'PROJECT_NAME']) {
            expect(name, name).to.match(wholeName);
        }
        for (const name of ['msvc', 'linux', 'apple', 'win32', 'unix', 'Msvc', 'build_type', 'install_prefix',
            'cmake_build_type', 'Cmake_Build_Type', 'BUILD_TYPE', 'INSTALL_PREFIX', 'MODULE_PATH', 'project_name',
            'myproject_source_dir', 'ARCHIVE_OUTPUT_DIRECTORY', 'DEBUG_POSTFIX']) {
            expect(name, name).to.not.match(wholeName);
        }

        // Without the prefix these are target property names, which the property rule still highlights.
        const properties = toJavaScriptRegex(grammar.repository.properties);
        for (const name of ['ARCHIVE_OUTPUT_DIRECTORY', 'DEBUG_POSTFIX']) {
            expect(name, name).to.match(properties);
        }
    });

    test('target properties that knownVariables used to match are highlighted in property commands (#5235)', () => {
        const grammar = loadGrammar();
        const knownVariables = toJavaScriptRegex(grammar.repository.knownVariables);
        const rules: [string, RegExp][] = [
            ['scopedSetTargetPropertiesCommand', toJavaScriptRegex(namedPattern(grammar.repository.scopedSetTargetPropertiesCommand, 'support.type.property.cmake'))],
            ['scopedPropertyCommand', toJavaScriptRegex(namedPattern(grammar.repository.scopedPropertyCommand, 'support.type.property.cmake'))]
        ];

        // Before #5235 these names were only highlighted because knownVariables made the CMAKE_ prefix optional.
        for (const name of ['Fortran_FORMAT', 'Fortran_MODULE_DIRECTORY', 'COMPILE_PDB_OUTPUT_DIRECTORY',
            'LINK_DEPENDS_NO_SHARED', 'LINK_INTERFACE_LIBRARIES']) {
            const wholeName = (expression: RegExp) => new RegExp(`^(?:${expression.source})$`, expression.flags);
            expect(name, `${name} is no longer a built-in variable`).to.not.match(wholeName(knownVariables));
            for (const [rule, expression] of rules) {
                expect(name, `${name} in ${rule}`).to.match(wholeName(expression));
                expect(` ${name} `, `${name} as an argument in ${rule}`).to.match(expression);
            }
        }
    });

    test('control-flow command names are only highlighted when invoked (#4436)', () => {
        const grammar = loadGrammar();
        const cases: [string, string, string][] = [
            ['commandControl', 'endfunction()', '  function'],
            ['conditionalControl', 'else ()', '  else'],
            ['loopControl', '  break()', '  break'],
            ['returnControl', 'return()', '  return']
        ];
        for (const [rule, invocation, argument] of cases) {
            const expression = toJavaScriptRegex(grammar.repository[rule]);
            expect(invocation, rule).to.match(expression);
            expect(argument, rule).to.not.match(expression);
        }
    });

    test('the grammar file is valid JSON and declares the cmake scope name', () => {
        const grammar = loadGrammar();
        expect(grammar.scopeName).to.equal('source.cmake');
        expect(grammar.patterns.length).to.be.greaterThan(0);
    });
});
