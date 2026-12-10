/** Keys to drop so that at most `max` entries remain, least recently used first. */
export function entriesToDrop(entries: { key: string; usedAt: number }[], max: number): string[] {
  if (entries.length <= max) return [];
  return [...entries].sort((a, b) => b.usedAt - a.usedAt).slice(Math.max(0, max)).map((e) => e.key);
}
