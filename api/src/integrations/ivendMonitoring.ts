import { callGraphQL } from './ivend.js';

export interface IvendMonitorState {
  controller: { uid: string } | null;
  connectionStatus: number | null;
  lastSaleCashlessTime: number | null;
}
export interface IvendConnectionEvent {
  machine: { id: number; controller: { uid: string } | null };
  message: string;
  type: string;
  createdAt: number;
}

export async function fetchIvendMonitorStates(token: string): Promise<IvendMonitorState[]> {
  const data = await callGraphQL<{ getMachinesStates: IvendMonitorState[] }>(token, 'GetMachinesStates',
    `query GetMachinesStates { getMachinesStates { controller { uid } connectionStatus lastSaleCashlessTime } }`, {});
  if (!Array.isArray(data?.getMachinesStates)) throw Error('Invalid monitoring response');
  return data.getMachinesStates;
}

/** Use the cabinet's exact filters. Metadata is not a completeness guarantee. */
export async function fetchIvendConnectionEvents(token: string, from: number, until: number): Promise<IvendConnectionEvent[]> {
  const events: IvendConnectionEvent[] = [];
  const pages = new Set<string>();
  const deadline = Date.now() + 120_000;
  for (let page = 0; page < 50 && Date.now() < deadline; page++) {
    const data = await callGraphQL<{ getMachinesEvents: { events: IvendConnectionEvent[] } }>(token, 'getMachinesEvents',
      `query getMachinesEvents($filter: EventsFilterInput!, $sort: SortInput!, $pagination: PaginationInput!) {
        getMachinesEvents(filter: $filter, sort: $sort, pagination: $pagination) {
          events { message type createdAt machine { id controller { uid } } }
        }
      }`, {
        filter: { machineName: '', type: ['CONNECTION', 'ENABLED'], message: null, groups: [], globalSearch: '', period: { from, to: until } },
        sort: { sortField: 'createdAt', sortOrder: 'DESC' }, pagination: { page, pageSize: 200 },
      });
    const rows = data?.getMachinesEvents?.events;
    if (!Array.isArray(rows)) throw Error('Invalid event response');
    if (!rows.length) return events;
    const signature = JSON.stringify(rows);
    if (pages.has(signature)) throw Error('Repeated event page');
    pages.add(signature);
    for (const row of rows) {
      if (!Number.isSafeInteger(row.createdAt) || row.createdAt < from || row.createdAt > until) throw Error('Event outside requested period');
      events.push(row);
    }
  }
  throw Error('Incomplete monitoring event history');
}
