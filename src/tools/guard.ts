import { tierAllowed } from '../config.js';
import type { Ctx } from '../context.js';
import { GscError } from '../errors.js';
import type { AuditOutcome } from '../store.js';

export interface GuardedWriteOptions<T> {
  tool: string;
  tier: 'write' | 'destructive';
  site?: string;
  target?: string;
  dryRun: boolean;
  /** What the caller passed as confirmation. */
  confirm?: string;
  /** When set, `confirm` must equal this exactly before anything is changed. */
  requireConfirm?: string;
  /** Plain description shown to the person when the client can ask them. */
  summary: string;
  request: { method: string; url: string };
  run: () => Promise<T>;
}

export type GuardedWriteResult<T> =
  | { dryRun: true; request: { method: string; url: string } }
  | { dryRun: false; result: T };

const PLATFORM_PREFIX = 'sc-creator-profile:';

/**
 * The single path for every change to a Search Console account. Checks, in
 * order: platform properties, dry run, permission tier, typed confirmation,
 * granted scope, and a prompt to the person when the client supports one.
 * Every outcome is written to the audit log.
 */
export async function guardedWrite<T>(ctx: Ctx, opts: GuardedWriteOptions<T>): Promise<GuardedWriteResult<T>> {
  const record = (outcome: AuditOutcome, detail?: string) =>
    ctx.store.audit({ tool: opts.tool, site: opts.site, target: opts.target, outcome, detail });
  /** For rows written after the change: a logging failure must not alter what is reported. */
  const recordAfter = (outcome: AuditOutcome, detail?: string) => {
    try {
      record(outcome, detail);
    } catch (err) {
      process.stderr.write(`gsc-mcp: could not write the audit log (${err instanceof Error ? err.message : String(err)})\n`);
    }
  };
  const block = (err: GscError): never => {
    record('blocked', err.message);
    throw err;
  };

  if ([opts.site, opts.target].some((v) => v?.toLowerCase().startsWith(PLATFORM_PREFIX))) {
    block(new GscError('INVALID_ARGUMENT', 'Creator profile properties are managed by Google and cannot be changed through the API.'));
  }

  if (opts.dryRun) {
    record('dry_run');
    return { dryRun: true, request: opts.request };
  }

  if (!tierAllowed(ctx.config, opts.tier)) {
    const flag = opts.tier === 'destructive' ? 'GSC_ALLOW_DESTRUCTIVE' : 'GSC_ALLOW_WRITE';
    block(new GscError('WRITE_DISABLED', `${opts.tool} is disabled on this server.`, `The operator must set ${flag}=1 and restart the server.`));
  }

  if (opts.requireConfirm !== undefined && opts.confirm !== opts.requireConfirm) {
    block(
      new GscError(
        'INVALID_ARGUMENT',
        `${opts.tool} permanently changes the account and needs explicit confirmation.`,
        `Ask the person to confirm, then call again with confirm set to exactly "${opts.requireConfirm}". Use dry_run: true to preview.`,
      ),
    );
  }

  const state = await ctx.auth.state();
  if (!state.canWrite) {
    block(
      new GscError(
        'FORBIDDEN',
        'The current Google sign-in is read-only, so this change cannot be made.',
        state.mode === 'service_account'
          ? 'Restart the server with GSC_ALLOW_WRITE=1 so the service account requests write access.'
          : 'Run `gsc-mcp auth` again with GSC_ALLOW_WRITE=1 set, to grant write access.',
      ),
    );
  }

  if (opts.tier === 'destructive' && ctx.askUser) {
    const answer = await ctx.askUser(`${opts.summary}\n\nThis cannot be undone from here. Proceed?`);
    if (answer === 'declined') {
      block(new GscError('INVALID_ARGUMENT', `The person declined: ${opts.tool} was not run.`));
    }
  }

  // Recorded before the change, and required: no trace, no change.
  record('attempt');

  let result: T;
  try {
    result = await opts.run();
  } catch (err) {
    recordAfter('error', err instanceof Error ? err.message : String(err));
    throw err;
  }
  recordAfter('success');
  return { dryRun: false, result };
}

export function describeDryRun(request: { method: string; url: string }): string {
  return `Dry run: nothing was changed. This would send:\n${request.method} ${request.url}`;
}
