import type { ResolvedAsker } from '../transports.ts';
import { spawnAdvisor, TextCapture } from './process.ts';
import { withDeadline } from './shared.ts';

const PROMPT_TOKEN = '{prompt}';

export async function cliTransport(asker: ResolvedAsker, prompt: string): Promise<string> {
  const { command, promptIn = 'stdin', timeoutSec, maxAnswerChars } = asker.entry;
  if (command === undefined || command.length === 0) {
    throw new Error(`${asker.name}: cli transport requires command`);
  }
  const cmd = command[0];
  const args = command.slice(1);
  const argv = promptIn === 'argv' ? args.map(arg => (arg === PROMPT_TOKEN ? prompt : arg)) : args;

  return withDeadline(
    asker.name,
    timeoutSec,
    signal =>
      new Promise<string>((resolve, reject) => {
        const stdout = new TextCapture(maxAnswerChars);
        const child = spawnAdvisor({
          command: [cmd, ...argv],
          label: asker.name,
          output(chunk) {
            stdout.append(chunk);
          },
          finish(error) {
            if (error) reject(error);
            else resolve(stdout.result());
          },
        });
        const abort = () => {
          child.stop(signal.reason);
        };
        signal.addEventListener('abort', abort, { once: true });
        child.end(promptIn === 'stdin' ? prompt : '');
      })
  );
}
