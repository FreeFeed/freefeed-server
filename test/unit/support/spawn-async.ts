import { describe, it } from 'mocha';
import expect from 'unexpected';

import { spawnAsync } from '../../../app/support/spawn-async';

describe('spawnAsync', () => {
  const runNode = (code: string, options = {}) =>
    spawnAsync(process.execPath, ['-e', code], options);

  it('should return the process output', async () => {
    const { stdout } = await runNode(`process.stdout.write('hello')`, { timeout: 30_000 });
    expect(stdout, 'to equal', 'hello');
  });

  it('should reject when the process fails', async () => {
    await expect(
      runNode(`console.error('oops'); process.exit(3)`, { timeout: 30_000 }),
      'to be rejected with',
      /^Process exited with code 3\noops/,
    );
  });

  it('should kill a hung process by timeout, even if it ignores SIGTERM', async () => {
    const start = Date.now();
    await expect(
      runNode(`process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`, { timeout: 1000 }),
      'to be rejected with',
      /timed out after 1000 ms$/,
    );
    expect(Date.now() - start, 'to be less than', 10_000);
  });

  it('should report external signal termination when timeout is set', async function () {
    if (process.platform === 'win32') {
      // On Windows, process.kill(pid, 'SIGTERM') terminates the process with exit code 1
      // instead of reporting a POSIX signal.
      this.skip();
    }

    await expect(
      runNode(`process.kill(process.pid, 'SIGTERM')`, { timeout: 30_000 }),
      'to be rejected with',
      /was terminated by SIGTERM/,
    );
  });
});
