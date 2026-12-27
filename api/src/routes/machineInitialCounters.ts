import type { FastifyInstance } from 'fastify';
import { updatePlacementInitialCounters, type InitialCountersInput } from '../commands/placementInitialCounters.js';
import { withTransaction } from '../db/pool.js';

export async function registerMachineInitialCounterRoutes(app: FastifyInstance): Promise<void> {
  const counter = { type: 'integer', minimum: 0, maximum: 2147483647 };
  app.patch<{ Params: { machineNumber: string }; Body: InitialCountersInput }>(
    '/api/machines/:machineNumber/initial-counters',
    {
      preHandler: app.authenticate,
      schema: {
        body: {
          type: 'object', additionalProperties: false,
          required: ['placementId', 'initialGameCounter', 'initialPrizeCounter',
            'expectedInitialGameCounter', 'expectedInitialPrizeCounter'],
          properties: {
            placementId: { type: 'integer', minimum: 1 },
            initialGameCounter: counter, initialPrizeCounter: counter,
            expectedInitialGameCounter: counter, expectedInitialPrizeCounter: counter,
          },
        },
      },
    },
    async (request) => withTransaction((client) => updatePlacementInitialCounters(
      client, request.actor, request.params.machineNumber, request.body,
    )),
  );
}
