import { badRequest } from '../lib/errors.js';

/** Общая категория для визитов администратора без назначенного техника (DECISION-133).
 * Используется в списках с алиасами services s и staff st (назначенный техник).
 */
export const adminServiceSql = `(s.technician_id IS NULL AND EXISTS (
  SELECT 1 FROM staff service_author
  WHERE service_author.id = s.created_by AND service_author.role = 'ADMIN'
))`;

export const servicePerformerNameSql = `CASE WHEN ${adminServiceSql} THEN 'Админ' ELSE st.full_name END`;

/** Реальный staff.id: инкассация каждого администратора хранится отдельно, без фиктивной учётки. */
export const servicePerformerIdSql = `COALESCE(s.technician_id, (
  SELECT service_author.id FROM staff service_author
  WHERE service_author.id = s.created_by AND service_author.role = 'ADMIN'
))`;

export const performerStaffNameSql = `CASE WHEN st.role = 'ADMIN' THEN 'Админ' ELSE st.full_name END`;

export function servicePerformerFilterSql(value: string, push: (value: unknown) => string): string {
  if (value === 'admin') return adminServiceSql;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw badRequest('INVALID_TECHNICIAN', 'неверный техник');
  return `${servicePerformerIdSql} = ${push(id)}`;
}
