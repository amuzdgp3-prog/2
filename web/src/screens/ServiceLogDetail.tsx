import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../api';
import { formatGames, formatMoney } from '../calc';
import { formatDate } from '../dateFormat';
import { ToyCostIndicator } from '../components/ui/ToyCostIndicator';
import { loadServiceHistory, type ServiceHistoryEntry, type ServiceHistoryPage } from '../serviceHistory';
import type { ServiceToyCost } from '../serviceToyCost';
import './ServiceLogDetail.css';

function MoneyDelta({ value }: { value: number }) {
  return <small aria-label={`Изменение к предыдущему обслуживанию: ${formatMoney(String(value))} рублей`}>{value > 0 ? '+' : ''}{formatMoney(String(value))} ₽</small>;
}

/** Только представление: все суммы/игры берутся из сохранённых значений API. */
export function ServiceHistoryComparison({ entries, currentId }: {
  entries: ServiceHistoryEntry[];
  currentId: number;
}) {
  const toys = new Map<number, string>();
  for (const entry of entries) for (const toy of entry.toys ?? []) toys.set(toy.toyId, toy.name);
  const currentClass = (entry: ServiceHistoryEntry) => entry.id === currentId ? 'sld-current' : undefined;
  const dateColumns = entries.map((entry) => (
    <th key={entry.id} scope="col" className={currentClass(entry)}>
      {formatDate(entry.service_date)}
      {entry.id === currentId && <small>текущее</small>}
    </th>
  ));
  return <>
    <section className="sld-section sld-finance" aria-label="Сравнение выручки">
      <div className="sld-heading"><h3>Выручка</h3><span>Текущее и два предыдущих обслуживания</span></div>
      <table className="sld-table sld-finance-table">
        <thead><tr><th scope="col"><span className="sld-desktop-label">Обслуживание</span><span className="sld-mobile-label">Дата</span></th><th scope="col">Всего</th><th scope="col">Наличные</th><th scope="col" aria-label="Безналичные"><span className="sld-desktop-label">Безналичные</span><span className="sld-mobile-label">Безнал.</span></th></tr></thead>
        <tbody>{entries.map((entry, index) => <tr key={entry.id} className={currentClass(entry)}>
          <th scope="row">{formatDate(entry.service_date)}<small>{entry.id === currentId ? 'текущее' : index === entries.length - 2 ? 'предыдущее' : 'два визита назад'}</small></th>
          <td><strong>{formatMoney(entry.revenue)} ₽</strong>{index > 0 && <MoneyDelta value={Number(entry.revenue) - Number(entries[index - 1].revenue)} />}</td>
          <td>{formatMoney(entry.cash_amount)} ₽</td>
          <td>{formatMoney(entry.cashless_amount)} ₽</td>
        </tr>)}</tbody>
      </table>
    </section>
    <section className="sld-section" aria-label="Сравнение счётчиков и игр">
      <h3>Счётчики и игры</h3>
      <table className="sld-table">
        <thead><tr><th scope="col">Показатель</th>{dateColumns}</tr></thead>
        <tbody>
          <tr><th scope="row">Счётчик игр</th>{entries.map((entry, index) => <td key={entry.id} className={currentClass(entry)}>
            {formatGames(String(entry.game_counter))}
            {index > 0 && <small>{entry.game_counter - entries[index - 1].game_counter >= 0 ? '+' : ''}{formatGames(String(entry.game_counter - entries[index - 1].game_counter))}</small>}
          </td>)}</tr>
          <tr><th scope="row">Оплаченных игр</th>{entries.map((entry) => <td key={entry.id} className={currentClass(entry)}>{formatGames(entry.new_games)}</td>)}</tr>
          <tr><th scope="row">Тестовых игр</th>{entries.map((entry) => <td key={entry.id} className={currentClass(entry)}>{entry.test_games}</td>)}</tr>
          <tr><th scope="row">Счётчик призов</th>{entries.map((entry) => <td key={entry.id} className={currentClass(entry)}>{formatGames(String(entry.prize_counter))}</td>)}</tr>
          <tr><th scope="row">Цена игры</th>{entries.map((entry) => <td key={entry.id} className={currentClass(entry)}>{formatMoney(entry.price_per_game_snapshot)} ₽</td>)}</tr>
        </tbody>
      </table>
    </section>
    <section className="sld-section sld-toys" aria-label="Сравнение загрузки игрушек">
      <h3>Загрузка игрушек</h3>
      <table className="sld-table">
        <thead><tr><th scope="col">Игрушка</th>{dateColumns}</tr></thead>
        <tbody>{[...toys].map(([toyId, name]) => <tr key={toyId}><th scope="row">{name}</th>{entries.map((entry) => {
          const toy = entry.toys?.find((line) => line.toyId === toyId);
          return <td key={entry.id} className={currentClass(entry)}>{toy ? <>
            {toy.quantity} шт.<small>× {formatMoney(toy.unitCost)} ₽</small>
            <small>{formatMoney(String(toy.quantity * Number(toy.unitCost)))} ₽</small>
          </> : '—'}</td>;
        })}</tr>)}</tbody>
        <tfoot><tr><th scope="row">Себестоимость</th>{entries.map((entry) => <td key={entry.id} className={currentClass(entry)}>{formatMoney(entry.toy_cost)} ₽</td>)}</tr></tfoot>
      </table>
      {toys.size === 0 && <p className="sld-note">Игрушки в эти обслуживания не загружали.</p>}
    </section>
  </>;
}

export function ServiceLogDetail({ row, periodDays, toyCost, clawDetail, notes, hasPrevious }: {
  row: ServiceHistoryEntry;
  periodDays: number | null;
  toyCost: ServiceToyCost;
  clawDetail: ReactNode;
  notes: string;
  hasPrevious: boolean;
}) {
  const [history, setHistory] = useState<ServiceHistoryEntry[]>([row]);
  const [loading, setLoading] = useState(hasPrevious);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setHistory([row]);
    setError(null);
    setLoading(hasPrevious);
    if (hasPrevious) {
      loadServiceHistory(row, (query) => api.get<ServiceHistoryPage>(`/api/services?${query}`), () => active)
        .then((entries) => { if (active) setHistory(entries); })
        .catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : 'Не удалось загрузить историю.'); })
        .finally(() => { if (active) setLoading(false); });
    }
    return () => { active = false; };
  }, [row, hasPrevious, retry]);

  return <div className="service-log-detail">
    <div className={`tci-verdict tci-${toyCost.view.level}`}>
      <ToyCostIndicator status={toyCost.view} />
      <p>{toyCost.explanation}</p>
    </div>
    <div className="sld-status" aria-live="polite">
      {loading && <p>Загружаем два предыдущих обслуживания…</p>}
      {!loading && !error && history.length < 3 && <p>{history.length === 1 ? 'Первое обслуживание на этой установке — сравнивать пока не с чем.' : 'На этой установке есть только одно предыдущее обслуживание.'}</p>}
      {error && <div role="alert"><span>История не загружена: {error}</span> <button type="button" onClick={() => setRetry((value) => value + 1)}>Повторить загрузку</button></div>}
    </div>
    <div className="sld-layout">
      <ServiceHistoryComparison entries={history} currentId={row.id} />
      <aside className="sld-context">
        {clawDetail && <section><h3>Настройка клешни</h3>{clawDetail}</section>}
        <dl><div><dt>С прошлого визита</dt><dd>{periodDays === null ? '—' : `${periodDays} дн.`}</dd></div></dl>
        {notes && <section><h3>Комментарий</h3><p>{notes}</p></section>}
      </aside>
    </div>
  </div>;
}
