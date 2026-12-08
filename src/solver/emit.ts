import type { Command } from '../api/commands';
import { GRID_TOLERANCE_IN, blockPoints, type Block } from './block';
import type { Ctx } from './model';

const near = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.abs(a.x - b.x) <= GRID_TOLERANCE_IN + 1e-9 && Math.abs(a.y - b.y) <= GRID_TOLERANCE_IN + 1e-9;

/**
 * The commands that turn the plan into the final blocks, in an order that never leaves a patch
 * in the way of another: first the removals (excluded or replaced patches, plants an existing patch
 * gave up, and patches that had to be rebuilt), then the moves of existing patches that only slid
 * along their bed, then the additions (plants a patch gained, and an `addPatch` in grid form for
 * each new block and each rebuilt one).
 *
 * An existing patch is changed in the smallest way that keeps its plants: slid with `movePatch`
 * (ids, varieties and dismissed warnings all stay); grown or shrunk in its own bed by adding
 * plants to it (`addPlant` into its group) and removing the ones that are gone; and only if it moved
 * to another bed, or changed shape without keeping any plant where it was, removed and added again
 * as a new patch, with its variety carried over.
 */
export function emitCommands(ctx: Ctx, blocks: Block[]): Command[] {
  const removes: Command[] = [];
  const moves: Command[] = [];
  const adds: Command[] = [];
  const originals = new Map(ctx.editable.flatMap((b) => (b.source === 'new' ? [] : [[b.source.groupId, b] as const])));
  for (const groupId of ctx.removed) removes.push({ type: 'removePatch', groupId });

  const kept = new Set<string>();
  const addPatch = (b: Block) =>
    adds.push({
      type: 'addPatch',
      bedId: b.bedId,
      cropId: b.cropId,
      grid: { origin: { x: b.origin.x, y: b.origin.y }, axis: b.axis, columns: b.columns, rows: b.rows },
      ...(b.variety !== undefined ? { variety: b.variety } : {}),
    });
  for (const b of blocks) {
    const o = b.source === 'new' ? undefined : originals.get(b.source.groupId);
    if (!o || b.source === 'new') {
      addPatch(b);
      continue;
    }
    const groupId = b.source.groupId;
    kept.add(groupId);
    if (b.bedId === o.bedId && b.columns === o.columns && b.rows === o.rows) {
      const dx = b.origin.x - o.origin.x;
      const dy = b.origin.y - o.origin.y;
      if (dx !== 0 || dy !== 0) moves.push({ type: 'movePatch', groupId, dx, dy });
      continue;
    }
    // Reshaped: keep the plants that stay where they are, drop the rest, add the new places.
    const old = ctx.plan.plants.filter((p) => p.groupId === groupId);
    const points = blockPoints(b);
    const staying = old.filter((p) => b.bedId === o.bedId && points.some((q) => near(p, q)));
    if (staying.length === 0) {
      removes.push({ type: 'removePatch', groupId });
      addPatch(b);
      continue;
    }
    for (const p of old) if (!staying.includes(p)) removes.push({ type: 'removePlant', id: p.id });
    for (const q of points) {
      if (staying.some((p) => near(p, q))) continue;
      adds.push({ type: 'addPlant', groupId, bedId: b.bedId, cropId: b.cropId, x: q.x, y: q.y, ...(b.variety !== undefined ? { variety: b.variety } : {}) });
    }
  }
  // Existing patches the search dropped.
  for (const groupId of originals.keys()) if (!kept.has(groupId)) removes.push({ type: 'removePatch', groupId });
  return [...removes, ...moves, ...adds];
}
