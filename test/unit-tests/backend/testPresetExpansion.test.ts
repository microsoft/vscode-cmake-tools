import { expect } from 'chai';
import * as path from 'path';
import { type TestPreset, expandTestPresetVariables, testArgs } from '@cmt/presets/preset';

const sourceDir = path.join(path.sep, 'cmake-tools-tests');

async function expand(preset: TestPreset) {
    return expandTestPresetVariables(preset, preset.name, sourceDir, sourceDir);
}

suite('[test preset expansion]', () => {
    test('expands both output files when a test preset sets the two of them', async () => {
        const expandedPreset = await expand({
            name: 'unit',
            output: {
                outputLogFile: '${sourceDir}/logs/${presetName}.txt',
                outputJUnitFile: '${sourceDir}/logs/${presetName}.xml',
                outputOnFailure: true
            }
        });

        expect(testArgs(expandedPreset)).to.deep.equal([
            '--output-on-failure',
            '--output-log', '/cmake-tools-tests/logs/unit.txt',
            '--output-junit', '/cmake-tools-tests/logs/unit.xml'
        ]);
    });

    test('expands the name and label filters', async () => {
        const expandedPreset = await expand({
            name: 'unit',
            filter: {
                include: { name: '^${presetName}-', label: '^${presetName}$' },
                exclude: { name: '-${presetName}$', label: 'not-${presetName}' }
            }
        });

        expect(testArgs(expandedPreset)).to.deep.equal([
            '--tests-regex', '^unit-',
            '--label-regex', '^unit$',
            '--exclude-regex', '-unit$',
            '--label-exclude', 'not-unit'
        ]);
    });
});
