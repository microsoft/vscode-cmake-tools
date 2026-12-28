import { expect } from 'chai';
import { CMakeProject } from '@cmt/cmakeProject';
import { CompilationDatabase, CompileCommand } from '@cmt/compilationDatabase';

suite('CompilationDatabase', () => {
    const file = '/project/main.cpp';

    function entry(config: string, target = 'app') {
        return {
            directory: '/project/build',
            file,
            command: `/usr/bin/c++ -DCMAKE_INTDIR=\\"${config}\\" -o CMakeFiles/${target}.dir/${config}/main.cpp.o -c ${file}`
        };
    }

    test('Returns the command of the requested build type', () => {
        const database = new CompilationDatabase([entry('Debug'), entry('Release'), entry('DebugAsan')]);

        for (const buildType of ['Debug', 'Release', 'DebugAsan']) {
            expect(database.get(file, buildType)?.arguments).to.include(`CMakeFiles/app.dir/${buildType}/main.cpp.o`);
        }
    });

    test('Finds the build type in MSVC style arguments', () => {
        const database = new CompilationDatabase(['Debug', 'Release'].map(config => ({
            ...entry(config),
            arguments: ['cl.exe', `/DCMAKE_INTDIR="${config}"`, `/FoCMakeFiles/app.dir/${config}/main.cpp.obj`, '/c', file]
        })));

        expect(database.get(file, 'Debug')?.arguments).to.include('/FoCMakeFiles/app.dir/Debug/main.cpp.obj');
    });

    test('Returns the last command if no entry matches the build type', () => {
        const database = new CompilationDatabase([entry('Debug'), entry('Release')]);

        expect(database.get(file, 'MinSizeRel')?.arguments).to.include('CMakeFiles/app.dir/Release/main.cpp.o');
        expect(database.get(file)?.arguments).to.include('CMakeFiles/app.dir/Release/main.cpp.o');
    });

    test('Returns the last command of the build type if several targets compile the file', () => {
        const database = new CompilationDatabase([entry('Debug'), entry('Release'), entry('Debug', 'lib'), entry('Release', 'lib')]);

        expect(database.get(file, 'Debug')?.arguments).to.include('CMakeFiles/lib.dir/Debug/main.cpp.o');
    });

    test('Returns undefined for a file without entries', () => {
        expect(new CompilationDatabase([entry('Debug')]).get('/project/other.cpp', 'Debug')).to.equal(undefined);
    });

    test('Writes one entry per file to the merged database', () => {
        const database = new CompilationDatabase([entry('Debug'), entry('Release')]);

        expect(JSON.parse(CompilationDatabase.toJson(database))).to.deep.equal([entry('Release')]);
    });

    for (const { projectBuildType, expected } of [{ projectBuildType: 'Release', expected: 'Release' }, { projectBuildType: null, expected: 'Debug' }]) {
        test(`Compiles the active file as ${expected} if the project build type is ${projectBuildType}`, async () => {
            const commands: CompileCommand[] = [];
            const project = {
                ensureConfigured: async () => ({ exitCode: 0 }),
                compilationDatabase: new CompilationDatabase([entry('Debug'), entry('Release'), entry('DebugAsan')]),
                currentBuildType: async () => projectBuildType,
                getCMakeDriverInstance: async () => ({
                    currentBuildType: 'Debug',
                    runCompileCommand: async (command: CompileCommand) => commands.push(command)
                })
            } as unknown as CMakeProject;

            await CMakeProject.prototype.tryCompileFile.call(project, file);

            expect(commands.map(command => command.command)).to.deep.equal([entry(expected).command]);
        });
    }
});
