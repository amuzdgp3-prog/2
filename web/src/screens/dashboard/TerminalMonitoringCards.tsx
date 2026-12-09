import { MachineTag } from '../../components/ui/MachineTag';
import type { TerminalMonitoringReport, TerminalMonitoringRow } from './terminalMonitoringTypes';
import './TerminalMonitoringCards.css';

const moscow = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
});
const dateTime = (value: string | null) => value ? moscow.format(new Date(value)) : 'нет данных';
const duration = (minutes: number) => minutes >= 60
  ? `${Math.floor(minutes / 60)} ч${minutes % 60 ? ` ${minutes % 60} мин` : ''}` : `${minutes} мин`;

function TerminalRow({ row, sales }: { row: TerminalMonitoringRow; sales: boolean }) {
  const serial = row.terminalSerial.startsWith('50') && row.terminalSerial.length > 2 ? row.terminalSerial.slice(2) : row.terminalSerial;
  return <li className="terminal-monitor-row">
    <div className="terminal-monitor-identity"><MachineTag number={row.machineNumber} />
      <span className="terminal-monitor-serial">Терминал <strong className="mono" title={row.terminalSerial}>{serial}</strong></span>
    </div>
    <div className="terminal-monitor-address">{row.address}</div>
    <div className="terminal-monitor-tags">
      {row.offlineNow && <span className="terminal-monitor-tag terminal-monitor-offline">Нет связи</span>}
      {!row.offlineNow && !sales && <span className="terminal-monitor-tag terminal-monitor-unstable">Нестабильная связь</span>}
      {!sales && row.noSales24h && <span className="terminal-monitor-tag">Сутки без продаж</span>}
      {sales && row.offlineMinutes24h >= 120 && <span className="terminal-monitor-tag terminal-monitor-unstable">Нестабильная связь</span>}
    </div>
    {sales ? <div className="muted terminal-monitor-detail">{row.lastCashlessSaleAt
      ? `Последняя безналичная продажа: ${dateTime(row.lastCashlessSaleAt)}` : 'Безналичных продаж после привязки нет'}</div>
      : <><div className="terminal-monitor-metrics">
        <span><strong>{duration(row.offlineMinutes24h)}</strong> без связи за сутки</span>
        <span>Отключений: <strong>{row.outages24h}</strong></span>
        <span>Проблемных дней за неделю: <strong>{row.problemDays7d}</strong></span>
      </div>
      <div className="muted terminal-monitor-detail">Последняя связь: {dateTime(row.lastSeenAt)}
        {row.historyIncomplete && <span> · История неполная</span>}</div></>}
  </li>;
}

export function TerminalMonitoringCards({ data, error }: { data: TerminalMonitoringReport | null; error: string | null }) {
  const ready = Boolean(data?.checkedAt);
  const offline = data?.problems.filter(row => row.offlineNow).length ?? 0;
  const unstable = data?.problems.filter(row => row.offlineMinutes24h >= 120).length ?? 0;
  const warnings = [
    error,
    data && !data.sourceEnabled ? 'Обновление мониторинга iVend выключено.' : null,
    data?.updateFailed ? 'Последняя попытка загрузки iVend завершилась ошибкой. Показан предыдущий срез.'
      : data?.stale && ready ? 'Данные iVend не обновлялись более 15 минут. Показан последний полученный срез.' : null,
    data?.unavailableCount ? `Терминалов без подтверждённых данных: ${data.unavailableCount}. Они не включены в списки.` : null,
  ].filter(Boolean);
  return <details className="card terminal-monitor" aria-label="Мониторинг терминалов">
    <summary className="terminal-monitor-summary" title="Показать или скрыть списки аппаратов">
      <span className="terminal-monitor-summary-metric" title="Нет связи более часа или длительные отключения; учитывается только 08:00–22:30 МСК">
        <span>Без связи</span><strong className="mono">{ready ? data!.problems.length : '—'}</strong>
      </span>
      <span className="terminal-monitor-summary-metric" title="Без безналичных платежей 24 часа и более">
        <span>Без продаж</span><strong className="mono">{ready ? data!.noSales.length : '—'}</strong>
      </span>
      {warnings.length > 0 && <span className="terminal-monitor-warning" role="img" aria-label="Есть предупреждение о данных" title={warnings.join(' ')}>!</span>}
    </summary>
    <div className="terminal-monitor-body">
      <div className="terminal-monitor-caption muted">
        <span>Только привязанные терминалы{data && ` · ${data.totalBound}`}</span>
        <span>{ready ? `Данные iVend: ${dateTime(data!.checkedAt)} МСК` : 'Ожидаем данные iVend'}</span>
      </div>
      {warnings.length > 0 && <div className="alert warn" role="status">{warnings.map((warning, index) => <div key={index}>{warning}</div>)}</div>}
      <div className="terminal-monitor-grid">
      {([false, true] as const).map(sales => {
        const rows = sales ? data?.noSales ?? [] : data?.problems ?? [];
        return <section className="terminal-monitor-group" key={String(sales)}
          aria-label={sales ? 'Аппараты: сутки без продаж' : 'Проблемы связи'}>
          <div className="terminal-monitor-heading"><h2>{sales ? 'Аппараты: сутки без продаж' : 'Проблемы связи'}</h2></div>
          <p className="muted terminal-monitor-description">{sales ? 'Без безналичных платежей 24 часа и более.'
            : ready ? `Без связи в рабочие часы: ${offline} · Длительные отключения: ${unstable}` : 'Нет связи более часа или суммарно от 2 часов за сутки. Учёт 08:00–22:30 МСК.'}</p>
          {rows.length ? <ul className="terminal-monitor-list" tabIndex={0} aria-label={sales ? 'Список аппаратов без продаж' : 'Список проблемных терминалов'}>
            {rows.map(row => <TerminalRow key={`${row.machineNumber}-${row.terminalSerial}`} row={row} sales={sales} />)}
          </ul> : <p className="muted terminal-monitor-empty">{!data ? error ? 'Ожидаем данные.' : 'Загрузка…'
            : !ready ? 'Ожидаем первую загрузку iVend.' : 'В проверенных данных таких аппаратов нет.'}</p>}
          {!sales && <p className="muted terminal-monitor-note">Учёт связи — только с 08:00 до 22:30 МСК. Нестабильно: от 2 часов без связи за последние 24 часа. Проблемный день: от 2 часов в этом окне. После восстановления терминал остаётся в списке, пока превышен суточный порог. Время отключений — по журналу iVend.</p>}
        </section>;
      })}
      </div>
    </div>
  </details>;
}
