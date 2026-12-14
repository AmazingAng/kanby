import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const timings = {
  /** Renewal interval; the server lease lasts 120 s, so a few misses are fine. */
  renewMs: 30000,
  /** How long a program may keep running after its turn ended. */
  graceMs: 60000,
  /** Watch mode: how often to look for the next turn. */
  pollMs: 15000,
};

// No shell, interpolation, remote command, or automatic choice of working
// directory. Only the local operator supplies the executable and its argv.
async function execute(argv, env, post, runId, timing) {
  const subprocess = spawn(argv[0], argv.slice(1), {
    env,
    stdio: 'inherit',
    shell: false,
  });
  let lost;
  let timer;
  let grace;
  let force;
  let ended = false;
  let released = false;
  function stop(error) {
    if (ended || lost) return;
    lost = error;
    subprocess.kill('SIGTERM');
    force = setTimeout(() => subprocess.kill('SIGKILL'), 5000);
  }
  const interrupt = () => stop(new Error('Runner interrupted'));
  process.once('SIGTERM', interrupt);
  process.once('SIGINT', interrupt);
  async function renew() {
    try {
      const data = await post({ action: 'renew', runId });
      if (data?.state !== 'active')
        throw Object.assign(new Error('Runner lease unavailable'), {
          status: 409,
        });
    } catch (error) {
      if (error?.status === 409) {
        // The turn left this run: usually the program asked, handed off or
        // submitted and is writing its last words. Let it exit by itself;
        // stop it only if it keeps running.
        released = true;
        grace = setTimeout(
          () =>
            stop(new Error('Local program kept running after its turn ended')),
          timing.graceMs,
        );
        return;
      }
      // A transient failure: the lease outlives a few missed renewals, and
      // the server answers 409 once it has really expired.
    }
    if (!ended) timer = setTimeout(renew, timing.renewMs);
  }
  timer = setTimeout(renew, timing.renewMs);
  try {
    const [code, signal] = await once(subprocess, 'exit');
    if (lost) throw lost;
    if (code !== 0) throw new Error(`Local program failed (${signal ?? code})`);
    return { released };
  } finally {
    ended = true;
    clearTimeout(timer);
    clearTimeout(grace);
    clearTimeout(force);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

export async function runnerCommand(args, api, auth, timing = timings) {
  const separator = args.indexOf('--');
  const target = /^([^/\s]+)\/(KANBY-[1-9]\d{0,8})$/.exec(args[0]);
  const watch = separator === 2 && args[1] === '--watch';
  if (!target || (!watch && separator !== 1) || !args[separator + 1])
    throw new Error(
      'Usage: kanby runner <project-slug>/KANBY-<number> [--watch] -- <local-program> [args...]',
    );
  const [, project, ref] = target;
  const env = {
    ...process.env,
    KANBY_URL: auth.url,
    KANBY_TOKEN: auth.token,
    KANBY_TASK_REF: ref,
    KANBY_PROJECT_SLUG: project,
  };
  const post = (input) =>
    api(
      '/api/v1/runner',
      {
        method: 'POST',
        body: JSON.stringify({ project, ref, ...input }),
        signal: AbortSignal.timeout(15000),
      },
      auth,
    );
  let lastState;
  do {
    const data = await post({ action: 'take' });
    if (!data || !['idle', 'done', 'claimed'].includes(data.state))
      throw new Error('Unexpected runner response');
    if (lastState !== data.state || data.state === 'claimed')
      console.log(`${project}/${ref} · ${data.state}`);
    lastState = data.state;
    if (data.state === 'done') return;
    if (data.state === 'claimed') {
      if (!data.runId) throw new Error('Missing execution receipt');
      let failure;
      try {
        await execute(args.slice(separator + 1), env, post, data.runId, timing);
      } catch (error) {
        failure = error;
      }
      try {
        await post({ action: 'finish', runId: data.runId, success: !failure });
      } catch (error) {
        // Submitting or explicitly handing off can already release the claim.
        if (error.status !== 409) throw error;
      }
      if (failure) throw failure;
    }
    if (watch) await delay(timing.pollMs);
  } while (watch);
}
