import {
  isObject,
  parseResponse,
  parseRpcJson,
  protocolError,
  type RpcResponse,
} from './mcp-rpc.ts';
import { copySlice, JsonFragments, type JsonFragment } from './mcp-strings.ts';
import { MAX_CAPTURE, MAX_DIAGNOSTIC, truncateAnswer } from './shared.ts';

// Each step is a property name (empty at the root and array elements)
// followed by its opening delimiter. Only this exact path contains answers.
const BLOCK_PATH = ['{', 'result{', 'content[', '{'];
const OPENERS = new Set(['{', '[']);
const CLOSERS = new Set(['}', ']']);
// The longest field we match, with every character encoded as \uXXXX.
const MAX_WORD = 'content'.length * 6;

interface TextPrefix {
  prefix: string;
  length: number;
}

function decodeString(fragment: string): string {
  return parseRpcJson(`"${fragment}"`) as string;
}

/** Drain only result.content[].text strings as they arrive. Leave their quotes
 * in place so JSON.parse still validates the entire envelope, including an id
 * or isError that follows the answer. A block's type can follow its text too. */
export class RpcDocument {
  private readonly fragments = new JsonFragments();
  private readonly limit: number;
  private envelope = '';
  private word = '';
  private key = '';
  private matched = 0;
  private skipped = 0;
  private block: { type?: string; text?: TextPrefix } = {};
  private answer?: TextPrefix;
  textBytes = 0;

  constructor(maxAnswerChars: number) {
    this.limit = Math.min(maxAnswerChars, MAX_CAPTURE);
  }

  append(chunk: string): RpcResponse | undefined {
    for (const fragment of this.fragments.read(chunk)) {
      if (fragment.quoted) this.string(fragment);
      else this.syntax(fragment);
      if (fragment.endsAtQuote) this.envelope += '"';
      if (this.envelope.length > MAX_CAPTURE) {
        throw protocolError(`MCP envelope exceeds ${MAX_CAPTURE} characters`);
      }
    }
    return undefined;
  }

  private get blockField(): string | undefined {
    if (this.skipped) return undefined;
    return this.matched === BLOCK_PATH.length ? this.key : undefined;
  }

  private syntax({ raw, endsAtQuote }: JsonFragment): void {
    this.envelope += copySlice(raw);
    // A comma clears the current key without moving up or down the path.
    for (const [delimiter] of raw.matchAll(/[{}[\],]/g)) {
      if (OPENERS.has(delimiter)) this.enter(delimiter);
      else if (CLOSERS.has(delimiter)) this.leave();
      this.key = '';
    }
    if (endsAtQuote && this.blockField === 'text') {
      this.block.text = { prefix: '', length: 0 };
    }
  }

  // Count unrelated subtrees instead of storing an unbounded stack of keys.
  private enter(delimiter: string): void {
    if (this.skipped || BLOCK_PATH.at(this.matched) !== this.key + delimiter) this.skipped++;
    else this.matched++;
  }

  private leave(): void {
    if (this.skipped) {
      this.skipped--;
      return;
    }
    if (this.matched === BLOCK_PATH.length) this.endBlock();
    this.matched--;
  }

  private string({ raw, endsAtQuote }: JsonFragment): void {
    if (this.blockField === 'text' && this.block.text) {
      this.collect(this.block.text, raw);
    } else {
      const kept = copySlice(raw);
      this.envelope += kept;
      this.word += kept.slice(0, MAX_WORD + 1 - this.word.length);
    }
    if (!endsAtQuote) return;
    const word = this.word.length <= MAX_WORD ? decodeString(this.word) : '';
    if (this.blockField === 'type') this.block.type = word;
    this.key = word;
    this.word = '';
  }

  private collect(text: TextPrefix, raw: string): void {
    const decoded = decodeString(raw);
    const space = this.limit - (this.answer?.prefix.length ?? 0) - text.prefix.length;
    text.prefix += copySlice(decoded.slice(0, space));
    text.length += decoded.length;
    this.textBytes += Buffer.byteLength(raw);
  }

  private endBlock(): void {
    const block = this.block;
    this.block = {};
    if (block.type !== 'text' || !block.text) return;
    if (!this.answer) {
      this.answer = block.text;
      return;
    }
    this.answer.length += 1 + block.text.length;
    this.answer.prefix += `\n${block.text.prefix}`.slice(0, this.limit - this.answer.prefix.length);
  }

  finish(): RpcResponse | undefined {
    const response = this.envelope.trim() ? parseResponse(this.envelope) : undefined;
    const answer = this.answer;
    this.envelope = '';
    this.answer = undefined;
    if (!answer || !response) return response;
    const { result } = response;
    if (!isObject(result) || !Array.isArray(result.content)) return response;
    const limit = result.isError === true ? MAX_DIAGNOSTIC : this.limit;
    response.text = truncateAnswer(answer.prefix, limit, answer.length);
    return response;
  }
}
