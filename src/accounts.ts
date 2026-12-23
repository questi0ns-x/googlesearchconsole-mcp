import { z } from 'zod';
import type { Ctx } from './context.js';
import { GscError } from './errors.js';
import { isProfileName } from './google/auth.js';

export const accountArg = z
  .string()
  .optional()
  .describe('Google account to use, when several are signed in: a profile name from auth_status or list_sites. Omit to use the default account.');

/**
 * The context of another stored Google account. Each account has its own
 * sign-in, request budget and property list; the local database is shared.
 */
export function withAccount(ctx: Ctx, name: string | undefined, opts: { allowNew?: boolean } = {}): Ctx {
  const profile = name?.trim().toLowerCase();
  if (!profile || profile === ctx.config.profile) return ctx;
  if (!isProfileName(profile)) {
    throw new GscError('INVALID_ARGUMENT', `"${name}" is not a valid account name.`, 'Account names use 1-32 characters from a-z, 0-9, "_" and "-".');
  }
  if (ctx.config.serviceAccountFile || ctx.config.serviceAccountJson) {
    throw new GscError('INVALID_ARGUMENT', 'This server runs as a service account, so other Google accounts cannot be chosen per call.', 'Leave out account, or remove the service account settings to use stored sign-ins.');
  }
  const stored = ctx.auth.profiles();
  if (!opts.allowNew && !stored.includes(profile)) {
    throw new GscError(
      'INVALID_ARGUMENT',
      `There is no stored sign-in for the account "${profile}".`,
      `Stored accounts: ${stored.join(', ') || 'none'}. Sign in to a new one with auth_login and account: "${profile}", or with \`gsc-mcp auth --profile ${profile}\`.`,
    );
  }
  const { auth, client } = ctx.accounts(profile);
  return { ...ctx, config: { ...ctx.config, profile }, auth, client };
}
