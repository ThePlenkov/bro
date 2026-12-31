/** BRO-65 reference grammars shared by registry validation and alias
 *  resolution. This module is deliberately small: resolution must be able
 *  to validate qualified references without linking the registry fetch
 *  machinery into every consumer of the resolver. */
const LOWER_ALNUM = new Set('abcdefghijklmnopqrstuvwxyz0123456789');
const NAMESPACE_CHARS = new Set('abcdefghijklmnopqrstuvwxyz0123456789-');

function allIn(value: string, alphabet: ReadonlySet<string>): boolean {
  return [...value].every(ch => alphabet.has(ch));
}

/** BRO-65's namespace grammar, `[a-z0-9][a-z0-9-]*`, spelled without a
 *  branchy regular expression so validation stays scanner-auditable. */
export function isRegistryNamespace(value: string): boolean {
  if (value.length === 0) return false;
  if (!LOWER_ALNUM.has(value.charAt(0))) return false;
  return allIn(value, NAMESPACE_CHARS);
}

/** Plugin names use the same lowercase hyphenated token grammar as the
 *  namespace half; this keeps `@<namespace>/<name>` unambiguous in config,
 *  CLI, diagnostics, and byte-order sorting. */
export function isRegistryPluginName(value: string): boolean {
  return isRegistryNamespace(value);
}
