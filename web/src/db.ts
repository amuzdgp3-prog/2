import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { bytesToPhoto, photoToBytes } from './photoBytes';
import type { ClawInput, ClawState } from './clawAdvice';

export interface CachedMachine {
  machine_number: string;
  machine_type: string;
  model: string;
  price_per_game: string;
  counter_divisor: string;
  status: string;
  location_id: number | null;
  location_name: string | null;
  location_status: string | null;
  address: string | null;
  timezone: string | null;
  placement_id: number | null;
  /** Existing API fields; optional for catalogues cached by older clients. */
  placement_started_at?: string | null;
  initial_game_counter?: number | null;
  initial_prize_counter?: number | null;
  previous_game_counter: number;
  previous_prize_counter: number;
  last_service_at: string | null;
  last_new_games: string | null;
  last_revenue: string | null;
  last_toy_cost: string | null;
  last_revenue_to_cost_ratio: string | null;
  last_toy_quantities: Record<string, number> | null;
  default_toy_set_id: number | null;
  default_toy_set_name: string | null;
  default_toy_set_items: Record<string, number> | null;
  min_service_days: number | null;
  max_service_days: number | null;
  terminal_id: number | null;
  terminal_serial: string | null;
  /**
   * Настройки клешни и итоги с последнего изменения (DECISION-090) — для совета у аппарата без
   * сети. null — у типа нет меню Claw Set; undefined — каталог скачан старой версией сервера.
   */
  claw_state?: ClawState | null;
}

export interface QueuedService {
  localId: string;
  machineNumber: string;
  occurredAt: string;
  gameCounter: number;
  prizeCounter: number;
  prizeCounterEntered?: boolean;
  testGames: number;
  notes: string;
  toys: Array<{ toyId: number; quantity: number }>;
  photo: Blob;
  photoType: string;
  /** Two gallery images of the machine, in selection order. Older queued services lack this field. */
  visitPhotos?: [Blob, Blob];
  queuedAt: string;
  status: 'PENDING' | 'REJECTED';
  error?: string;
  /**
   * Подтверждение скачка счётчика техником (DECISION-048). Больше не ставится и сервером не
   * принимается — такие показания подтверждает администратор (DECISION-086); поле осталось только
   * у записей, сохранённых старой версией приложения.
   */
  confirmCounterJump?: boolean;
  /** Код ошибки сервера — по нему черновик показывает подходящее действие, а не общий текст. */
  errorCode?: string;
  /** Настройки клешни, если техник поменял их на аппарате (DECISION-090); только изменённые поля. */
  claw?: ClawInput;
}

/**
 * Как запись лежит в IndexedDB: фото — байтами (`photoBytes`), а не `Blob`, потому что на iOS
 * `Blob` из IndexedDB бывает пустым (см. photoBytes.ts). Поле `photo` осталось только у записей,
 * поставленных в очередь до этого изменения: их читаем как раньше.
 */
type StoredService = Omit<QueuedService, 'photo' | 'visitPhotos'> & {
  photo?: Blob; photoBytes?: ArrayBuffer; visitPhotoBytes?: [ArrayBuffer, ArrayBuffer]; visitPhotoTypes?: [string, string];
};
type StoredPhotoDraft = Omit<PhotoDraft, 'photo' | 'visitPhotos'> & {
  photo?: Blob; photoBytes?: ArrayBuffer; visitPhotoBytes?: ArrayBuffer[]; visitPhotoTypes?: string[];
};

interface MonitorSchema extends DBSchema {
  machines: { key: string; value: CachedMachine };
  outbox: { key: string; value: StoredService };
  toys: { key: number; value: { id: number; name: string; unit_cost: string } };
  meta: { key: string; value: unknown };
  tasks: { key: number; value: CachedTask };
  taskOutbox: { key: number; value: QueuedTaskClose };
  dayCloseOutbox: { key: string; value: QueuedDayClose };
  photoDrafts: { key: string; value: StoredPhotoDraft };
}

/**
 * Фото счётчика, сохранённое сразу при выборе в форме обслуживания — до того, как техник заполнил
 * остальные поля и нажал «Сохранить». На iOS выход в штатную Камеру/Галерею из standalone-PWA
 * нередко приводит к тому, что при возврате WKWebView тихо перезагружает страницу под давлением
 * памяти: React-состояние формы (включая выбранный файл) обнуляется, а `<input type="file">`
 * никогда не восстанавливает выбор после reload. Без отдельного немедленного сохранения фото такая
 * перезагрузка выглядела как «сфотографировал, нажал Сохранить — а форма требует добавить фото».
 * Ключ — номер аппарата: один техник фотографирует один аппарат за раз.
 */
export interface PhotoDraft {
  machineNumber: string;
  photo: Blob | null;
  photoType: string;
  visitPhotos?: [Blob | null, Blob | null];
  savedAt: string;
}

/**
 * Закрытие дня, сделанное офлайн. Ключ — сама дата дня, а не случайный идентификатор: техник
 * может поправить сумму и отправить второй раз, и в очереди должна остаться одна, последняя
 * версия за этот день. Сервер тоже перезаписывает, но дублировать отправки с телефона в поле
 * незачем.
 */
export interface QueuedDayClose {
  workDate: string;
  salary: string;
  fuel: string;
  queuedAt: string;
}

/** Задача, скачанная для работы офлайн (DECISION-050). */
export interface CachedTask {
  id: number;
  title: string;
  details: string;
  status: 'OPEN' | 'DONE' | 'CANCELLED';
  machine_number: string | null;
  machine_address: string | null;
  location_name: string | null;
  assigned_to: number | null;
  assigned_name: string | null;
  due_date: string | null;
  /** Задача «выставить настройки клешни» (DECISION-090): какие значения выставить. */
  claw_plan?: ClawInput | null;
}

/**
 * Закрытие задачи, сделанное офлайн. Ключ — id самой задачи, а не случайный: техник может нажать
 * «выполнено» дважды, и очередь не должна превращать это в две отправки. Сервер тоже идемпотентен,
 * но полагаться только на него значило бы гонять лишние запросы с телефона в поле.
 */
export interface QueuedTaskClose {
  taskId: number;
  note: string;
  closedAt: string;
  /** Фактически выставленные значения клешни для задачи с claw_plan (DECISION-090). */
  claw?: ClawInput;
}

let database: Promise<IDBPDatabase<MonitorSchema>> | null = null;

function db(): Promise<IDBPDatabase<MonitorSchema>> {
  database ??= openDB<MonitorSchema>('apixspb-monitor', 4, {
    upgrade(instance, oldVersion) {
      // Версия 1 уже стоит на телефонах техников, поэтому новые хранилища добавляются отдельной
      // веткой, а не пересозданием базы: иначе обновление приложения стёрло бы неотправленные
      // черновики вместе с фотографиями счётчиков.
      if (oldVersion < 1) {
        instance.createObjectStore('machines', { keyPath: 'machine_number' });
        instance.createObjectStore('outbox', { keyPath: 'localId' });
        instance.createObjectStore('toys', { keyPath: 'id' });
        instance.createObjectStore('meta');
      }
      if (oldVersion < 2) {
        instance.createObjectStore('tasks', { keyPath: 'id' });
        instance.createObjectStore('taskOutbox', { keyPath: 'taskId' });
      }
      if (oldVersion < 3) {
        instance.createObjectStore('dayCloseOutbox', { keyPath: 'workDate' });
      }
      if (oldVersion < 4) {
        instance.createObjectStore('photoDrafts', { keyPath: 'machineNumber' });
      }
    },
  });
  return database;
}

export async function cacheMachines(machines: CachedMachine[]): Promise<void> {
  const instance = await db();
  const tx = instance.transaction('machines', 'readwrite');
  await tx.store.clear();
  await Promise.all(machines.map((machine) => tx.store.put(machine)));
  await tx.done;
  await setMeta('machines_synced_at', new Date().toISOString());
}

export async function readCachedMachines(): Promise<CachedMachine[]> {
  return (await db()).getAll('machines');
}

export async function cacheToys(toys: Array<{ id: number; name: string; unit_cost: string }>): Promise<void> {
  const instance = await db();
  const tx = instance.transaction('toys', 'readwrite');
  await tx.store.clear();
  await Promise.all(toys.map((toy) => tx.store.put(toy)));
  await tx.done;
}

export async function readCachedToys() {
  return (await db()).getAll('toys');
}

export async function enqueueService(service: QueuedService): Promise<void> {
  const { photo, visitPhotos, ...rest } = service;
  const photoBytes = await photoToBytes(photo);
  const visitPhotoBytes = visitPhotos
    ? await Promise.all(visitPhotos.map(photoToBytes)) as [ArrayBuffer, ArrayBuffer]
    : undefined;
  const visitPhotoTypes = visitPhotos?.map((item) => item.type) as [string, string] | undefined;
  await (await db()).put('outbox', { ...rest, photoBytes, visitPhotoBytes, visitPhotoTypes });
}

function fromStoredService(stored: StoredService): QueuedService {
  const { photoBytes, photo, visitPhotoBytes, visitPhotoTypes, ...rest } = stored;
  return {
    ...rest,
    photo: photoBytes ? bytesToPhoto(photoBytes, stored.photoType) : (photo as Blob),
    visitPhotos: visitPhotoBytes?.map((bytes, slot) => bytesToPhoto(bytes, visitPhotoTypes?.[slot] ?? 'image/jpeg')) as [Blob, Blob] | undefined,
  };
}

/** Used to prefill the form when a technician edits a draft that hasn't synced yet. */
export async function getQueuedByLocalId(localId: string): Promise<QueuedService | undefined> {
  const stored = await (await db()).get('outbox', localId);
  return stored ? fromStoredService(stored) : undefined;
}

export async function savePhotoDraft(machineNumber: string, photo: Blob, photoType: string): Promise<void> {
  const photoBytes = await photoToBytes(photo);
  const instance = await db();
  const tx = instance.transaction('photoDrafts', 'readwrite');
  const existing = await tx.store.get(machineNumber);
  await tx.store.put({ ...existing, machineNumber, photoBytes, photoType, savedAt: new Date().toISOString() });
  await tx.done;
}

export async function saveVisitPhotoDraft(machineNumber: string, slot: 0 | 1, photo: Blob): Promise<void> {
  const bytes = await photoToBytes(photo);
  const instance = await db();
  const tx = instance.transaction('photoDrafts', 'readwrite');
  const existing = await tx.store.get(machineNumber);
  const visitPhotoBytes = existing?.visitPhotoBytes ?? [];
  const visitPhotoTypes = existing?.visitPhotoTypes ?? [];
  visitPhotoBytes[slot] = bytes;
  visitPhotoTypes[slot] = photo.type;
  await tx.store.put({
    ...existing, machineNumber, visitPhotoBytes, visitPhotoTypes,
    photoType: existing?.photoType ?? 'image/jpeg', savedAt: new Date().toISOString(),
  });
  await tx.done;
}

export async function getPhotoDraft(machineNumber: string): Promise<PhotoDraft | undefined> {
  const stored = await (await db()).get('photoDrafts', machineNumber);
  if (!stored) return undefined;
  const { photoBytes, photo, visitPhotoBytes, visitPhotoTypes, ...rest } = stored;
  return {
    ...rest,
    photo: photoBytes ? bytesToPhoto(photoBytes, stored.photoType) : (photo ?? null),
    visitPhotos: visitPhotoBytes
      ? [visitPhotoBytes[0] ? bytesToPhoto(visitPhotoBytes[0], visitPhotoTypes?.[0] ?? 'image/jpeg') : null,
        visitPhotoBytes[1] ? bytesToPhoto(visitPhotoBytes[1], visitPhotoTypes?.[1] ?? 'image/jpeg') : null]
      : undefined,
  };
}

export async function clearPhotoDraft(machineNumber: string): Promise<void> {
  await (await db()).delete('photoDrafts', machineNumber);
}

export async function readOutbox(): Promise<QueuedService[]> {
  const items = (await (await db()).getAll('outbox')).map(fromStoredService);
  return items.sort((left, right) => left.queuedAt.localeCompare(right.queuedAt));
}

export async function removeFromOutbox(localId: string): Promise<void> {
  await (await db()).delete('outbox', localId);
}

export async function markRejected(
  localId: string,
  error: string,
  errorCode?: string,
): Promise<void> {
  const instance = await db();
  const item = await instance.get('outbox', localId);
  if (!item) return;
  await instance.put('outbox', { ...item, status: 'REJECTED', error, errorCode });
}

/**
 * Отказы, которые сервер теперь сам передаёт на проверку администратору (DECISION-086). Зеркало
 * REVIEWABLE_CODES из api/src/commands/serviceReviews.ts.
 */
const REVIEWABLE_CODES = new Set([
  'GAME_COUNTER_WENT_BACK',
  'PRIZE_COUNTER_WENT_BACK',
  'TEST_GAMES_EXCEED_GROWTH',
  'COUNTER_JUMP_SUSPECTED',
  'NO_ACTIVE_PLACEMENT',
  'LOCATION_NOT_ACTIVE',
  'BEFORE_PLACEMENT_START',
  'AFTER_PLACEMENT_END',
  'FUTURE_OCCURRED_AT',
  'UNKNOWN_MACHINE',
  'SERVICE_INTERVAL_UNRESOLVED',
]);

/**
 * Черновики, отклонённые до DECISION-086, лежат у техника со статусом REJECTED и сами никуда не
 * уйдут. Возвращаем их в очередь: при следующей отправке сервер передаст их администратору.
 * Новых таких записей не появится — сервер на эти коды больше не отказывает технику.
 */
export async function requeueReviewableRejected(): Promise<void> {
  const instance = await db();
  for (const item of await instance.getAll('outbox')) {
    if (item.status !== 'REJECTED' || !item.errorCode || !REVIEWABLE_CODES.has(item.errorCode)) continue;
    await instance.put('outbox', { ...item, status: 'PENDING', error: undefined, errorCode: undefined });
  }
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  await (await db()).put('meta', value, key);
}

export async function getMeta<T>(key: string): Promise<T | undefined> {
  return (await db()).get('meta', key) as Promise<T | undefined>;
}

export async function cacheTasks(tasks: CachedTask[]): Promise<void> {
  const instance = await db();
  const tx = instance.transaction('tasks', 'readwrite');
  await tx.store.clear();
  for (const task of tasks) await tx.store.put(task);
  await tx.done;
}

export async function readTasks(): Promise<CachedTask[]> {
  return (await db()).getAll('tasks');
}

/**
 * Ставит закрытие задачи в очередь и сразу помечает задачу выполненной в локальном кэше, чтобы
 * техник видел результат немедленно, а не после возвращения связи.
 */
export async function queueTaskClose(taskId: number, note: string, claw?: ClawInput): Promise<void> {
  const instance = await db();
  await instance.put('taskOutbox', { taskId, note, closedAt: new Date().toISOString(), ...(claw ? { claw } : {}) });
  const task = await instance.get('tasks', taskId);
  if (task) await instance.put('tasks', { ...task, status: 'DONE' });
}

export async function readTaskOutbox(): Promise<QueuedTaskClose[]> {
  return (await db()).getAll('taskOutbox');
}

export async function removeTaskClose(taskId: number): Promise<void> {
  await (await db()).delete('taskOutbox', taskId);
}

/** Ставит закрытие дня в очередь. Повторная отправка за ту же дату заменяет запись в очереди. */
export async function queueDayClose(workDate: string, salary: string, fuel: string): Promise<void> {
  await (await db()).put('dayCloseOutbox', {
    workDate,
    salary,
    fuel,
    queuedAt: new Date().toISOString(),
  });
}

export async function readDayCloseOutbox(): Promise<QueuedDayClose[]> {
  return (await db()).getAll('dayCloseOutbox');
}

export async function removeDayClose(workDate: string): Promise<void> {
  await (await db()).delete('dayCloseOutbox', workDate);
}

/**
 * Очистка локального кэша при выходе из системы (DECISION-052).
 *
 * Телефон может быть общим, и кэш принадлежит конкретному человеку: аппараты — его зоне
 * ответственности, задачи — лично ему. Без очистки следующий вошедший видит чужой список, пока не
 * отработает обновление каталога, а у администратора в кэше оказываются вообще все задачи системы.
 *
 * Очереди НЕ трогаются намеренно. В outbox лежат неотправленные обслуживания вместе с
 * фотографиями счётчиков — единственный экземпляр этой работы, и стирать его при выходе значило бы
 * терять деньги техника. Он выйдет, войдёт снова и доотправит.
 */
export async function clearCachedCatalog(): Promise<void> {
  const instance = await db();
  for (const store of ['machines', 'toys', 'tasks'] as const) {
    const tx = instance.transaction(store, 'readwrite');
    await tx.store.clear();
    await tx.done;
  }
  await instance.delete('meta', 'machines_synced_at');
}
