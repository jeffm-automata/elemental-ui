// js-yaml ships no type declarations here. Only what lib/components.ts uses is declared: functions that
// js-yaml 3 (unit tests) and js-yaml 4 (provided by Rancher at run time) both have.
declare module 'js-yaml' {
  export const CORE_SCHEMA: any;
  export function load(text: string, options?: { schema?: any }): any;
  export function dump(value: any, options?: { schema?: any; lineWidth?: number; noRefs?: boolean }): string;
  const jsyaml: { CORE_SCHEMA: any; load: typeof load; dump: typeof dump };
  export default jsyaml;
}
