import { MAX_TARGET, type CropRequest, type Want } from '../core/adjust';
import { getCrop } from '../data/crops';
import type { GardenPlan, PlantInstance } from '../types';
import { minShape } from './block';
import { normalize } from './normalize';
import { DEFAULT_ITERATIONS, type UnmetReason } from './proposal';
import { solve } from './solve';
import { parseSpec, type PlantingSpec } from './spec';
import { bedFullness, startCount, type AddedPlant, type DiffRow, type MovedPlant, type Suggester, type Suggestion, type SuggestRequest } from './suggestion';

// The crops card's requests, turned into a planting spec for `solve`, and the solver's proposal
// turned back into what the card shows: plants added, moved and taken out, a row per crop, and a
// line saying what happened and why. This is the one place that knows both vocabularies.

/** Existing patches are moved or rebuilt only when it pays: a high cost on disturbing plants already in the ground. */
export const STABILITY = 0.8;

/**
 * The second try, when the gentle one falls short and something could move: existing patches cost
 * nothing to move. With any cost the search will not slide a patch aside to make room, because
 * the room only pays once something else is added.
 */
export const ROOM_STABILITY = 0;

/** How far a soft "more" or "fewer" may go, as a share of what is planted now (and at least one plant either way). */
export const SOFT_SHARE = 0.5;

export interface SolveSuggestOptions {
  /** Local-search steps per suggestion (default: the solver's). */
  iterations?: number;
  /** The season being planned, for the frost check (default: this year). */
  year?: number;
}

/** What a request asks of one crop: a total the garden should end up with (`lo` to `hi`), or the crop gone. */
interface Ask {
  cropId: string;
  /** Plants of the crop in the scope now. */
  current: number;
  /** The total wanted in the scope, from `lo` to `hi` (equal for an exact target). */
  lo: number;
  hi: number;
  remove: boolean;
}

/** The total a soft or exact request is aiming for, as a range. */
export function askFor(cropId: string, request: CropRequest, current: number): Ask {
  if (request.kind === 'exact') return { cropId, current, lo: request.target, hi: request.target, remove: request.target === 0 };
  if (request.kind === 'fewer') {
    const hi = Math.max(0, current - 1);
    return { cropId, current, lo: Math.min(hi, Math.floor(current * (1 - SOFT_SHARE))), hi, remove: false };
  }
  if (current === 0) {
    // A crop that is not planted yet: at least a group of the smallest size it is grown in, up to a usual start.
    const lo = Math.max(1, minShape(cropId).plants);
    return { cropId, current, lo, hi: Math.max(lo, startCount(cropId)), remove: false };
  }
  return { cropId, current, lo: current + 1, hi: current + Math.max(1, Math.ceil(current * SOFT_SHARE)), remove: false };
}

/** The solver's reasons in a gardener's words, as the end of "<Crop>: …". */
export function reasonWords(reason: UnmetReason, cropId: string): string {
  switch (reason) {
    case 'season_too_short':
      return 'would not ripen before the first frost in your zone';
    case 'insufficient_space':
      return 'no room left';
    case 'insufficient_sun':
      return 'needs more sun than this garden gets';
    case 'outcompeted':
      return 'the others took the room';
    case 'limited_by_bed_restriction':
      return 'not enough room in this bed';
    case 'below_minimum_group':
      return `only grown in groups of at least ${minShape(cropId).plants}`;
  }
}

const inBeds = (plants: readonly PlantInstance[], beds: ReadonlySet<string>) => plants.filter((p) => beds.has(p.bedId));
const countOf = (plants: readonly PlantInstance[], cropId: string) => plants.filter((p) => p.cropId === cropId).length;
const samePlace = (a: PlantInstance, b: PlantInstance) => a.bedId === b.bedId && a.x === b.x && a.y === b.y;

function nothing(request: SuggestRequest, plan: GardenPlan, scopeBeds: GardenPlan['beds'], rows: DiffRow[], reasoning: string): Suggestion {
  const f = bedFullness(scopeBeds, plan.plants);
  return { commands: [], adds: [], moves: [], removed: [], rows, reasoning, fullness: { before: f, after: f }, attempt: request.attempt };
}

/** A suggester that asks the planting solver. */
export function makeSolveSuggester(options: SolveSuggestOptions = {}): Suggester {
  return (plan, request) => {
    const scopeBeds = request.bedId === undefined ? plan.beds : plan.beds.filter((b) => b.id === request.bedId);
    const scopeIds = new Set(scopeBeds.map((b) => b.id));
    const here = inBeds(plan.plants, scopeIds);
    const year = options.year ?? new Date().getFullYear();
    if (request.wants.length === 0) return nothing(request, plan, scopeBeds, [], 'Nothing was asked for.');
    const asks = request.wants.map((w: Want) => askFor(w.cropId, w.request, countOf(here, w.cropId)));
    const rowsBefore = (): DiffRow[] => asks.map((a) => ({ cropId: a.cropId, before: a.current, after: a.current }));

    const scope = request.bedId === undefined ? undefined : { bedIds: [request.bedId] };
    const draft = (offsets: ReadonlyMap<string, number> | null, stability = STABILITY): PlantingSpec => ({
      mode: 'adjust',
      ...(scope ? { scope } : {}),
      prefs: { stability },
      exclude: asks.filter((a) => a.remove).map((a) => a.cropId),
      demands: asks
        .filter((a) => !a.remove)
        .map((a) => {
          // The solver counts only plants it may move; hand-placed patches stay as they are and count on top.
          const fixed = offsets?.get(a.cropId) ?? 0;
          const lo = Math.max(0, a.lo - fixed);
          const hi = Math.max(lo, a.hi - fixed);
          const weight = Math.max(1, ((lo + hi) / 2) * getCrop(a.cropId).spacingIn ** 2);
          // The probe asks for a number no target can fall below, so "too few to be a group" cannot turn a movable patch into a fixed one.
          return offsets ? { cropId: a.cropId, weight, min: lo, max: hi } : { cropId: a.cropId, weight, min: MAX_TARGET };
        }),
    });

    // A first pass over the plan, only to learn how many plants of each crop the solver cannot move.
    const probe = parseSpec(draft(null), plan);
    if (!probe.ok) return nothing(request, plan, scopeBeds, rowsBefore(), 'That request could not be understood.');
    const classified = normalize(plan, probe.spec, year);
    const fixedBy = new Map<string, number>();
    for (const g of classified.fixed) if (scopeIds.has(g.bedId)) fixedBy.set(g.cropId, (fixedBy.get(g.cropId) ?? 0) + g.points.length);

    /** One solve at a given stability, and how far it is from what was asked (in plants, summed over the crops that are to be planted). */
    const attempt = (stability: number) => {
      const parsed = parseSpec(draft(fixedBy, stability), plan);
      if (!parsed.ok) return null;
      const proposal = solve(plan, parsed.spec, { seed: 1 + request.attempt, iterations: options.iterations ?? DEFAULT_ITERATIONS, year });
      if (proposal.hardViolations.length > 0) return null;
      const afterScope = inBeds(proposal.plan.plants, scopeIds);
      const shortfall = asks.reduce((sum, a) => {
        if (a.remove) return sum;
        const n = countOf(afterScope, a.cropId);
        return sum + Math.max(0, a.lo - n) + Math.max(0, n - Math.max(a.hi, fixedBy.get(a.cropId) ?? 0));
      }, 0);
      return { proposal, shortfall };
    };
    // Gently first: leave what is planted where it is. Only if that falls short, and something could move, let patches move.
    let tried = attempt(STABILITY);
    if (tried && tried.shortfall > 0 && classified.editable.length > 0) {
      const roomy = attempt(ROOM_STABILITY);
      if (roomy && roomy.shortfall < tried.shortfall) tried = roomy;
    }
    if (!tried) return nothing(request, plan, scopeBeds, rowsBefore(), 'No valid arrangement was found for that request.');
    const proposal = tried.proposal;

    // What changes, plant by plant. A patch slid along its bed keeps its plants (they move); a patch grown or shrunk
    // keeps the plants that stay (they are neither added nor removed).
    const after = proposal.plan.plants;
    const was = new Map(plan.plants.map((p) => [p.id, p]));
    const now = new Map(after.map((p) => [p.id, p]));
    const removed = plan.plants.filter((p) => !now.has(p.id)).map((p) => p.id);
    const adds: AddedPlant[] = after.filter((p) => !was.has(p.id)).map((p) => ({ cropId: p.cropId, bedId: p.bedId, x: p.x, y: p.y }));
    const moves: MovedPlant[] = after.flatMap((p) => {
      const old = was.get(p.id);
      return old && !samePlace(old, p) ? [{ id: p.id, cropId: p.cropId, bedId: p.bedId, x: p.x, y: p.y }] : [];
    });

    const afterHere = inBeds(after, scopeIds);
    const results = new Map(proposal.crops.map((c) => [c.cropId, c]));
    const rows: DiffRow[] = asks.map((a) => {
      const row: DiffRow = { cropId: a.cropId, before: a.current, after: countOf(afterHere, a.cropId) };
      const fixed = fixedBy.get(a.cropId) ?? 0;
      const result = results.get(a.cropId);
      const wanted = a.lo === a.hi ? a.lo : undefined;
      if (!a.remove && wanted !== undefined && wanted < fixed) row.note = `${fixed} are planted by hand and stay`;
      else if (result && result.status !== 'met' && result.reasons.length > 0) row.note = reasonWords(result.reasons[0], a.cropId);
      else if (row.after === row.before && !a.remove && a.hi > a.current) row.note = 'no room for more';
      else if (!a.remove && wanted !== undefined && row.after < wanted) row.note = `only room for ${row.after}`;
      return row;
    });

    const said: string[] = [];
    for (const r of rows) {
      const name = getCrop(r.cropId).name.toLowerCase();
      if (r.after > r.before) said.push(`added ${r.after - r.before} ${name}`);
      if (r.after < r.before) said.push(`removed ${r.before - r.after} ${name}`);
    }
    const slid = proposal.commands.filter((c) => c.type === 'movePatch').length;
    const where = scopeBeds.length === 1 && request.bedId !== undefined ? ` in ${scopeBeds[0].name}` : '';
    const sentences = [said.length ? `${said.join(' and ')}${where}${slid ? `, and moved ${slid} ${slid === 1 ? 'patch' : 'patches'}` : ''}.`.replace(/^./, (c) => c.toUpperCase()) : slid ? `Moved ${slid} ${slid === 1 ? 'patch' : 'patches'}.` : 'Nothing needed to change.'];
    for (const r of rows) if (r.note) sentences.push(`${getCrop(r.cropId).name}: ${r.note}.`);
    const introduced = proposal.introducedWarnings.length;
    if (introduced > 0) sentences.push(`It adds ${introduced} ${introduced === 1 ? 'warning' : 'warnings'} to check.`);

    return {
      commands: proposal.commands,
      adds,
      moves,
      removed,
      rows,
      reasoning: sentences.join(' '),
      fullness: { before: bedFullness(scopeBeds, here), after: bedFullness(scopeBeds, afterHere) },
      attempt: request.attempt,
    };
  };
}

/** The suggester the planting view uses. */
export const solveSuggest: Suggester = makeSolveSuggester();
