import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../../../api';
import type { RentPeriod } from './types';
import type { Classifier, Machine, Terminal, Location, TabProps, ToySet } from '../types';
import { Section } from '../shared/Section';
import { flattenTree } from '../shared/flattenTree';
import { nextMachineNumber } from './nextMachineNumber';
import { createMachineInstallation } from './machineInstallation';

export function InstallMachineForm({
  machines,
  locations,
  terminals,
  onPendingChange,
  onDone,
  onError,
}: TabProps & {
  machines: Machine[]; locations: Location[]; terminals: Terminal[];
  onPendingChange: (pending: boolean) => void;
}) {
  // Тип берётся из справочника (DECISION-047), а не вводится руками: раньше опечатка заводила
  // новый тип молча. Отключённые типы в список не попадают.
  const [machineTypes, setMachineTypes] = useState<Array<{ name: string; is_active: boolean }>>([]);
  useEffect(() => {
    api
      .get<Array<{ name: string; is_active: boolean }>>('/api/machine-types')
      .then((rows) => setMachineTypes(rows.filter((row) => row.is_active)))
      .catch(() => setMachineTypes([]));
  }, []);

  const [classifiers, setClassifiers] = useState<Classifier[]>([]);
  const [toySets, setToySets] = useState<ToySet[]>([]);
  const [assignmentsLoading, setAssignmentsLoading] = useState(true);
  const [assignmentsError, setAssignmentsError] = useState(false);
  const loadAssignments = async () => {
    setAssignmentsLoading(true);
    setAssignmentsError(false);
    try {
      const [districts, sets] = await Promise.all([
        api.get<Classifier[]>('/api/classifiers'), api.get<ToySet[]>('/api/toy-sets'),
      ]);
      setClassifiers(districts);
      setToySets(sets);
    } catch {
      setAssignmentsError(true);
    } finally {
      setAssignmentsLoading(false);
    }
  };
  useEffect(() => { void loadAssignments(); }, []);

  const [form, setForm] = useState(() => ({
    machineNumber: nextMachineNumber(machines.map((machine) => machine.machine_number)),
    machineType: '',
    model: '',
    pricePerGame: '100',
    counterDivisor: '1.00',
    locationId: '',
    address: '',
    initialGameCounter: '0',
    initialPrizeCounter: '0',
    terminalId: '',
    monthlyRent: '',
    classifierId: '',
    toySetId: '',
  }));
  const [currentRent, setCurrentRent] = useState<RentPeriod | null | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [installed, setInstalled] = useState(false);
  const submitting = useRef(false);
  const installation = useRef<ReturnType<typeof createMachineInstallation> | null>(null);

  useEffect(() => {
    if (!form.locationId) { setCurrentRent(undefined); return; }
    api.get<RentPeriod[]>(`/api/locations/${form.locationId}/rent`)
      .then((history) => setCurrentRent(history.find((p) => p.ended_at === null) ?? null))
      .catch(() => setCurrentRent(undefined));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.locationId]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting.current || assignmentsLoading || assignmentsError) return;
    submitting.current = true;
    setSaving(true);
    onPendingChange(true);
    const task = installation.current ??= createMachineInstallation(api.post, {
      machineNumber: form.machineNumber,
      machineType: form.machineType,
      model: form.model,
      pricePerGame: form.pricePerGame,
      counterDivisor: form.counterDivisor,
      locationId: Number(form.locationId),
      address: form.address || null,
      startedAt: new Date().toISOString(),
      initialGameCounter: Number(form.initialGameCounter),
      initialPrizeCounter: Number(form.initialPrizeCounter),
    }, {
      classifierId: form.classifierId ? Number(form.classifierId) : undefined,
      toySetId: form.toySetId ? Number(form.toySetId) : undefined,
      terminalId: form.terminalId ? Number(form.terminalId) : undefined,
      monthlyRent: form.monthlyRent || undefined,
    });
    try {
      await task.run();
      onDone([
        `Аппарат ${form.machineNumber} установлен`,
        form.classifierId && 'район назначен',
        form.toySetId && 'набор игрушек назначен',
        form.terminalId && 'терминал привязан',
      ].filter(Boolean).join(', '));
    } catch (caught) {
      onError(task.installed
        ? new Error(`Аппарат № ${form.machineNumber} уже установлен. Не завершено: ${task.nextStepLabel}. ${caught instanceof Error ? caught.message : 'Ошибка сохранения'}. Нажмите «Завершить установку», чтобы повторить оставшиеся действия.`)
        : caught);
    } finally {
      setInstalled(task.installed);
      if (!task.installed) installation.current = null;
      submitting.current = false;
      setSaving(false);
      onPendingChange(false);
    }
  };

  const set = (key: keyof typeof form) => (event: { target: { value: string } }) =>
    setForm({ ...form, [key]: event.target.value });

  return (
    <form onSubmit={submit}>
      <Section title="Установка аппарата — отдельная операция, не обслуживание">
        <fieldset disabled={saving || installed} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
          <div className="stack">
            <div className="grid-2">
              <div>
                <label htmlFor="install-machine-number">Номер аппарата</label>
                <input id="install-machine-number" value={form.machineNumber} onChange={set('machineNumber')} required />
              </div>
              <div>
                <label>Тип</label>
                <select value={form.machineType} onChange={set('machineType')} required>
                  <option value="">— выберите тип —</option>
                  {machineTypes.map((type) => (
                    <option key={type.name} value={type.name}>{type.name}</option>
                  ))}
                </select>
              </div>
            </div>
            <div>
              <label htmlFor="install-district">Район</label>
              <select id="install-district" value={form.classifierId} onChange={set('classifierId')}
                disabled={assignmentsLoading || assignmentsError} aria-describedby="install-district-hint">
                <option value="">{assignmentsLoading ? 'Загрузка районов…' : '— без дополнительного района —'}</option>
                {flattenTree(classifiers).map(({ item, depth }) => (
                  <option key={item.id} value={item.id}>{'— '.repeat(depth)}{item.name}</option>
                ))}
              </select>
              <p className="muted" id="install-district-hint" style={{ margin: '4px 0 0' }}>
                Аппарат станет доступен техникам выбранного района и родительских разделов.
                Назначение района сохранится при перемещении аппарата.
              </p>
            </div>
            <div>
              <label htmlFor="install-toy-set">Набор игрушек</label>
              <select id="install-toy-set" value={form.toySetId} onChange={set('toySetId')}
                disabled={assignmentsLoading || assignmentsError} aria-describedby="install-toy-set-hint">
                <option value="">{assignmentsLoading ? 'Загрузка наборов…' : '— без набора —'}</option>
                {toySets.map((set) => <option key={set.id} value={set.id}>{set.name}</option>)}
              </select>
              <p className="muted" id="install-toy-set-hint" style={{ margin: '4px 0 0' }}>
                Игрушки из набора будут подставляться технику при обслуживании.
                {!assignmentsLoading && !assignmentsError && toySets.length === 0 && ' Создайте набор во вкладке «Игрушки».'}
              </p>
              {form.toySetId && <div className="chip-row" style={{ marginTop: 6 }}>
                {toySets.find((set) => set.id === Number(form.toySetId))?.items.map((item) => (
                  <span className="chip" key={item.toyId}>{item.name} × {item.quantity}</span>
                ))}
              </div>}
            </div>
            <div className="grid-2">
              <div>
                <label>Цена игры, ₽</label>
                <input type="number" step="0.01" value={form.pricePerGame} onChange={set('pricePerGame')} required />
              </div>
              <div>
                <label>Коэффициент счётчика</label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={form.counterDivisor}
                  onChange={set('counterDivisor')}
                />
              </div>
            </div>
            <p className="muted" style={{ margin: 0 }}>
              Коэффициент 1.00 — одна единица счётчика равна одной игре. При 2.00 прирост счётчика
              делится на 2 до вычета тестовых игр.
            </p>
            <div className="grid-2">
              <div>
                <label>Точка</label>
                <select value={form.locationId} onChange={set('locationId')} required>
                  <option value="">— выберите —</option>
                  {locations.filter((location) => location.status === 'ACTIVE').map((location) => (
                    <option key={location.id} value={location.id}>{location.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label>Адрес</label>
                <input value={form.address} onChange={set('address')} placeholder="улица, дом" />
              </div>
            </div>
            <div>
              <label>Аренда точки, ₽/мес (необязательно)</label>
              <input
                type="number" step="0.01" min="0" value={form.monthlyRent} onChange={set('monthlyRent')}
                placeholder={
                  currentRent === undefined ? 'выберите точку' :
                  currentRent === null ? 'у точки ещё не задана' :
                  `сейчас: ${currentRent.monthly_amount} ₽/мес — оставьте пустым, если менять не нужно`
                }
              />
              <p className="muted" style={{ margin: '4px 0 0' }}>
                Аренда привязана к точке, а не к этому аппарату — если тут уже стоит ставка, замена
                аппарата на этом месте её унаследует автоматически.
              </p>
            </div>
            <div className="grid-2">
              <div>
                <label>Начальный счётчик игр</label>
                <input type="number" value={form.initialGameCounter} onChange={set('initialGameCounter')} />
              </div>
              <div>
                <label>Начальный счётчик призов</label>
                <input type="number" value={form.initialPrizeCounter} onChange={set('initialPrizeCounter')} />
              </div>
            </div>
            <div>
              <label>Терминал (необязательно)</label>
              <select value={form.terminalId} onChange={set('terminalId')}>
                <option value="">— без терминала —</option>
                {terminals.map((terminal) => (
                  <option key={terminal.id} value={terminal.id}>{terminal.serial}</option>
                ))}
              </select>
              {terminals.length === 0 && (
                <p className="muted" style={{ marginBottom: 0 }}>
                  Свободных терминалов нет — добавьте их во вкладке «Терминалы».
                </p>
              )}
            </div>
          </div>
        </fieldset>
        {assignmentsError && <div className="alert error" role="alert" style={{ marginTop: 12 }}>
          Не удалось загрузить районы и наборы игрушек. <button type="button" onClick={() => void loadAssignments()}>Повторить загрузку</button>
        </div>}
        <button className="primary" type="submit" disabled={saving || assignmentsLoading || assignmentsError} style={{ marginTop: 12 }}>
          {saving ? 'Сохранение…' : installed ? 'Завершить установку' : 'Установить'}
        </button>
      </Section>
    </form>
  );
}
