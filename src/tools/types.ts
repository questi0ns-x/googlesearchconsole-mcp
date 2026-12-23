import type { z } from 'zod';
import type { Tier } from '../config.js';
import type { Ctx } from '../context.js';

export type { Tier };

export interface ToolResult {
  /** What the model reads. */
  text: string;
  /** Optional machine-readable copy, returned as structured content. */
  data?: unknown;
  isError?: boolean;
}

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  /** read: always on. write: GSC_ALLOW_WRITE. destructive: GSC_ALLOW_DESTRUCTIVE. */
  tier: Tier;
  /** Changes this server's own database (never Google data). Reported to clients as not read-only. */
  localWrite?: boolean;
  /** Takes the `account` argument even though it has no `site`. Tools with a `site` always take it. */
  account?: boolean;
  input: S;
  handler(args: z.infer<z.ZodObject<S>>, ctx: Ctx): Promise<ToolResult>;
}

/** Keeps the argument types of a tool while storing it in a mixed list. */
export function defineTool<S extends z.ZodRawShape>(tool: ToolDef<S>): ToolDef {
  return tool as unknown as ToolDef;
}
