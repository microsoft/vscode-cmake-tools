import { expect } from 'chai';
import { CTestDriver } from '@cmt/ctest';
import { CMakeDriver } from '@cmt/drivers/drivers';
import { DirectoryContext } from '@cmt/workspace';
import * as sinon from 'sinon';

class TestItem {
    constructor(readonly id: string, public label: string) {}

    private readonly entries = new Map<string, TestItem>();
    readonly children = {
        get: (id: string) => this.entries.get(id),
        add: (item: TestItem) => this.entries.set(item.id, item),
        delete: (id: string) => this.entries.delete(id),
        forEach: (visit: (item: TestItem, collection: unknown) => void) =>
            this.entries.forEach(item => visit(item, this.children)),
        get size() {
            return this.items.size;
        },
        items: this.entries
    };
}

suite('CTest suite refresh', () => {
    test('moves tests between flat and grouped layouts without leaving old entries', async () => {
        const root = new TestItem('root', 'root');
        const config = { testSuiteDelimiter: '', testSuiteDelimiterMaxOccurrence: 0 };
        const driver = new CTestDriver({ config } as DirectoryContext);
        const controller = {
            items: { get: () => root },
            createTestItem: (id: string, label: string) => new TestItem(id, label)
        };
        sinon.stub(driver as any, 'ensureTestExplorerInitialized').returns(controller);
        driver.tests = {
            kind: 'ctestInfo',
            tests: [{ name: 'unit.one' }, { name: 'unit.two' }],
            version: { major: 1, minor: 0 },
            backtraceGraph: { commands: [], files: [], nodes: [] }
        };
        const refresh = () => driver.refreshTestsInTestExplorer({ sourceDir: 'root' } as CMakeDriver, [], 'CTestInfo');
        try {
            await refresh();
            expect(root.children.size).to.equal(2);
            config.testSuiteDelimiter = '\\.';
            await refresh();
            expect(root.children.size).to.equal(1);
            const suiteItem = root.children.get('unit')!;
            expect(suiteItem.children.size).to.equal(2);
            const first = suiteItem.children.get('unit.one');
            expect(first?.label).to.equal('one');
            await refresh();
            expect(suiteItem.children.get('unit.one')).to.equal(first);
            config.testSuiteDelimiter = '';
            await refresh();
            expect(root.children.get('unit')).to.be.undefined;
            expect(root.children.get('unit.one')?.label).to.equal('unit.one');
            expect(root.children.size).to.equal(2);
        } finally {
            driver.dispose();
        }
    });
});
