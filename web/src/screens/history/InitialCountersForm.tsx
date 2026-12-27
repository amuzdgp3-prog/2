import { useEffect, useId, useState, type FormEvent } from 'react';
import { api } from '../../api';
import type { CachedMachine } from '../../db';
import { formatDate } from '../../dateFormat';

export function InitialCountersForm({ machineNumber, onDone, onClose }: {
  machineNumber: string; onDone: (message: string) => void; onClose: () => void;
}) {
  const titleId = useId();
  const gameId = useId();
  const prizeId = useId();
  const [machine, setMachine] = useState<CachedMachine>();
  const [games, setGames] = useState('');
  const [prizes, setPrizes] = useState('');
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let cancelled = false;
    api.get<CachedMachine[]>('/api/machines').then((rows) => {
      if (cancelled) return;
      const current = rows.find((row) => row.machine_number === machineNumber);
      if (!current?.placement_id || current.initial_game_counter == null || current.initial_prize_counter == null) {
        setError('У аппарата нет текущей установки.'); return;
      }
      setMachine(current);
      setGames(String(current.initial_game_counter));
      setPrizes(String(current.initial_prize_counter));
    }).catch((caught) => { if (!cancelled) setError((caught as Error).message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [machineNumber]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!machine || pending) return;
    const values = [games, prizes];
    if (values.some((value) => !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 2147483647)) {
      setError('Введите целые неотрицательные показания счётчиков.'); return;
    }
    setPending(true); setError('');
    try {
      const result = await api.patch<{ changed: number }>(
        `/api/machines/${encodeURIComponent(machineNumber)}/initial-counters`, {
          placementId: machine.placement_id,
          initialGameCounter: Number(games), initialPrizeCounter: Number(prizes),
          expectedInitialGameCounter: machine.initial_game_counter,
          expectedInitialPrizeCounter: machine.initial_prize_counter,
        },
      );
      onDone(result.changed > 0
        ? `Начальные показания сохранены. Пересчитано обслуживаний: ${result.changed}`
        : 'Начальные показания сохранены');
    } catch (caught) { setError((caught as Error).message); }
    finally { setPending(false); }
  };

  return (
    <section className="card" aria-labelledby={titleId} aria-busy={loading || pending}>
      <h2 id={titleId}>Начальные показания</h2>
      <p className="muted">Показания при установке на текущей точке
        {machine?.address ? `: ${machine.address}` : ''}
        {machine?.placement_started_at ? `, ${formatDate(machine.placement_started_at)}` : ''}.</p>
      {loading && <p role="status">Загрузка текущих показаний…</p>}
      {error && <div className="alert error" role="alert">{error}</div>}
      <form className="stack" onSubmit={submit}>
        <div className="grid-2">
          <div><label htmlFor={gameId}>Начальный счётчик игр</label>
            <input id={gameId} type="number" min="0" max="2147483647" step="1" required
              disabled={!machine || pending} value={games} onChange={(event) => setGames(event.target.value)} /></div>
          <div><label htmlFor={prizeId}>Начальный счётчик призов</label>
            <input id={prizeId} type="number" min="0" max="2147483647" step="1" required
              disabled={!machine || pending} value={prizes} onChange={(event) => setPrizes(event.target.value)} /></div>
        </div>
        <p className="muted">Сохранение пересчитает игры, призы, выручку и наличные в зависимых обслуживаниях.
          Суммы в журнале и отчётах обновятся.</p>
        <div className="toolbar">
          <button type="submit" className="primary" disabled={!machine || pending || loading}>
            {pending ? 'Сохранение…' : 'Сохранить и пересчитать'}</button>
          <button type="button" disabled={pending} onClick={onClose}>Отмена</button>
        </div>
      </form>
    </section>
  );
}
