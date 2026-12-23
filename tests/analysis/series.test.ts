import { describe, expect, it } from 'vitest';
import { autoGranularity, barChart, buildSeries } from '../../src/analysis/series.js';

const row = (date: string, clicks: number, impressions: number, position = 5) => ({ keys: [date], clicks, impressions, ctr: impressions ? clicks / impressions : 0, position });

describe('buildSeries', () => {
  it('gives one point per day and fills the days Google leaves out', () => {
    const s = buildSeries([row('2026-12-01', 10, 100), row('2026-12-03', 4, 50)], { startDate: '2026-12-01', endDate: '2026-12-03' }, 'day');
    expect(s.map((p) => [p.start, p.clicks, p.impressions])).toEqual([['2026-12-01', 10, 100], ['2026-12-02', 0, 0], ['2026-12-03', 4, 50]]);
    expect(s[1]).toMatchObject({ ctr: null, position: null, partial: false });
  });

  it('groups by week starting on Monday, weighting position by impressions', () => {
    // 2026-12-07 is a Monday.
    const s = buildSeries(
      [row('2026-12-05', 1, 10, 2), row('2026-12-07', 2, 100, 4), row('2026-12-08', 6, 300, 8), row('2026-12-14', 5, 50, 3)],
      { startDate: '2026-12-05', endDate: '2026-12-15' },
      'week',
    );
    expect(s.map((p) => [p.start, p.end, p.clicks, p.partial])).toEqual([
      ['2026-12-05', '2026-12-06', 1, true],
      ['2026-12-07', '2026-12-13', 8, false],
      ['2026-12-14', '2026-12-15', 5, true],
    ]);
    expect(s[1]!.position).toBeCloseTo(7, 5);
    expect(s[1]!.ctr).toBeCloseTo(8 / 400, 8);
  });

  it('groups by calendar month and marks months the range only partly covers', () => {
    const s = buildSeries([row('2026-10-31', 1, 10), row('2026-11-15', 2, 10), row('2026-12-01', 3, 10)], { startDate: '2026-10-20', endDate: '2026-12-10' }, 'month');
    expect(s.map((p) => [p.start, p.end, p.clicks, p.partial])).toEqual([
      ['2026-10-20', '2026-10-31', 1, true],
      ['2026-11-01', '2026-11-30', 2, false],
      ['2026-12-01', '2026-12-10', 3, true],
    ]);
  });
});

describe('autoGranularity', () => {
  it('keeps the chart to a readable number of rows', () => {
    expect([7, 45, 46, 200, 201, 480].map(autoGranularity)).toEqual(['day', 'day', 'week', 'week', 'month', 'month']);
  });
});

describe('barChart', () => {
  const s = buildSeries([row('2026-12-01', 100, 1000), row('2026-12-02', 50, 1000), row('2026-12-03', 0, 0)], { startDate: '2026-12-01', endDate: '2026-12-03' }, 'day');

  it('scales bars to the largest value', () => {
    const lines = barChart(s, 'clicks', 20).split('\n');
    expect(lines[0]).toBe(`2026-12-01  ${'█'.repeat(20)} 100`);
    expect(lines[1]).toBe(`2026-12-02  ${'█'.repeat(10)} 50`);
    expect(lines[2]).toBe('2026-12-03   0');
  });

  it('shows a sliver for a small value that is not zero', () => {
    const tiny = buildSeries([row('2026-12-01', 1000, 5000), row('2026-12-02', 1, 5000)], { startDate: '2026-12-01', endDate: '2026-12-02' }, 'day');
    expect(barChart(tiny, 'clicks', 20).split('\n')[1]).toBe('2026-12-02  ▏ 1');
  });

  it('prints a dash where a ratio has no data', () => {
    const lines = barChart(s, 'ctr', 20).split('\n');
    expect(lines[0]).toBe(`2026-12-01  ${'█'.repeat(20)} 10.0%`);
    expect(lines[2]).toBe('2026-12-03   –');
  });

  it('does not draw anything when every value is zero', () => {
    const empty = buildSeries([], { startDate: '2026-12-01', endDate: '2026-12-02' }, 'day');
    expect(barChart(empty, 'clicks', 20)).toBe('2026-12-01   0\n2026-12-02   0');
  });
});
