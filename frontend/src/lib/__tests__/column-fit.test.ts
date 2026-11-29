import { describe, expect, it } from 'vitest';

import { shrinkColumnsToFit, WIDE_COLUMN_FLOOR } from '../column-fit';

const content = { timestamp: 219, level: 90, service: 110, message: 720 };
const columns = ['timestamp', 'level', 'service', 'message'];
const sum = (w: Record<string, number>) => Object.values(w).reduce((a, b) => a + b, 0);

describe('shrinkColumnsToFit', () => {
  it('leaves widths alone when they already fit', () => {
    expect(shrinkColumnsToFit(content, columns, 1200)).toEqual(content);
  });

  it('takes the space from the widest column and keeps short ones whole', () => {
    const out = shrinkColumnsToFit(content, columns, 760);
    expect(out.timestamp).toBe(219);
    expect(out.level).toBe(90);
    expect(out.service).toBe(110);
    expect(out.message).toBeLessThan(720);
    expect(sum(out)).toBeLessThanOrEqual(760);
    expect(sum(out)).toBeGreaterThan(750);
  });

  it('cuts several wide columns to the same cap', () => {
    const out = shrinkColumnsToFit({ a: 600, b: 500, c: 100 }, ['a', 'b', 'c'], 700);
    expect(out.c).toBe(100);
    expect(out.a).toBe(out.b);
    expect(sum(out)).toBeLessThanOrEqual(700);
  });

  it('lets the table scroll when the columns cannot fit', () => {
    const out = shrinkColumnsToFit(content, columns, 300);
    expect(out.timestamp).toBe(219);
    expect(out.message).toBeGreaterThanOrEqual(WIDE_COLUMN_FLOOR);
    expect(sum(out)).toBeGreaterThan(300);
  });
});
