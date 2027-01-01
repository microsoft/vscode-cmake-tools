import { expect } from 'chai';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_VARIANTS, VariantManager } from '@cmt/kits/variant';

suite('Edit variants file', () => {
    let folder: string;
    let manager: VariantManager;

    setup(async () => {
        folder = await fs.mkdtemp(path.join(os.tmpdir(), 'cmt-variants-'));
        manager = Object.assign(Object.create(VariantManager.prototype), {
            workspaceFolder: { uri: { fsPath: folder } },
            config: {}
        });
    });

    teardown(async () => {
        await fs.rm(folder, { recursive: true, force: true });
    });

    test('creates a JSON file with the default choices', async () => {
        const file = await manager.getOrCreateVariantsFile();
        expect(file).to.equal(path.join(folder, 'cmake-variants.json'));
        expect(JSON.parse(await fs.readFile(file, 'utf8'))).to.deep.equal(DEFAULT_VARIANTS);
    });

    test('uses configured variants when present', async () => {
        const variants = { mode: { default: 'deploy', choices: { deploy: { short: 'Deploy' } } } };
        Object.assign(manager.config, { defaultVariants: variants });
        const file = await manager.getOrCreateVariantsFile();
        expect(JSON.parse(await fs.readFile(file, 'utf8'))).to.deep.equal(variants);
    });

    test('opens an existing .vscode YAML file without shadowing it', async () => {
        await fs.mkdir(path.join(folder, '.vscode'));
        const file = path.join(folder, '.vscode', 'cmake-variants.yaml');
        await fs.writeFile(file, '# keep my comments');
        expect(await manager.getOrCreateVariantsFile()).to.equal(file);
        expect(await fs.readFile(file, 'utf8')).to.equal('# keep my comments');
        expect(await fs.readdir(folder)).to.deep.equal(['.vscode']);
    });
});
