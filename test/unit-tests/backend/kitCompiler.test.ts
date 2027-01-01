import { expect } from 'chai';
import { ExtensionManager } from '@cmt/extension';

suite('Kit compiler substitutions', () => {
    function managerFor(compilers?: Record<string, string>, useCMakePresets = false) {
        const manager = Object.create(ExtensionManager.prototype);
        manager.getProjectFromFolder = () => ({ activeKit: { compilers }, useCMakePresets });
        manager.ensureActiveConfigurePresetOrKit = async () => true;
        return manager as ExtensionManager;
    }

    test('returns the selected kit compiler for each language', async () => {
        const manager = managerFor({ C: '/opt/My SDK/clang', CXX: '/opt/My SDK/clang++' });
        expect(await manager.buildKitCCompiler()).to.equal('/opt/My SDK/clang');
        expect(await manager.buildKitCXXCompiler()).to.equal('/opt/My SDK/clang++');
    });

    test('does not infer missing compilers or use a remembered kit in presets mode', async () => {
        expect(await managerFor({ C: 'gcc' }).buildKitCXXCompiler()).to.equal(null);
        expect(await managerFor().buildKitCCompiler()).to.equal(null);
        expect(await managerFor({ C: 'gcc' }, true).buildKitCCompiler()).to.equal(null);
    });
});
