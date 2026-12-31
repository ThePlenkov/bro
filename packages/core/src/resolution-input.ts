/**
 * resolution-input — transitional BRO-63 JSON input validation and path
 * anchoring. BRO-64 replaces this seam with real config-layer evaluation;
 * until then the explicit input file must fail structurally instead of
 * crashing inside the resolution pipeline.
 */
import { dirname, isAbsolute, resolve } from 'node:path';
import { ioReadText } from './io.ts';
import { SetupResolutionError, type SetupResolutionInput } from './resolution.ts';

/** The transitional file may omit coreVersion: the CLI owns filling that
 *  deployment fact after loading. Keeping it optional in the return type is
 *  what makes the unsafe-cast boundary explicit and type-honest. */
export type ResolutionInputFile = Omit<SetupResolutionInput, 'coreVersion'> &
  Partial<Pick<SetupResolutionInput, 'coreVersion'>>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Read the explicit JSON resolution input used by the transitional CLI
 *  surface. This is operator-named setup plumbing, so it goes through the
 *  same guarded io seam as the lockfile itself. */
function invalidInput(path: string, issue: string): never {
  throw new SetupResolutionError({
    code: 'config.input_invalid',
    severity: 'error',
    message: `invalid resolution input at ${path}: ${issue}`,
    details: { path, issue },
  });
}

function field(row: Record<string, unknown>, key: string): unknown {
  return Object.getOwnPropertyDescriptor(row, key)?.value;
}

type InputSpec =
  | { kind: 'string' }
  | { kind: 'boolean' }
  | { kind: 'nonEmptyString' }
  | { kind: 'literal'; value: unknown }
  | { kind: 'oneOf'; values: readonly unknown[] }
  | { kind: 'anyOf'; of: readonly InputSpec[] }
  | { kind: 'optional'; of: InputSpec }
  | { kind: 'arrayOf'; of: InputSpec }
  | { kind: 'recordOf'; of: InputSpec }
  | { kind: 'objectOf'; fields: Record<string, InputSpec> };

type SpecHandler = (spec: InputSpec, value: unknown) => boolean;

function validString(_spec: InputSpec, value: unknown): boolean {
  return typeof value === 'string';
}

function validBoolean(_spec: InputSpec, value: unknown): boolean {
  return typeof value === 'boolean';
}

function validNonEmptyString(_spec: InputSpec, value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

function validLiteral(spec: InputSpec, value: unknown): boolean {
  return spec.kind === 'literal' && value === spec.value;
}

function validOneOf(spec: InputSpec, value: unknown): boolean {
  return spec.kind === 'oneOf' && typeof value === 'string' && spec.values.includes(value);
}

function validAnyOf(spec: InputSpec, value: unknown): boolean {
  return spec.kind === 'anyOf' && spec.of.some(inner => validInput(inner, value));
}

function validOptional(spec: InputSpec, value: unknown): boolean {
  return value === undefined || (spec.kind === 'optional' && validInput(spec.of, value));
}

function validArrayOf(spec: InputSpec, value: unknown): boolean {
  return (
    spec.kind === 'arrayOf' &&
    Array.isArray(value) &&
    value.every(item => validInput(spec.of, item))
  );
}

function validRecordOf(spec: InputSpec, value: unknown): boolean {
  return (
    spec.kind === 'recordOf' &&
    isObject(value) &&
    Object.values(value).every(item => validInput(spec.of, item))
  );
}

function validObjectOf(spec: InputSpec, value: unknown): boolean {
  return (
    spec.kind === 'objectOf' &&
    isObject(value) &&
    Object.entries(spec.fields).every(([key, inner]) => validInput(inner, field(value, key)))
  );
}

/** Map dispatch keeps the validator scanner-auditable: input data chooses a
 *  declared shape, never an object property key. The shapes and handlers both
 *  remain data-driven. */
const specHandlers = new Map<InputSpec['kind'], SpecHandler>([
  ['string', validString],
  ['boolean', validBoolean],
  ['nonEmptyString', validNonEmptyString],
  ['literal', validLiteral],
  ['oneOf', validOneOf],
  ['anyOf', validAnyOf],
  ['optional', validOptional],
  ['arrayOf', validArrayOf],
  ['recordOf', validRecordOf],
  ['objectOf', validObjectOf],
]);

function specHandler(spec: InputSpec): SpecHandler {
  const handler = specHandlers.get(spec.kind);
  if (handler === undefined) throw new Error(`unhandled input spec kind: ${spec.kind}`);
  return handler;
}

function validInput(spec: InputSpec, value: unknown): boolean {
  return specHandler(spec)(spec, value);
}

const stringSpec: InputSpec = { kind: 'string' };
const nonEmptyStringSpec: InputSpec = { kind: 'nonEmptyString' };
const booleanSpec: InputSpec = { kind: 'boolean' };
const optional = (of: InputSpec): InputSpec => ({ kind: 'optional', of });
const arrayOf = (of: InputSpec): InputSpec => ({ kind: 'arrayOf', of });
const recordOf = (of: InputSpec): InputSpec => ({ kind: 'recordOf', of });
const objectOf = (fields: Record<string, InputSpec>): InputSpec => ({ kind: 'objectOf', fields });
const literal = (value: unknown): InputSpec => ({ kind: 'literal', value });
const oneOf = (values: readonly unknown[]): InputSpec => ({ kind: 'oneOf', values });

const stringArray = arrayOf(stringSpec);
const stringArrayMap = recordOf(stringArray);
const orderHint = objectOf({
  before: optional(stringArrayMap),
  after: optional(stringArrayMap),
});
const fileOrigin = objectOf({
  type: literal('file'),
  path: nonEmptyStringSpec,
  treeHash: nonEmptyStringSpec,
  untrusted: optional(booleanSpec),
});
const tarballArtifactLocator = objectOf({
  type: literal('tarball'),
  url: nonEmptyStringSpec,
});
const gitArtifactLocator = objectOf({
  type: literal('git'),
  url: nonEmptyStringSpec,
  ref: nonEmptyStringSpec,
});
const registryOrigin = objectOf({
  type: literal('registry'),
  registry: oneOf(['official', 'private', 'wild']),
  source: nonEmptyStringSpec,
  treeHash: nonEmptyStringSpec,
  artifact: optional({ kind: 'anyOf', of: [tarballArtifactLocator, gitArtifactLocator] }),
  artifactPath: optional(nonEmptyStringSpec),
  signature: optional(stringSpec),
  untrusted: optional(booleanSpec),
});
const distilledOrigin = objectOf({
  type: literal('distilled'),
  path: nonEmptyStringSpec,
  treeHash: nonEmptyStringSpec,
});
// BRO-66: the `core` tier is deliberately absent from this grammar. Core
// artifacts ship inside bro itself, so only bootstrap-core's in-process
// resolution input may ever declare them — file- or repo-carried JSON is
// operator/external data, and external data must never mint the tier that
// means "shipped inside bro".
const implementationFact = objectOf({
  slot: nonEmptyStringSpec,
  semver: nonEmptyStringSpec,
  phases: optional(stringArray),
});
const pluginInput = objectOf({
  ref: nonEmptyStringSpec,
  version: nonEmptyStringSpec,
  origin: { kind: 'anyOf', of: [fileOrigin, registryOrigin, distilledOrigin] },
  implements: arrayOf(implementationFact),
  hostAdapterHooks: optional(stringArray),
});
const activeInput: InputSpec = {
  kind: 'anyOf',
  of: [stringSpec, stringArray],
};
const slotInput = objectOf({
  mode: oneOf(['single', 'multi']),
  active: activeInput,
  exclusiveWith: optional(stringArrayMap),
  order: optional(recordOf(optional(orderHint))),
});
const contractInput = objectOf({ id: nonEmptyStringSpec });
const skillsInput = objectOf({
  required: optional(stringArray),
});
const configHashesInput = objectOf({
  global: optional(stringSpec),
  project: optional(stringSpec),
  local: optional(stringSpec),
});
const setupInputSpec = objectOf({
  coreVersion: optional(stringSpec),
  generatedAt: optional(stringSpec),
  contracts: optional(arrayOf(contractInput)),
  plugins: optional(arrayOf(pluginInput)),
  slots: optional(recordOf(slotInput)),
  aliases: optional(recordOf(stringSpec)),
  skills: optional(skillsInput),
  configHashes: optional(configHashesInput),
  projectConfigTrusted: optional(booleanSpec),
  projections: optional({ kind: 'objectOf', fields: {} }),
});

function validateResolutionInputShape(input: Record<string, unknown>): void {
  if (!validInput(setupInputSpec, input)) {
    invalidInput('input', 'does not match the transitional SetupResolutionInput shape');
  }
}

function readInputText(path: string): string {
  try {
    return ioReadText(path);
  } catch (err) {
    invalidInput(path, `unreadable input file: ${(err as Error).message}`);
  }
}

function parseInputJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    invalidInput(path, `invalid JSON: ${(err as Error).message}`);
  }
}

function anchorArtifactPaths(input: ResolutionInputFile, base: string): ResolutionInputFile {
  const anchor = (path: string): string => (isAbsolute(path) ? path : resolve(base, path));
  const plugins = (input.plugins ?? []).map(plugin => {
    const origin = plugin.origin;
    if (origin.type !== 'registry') {
      return { ...plugin, origin: { ...origin, path: anchor(origin.path) } };
    }
    if (origin.artifactPath !== undefined) {
      return { ...plugin, origin: { ...origin, artifactPath: anchor(origin.artifactPath) } };
    }
    return plugin;
  });
  return { ...input, plugins };
}

export function readResolutionInputFile(path: string): ResolutionInputFile {
  const parsed = parseInputJson(readInputText(path), path);
  if (!isObject(parsed)) invalidInput(path, 'must contain a JSON object');
  validateResolutionInputShape(parsed);
  return anchorArtifactPaths(parsed as unknown as ResolutionInputFile, dirname(resolve(path)));
}
