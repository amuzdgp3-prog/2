import type { Client } from '../db/pool.js';
import { recalcMachineChain } from '../domain/counterChain.js';
import { auditUpdate, type Actor } from '../lib/audit.js';
import { conflict, notFound } from '../lib/errors.js';
import { lockLocationLifecycle, lockMachines } from '../lib/locks.js';
import { assertAdmin } from '../lib/scope.js';

export interface InitialCountersInput {
  placementId: number;
  initialGameCounter: number;
  initialPrizeCounter: number;
  expectedInitialGameCounter: number;
  expectedInitialPrizeCounter: number;
}

/** Correct the current placement baseline, preserving service readings and price snapshots. */
export async function updatePlacementInitialCounters(
  client: Client, actor: Actor, machineNumber: string, input: InitialCountersInput,
): Promise<{ placement: Record<string, unknown>; recalculated: number; changed: number }> {
  assertAdmin(actor);
  const found = (await client.query(
    'SELECT location_id FROM machine_placements WHERE id=$1 AND machine_number=$2',
    [input.placementId, machineNumber],
  )).rows[0];
  if (!found) throw notFound('установка аппарата не найдена');
  await lockLocationLifecycle(client, found.location_id);
  await lockMachines(client, [machineNumber]);
  const before = (await client.query(
    'SELECT * FROM machine_placements WHERE id=$1 AND machine_number=$2 FOR UPDATE',
    [input.placementId, machineNumber],
  )).rows[0];
  if (!before || before.ended_at !== null) {
    throw conflict('PLACEMENT_CHANGED', 'Установка аппарата изменилась. Обновите карточку и повторите изменение.');
  }
  if (Number(before.initial_game_counter) !== input.expectedInitialGameCounter
      || Number(before.initial_prize_counter) !== input.expectedInitialPrizeCounter) {
    throw conflict('INITIAL_COUNTERS_CHANGED', 'Начальные показания уже изменены. Обновите карточку и проверьте актуальные значения.');
  }
  if (Number(before.initial_game_counter) === input.initialGameCounter
      && Number(before.initial_prize_counter) === input.initialPrizeCounter) {
    return { placement: before, recalculated: 0, changed: 0 };
  }
  const after = (await client.query(
    `UPDATE machine_placements SET initial_game_counter=$2, initial_prize_counter=$3
     WHERE id=$1 RETURNING *`,
    [before.id, input.initialGameCounter, input.initialPrizeCounter],
  )).rows[0];
  await auditUpdate(client, actor, 'placement', before.id, before, after, { reason: 'initial-counters-correction' });
  const recalculation = await recalcMachineChain(client, machineNumber, actor, 'initial-counters-correction');
  return { placement: after, ...recalculation };
}
