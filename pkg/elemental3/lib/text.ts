/**
 * Translated texts as plain text (C60).
 *
 * Rancher's `t(key, args)` (shell plugins/i18n.js `stringFor`) HTML-escapes its result unless the third argument `raw`
 * is true. That suits only `v-clean-html`/`innerHTML`. Every place of this extension shows a text through Vue's own
 * escaping: `{{ t(...) }}`, a bound attribute (`:label`, `:placeholder`, `:title`), or the shell's `Banner`, whose
 * `label` goes through `nlToBr` (which escapes again). An apostrophe or a quote was therefore shown as `&#39;` or
 * `&quot;` (L56, readiness explanation of extension 0.7.23): in 24 texts of en-us.yaml, and in any argument that carries
 * one (node names are safe, but messages of the Lifecycle Manager, the API server or Harvester often quote).
 *
 * The pages and the form use `plainTextMixin`: its `t` shadows the global one and always returns the unescaped text,
 * with the same fallbacks as the shell (`%key%`, `%key(arg: value)%`). A raw third argument, as some calls already
 * pass, changes nothing. No sink of this extension renders a text as HTML (checked by
 * lib/__tests__/c60-plain-text.test.ts); one that does must escape on its own.
 */

/** The part of the Vuex store this needs: the shell's `i18n/t` getter (message lookup and ICU formatting, no escaping) */
export interface I18nStore {
  getters: Record<string, any>;
}

export function plainText(store: I18nStore, key: string, args?: Record<string, any>): string {
  const translation = store.getters['i18n/t'](key, args);

  if (translation !== undefined) {
    return String(translation);
  }
  if (args && Object.keys(args).length) {
    return `%${ key }(${ Object.keys(args).map((k) => `${ k }: ${ args[k] }`).join(', ') })%`;
  }

  return `%${ key }%`;
}

/** Mixin for the extension's components: `t(key, args)` returns plain text for Vue to escape once. */
export const plainTextMixin = {
  methods: {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    t(this: { $store: I18nStore }, key: string, args?: Record<string, any>, _raw?: boolean): string {
      return plainText(this.$store, key, args);
    }
  }
};
