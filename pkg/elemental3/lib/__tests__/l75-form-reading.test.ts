/**
 * L75 (lab run of extension 0.7.27): right after "Upgrade selected" the form showed "No release is valid for any of the
 * selected clusters ..." for about a second, while it read the release catalog and before it knew any release. The form
 * now counts as reading from the moment it opens: nothing is offered, Start is disabled, and the "none" text is not shown.
 */
import fs from 'fs';
import path from 'path';

const list = fs.readFileSync(path.join(__dirname, '..', '..', 'pages', 'ClusterList.vue'), 'utf8');
const open = list.slice(list.indexOf('    async openBatch() {'), list.indexOf('    closeBatch() {'));

describe('the batch form while it reads the release catalog', () => {
  it('is reading before the catalog is read', () => {
    const reading = open.indexOf('this.batchReading = true;');
    const catalog = open.indexOf('await knownReleases(');

    expect(reading).toBeGreaterThan(-1);
    expect(catalog).toBeGreaterThan(reading);
  });

  it('stops reading only at the end, whatever was read', () => {
    expect(open.trimEnd().endsWith('this.batchReading = false;\n    },') || /this\.batchReading = false;\s*},\s*$/.test(open)).toBe(true);
  });

  it('shows the "none" text only when not reading, and the select is disabled while reading', () => {
    const tpl = list.slice(list.indexOf('data-testid="elemental3-batch-reading"') - 200, list.indexOf('data-testid="elemental3-batch-none"'));

    expect(tpl).toContain('v-if="batchReading"');
    expect(tpl).toContain('v-else-if="!choiceOptions.length"');
    expect(list).toContain(':disabled="batchReading"');
    expect(list).toContain('&& !this.batchReading;');
  });
});
