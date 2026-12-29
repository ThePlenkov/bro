import { isObject, parseResponse, protocolError, type RpcResponse } from './mcp-rpc.ts';
import { MAX_CAPTURE, MAX_DIAGNOSTIC, truncateAnswer } from './shared.ts';

// The longest field we match, with every character encoded as \uXXXX.
const MAX_WORD = 'content'.length * 6;
const MAX_FRAGMENT = 64 * 1024;

interface TextPrefix {
  prefix: string;
  length: number;
}

// A V8 slice can pin its entire input chunk. Copy only what survives the scan;
// UTF-16 preserves lone surrogates at fragment and answer-budget boundaries.
function copySlice(value: string): string {
  return value ? Buffer.from(value, 'utf16le').toString('utf16le') : '';
}

function decodeString(fragment: string): string {
  try {
    return JSON.parse(`"${fragment}"`) as string;
  } catch {
    throw protocolError('malformed JSON-RPC response');
  }
}

/** Drain only result.content[].text strings as they arrive. Leave their quotes
 * in place so JSON.parse still validates the entire envelope, including an id
 * or isError that follows the answer. A block's type can follow its text too. */
export class RpcDocument {
  private readonly limit: number;
  private envelope = '';
  private escape = '';
  private quoted?: string;
  private key = '';
  private depth = 0;
  private inResult = false;
  private inContent = false;
  private block?: { type?: string; text?: TextPrefix };
  private answer?: TextPrefix;
  textBytes = 0;

  constructor(maxAnswerChars: number) {
    this.limit = Math.min(maxAnswerChars, MAX_CAPTURE);
  }

  append(chunk: string): void {
    // Bound even temporary JSON string decoding if a reader supplies one large chunk.
    for (let start = 0; start < chunk.length; start += MAX_FRAGMENT) {
      this.scan(this.escape + chunk.slice(start, start + MAX_FRAGMENT));
    }
  }

  private scan(input: string): void {
    let start = 0;
    let i = 0;
    while (i < input.length) {
      const char = input.charAt(i);
      if (char === '\\' && this.quoted !== undefined) {
        // Keep a split escape (including \uXXXX) together for JSON.parse.
        const width = input.charAt(i + 1) === 'u' ? 6 : 2;
        if (i + width > input.length) break;
        i += width;
        continue;
      }
      if (char === '"') {
        this.fragment(input.slice(start, i));
        this.quote();
        start = i + 1;
      }
      i++;
    }
    this.fragment(input.slice(start, i));
    this.escape = copySlice(input.slice(i));
    if (this.envelope.length > MAX_CAPTURE) {
      throw protocolError(`MCP envelope exceeds ${MAX_CAPTURE} characters`);
    }
  }

  private fragment(part: string): void {
    if (!part) return;
    if (this.quoted !== undefined && this.depth === 4 && this.key === 'text' && this.block?.text) {
      const text = this.block.text;
      const decoded = decodeString(part);
      const space = this.limit - (this.answer?.prefix.length ?? 0) - text.prefix.length;
      text.prefix += copySlice(decoded.slice(0, space));
      text.length += decoded.length;
      this.textBytes += Buffer.byteLength(part);
      return;
    }
    const kept = copySlice(part);
    if (this.quoted === undefined) {
      for (const char of kept) this.delimiter(char);
    } else {
      this.quoted += kept.slice(0, MAX_WORD + 1 - this.quoted.length);
    }
    this.envelope += kept;
  }

  private quote(): void {
    this.envelope += '"';
    if (this.quoted === undefined) {
      this.quoted = '';
      if (this.depth === 4 && this.key === 'text' && this.block) {
        this.block.text = { prefix: '', length: 0 };
      }
      return;
    }
    const word = this.quoted.length <= MAX_WORD ? decodeString(this.quoted) : '';
    if (this.depth === 4 && this.key === 'type' && this.block) this.block.type = word;
    this.key = word;
    this.quoted = undefined;
  }

  private delimiter(char: string): void {
    if (char === ',') this.key = '';
    if (char === '}' || char === ']') {
      if (this.depth === 4) this.endBlock();
      this.depth--;
      return;
    }
    if (char !== '{' && char !== '[') return;
    this.depth++;
    if (this.depth === 2) this.inResult = this.key === 'result' && char === '{';
    if (this.depth === 3) this.inContent = this.inResult && this.key === 'content' && char === '[';
    if (this.depth === 4 && this.inContent && char === '{') this.block = {};
    this.key = '';
  }

  private endBlock(): void {
    const block = this.block;
    this.block = undefined;
    if (block?.type !== 'text' || !block.text) return;
    if (!this.answer) {
      this.answer = block.text;
      return;
    }
    this.answer.length += 1 + block.text.length;
    this.answer.prefix += `\n${block.text.prefix}`.slice(0, this.limit - this.answer.prefix.length);
  }

  finish(): RpcResponse | undefined {
    const response = this.envelope.trim() ? parseResponse(this.envelope) : undefined;
    if (this.answer && isObject(response?.result) && Array.isArray(response.result.content)) {
      const limit = response.result.isError === true ? MAX_DIAGNOSTIC : this.limit;
      response.text = truncateAnswer(this.answer.prefix, limit, this.answer.length);
    }
    this.envelope = '';
    this.answer = undefined;
    return response;
  }
}
