/**
 * setup-config — BRO-64's TypeScript-native setup configuration shape.
 *
 * This module owns the v1 vocabulary (`slots`, `aliases`, and operator-required `skills`),
 * child-spec extensions such as BRO-68 `decide`, the typed identity/composition
 * helpers, per-key replacement semantics, and shape
 * validation of evaluated config. It is deliberately independent of the
 * legacy deep-merge `bro.config.json` machinery in config.ts: the facade
 * lock consumes this shape, while the legacy loader keeps serving the
 * pre-facade CLI surface until its migration lands.
 */
import type { BroConfig } from './config.ts';
import type { StaticPriorityRow } from './priority-table.ts';
import type { SlotResolutionConfig } from './resolution.ts';
import { SetupResolutionError } from './setup-error.ts';
import { comparePathBytes } from './tree-manifest.ts';

/** BRO-64 config vocabulary plus owned child-spec sections. `active` remains
 *  declarative data here; BRO-63's resolver owns semantic checks against
 *  contracts and plugins, and BRO-68 owns priority-row semantics. */
export interface BroSetupConfig {
  slots?: Record<string, SlotResolutionConfig>;
  aliases?: Record<string, string>;
  /** BRO-69 operator law; plugins can never mark themselves required. */
  skills?: { required?: string[] };
  /** BRO-68 decision-model legislation. `priorityTable` is replaced as one
   *  whole table by the highest-precedence layer that legislates `decide`;
   *  rows are canonicalized and conflict-checked during lock resolution. */
  decide?: {
    priorityTable?: StaticPriorityRow[];
  };
}

/** A preset is ordinary data or a zero-argument factory. Factories let a
 *  preset package close over its own constants without making composition
 *  implicit or order-dependent beyond the explicit argument order. */
export type SetupConfigPreset = BroSetupConfig | (() => BroSetupConfig);

/** Identity helper for `export default defineConfig({…})`. The first
 *  overload is BRO-64's exact facade-setup shape. The second preserves the
 *  legacy bro.config.ts typing contract during the facade migration; only
 *  the first shape passes setup-config validation. */
export function defineConfig(config: BroSetupConfig): BroSetupConfig;
export function defineConfig<T extends Partial<BroConfig> & Record<string, unknown>>(
  config: T & { slots?: never; aliases?: never; skills?: never; decide?: never }
): T;
export function defineConfig(config: unknown): unknown {
  return config;
}

function materialize(preset: SetupConfigPreset): BroSetupConfig {
  const config = typeof preset === 'function' ? preset() : preset;
  return validateSetupConfigShape(config, 'composeConfig preset');
}

function mergedObjectSection<T extends object>(base: T | undefined, replacement: T | undefined) {
  if (base === undefined) return replacement;
  if (replacement === undefined) return base;
  return { ...base, ...replacement };
}

function replacedSection<T>(base: T | undefined, replacement: T | undefined): T | undefined {
  return replacement ?? base;
}

function overlayConfig(base: BroSetupConfig, replacement: BroSetupConfig): BroSetupConfig {
  const slots = mergedObjectSection(base.slots, replacement.slots);
  const aliases = mergedObjectSection(base.aliases, replacement.aliases);
  const skills = mergedObjectSection(base.skills, replacement.skills);
  const decide = replacedSection(base.decide, replacement.decide);
  return {
    ...(slots === undefined ? {} : { slots }),
    ...(aliases === undefined ? {} : { aliases }),
    ...(skills === undefined ? {} : { skills }),
    ...(decide === undefined ? {} : { decide }),
  };
}

/** Compose configs inside one file. Later arguments replace earlier ones
 *  per `slots[<id>]` key and per alias name; BRO-68's priority table is one
 *  whole-table replacement unit. There is never nested field merging or
 *  array concatenation. Preset functions are evaluated exactly once, when
 *  materialized here. */
export function composeConfig(...configs: SetupConfigPreset[]): BroSetupConfig {
  let composed: BroSetupConfig = {};
  for (const preset of configs) {
    composed = overlayConfig(composed, materialize(preset));
  }
  return composed;
}

/** Apply the same replacement rule across already-evaluated layers. The
 *  input order is lowest precedence first (`local` last in BRO-64). */
export function layerSetupConfigs(configs: readonly BroSetupConfig[]): BroSetupConfig {
  return composeConfig(...configs);
}

interface ShapeFailure {
  path: string;
  issue: string;
}

function invalidShape(failure: ShapeFailure): never {
  throw new SetupResolutionError({
    code: 'config.invalid_shape',
    severity: 'error',
    message: `invalid setup config at ${failure.path}: ${failure.issue}`,
    details: { path: failure.path, issue: failure.issue },
  });
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function ownKeys(value: Record<string, unknown>): string[] {
  return Object.keys(value).sort(comparePathBytes);
}

interface KnownKeysInput {
  value: Record<string, unknown>;
  allowed: readonly string[];
  path: string;
  where: string;
}

function requireKnownKeys(input: KnownKeysInput): void {
  const known = new Set(input.allowed);
  const unknown = ownKeys(input.value).find(key => !known.has(key));
  if (unknown !== undefined) {
    invalidShape({ path: input.path, issue: `${input.where} contains unknown key ${unknown}` });
  }
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

interface SlotValueInput {
  value: unknown;
  path: string;
  slot: string;
}

function validateActive(input: SlotValueInput): void {
  if (typeof input.value === 'string' || stringArray(input.value)) return;
  invalidShape({
    path: input.path,
    issue: `slots.${input.slot}.active must be a string or string array`,
  });
}

function validateExclusiveWith(input: SlotValueInput): void {
  if (!isObject(input.value)) {
    invalidShape({
      path: input.path,
      issue: `slots.${input.slot}.exclusiveWith must be an object`,
    });
  }
  if (Object.values(input.value).some(entry => !stringArray(entry))) {
    invalidShape({
      path: input.path,
      issue: `slots.${input.slot}.exclusiveWith values must be string arrays`,
    });
  }
}

interface JsonValidationInput {
  value: unknown;
  path: string;
  seen: Set<unknown>;
}

function validateJsonNumber(input: JsonValidationInput & { value: number }): void {
  if (!Number.isFinite(input.value)) {
    invalidShape({ path: input.path, issue: 'config values must be finite JSON data' });
  }
}

function validateJsonValue(input: JsonValidationInput): void {
  const value = input.value;
  if (value === null) return;
  if (typeof value === 'string') return;
  if (typeof value === 'boolean') return;
  if (typeof value === 'number') {
    validateJsonNumber({ ...input, value });
    return;
  }
  if (Array.isArray(value)) {
    validateJsonArray({ ...input, value });
    return;
  }
  if (isObject(value)) {
    validateJsonObject({ ...input, value });
    return;
  }
  invalidShape({ path: input.path, issue: 'config values must be finite JSON data' });
}

function validateJsonArray(input: JsonValidationInput & { value: unknown[] }): void {
  if (input.seen.has(input.value)) {
    invalidShape({ path: input.path, issue: 'config values must not contain cycles' });
  }
  input.seen.add(input.value);
  for (const item of input.value) validateJsonValue({ ...input, value: item });
  input.seen.delete(input.value);
}

function validateJsonObject(input: JsonValidationInput & { value: Record<string, unknown> }): void {
  const prototype = Object.getPrototypeOf(input.value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    invalidShape({ path: input.path, issue: 'config objects must be plain JSON objects' });
  }
  if (input.seen.has(input.value)) {
    invalidShape({ path: input.path, issue: 'config values must not contain cycles' });
  }
  input.seen.add(input.value);
  for (const item of Object.values(input.value)) validateJsonValue({ ...input, value: item });
  input.seen.delete(input.value);
}

const ORDER_HINT_FIELDS = ['before', 'after'] as const;

interface OrderHintFieldInput extends SlotValueInput {
  field: (typeof ORDER_HINT_FIELDS)[number];
  phase: string;
}

function validateOrderHintField(input: OrderHintFieldInput): void {
  const record = input.value;
  if (!isObject(record)) {
    invalidShape({
      path: input.path,
      issue: `slots.${input.slot}.order.${input.phase}.${input.field} must be an object`,
    });
  }
  if (Object.values(record).some(entry => !stringArray(entry))) {
    invalidShape({
      path: input.path,
      issue: `slots.${input.slot}.order.${input.phase}.${input.field} values must be string arrays`,
    });
  }
}

interface OrderHintInput extends SlotValueInput {
  phase: string;
}

function validateOrderHint(input: OrderHintInput): void {
  if (!isObject(input.value)) {
    invalidShape({
      path: input.path,
      issue: `slots.${input.slot}.order.${input.phase} must be an object`,
    });
  }
  requireKnownKeys({
    value: input.value,
    allowed: ORDER_HINT_FIELDS,
    path: input.path,
    where: `slots.${input.slot}.order.${input.phase}`,
  });
  const hintValues = [
    { field: 'before' as const, value: input.value.before },
    { field: 'after' as const, value: input.value.after },
  ];
  for (const hint of hintValues) {
    if (hint.value !== undefined) {
      validateOrderHintField({ ...input, value: hint.value, field: hint.field });
    }
  }
}

function validateOrder(input: SlotValueInput): void {
  if (!isObject(input.value)) {
    invalidShape({ path: input.path, issue: `slots.${input.slot}.order must be an object` });
  }
  for (const [phase, hint] of Object.entries(input.value)) {
    if (hint !== undefined) validateOrderHint({ ...input, value: hint, phase });
  }
}

function validateSlot(input: SlotValueInput & { id: string }): void {
  if (!isObject(input.value)) {
    invalidShape({ path: input.path, issue: `slots.${input.id} must be an object` });
  }
  requireKnownKeys({
    value: input.value,
    allowed: ['mode', 'active', 'exclusiveWith', 'order'],
    path: input.path,
    where: `slots.${input.id}`,
  });
  if (input.value.mode !== 'single' && input.value.mode !== 'multi') {
    invalidShape({ path: input.path, issue: `slots.${input.id}.mode must be "single" or "multi"` });
  }
  validateActive({ value: input.value.active, path: input.path, slot: input.id });
  if (input.value.exclusiveWith !== undefined) {
    validateExclusiveWith({ value: input.value.exclusiveWith, path: input.path, slot: input.id });
  }
  if (input.value.order !== undefined) {
    validateOrder({ value: input.value.order, path: input.path, slot: input.id });
  }
}

function validateSlots(input: { value: unknown; path: string }): void {
  if (!isObject(input.value)) invalidShape({ path: input.path, issue: 'slots must be an object' });
  for (const [id, slot] of Object.entries(input.value)) {
    validateSlot({ id, value: slot, path: input.path, slot: id });
  }
}

function validateAliases(input: { value: unknown; path: string }): void {
  if (!isObject(input.value))
    invalidShape({ path: input.path, issue: 'aliases must be an object' });
  const bad = Object.entries(input.value).find(([, target]) => typeof target !== 'string');
  if (bad) invalidShape({ path: input.path, issue: `aliases.${bad[0]} must be a string` });
}

function validateSkills(input: { value: unknown; path: string }): void {
  if (!isObject(input.value)) invalidShape({ path: input.path, issue: 'skills must be an object' });
  requireKnownKeys({
    value: input.value,
    allowed: ['required'],
    path: input.path,
    where: 'skills',
  });
  if (input.value.required !== undefined && !stringArray(input.value.required)) {
    invalidShape({ path: input.path, issue: 'skills.required must be a string array' });
  }
}

function validateDecide(input: { value: unknown; path: string }): void {
  if (!isObject(input.value)) invalidShape({ path: input.path, issue: 'decide must be an object' });
  requireKnownKeys({
    value: input.value,
    allowed: ['priorityTable'],
    path: input.path,
    where: 'decide',
  });
  if (input.value.priorityTable !== undefined && !Array.isArray(input.value.priorityTable)) {
    invalidShape({ path: input.path, issue: 'decide.priorityTable must be an array' });
  }
}

/** Validate that an evaluated default export is exactly BRO-64 v1 data.
 *  Resolution still owns semantic checks (unknown slots, supported modes,
 *  resolvable active refs, and exclusivity); this boundary rejects malformed
 *  or non-JSON values before they can enter setup. */
export function validateSetupConfigShape(value: unknown, path: string): BroSetupConfig {
  if (!isObject(value)) invalidShape({ path, issue: 'default export must be an object' });
  requireKnownKeys({
    value,
    allowed: ['slots', 'aliases', 'skills', 'decide'],
    path,
    where: 'top-level config',
  });
  if (value.slots !== undefined) validateSlots({ value: value.slots, path });
  if (value.aliases !== undefined) validateAliases({ value: value.aliases, path });
  if (value.skills !== undefined) validateSkills({ value: value.skills, path });
  if (value.decide !== undefined) validateDecide({ value: value.decide, path });
  validateJsonValue({ value, path, seen: new Set() });
  return value as BroSetupConfig;
}
