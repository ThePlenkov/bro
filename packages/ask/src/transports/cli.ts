import { spawn } from 'node:child_process';
import type { ResolvedAsker } from '../transports.ts';

const PROMPT_TOKEN = '{prompt}';
const TIMEOUT_SIGKILL_GRACE_MS = 1500;

export async function cliTransport(asker: ResolvedAsker, prompt: string): Promise<string> {
  const { command, promptIn = 'stdin', timeoutSec, maxAnswerChars } = asker.entry;
  if (command === undefined || command.length === 0) {
    throw new Error(`${asker.name}: cli transport requires command`);
  }
  const [cmd, ...args] = command;
  const argv = promptIn === 'argv' ? args.map(arg => (arg === PROMPT_TOKEN ? prompt : arg)) : args;

  return await new Promise<string>((resolve, reject) => {
    const child = spawn(cmd!, argv, { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let closed = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      killTimer = setTimeout(() => {
        if (!closed) {
          child.kill('SIGKILL');
        }
      }, TIMEOUT_SIGKILL_GRACE_MS);
    }, timeoutSec * 1000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.on('error', err => {
      clearTimeout(timer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      reject(new Error(`${asker.name}: ${err.message}`));
    });
    child.on('close', code => {
      closed = true;
      clearTimeout(timer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      if (timedOut) {
        reject(new Error(`${asker.name}: timed out after ${timeoutSec}s`));
        return;
      }
      if (code !== 0) {
        reject(
          new Error(
            `${asker.name}: exited ${code}${stderr.trim() === '' ? '' : `: ${stderr.trim()}`}`
          )
        );
        return;
      }
      resolve(truncateAnswer(stdout.trim(), maxAnswerChars));
    });

    if (promptIn === 'stdin') {
      child.stdin.end(prompt);
    } else {
      child.stdin.end();
    }
  });
}

function truncateAnswer(answer: string, maxChars: number): string {
  if (answer.length <= maxChars) {
    return answer;
  }
  return `${answer.slice(0, maxChars)}…[truncated ${answer.length - maxChars} chars]`;
}
