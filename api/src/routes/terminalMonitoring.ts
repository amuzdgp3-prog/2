import type { FastifyInstance } from 'fastify';
import { pool } from '../db/pool.js';
import { loadTerminalMonitoring } from '../domain/terminalMonitoring.js';

export async function registerTerminalMonitoringRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/dashboard/terminal-monitoring', { preHandler: app.authenticate }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await loadTerminalMonitoring(client, request.actor);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  });
}
