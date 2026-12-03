export interface ServiceToy {
  toyId: number;
  name: string;
  quantity: number;
  unitCost: string;
}

/** Поля уже существующего GET /api/services, нужные для сравнения визитов. */
export interface ServiceHistoryEntry {
  id: number;
  placement_id: number;
  machine_number: string;
  service_date: string;
  occurred_at: string;
  game_counter: number;
  prize_counter: number;
  test_games: number;
  new_games: string;
  price_per_game_snapshot: string;
  revenue: string;
  cash_amount: string;
  cashless_amount: string;
  toy_cost: string;
  toys: ServiceToy[] | null;
}

export interface ServiceHistoryPage {
  rows: ServiceHistoryEntry[];
  total: number;
}

/**
 * История не зависит от фильтров/страницы журнала. to — календарная дата точки из API,
 * а не дата в часовом поясе браузера. Сначала находим сам выбранный визит: на ту же дату
 * возможны более поздние визиты в другой установке. Через границу установки не переходим.
 */
export async function loadServiceHistory(
  current: ServiceHistoryEntry,
  getPage: (query: URLSearchParams) => Promise<ServiceHistoryPage>,
  isActive: () => boolean = () => true,
): Promise<ServiceHistoryEntry[]> {
  const history: ServiceHistoryEntry[] = [];
  const seen = new Set<number>();
  let found = false;
  let offset = 0;
  while (isActive()) {
    const query = new URLSearchParams({
      machineNumber: current.machine_number,
      to: current.service_date,
      limit: '3',
      offset: String(offset),
    });
    const page = await getPage(query);
    if (!isActive()) return [current];
    for (const entry of page.rows) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      if (entry.id === current.id) found = true;
      if (!found) continue;
      if (entry.placement_id !== current.placement_id) return history.reverse();
      history.push(entry.id === current.id ? current : entry);
      if (history.length === 3) return history.reverse();
    }
    offset += page.rows.length;
    if (page.rows.length === 0 || offset >= page.total) break;
  }
  if (!isActive()) return [current];
  if (!found) throw new Error('Обслуживание не найдено в истории. Обновите журнал.');
  return history.reverse();
}
