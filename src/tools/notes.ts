import { z } from 'zod';
import { GscError } from '../errors.js';
import { ok } from '../format.js';
import { resolveSite } from '../google/siteurl.js';
import { siteArg } from './sites.js';
import { defineTool, type ToolDef } from './types.js';

/** Text that is almost certainly a credential. Notes are plain text on disk and are read back to models. */
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bya29\.[A-Za-z0-9_-]{20,}/,
  /\b1\/\/[A-Za-z0-9_-]{30,}/,
  /\bAIza[A-Za-z0-9_-]{30,}/,
  /\bGOCSPX-[A-Za-z0-9_-]{20,}/,
  /\bsk-[A-Za-z0-9_-]{24,}/,
  /\bxox[abpr]-[A-Za-z0-9-]{20,}/,
  /\bAKIA[A-Z0-9]{16}\b/,
];

interface NoteRow {
  id: number;
  site: string;
  ts: string;
  text: string;
}

export const notesTools: ToolDef[] = [
  defineTool({
    name: 'add_note',
    title: 'Save a note about a property',
    description:
      'Saves a short note about a property so it is available in later conversations: brand terms, a migration or redesign date, known seasonality, decisions taken, things already tried. Stored as plain text on this machine only. Never store passwords, tokens or keys.',
    tier: 'read',
    localWrite: true,
    input: {
      site: siteArg,
      text: z.string().trim().min(1).max(2000).describe('The note. Include dates in YYYY-MM-DD form when they matter.'),
    },
    handler: async (args, ctx) => {
      if (SECRET_PATTERNS.some((p) => p.test(args.text))) {
        throw new GscError('INVALID_ARGUMENT', 'This text looks like it contains a credential (a token, key or secret), so it was not saved.', 'Notes are plain text read back to AI models. Remove the secret and save the rest.');
      }
      const site = await resolveSite(args.site, ctx);
      const id = ctx.store.run('INSERT INTO notes (site, ts, text) VALUES (?, ?, ?)', site, ctx.now().toISOString(), args.text);
      return ok(`Saved note #${id} for ${site}.`, { id, site });
    },
  }),
  defineTool({
    name: 'list_notes',
    title: 'Notes saved about a property',
    description: 'Lists the notes saved with add_note, for one property or for all. Read them before analysing a property: they hold context that the data does not show, such as brand terms or a migration date.',
    tier: 'read',
    input: { site: siteArg.optional().describe('Property to list notes for. Omit to list every note.') },
    handler: async (args, ctx) => {
      const site = args.site ? await resolveSite(args.site, ctx) : null;
      const rows = site
        ? ctx.store.all<NoteRow>('SELECT id, site, ts, text FROM notes WHERE site = ? ORDER BY id', site)
        : ctx.store.all<NoteRow>('SELECT id, site, ts, text FROM notes ORDER BY site, id');
      if (rows.length === 0) return ok(site ? `No notes saved for ${site}.` : 'No notes saved yet.', { notes: [] });
      const lines: string[] = [];
      let current = '';
      for (const r of rows) {
        if (r.site !== current) {
          if (current) lines.push('');
          lines.push(r.site);
          current = r.site;
        }
        lines.push(`#${r.id} · ${r.ts.slice(0, 10)} · ${r.text}`);
      }
      return ok(lines.join('\n'), { notes: rows.map((r) => ({ id: r.id, site: r.site, date: r.ts.slice(0, 10), text: r.text })) });
    },
  }),
  defineTool({
    name: 'delete_note',
    title: 'Delete a note',
    description: 'Deletes one saved note by its number (shown by list_notes). Only this server\'s local notes are affected.',
    tier: 'read',
    localWrite: true,
    input: { id: z.number().int().positive().describe('Number of the note, as shown by list_notes.') },
    handler: async (args, ctx) => {
      const row = ctx.store.get<NoteRow>('SELECT id, site, ts, text FROM notes WHERE id = ?', args.id);
      if (!row) throw new GscError('INVALID_ARGUMENT', `There is no note #${args.id}.`, 'Call list_notes to see the notes and their numbers.');
      ctx.store.run('DELETE FROM notes WHERE id = ?', args.id);
      return ok(`Deleted note #${row.id} for ${row.site}: "${row.text.length > 80 ? `${row.text.slice(0, 80)}…` : row.text}"`, { id: row.id, site: row.site });
    },
  }),
];
