const MAX_FRAGMENT = 64 * 1024;

// V8 slices can pin an entire input chunk. Copy only retained fragments;
// UTF-16 preserves lone surrogates at fragment and budget boundaries.
export function copySlice(value: string): string {
  return value ? Buffer.from(value, 'utf16le').toString('utf16le') : '';
}

/** Stop at a closing quote or just before an incomplete JSON escape.
 * JSON.parse validates the escape itself once all its bytes are present. */
function stringEnd(input: string, start: number): number {
  let i = start;
  while (i < input.length) {
    const char = input.charAt(i);
    if (char === '"') break;
    if (char !== '\\') {
      i++;
      continue;
    }
    const width = input.charAt(i + 1) === 'u' ? 6 : 2;
    if (i + width > input.length) break;
    i += width;
  }
  return i;
}

export interface JsonFragment {
  raw: string;
  quoted: boolean;
  endsAtQuote: boolean;
}

/** Split wire chunks into syntax and independently decodable string pieces.
 * A boundary quote belongs to neither piece; even an empty string emits one. */
export class JsonFragments {
  private quoted = false;
  private partialEscape = '';

  *read(chunk: string): Generator<JsonFragment> {
    for (let i = 0; i < chunk.length; i += MAX_FRAGMENT) {
      yield* this.scan(this.partialEscape + chunk.slice(i, i + MAX_FRAGMENT));
    }
  }

  private *scan(input: string): Generator<JsonFragment> {
    this.partialEscape = '';
    let start = 0;
    while (start < input.length) {
      const boundary = this.quoted ? stringEnd(input, start) : input.indexOf('"', start);
      const end = boundary < 0 ? input.length : boundary;
      const endsAtQuote = input.charAt(end) === '"';
      yield { raw: input.slice(start, end), quoted: this.quoted, endsAtQuote };
      if (!endsAtQuote) {
        this.partialEscape = copySlice(input.slice(end));
        return;
      }
      this.quoted = !this.quoted;
      start = end + 1;
    }
  }
}
