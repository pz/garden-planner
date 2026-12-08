import { describe, expect, it } from 'vitest';
import { applyCommands } from '../api/apply';
import { gridPoints } from '../core/geometry';
import { createPlan } from '../core/reducer';
import { getCrop } from '../data/crops';
import type { Bed, GardenPlan, PlantInstance } from '../types';
import type { Block } from './block';
import { emitCommands } from './emit';
import { normalize } from './normalize';
import type { PlantingSpec } from './spec';

const bed = (id: string, cy = 24): Bed => ({ id, name: id, shape: 'rect', cx: 48, cy, widthIn: 96, heightIn: 48, rotationDeg: 0 });
const patch = (groupId: string, bedId: string, cropId: string, x: number, y: number, cols: number, rows: number, variety?: string): PlantInstance[] =>
  gridPoints({ x, y }, 'x', cols, rows, getCrop(cropId).spacingIn).map((p, i) => ({ id: `${groupId}${i}`, bedId, cropId, x: p.x, y: p.y, groupId, ...(variety ? { variety } : {}) }));
const plan = (plants: PlantInstance[]): GardenPlan => ({ ...createPlan('g'), beds: [bed('a'), bed('b', 100)], plants });
const spec: PlantingSpec = { mode: 'adjust', demands: [{ cropId: 'lettuce', weight: 1 }] };
const apply = (p: GardenPlan, cs: ReturnType<typeof emitCommands>) => {
  let n = 0;
  const r = applyCommands(p, cs, { newId: () => `n${++n}`, scope: 'planting' });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.plan;
};

describe('emitCommands for an existing patch', () => {
  const start = () => plan(patch('L', 'a', 'lettuce', 10, 10, 3, 1, 'Romaine'));
  const ctx = () => normalize(start(), spec, 2026);
  const original = () => ctx().editable[0];
  const block = (over: Partial<Block>): Block => ({ ...original(), ...over });

  it('emits nothing for a patch left as it is', () => {
    expect(emitCommands(ctx(), [original()])).toEqual([]);
  });

  it('slides a patch with movePatch, keeping its plants and variety', () => {
    const cs = emitCommands(ctx(), [block({ origin: { x: 10, y: 20 } })]);
    expect(cs).toEqual([{ type: 'movePatch', groupId: 'L', dx: 0, dy: 10 }]);
    const after = apply(start(), cs);
    expect(after.plants.map((p) => [p.id, p.y, p.variety])).toEqual([['L0', 20, 'Romaine'], ['L1', 20, 'Romaine'], ['L2', 20, 'Romaine']]);
  });

  it('grows a patch by adding plants to it, so the old plants keep their ids and varieties', () => {
    const cs = emitCommands(ctx(), [block({ columns: 5 })]);
    expect(cs).toEqual([
      { type: 'addPlant', groupId: 'L', bedId: 'a', cropId: 'lettuce', x: 40, y: 10, variety: 'Romaine' },
      { type: 'addPlant', groupId: 'L', bedId: 'a', cropId: 'lettuce', x: 50, y: 10, variety: 'Romaine' },
    ]);
    const after = apply(start(), cs);
    expect(after.plants).toHaveLength(5);
    expect(new Set(after.plants.map((p) => p.groupId))).toEqual(new Set(['L']));
    expect(after.plants.slice(0, 3).map((p) => p.id)).toEqual(['L0', 'L1', 'L2']);
    expect(after.plants.every((p) => p.variety === 'Romaine')).toBe(true);
  });

  it('shrinks a patch by removing the plants that are gone', () => {
    const cs = emitCommands(ctx(), [block({ columns: 2 })]);
    expect(cs).toEqual([{ type: 'removePlant', id: 'L2' }]);
    expect(apply(start(), cs).plants.map((p) => p.id)).toEqual(['L0', 'L1']);
  });

  it('shrinks and grows from the other end too, keeping the plants that stay put', () => {
    const cs = emitCommands(ctx(), [block({ origin: { x: 20, y: 10 }, columns: 3, rows: 1 })]);
    // The same shape one step along is a slide, not a rebuild.
    expect(cs).toEqual([{ type: 'movePatch', groupId: 'L', dx: 10, dy: 0 }]);
    const cs2 = emitCommands(ctx(), [block({ origin: { x: 20, y: 10 }, columns: 2 })]);
    expect(cs2).toEqual([{ type: 'removePlant', id: 'L0' }]);
  });

  it('rebuilds a patch that went to another bed, with its variety', () => {
    const cs = emitCommands(ctx(), [block({ bedId: 'b' })]);
    expect(cs).toEqual([
      { type: 'removePatch', groupId: 'L' },
      { type: 'addPatch', bedId: 'b', cropId: 'lettuce', grid: { origin: { x: 10, y: 10 }, axis: 'x', columns: 3, rows: 1 }, variety: 'Romaine' },
    ]);
    const after = apply(start(), cs);
    expect(after.plants.every((p) => p.bedId === 'b' && p.variety === 'Romaine')).toBe(true);
  });

  it('rebuilds a patch whose new shape keeps no plant where it was, still carrying the variety', () => {
    const cs = emitCommands(ctx(), [block({ origin: { x: 10, y: 30 }, columns: 2, rows: 2 })]);
    expect(cs[0]).toEqual({ type: 'removePatch', groupId: 'L' });
    expect(cs[1]).toMatchObject({ type: 'addPatch', variety: 'Romaine' });
  });

  it('removes a patch that was dropped, and adds a new block without a variety', () => {
    const cs = emitCommands(ctx(), [{ bedId: 'a', cropId: 'lettuce', origin: { x: 60, y: 30 }, axis: 'x', columns: 2, rows: 1, source: 'new' }]);
    expect(cs).toEqual([
      { type: 'removePatch', groupId: 'L' },
      { type: 'addPatch', bedId: 'a', cropId: 'lettuce', grid: { origin: { x: 60, y: 30 }, axis: 'x', columns: 2, rows: 1 } },
    ]);
  });

  it('orders removals, then moves, then additions', () => {
    const two = plan([...patch('L', 'a', 'lettuce', 10, 10, 3, 1), ...patch('M', 'a', 'lettuce', 10, 36, 3, 1)]);
    const c = normalize(two, spec, 2026);
    const [first, second] = c.editable;
    const cs = emitCommands(c, [{ ...first, columns: 2 }, { ...second, origin: { x: 10, y: 38 } }, { bedId: 'a', cropId: 'lettuce', origin: { x: 70, y: 10 }, axis: 'x', columns: 1, rows: 1, source: 'new' }]);
    expect(cs.map((x) => x.type)).toEqual(['removePlant', 'movePatch', 'addPatch']);
  });
});
