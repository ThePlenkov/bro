/**
 * Run Nx with a conservative local parallelism cap.
 *
 * NX_PARALLEL remains the escape hatch: an explicitly supplied value is
 * passed through unchanged, so CI and operators can choose their own cap.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { availableParallelism, freemem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MEMORY_PER_TASK = 512 * 1024 * 1024;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function parallelismFor(availableMemoryBytes: number, cpuCount: number): number {
  const memoryWorkers = Math.floor(availableMemoryBytes / MEMORY_PER_TASK);
  return Math.max(1, Math.min(cpuCount, memoryWorkers));
}

function linuxAvailableMemory(): number | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const meminfo = readFileSync('/proc/meminfo', 'utf8');
    const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
    return match ? Number(match[1]) * 1024 : undefined;
  } catch {
    return undefined;
  }
}

function availableMemory(): number {
  return linuxAvailableMemory() ?? freemem();
}

function configuredParallelism(): string {
  if (process.env.NX_PARALLEL) return process.env.NX_PARALLEL;
  return String(parallelismFor(availableMemory(), availableParallelism()));
}

function main(): void {
  const nx = join(ROOT, 'node_modules', 'nx', 'dist', 'bin', 'nx.js');
  if (!existsSync(nx)) throw new Error(`Nx executable not found: ${nx}`);

  const child = spawn(process.execPath, [nx, ...process.argv.slice(2)], {
    env: { ...process.env, NX_PARALLEL: configuredParallelism() },
    stdio: 'inherit',
  });
  child.once('error', error => {
    console.error(error);
    process.exit(1);
  });
  child.once('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exitCode = code ?? 1;
  });
}

if (resolve(process.argv[1] ?? '') === resolve(fileURLToPath(import.meta.url))) main();
