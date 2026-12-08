import { describe, expect, it } from 'vitest';
import { applyCommands } from '../api/apply';
import type { Want } from '../core/adjust';
import { gridPoints } from '../core/geometry';
import { mulberry32 } from '../core/random';
import { createPlan } from '../core/reducer';
import { getCrop } from '../data/crops';
import type { Bed, GardenPlan, PlantInstance } from '../types';
import { STABILITY, askFor, makeSolveSuggester, reasonWords } from './solveSuggest';
import { startCount } from './suggestion';

const suggest = makeSolveSuggester({ iterations: 300, year: 2026 });
const bed = (id: string, cy = 24, extra: Partial<Bed> = {}): Bed => ({ id, name: id === 'a' ? 'Bed A' : id, shape: 'rect', cx: 48, cy, widthIn: 96, heightIn: 48, rotationDeg: 0, ...extra });
const patch = (groupId: string, bedId: string, cropId: string, x: number, y: number, cols: number, rows: number, variety?: string): PlantInstance[] =>
  gridPoints({ x, y }, 'x', cols, rows, getCrop(cropId).spacingIn).map((p, i) => ({ id: `${groupId}${i}`, bedId, cropId, x: p.x, y: p.y, groupId, ...(variety ? { variety } : {}) }));
const garden = (plants: PlantInstance[], extra: Partial<GardenPlan> = {}): GardenPlan => ({ ...createPlan('g'), beds: [bed('a'), bed('b', 100)], plants, ...extra });
const want = (cropId: string, request: Want['request']): Want => ({ cropId, request });
const exact = (target: number): Want['request'] => ({ kind: 'exact', target });
const applied = (plan: GardenPlan, commands: ReturnType<typeof suggest>['commands']) => {
  let n = 0;
  const r = applyCommands(plan, commands, { newId: () => `n${++n}`, scope: 'planting' });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.plan;
};
const count = (plan: GardenPlan, cropId: string, bedId?: string) => plan.plants.filter((p) => p.cropId === cropId && (bedId === undefined || p.bedId === bedId)).length;

describe('askFor', () => {
  it('an exact target is that total, and 0 means the crop goes', () => {
    expect(askFor('tomato', exact(8), 3)).toMatchObject({ lo: 8, hi: 8, remove: false });
    expect(askFor('tomato', exact(0), 3)).toMatchObject({ remove: true });
  });
  it('more is at least one more, and at most half as many again', () => {
    expect(askFor('tomato', { kind: 'more' }, 6)).toMatchObject({ lo: 7, hi: 9 });
    expect(askFor('tomato', { kind: 'more' }, 1)).toMatchObject({ lo: 2, hi: 2 });
  });
  it('fewer is at least one fewer, and at most half as many', () => {
    expect(askFor('tomato', { kind: 'fewer' }, 6)).toMatchObject({ lo: 3, hi: 5 });
    expect(askFor('tomato', { kind: 'fewer' }, 1)).toMatchObject({ lo: 0, hi: 0 });
  });
  it('more of a crop that is not planted starts at a usual group, and at the smallest group it is grown in', () => {
    expect(askFor('marigold', { kind: 'more' }, 0)).toMatchObject({ lo: 4, hi: startCount('marigold') });
    expect(askFor('tomato', { kind: 'more' }, 0)).toMatchObject({ lo: 1, hi: startCount('tomato') });
    expect(askFor('corn', { kind: 'more' }, 0)).toMatchObject({ lo: 9, hi: 9 });
  });
});

describe('reasonWords', () => {
  it('says each reason in plain words, with the group size where it matters', () => {
    expect(reasonWords('below_minimum_group', 'corn')).toBe('only grown in groups of at least 9');
    expect(reasonWords('below_minimum_group', 'lettuce')).toBe('only grown in groups of at least 4');
    expect(reasonWords('season_too_short', 'tomato')).toMatch(/frost/);
  });
});

describe('solveSuggest', () => {
  const base = () => garden([...patch('T', 'a', 'tomato', 12, 12, 3, 1), ...patch('B', 'a', 'basil', 12, 36, 6, 1), ...patch('L', 'b', 'lettuce', 8, 8, 4, 2)]);

  it('plants up to an exact target, and the commands apply to the garden it was made from', () => {
    const plan = base();
    const s = suggest(plan, { wants: [want('tomato', exact(6))], attempt: 0 });
    expect(s.rows).toEqual([{ cropId: 'tomato', before: 3, after: 6 }]);
    expect(s.adds.length).toBeGreaterThanOrEqual(3);
    expect(s.reasoning).toMatch(/Added 3 tomato/);
    expect(count(applied(plan, s.commands), 'tomato')).toBe(6);
  });

  it('keeps the plants of a patch it grows, with their ids, and shows only the new ones as added', () => {
    const plan = base();
    const s = suggest(plan, { bedId: 'a', wants: [want('tomato', exact(5))], attempt: 0 });
    const after = applied(plan, s.commands);
    expect(count(after, 'tomato')).toBe(5);
    // Whatever the solver did, plants that are still there keep their ids, and the diff matches the plan after.
    const afterIds = new Set(after.plants.map((p) => p.id));
    expect(s.removed.every((id) => !afterIds.has(id))).toBe(true);
    expect(plan.plants.filter((p) => !afterIds.has(p.id)).map((p) => p.id).sort()).toEqual([...s.removed].sort());
    expect(s.adds.length - s.removed.length).toBe(after.plants.length - plan.plants.length);
  });

  it('takes plants out for fewer, and out entirely for 0 (including a hand-placed patch)', () => {
    const plan = garden([...base().plants, { id: 'odd1', bedId: 'a', cropId: 'kale', x: 70, y: 40, groupId: 'K' }, { id: 'odd2', bedId: 'a', cropId: 'kale', x: 90, y: 30, groupId: 'K' }]);
    const fewer = suggest(plan, { wants: [want('basil', { kind: 'fewer' })], attempt: 0 });
    expect(fewer.rows[0].after).toBeLessThan(6);
    expect(count(applied(plan, fewer.commands), 'basil')).toBe(fewer.rows[0].after);
    const gone = suggest(plan, { wants: [want('kale', exact(0))], attempt: 0 });
    expect(gone.rows[0]).toMatchObject({ before: 2, after: 0 });
    expect(count(applied(plan, gone.commands), 'kale')).toBe(0);
    expect(gone.removed.sort()).toEqual(['odd1', 'odd2']);
  });

  it('counts a request that only takes plants out (no demands) as a request, not an error', () => {
    const s = suggest(base(), { wants: [want('lettuce', exact(0))], attempt: 0 });
    expect(s.commands).toEqual([{ type: 'removePatch', groupId: 'L' }]);
    expect(s.reasoning).toMatch(/Removed 8 lettuce/);
  });

  it('counts plants it cannot move on top: hand-placed plants are part of the total', () => {
    const hand: PlantInstance[] = [{ id: 'h1', bedId: 'b', cropId: 'tomato', x: 20, y: 30, groupId: 'H' }, { id: 'h2', bedId: 'b', cropId: 'tomato', x: 80, y: 40, groupId: 'H' }];
    const plan = garden([...base().plants, ...hand]);
    const s = suggest(plan, { wants: [want('tomato', exact(8))], attempt: 0 });
    expect(s.rows[0]).toMatchObject({ before: 5, after: 8 });
    expect(count(applied(plan, s.commands), 'tomato')).toBe(8);
    // Asking for fewer than the hand-placed ones alone: it says so rather than pretending.
    const low = suggest(plan, { wants: [want('tomato', exact(1))], attempt: 0 });
    expect(low.rows[0].note).toBe('2 are planted by hand and stay');
  });

  it('explains a crop it leaves alone, in words', () => {
    const s = suggest(base(), { wants: [want('lettuce', exact(3))], attempt: 0 });
    expect(s.rows[0]).toMatchObject({ before: 8, after: 8, note: 'only grown in groups of at least 4' });
    expect(s.commands).toEqual([]);
    expect(s.reasoning).toContain('Lettuce: only grown in groups of at least 4.');
  });

  it('puts a new crop where there is room, as a group of the smallest size it is grown in', () => {
    const s = suggest(base(), { wants: [want('corn', { kind: 'more' })], attempt: 0 });
    expect(s.rows[0].before).toBe(0);
    expect(s.rows[0].after).toBeGreaterThanOrEqual(9);
    expect(s.adds.every((a) => a.cropId === 'corn')).toBe(true);
  });

  it('stays in the scoped bed', () => {
    const plan = base();
    const s = suggest(plan, { bedId: 'b', wants: [want('lettuce', exact(12))], attempt: 0 });
    const after = applied(plan, s.commands);
    expect(count(after, 'lettuce', 'b')).toBe(12);
    expect(after.plants.filter((p) => p.bedId === 'a').map((p) => p.id).sort()).toEqual(plan.plants.filter((p) => p.bedId === 'a').map((p) => p.id).sort());
    expect(s.reasoning).toContain('in b');
  });

  it('carries a patch’s variety to the plants that replace or join it', () => {
    const plan = garden([...patch('T', 'a', 'tomato', 12, 12, 3, 1, 'Sungold')]);
    const s = suggest(plan, { wants: [want('tomato', exact(6))], attempt: 0 });
    const after = applied(plan, s.commands);
    const old = after.plants.filter((p) => ['T0', 'T1', 'T2'].includes(p.id) || p.variety);
    expect(old.length).toBeGreaterThanOrEqual(3);
    for (const p of plan.plants) {
      const still = after.plants.find((q) => q.id === p.id);
      if (still) expect(still.variety).toBe('Sungold');
    }
    expect(after.plants.filter((p) => p.variety === 'Sungold').length).toBeGreaterThanOrEqual(3);
  });

  it('leaves a patch of mixed varieties alone', () => {
    const mixed = patch('T', 'a', 'tomato', 12, 12, 3, 1);
    mixed[0].variety = 'Sungold';
    mixed[1].variety = 'Roma';
    const plan = garden(mixed);
    const s = suggest(plan, { wants: [want('tomato', exact(5))], attempt: 0 });
    const after = applied(plan, s.commands);
    for (const p of mixed) expect(after.plants.find((q) => q.id === p.id)).toEqual(p);
  });

  it('is deterministic for an attempt, and uses the same request for the next one', () => {
    const plan = base();
    const ask = (attempt: number) => suggest(plan, { wants: [want('tomato', exact(6)), want('basil', { kind: 'fewer' })], attempt });
    expect(ask(0)).toEqual(ask(0));
    expect(ask(1).attempt).toBe(1);
    expect(ask(1).rows.map((r) => r.cropId)).toEqual(ask(0).rows.map((r) => r.cropId));
  });

  it('says so when there is nothing to ask', () => {
    const s = suggest(base(), { wants: [], attempt: 0 });
    expect(s.commands).toEqual([]);
    expect(s.reasoning).toBe('Nothing was asked for.');
  });

  it('reports how full the scope is before and after', () => {
    const s = suggest(base(), { bedId: 'a', wants: [want('tomato', exact(6))], attempt: 0 });
    expect(s.fullness.after).toBeGreaterThan(s.fullness.before);
  });

  it('is cautious with what is planted: the stability it asks for is high', () => {
    expect(STABILITY).toBeGreaterThanOrEqual(0.5);
  });
});

describe('making room', () => {
  // A row of four lettuce across the middle of a small bed: six peppers fit around it, eight only if it moves.
  const bedSmall: Bed = { id: 'a', name: 'Bed A', shape: 'rect', cx: 24, cy: 24, widthIn: 48, heightIn: 48, rotationDeg: 0 };
  const row = [10, 20, 30, 40].map((x, i): PlantInstance => ({ id: `l${i}`, bedId: 'a', cropId: 'lettuce', x, y: 24, groupId: 'L' }));
  const plan = () => ({ ...createPlan('g'), beds: [bedSmall], plants: row });
  const wants = (peppers: number): Want[] => [want('pepper', exact(peppers)), want('lettuce', exact(4))];

  it('leaves existing patches where they are when the request fits around them', () => {
    const s = suggest(plan(), { wants: wants(6), attempt: 0 });
    expect(s.rows.find((r) => r.cropId === 'pepper')).toMatchObject({ before: 0, after: 6 });
    expect(s.moves).toEqual([]);
    expect(s.commands.some((c) => c.type === 'movePatch')).toBe(false);
  });

  it('moves a patch when that is the only way to fit what was asked, and says so', () => {
    const s = makeSolveSuggester({ iterations: 3000, year: 2026 })(plan(), { wants: wants(8), attempt: 0 });
    expect(s.rows.find((r) => r.cropId === 'pepper')).toMatchObject({ before: 0, after: 8 });
    expect(s.moves).toHaveLength(4);
    expect(s.moves.every((m) => m.cropId === 'lettuce' && m.id.startsWith('l'))).toBe(true);
    expect(s.reasoning).toMatch(/moved 1 patch/);
    const after = applied(plan(), s.commands);
    expect(after.plants.filter((p) => p.cropId === 'lettuce').map((p) => p.id).sort()).toEqual(['l0', 'l1', 'l2', 'l3']);
    expect(count(after, 'pepper')).toBe(8);
    // The moved plants are not counted as removed or added.
    expect(s.removed).toEqual([]);
    expect(s.adds).toHaveLength(8);
  });
});

describe('solveSuggest on random gardens and requests', () => {
  it('always gives commands that apply, a diff that matches the plan after, and keeps varieties', () => {
    const seen = { adds: 0, removed: 0, moves: 0 };
    for (let seed = 1; seed <= 30; seed++) {
      const next = mulberry32(seed * 977);
      const pick = <T,>(xs: T[]): T => xs[Math.floor(next() * xs.length)];
      const crops = ['tomato', 'basil', 'lettuce', 'kale', 'carrot', 'beans', 'pepper', 'marigold'];
      const plants: PlantInstance[] = [];
      for (let g = 0; g < 2 + Math.floor(next() * 4); g++) {
        const cropId = pick(crops);
        const bedId = pick(['a', 'b']);
        const variety = next() < 0.4 ? pick(['Sungold', 'Roma', 'Early']) : undefined;
        const at = { x: Math.round(next() * 60), y: Math.round(next() * 30) };
        const cols = 1 + Math.floor(next() * 4);
        const rows = 1 + Math.floor(next() * 2);
        for (const p of patch(`g${g}`, bedId, cropId, at.x, at.y, cols, rows, variety)) if (p.x <= 96 && p.y <= 48) plants.push({ ...p, id: `${p.groupId}-${p.id}` });
      }
      const plan = garden(plants);
      const wants: Want[] = [...new Set([pick(crops), pick(crops)])].map((c) => want(c, next() < 0.4 ? exact(Math.floor(next() * 12)) : { kind: pick(['more', 'fewer'] as const) }));
      const s = suggest(plan, { bedId: next() < 0.3 ? 'a' : undefined, wants, attempt: seed % 3 });
      const after = applied(plan, s.commands);
      // The diff matches the garden after the commands: what was removed is gone, what is added is there, and sizes agree.
      const afterIds = new Set(after.plants.map((p) => p.id));
      expect(plan.plants.filter((p) => !afterIds.has(p.id)).map((p) => p.id).sort(), `seed ${seed}`).toEqual([...s.removed].sort());
      expect(after.plants.length - plan.plants.length, `seed ${seed}`).toBe(s.adds.length - s.removed.length);
      // Plants that survive keep their variety.
      for (const p of plan.plants) {
        const still = after.plants.find((q) => q.id === p.id);
        if (still) expect(still.variety, `seed ${seed} ${p.id}`).toBe(p.variety);
      }
      seen.adds += s.adds.length;
      seen.removed += s.removed.length;
      seen.moves += s.moves.length;
    }
    // The runs ask for real changes, in both directions, not nothing.
    expect(seen.adds).toBeGreaterThan(50);
    expect(seen.removed).toBeGreaterThan(5);
  }, 60_000);
});
