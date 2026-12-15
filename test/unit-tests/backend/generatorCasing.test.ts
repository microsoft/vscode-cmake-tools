import { expect } from 'chai';
// Must load before cmakeDriver to avoid a circular-import failure under the mock
// eslint-disable-next-line import/no-unassigned-import
import '@cmt/drivers/drivers';
import { CMakeDriver } from '@cmt/drivers/cmakeDriver';

suite('findBestGenerator generator name casing', () => {
    function makeDriver(): CMakeDriver {
        const driver: any = Object.create(CMakeDriver.prototype);
        driver.testHaveCommand = async (program: string) => program === 'ninja';
        driver.cmakeGenerators = ['Ninja', 'Unix Makefiles'];
        return driver as CMakeDriver;
    }

    test('Explicit cmake.generator name is normalized to the canonical casing', () => {
        const driver = makeDriver();
        expect(driver.normalizeGeneratorName('ninja')).to.equal('Ninja');
        expect(driver.normalizeGeneratorName('unix makefiles')).to.equal('Unix Makefiles');
        expect(driver.normalizeGeneratorName('xcode')).to.equal('Xcode');
        expect(driver.normalizeGeneratorName('Custom Gen')).to.equal('Custom Gen');
    });

    test('cmake.generator = "ninja" is canonicalized when the kit is set', async () => {
        const driver: any = makeDriver();
        driver.config = { generator: 'ninja', platform: null, toolset: null };
        Object.defineProperty(driver, 'expansionOptions', { value: { vars: {}, variantVars: {} } });
        Object.defineProperty(driver, 'usingFileApi', { value: true });
        driver.cmake = {};
        // _setKit logs the kit environment at debug level; keep it out of the test output.
        const previousQuietConsole = process.env['CMT_QUIET_CONSOLE'];
        process.env['CMT_QUIET_CONSOLE'] = '1';
        try {
            await driver._setKit({ name: 'test-kit', isTrusted: true }, []);
        } finally {
            if (previousQuietConsole === undefined) {
                delete process.env['CMT_QUIET_CONSOLE'];
            } else {
                process.env['CMT_QUIET_CONSOLE'] = previousQuietConsole;
            }
        }
        expect(driver._generator.name).to.equal('Ninja');
    });

    test('Generator name with incorrect casing resolves to the canonical name', async () => {
        const result = await makeDriver().findBestGenerator([{ name: 'ninja' }]);
        expect(result).to.not.be.null;
        expect(result!.name).to.equal('Ninja');
    });

    test('Xcode is skipped outside macOS so a later preferred generator is used', async () => {
        if (process.platform === 'darwin') {
            return;
        }
        const result = await makeDriver().findBestGenerator([{ name: 'Xcode' }, { name: 'Ninja' }]);
        expect(result!.name).to.equal('Ninja');
        const lower = await makeDriver().findBestGenerator([{ name: 'xcode' }, { name: 'Ninja' }]);
        expect(lower!.name).to.equal('Ninja');
    });

    test('Generator name with correct casing is returned unchanged', async () => {
        const result = await makeDriver().findBestGenerator([{ name: 'Ninja' }]);
        expect(result!.name).to.equal('Ninja');
    });
});
