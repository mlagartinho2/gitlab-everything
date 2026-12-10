import { describe, expect, it } from 'vitest';
import { entriesToDrop } from './lru';

describe('entriesToDrop', () => {
  const e = (key: string, usedAt: number) => ({ key, usedAt });
  it('keeps everything under the limit', () => {
    expect(entriesToDrop([e('a', 1), e('b', 2)], 2)).toEqual([]);
  });
  it('drops the least recently used entries over the limit', () => {
    expect(entriesToDrop([e('a', 5), e('b', 1), e('c', 9), e('d', 3)], 2).sort()).toEqual(['b', 'd']);
  });
});
