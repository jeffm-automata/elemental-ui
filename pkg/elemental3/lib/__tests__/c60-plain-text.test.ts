/**
 * C60: texts with an apostrophe or a quote were shown as `&#39;` / `&quot;` (L56, readiness explanation of 0.7.23).
 * Rancher's global `t` escapes HTML; Vue escaped it a second time. The extension's components now use plainTextMixin.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { plainText, plainTextMixin } from '../text';

const root = path.join(__dirname, '..', '..');
const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p), 'utf8');
const translations: any = yaml.load(read('l10n', 'en-us.yaml'));
const lookup = (key: string) => key.split('.').reduce((o: any, k) => (o === undefined ? undefined : o[k]), translations);

// The shell's i18n/t getter: message lookup, simple {name} substitution for the test, no escaping (like the real one)
const store = {
  getters: {
    'i18n/t': (key: string, args?: Record<string, any>) => {
      const msg = lookup(key);

      if (typeof msg !== 'string') {
        return undefined;
      }

      return msg.replace(/\{(\w+)\}/g, (m, k) => (args && k in args ? String(args[k]) : m));
    }
  }
};

const vueFiles = ['pages/ClusterList.vue', 'pages/ClusterDetail.vue', 'components/CreateCluster.vue'];

describe('plainText', () => {
  it('returns the readiness explanation L56 saw with its apostrophes and quotes as they are', () => {
    const out = plainText(store, 'elemental3.readiness.explain.upgrade');

    expect(out).toContain('The Lifecycle Manager\'s own upgrade plans (named "elemental-...")');
    expect(out).toContain('This is not Rancher\'s set-up');
    expect(out).not.toMatch(/&#39;|&quot;|&amp;|&lt;|&gt;/);
  });

  it('leaves arguments unescaped too (Vue escapes them once when it shows them)', () => {
    expect(plainText(store, 'elemental3.failure.retryRequested', { time: '<12:36> "x" & \'y\'' }))
      .toBe('Retry requested at <12:36> "x" & \'y\'');
  });

  it('falls back like the shell for a missing key', () => {
    expect(plainText(store, 'elemental3.no.such.key')).toBe('%elemental3.no.such.key%');
    expect(plainText(store, 'elemental3.no.such.key', { a: 1, b: 'x' })).toBe('%elemental3.no.such.key(a: 1, b: x)%');
  });

  it('gives no translation of en-us.yaml an HTML entity, whatever it contains', () => {
    const keys: string[] = [];
    const walk = (o: any, p: string) => Object.keys(o).forEach((k) => (typeof o[k] === 'string' ? keys.push(`${ p }${ k }`) : walk(o[k], `${ p }${ k }.`)));

    walk(translations.elemental3, 'elemental3.');
    const withQuotes = keys.filter((k) => /['"]/.test(lookup(k)));

    expect(withQuotes.length).toBeGreaterThanOrEqual(20);
    withQuotes.forEach((k) => expect(plainText(store, k, {})).not.toMatch(/&#39;|&quot;/));
  });
});

describe('plainTextMixin', () => {
  it('ignores the raw argument: plain text either way', () => {
    const t = plainTextMixin.methods.t;
    const self = { $store: store };

    expect(t.call(self, 'elemental3.readiness.explain.upgrade')).toBe(t.call(self, 'elemental3.readiness.explain.upgrade', undefined, true));
    expect(t.call(self, 'elemental3.readiness.explain.upgrade', {}, false)).toContain('Manager\'s');
  });

  it.each(vueFiles)('is used by %s, which calls t()', (f) => {
    const src = read(f);

    expect(src).toMatch(/\bt\(/);
    expect(src).toContain('import { plainTextMixin } from \'../lib/text\';');
    expect(src).toMatch(/mixins:\s*\[[^\]]*plainTextMixin/);
  });

  it('covers every .vue file of the extension that calls t()', () => {
    const all: string[] = [];
    const walk = (d: string) => fs.readdirSync(path.join(root, d), { withFileTypes: true }).forEach((e) => {
      const p = path.join(d, e.name);

      if (e.isDirectory() && e.name !== 'node_modules' && e.name !== 'dist') {
        walk(p);
      } else if (e.name.endsWith('.vue')) {
        all.push(p);
      }
    });

    walk('.');
    const callers = all.filter((f) => /\bt\(/.test(read(f)));

    expect(callers.sort()).toEqual([...vueFiles].sort());
  });

  it.each(vueFiles)('%s has no sink that would render a plain text as HTML', (f) => {
    const src = read(f);

    expect(src).not.toMatch(/v-html|v-clean-html|v-clean-tooltip|innerHTML|sub-label|:subLabel/);
  });
});

describe('version', () => {
  it('is 0.7.24', () => {
    expect(JSON.parse(read('package.json')).version).toBe('0.7.24');
  });
});
