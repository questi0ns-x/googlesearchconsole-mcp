import { describe, expect, it } from 'vitest';
import { GscError } from '../src/errors.js';
import { fail, ok, table } from '../src/format.js';

describe('table', () => {
  it('renders a markdown table and shows missing values as a dash', () => {
    expect(table(['a', 'b'], [[1, null]])).toBe('| a | b |\n| --- | --- |\n| 1 | – |');
  });

  it('escapes pipes and newlines inside cells', () => {
    expect(table(['q'], [['a|b\nc']])).toContain('| a\\|b c |');
  });
});

describe('fail', () => {
  it('shows the cause and the next step for a known error', () => {
    const r = fail(new GscError('FORBIDDEN', 'No access.', 'Do the thing.'));
    expect(r.isError).toBe(true);
    expect(r.text).toBe('No access.\nNext step: Do the thing.');
  });

  it('does not leak a stack for an unknown error', () => {
    const r = fail(new Error('boom'));
    expect(r.text).toBe('Unexpected error: boom');
  });
});

describe('ok', () => {
  it('carries text and data', () => {
    expect(ok('hi', { a: 1 })).toEqual({ text: 'hi', data: { a: 1 } });
  });
});
