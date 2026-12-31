/** Unicode scalar well-formedness for strings that participate in UTF-8
 *  byte-order comparisons. Lone surrogates encode to replacement bytes, so
 *  accepting them would make distinct inputs compare equal. */
const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;
const LOW_SURROGATE_START = 0xdc00;
const LOW_SURROGATE_END = 0xdfff;

function highSurrogate(code: number): boolean {
  return code >= HIGH_SURROGATE_START && code <= HIGH_SURROGATE_END;
}

function lowSurrogate(code: number): boolean {
  return code >= LOW_SURROGATE_START && code <= LOW_SURROGATE_END;
}

export function wellFormedString(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (!highSurrogate(code)) {
      if (lowSurrogate(code)) return false;
      continue;
    }
    if (!lowSurrogate(value.charCodeAt(index + 1))) return false;
    index += 1;
  }
  return true;
}
