import { z } from 'zod';
import { GscError } from '../errors.js';
import { ok } from '../format.js';
import { findGuide, GUIDES } from '../guides/index.js';
import { defineTool, type ToolDef } from './types.js';

export const guideTools: ToolDef[] = [
  defineTool({
    name: 'list_skills',
    title: 'SEO playbooks',
    description: 'Lists the built-in SEO playbooks: step-by-step procedures that say which tools to call, in what order, and what to deliver. Read one with read_skill before a multi-step task such as an indexing audit, a weekly report or explaining a traffic loss.',
    tier: 'read',
    input: {},
    handler: async () => ok(GUIDES.map((g) => `${g.name} — ${g.description}`).join('\n'), { skills: GUIDES.map((g) => ({ name: g.name, title: g.title, description: g.description })) }),
  }),
  defineTool({
    name: 'read_skill',
    title: 'Read an SEO playbook',
    description: 'Returns one SEO playbook in full. The same playbooks are offered as MCP prompts and resources (gsc-guide://name) for clients that support them.',
    tier: 'read',
    input: { name: z.string().describe('Playbook name from list_skills, e.g. "indexing-audit".') },
    handler: async (args) => {
      const guide = findGuide(args.name);
      if (!guide) throw new GscError('INVALID_ARGUMENT', `There is no playbook called "${args.name}".`, `Use one of: ${GUIDES.map((g) => g.name).join(', ')}.`);
      return ok(guide.body, { name: guide.name, title: guide.title });
    },
  }),
];
