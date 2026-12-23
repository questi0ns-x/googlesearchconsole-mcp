import { GscError } from './errors.js';
import type { ToolResult } from './tools/types.js';

export function ok(text: string, data?: unknown): ToolResult {
  return data === undefined ? { text } : { text, data };
}

/** Turns any thrown value into a result the model can act on. Never includes a stack. */
export function fail(err: unknown): ToolResult {
  if (err instanceof GscError) {
    return { text: err.action ? `${err.message}\nNext step: ${err.action}` : err.message, isError: true };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { text: `Unexpected error: ${message}`, isError: true };
}

function cell(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '–';
  return String(value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

/** Compact markdown table. Null, undefined and empty cells render as a dash. */
export function table(headers: string[], rows: Array<Array<string | number | null | undefined>>): string {
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`;
  return [line(headers), line(headers.map(() => '---')), ...rows.map((r) => line(r.map(cell)))].join('\n');
}

/** 12345.6 -> "12,346". */
export function int(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** 0.1234 -> "12.34%". */
export function pct(ratio: number): string {
  return `${(ratio * 100).toFixed(2)}%`;
}
