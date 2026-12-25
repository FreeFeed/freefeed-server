import { spawn } from 'child_process';
import type { SpawnOptionsWithoutStdio } from 'child_process';

export type SpawnAsyncOptions = SpawnOptionsWithoutStdio & { binary?: true };

export type SpawnAsyncArgs = (string | string[])[];

/**
 * Spawns a child process and returns a promise resolving with its output.
 *
 * If the 'timeout' option (in milliseconds) is set, the process is killed with
 * SIGKILL when the time is over, and the promise is rejected.
 */
export function spawnAsync(
  command: string,
  args: SpawnAsyncArgs,
  options: SpawnOptionsWithoutStdio & { binary: true },
): Promise<{ stdout: Buffer; stderr: string }>;
export function spawnAsync(
  command: string,
  args: SpawnAsyncArgs,
  options?: SpawnOptionsWithoutStdio,
): Promise<{ stdout: string; stderr: string }>;
export function spawnAsync(
  command: string,
  args: SpawnAsyncArgs,
  options: SpawnOptionsWithoutStdio & { binary?: true } = {},
): Promise<{ stdout: string | Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args.flat(), { killSignal: 'SIGKILL', ...options });
    const { binary = false } = options;

    const stdoutParts: Uint8Array[] = [];
    let stderr = '';
    child.stdout.on('data', (data) => stdoutParts.push(data));
    child.stderr.on('data', (data) => (stderr += data.toString()));

    child.on('close', (code, signal) => {
      if (code === 0) {
        const stdout = Buffer.concat(stdoutParts);
        resolve({ stdout: binary ? stdout : stdout.toString(), stderr });
      } else if (child.killed && options.timeout) {
        reject(new Error(`Process '${command}' timed out after ${options.timeout} ms`));
      } else if (signal) {
        reject(new Error(`Process '${command}' was terminated by ${signal}\n${stderr}`));
      } else {
        reject(new Error(`Process exited with code ${code}\n${stderr}`));
      }
    });

    child.on('error', (err) => reject(err));
  });
}
