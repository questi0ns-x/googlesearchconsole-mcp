import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { accountArg, withAccount } from './accounts.js';
import { tierAllowed, type Tier } from './config.js';
import type { Ctx } from './context.js';
import { fail } from './format.js';
import { GUIDES, promptText } from './guides/index.js';
import { aiTools } from './tools/ai.js';
import { analyticsTools } from './tools/analytics.js';
import { chartTools } from './tools/chart.js';
import { checkTools } from './tools/checks.js';
import { guideTools } from './tools/guides.js';
import { allKeywordTools, keywordTools } from './tools/keywords.js';
import { notesTools } from './tools/notes.js';
import { compareTools } from './tools/compare.js';
import { insightsTools } from './tools/insights.js';
import { dropTools } from './tools/drop.js';
import { inspectionTools } from './tools/inspection.js';
import { sitemapsTools } from './tools/sitemaps.js';
import { sitemapUrlsTools } from './tools/sitemapurls.js';
import { sitesTools } from './tools/sites.js';
import { watchTools } from './tools/watch.js';
import { systemTools } from './tools/system.js';
import type { ToolDef, ToolResult } from './tools/types.js';
import { VERSION } from './version.js';

const INSTRUCTIONS =
  'Google Search Console access. Start with list_sites to get exact property identifiers (domain properties look like "sc-domain:example.com"). When several Google accounts are signed in, list_sites shows which account each property belongs to; pass that name as `account` to the other tools. Dates are in Pacific Time and the most recent days are provisional. Write and destructive tools only exist when the operator enabled them; get_capabilities explains what is on. Before analysing a property, read its saved context with list_notes. For multi-step work (audits, reports, explaining a drop) read the matching playbook with list_skills and read_skill.';

const PROMPT_TIMEOUT_MS = 10 * 60 * 1000;

function annotations(tier: Tier, localWrite = false) {
  if (tier === 'read' && localWrite) return { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  if (tier === 'read') return { readOnlyHint: true, openWorldHint: true };
  if (tier === 'write') return { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  return { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Tool groups other than the system tools. Each task appends its group here. */
export const featureTools: ToolDef[] = [...sitesTools, ...analyticsTools, ...compareTools, ...chartTools, ...insightsTools, ...aiTools, ...dropTools, ...inspectionTools, ...sitemapsTools, ...sitemapUrlsTools, ...watchTools, ...checkTools, ...notesTools, ...guideTools];

/** Every tool the server knows about, before tier filtering. */
export const allTools: ToolDef[] = [...systemTools(() => []), ...featureTools, ...allKeywordTools];

export function createServer(ctx: Ctx, tools?: ToolDef[]): McpServer {
  const server = new McpServer({ name: 'googlesearchconsole-mcp', version: VERSION }, { instructions: INSTRUCTIONS });

  /** Prompts the person through the client, if the client can show prompts. */
  const askUser = async (message: string): Promise<'accepted' | 'declined' | 'unsupported'> => {
    if (!server.server.getClientCapabilities()?.elicitation) return 'unsupported';
    // The client said it can ask the person, so from here only an explicit
    // "accept" lets the action through: a timeout, a crash or a closed
    // dialog all count as "no".
    try {
      const answer = await server.server.elicitInput(
        { message, requestedSchema: { type: 'object', properties: {} } },
        { timeout: PROMPT_TIMEOUT_MS },
      );
      return answer.action === 'accept' ? 'accepted' : 'declined';
    } catch {
      return 'declined';
    }
  };

  const registered: string[] = [];
  const candidates = tools ?? [...systemTools(() => registered), ...featureTools, ...keywordTools(ctx.config)];

  for (const tool of candidates) {
    if (!tierAllowed(ctx.config, tool.tier)) continue;
    registered.push(tool.name);
    // Anything that talks to Google about a property can be pointed at another signed-in account.
    const takesAccount = tool.account === true || 'site' in tool.input;
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: takesAccount ? { ...tool.input, account: accountArg } : tool.input,
        annotations: { title: tool.title, ...annotations(tool.tier, tool.localWrite) },
      },
      async (args: Record<string, unknown>) => {
        let result: ToolResult;
        try {
          const scoped = takesAccount ? withAccount(ctx, args.account as string | undefined, { allowNew: tool.name === 'auth_login' }) : ctx;
          result = await tool.handler(args as never, { ...scoped, askUser });
        } catch (err) {
          result = fail(err);
        }
        return {
          content: [{ type: 'text' as const, text: result.text }],
          ...(result.isError ? { isError: true } : {}),
          ...(isPlainObject(result.data) ? { structuredContent: result.data } : {}),
        };
      },
    );
  }

  for (const guide of GUIDES) {
    server.registerPrompt(
      guide.name,
      {
        title: guide.title,
        description: guide.description,
        argsSchema: { site: z.string().optional().describe('Property to work on, e.g. "sc-domain:example.com".') },
      },
      ({ site }) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: promptText(guide, site) } }] }),
    );
    server.registerResource(
      guide.name,
      `gsc-guide://${guide.name}`,
      { title: guide.title, description: guide.description, mimeType: 'text/markdown' },
      (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: guide.body }] }),
    );
  }
  return server;
}
