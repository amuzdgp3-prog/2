# Текущее состояние

01.01:145,репетиция6 OK;далее push/прод/API.
docs/operations/closed-cash-expenses-recalculation.md.

31.12:docs/operations/december-cohort-report.md;2отчёта OK.

29.12:docs/operations/service-cost-report.md;числа.

27.12:счётчики144:docs/operations/placement-initial-counters.md;прод/локально OK.
143/38be001,прод OK;локальнаяБД прежняя;139–142 OK.

27.12:частота:docs/operations/price-frequency-report.md;
backups/analyses/price20-frequency-20261227/;БД без правок.

27.12:138/2c55495 OK.

26.12:137/1022b6f OK;docs/operations/next-machine-number.md.

21.12:Vendista135/136:docs/operations/vendista-pulse-audit.md;споры — PROGRESS.

13.12:частота+маршруты/чтение — docs/operations/route-research.md.
backups/analyses/*-20261213/.

12.12:134,iVend без VPN.

09.12:133,497355b/01a0bbf,GitHub/прод/локально;API77/77,память9/9,
web/UI/SQL/HTTPS OK;docs/operations/admin-service-performer.md.

18.12:тарифы,чтение:docs/operations/cash-deficit-research.md.

09.12: DECISION-132,82f7d63,GitHub/прод: связь только08:00–22:30 МСК,без ночи.
22теста/память9/9/сборки/HTTPS/боевой расчёт OK;плитка131 сохранена.

03.12: DECISION-129, журнал:3 визита, нал/безнал рядом, раскрытие по строке.
06e6c09: GitHub,прод/локально; HTTPS OK; тесты8+3,память9/9,UI OK.
Отложено (только пожелания): фильтры даты/аппарата/техника во всей «Проверке»;
скрытие списанных аппаратов и неиспользуемых типов.

02.12: DECISION-128, прод: удалены12 ноябрьских инкассаций, с1.12/нуля.
Бэкап/восстановление/аудит12/тесты15/SQL=API7/HTTPS OK; код0f284f9/1e2ba19.
Метод: docs/operations/cash-collections-reset.md; локальная БД прежняя.

02.12: затраты с прода без SALARY: 31 INSERT локально, 165 зарплат неизменны.
Бэкап/репетиция/БД/API OK. docs/operations/partial-expense-copy.md;
backups/from-prod/expenses-nosalary-20261202/.

02.12: ноябрь110 аппаратов/111 окон iVend, read-only,ID/время/суммы OK;
backups/analyses/november-machine-table-20261202/.

02.12: расчётные минусы/крайние показания: read-only, БД не менялась.
Метод: docs/operations/cash-deficit-research.md. Доказательства:
backups/analyses/cash-deficit-research-20261201/ и endpoint-revenue-20261201/.
Тарифы/передачи требуют первичных оснований; реализация отдельно.

01.12: безнал 830 интервалов/110 аппаратов, тесты4/4; БД без правок.
backups/analyses/cashless-period-november-20261201/.

01.12: игрушка32₽,ноябрь,Pages;БД без правок,сверка/нуль OK.
backups/analyses/soft-toy32-november-20261201/.

01.12:локально снимок17:00 до127;19:49 импорт безнала №127 через прод только
локально;ID/время/суммы/HTTP OK. Откат:
backups/local-restore-20261201-1700/, backups/analyses/machine127-cashless-20261201/.
Прод прежний;iVend локально off;site2-hourly-sync.timer stopped/enabled:
возобновится после перезагрузки/ручного запуска.

01.12: DECISION-127, условные тесты терминалов: прод/локально применены,
аудит716 записей; бэкап, репетиция, сверка и API OK. Метод341872d, тесты7+9.
Доказательства: backups/analyses/testgames-allocation-20261201/.

30.11, вечер: DECISION-126,111 установок:108 совпали,1 объяснён тестами,
1 различие,1 принят по записи. backups/analyses/counter-latest-20261130-evening/;
тесты8+11+7.

30.11, утро: DECISION-124/125, срез11:16:01.423 МСК,223 фото. Уточнения приняты,
все расчётные значения определены,2 остаточных различия. iVend1044/1045 и
закрытый безнал110/110 OK. backups/analyses/counter-revenue-20261130/ —
owner-confirmations.json,visual-reviews.json,final-report.json. №150 без нового
обслуживания; октябрьскую привязку не расширять. Правки прода — отдельное поручение.

30.11:123,c8106c8,бэкапПК22:15,дампы30д+фото;сверка/тесты4/4 OK.
docs/operations/local-backup.md.

29.11: ранний ноябрьский безнал №150 — DECISION-122, 22e7def, прод/локально.
Бэкап/аудит/сверка OK; до следующего обслуживания — открытый интервал.
Приватно: backups/analyses/machine150-november-20261129/.

29.11: безнал/SQL/синхронизация до122 OK, только аналитика:
backups/analyses/cashless-variants-20261129/verified.json.

25.11: терминалы №101–105/сводка — DECISION-121/120, ce567b2/b017949,
GitHub/прод/локально, проверки OK.

24.11: №150,DECISION-118/119:установка/терминал исправлены на проде;
аудит/бэкапы,31 платёж,UNMATCHED0,iVend OK;локально — почасовым снимком.

24.11: фотоADMIN/TECHNICIAN:117,5165380 GitHub/прод/локально,29/29,smoke OK.
FORBIDDEN: «Редактировать»→«Сохранить»; откат в117.

24.11: аудит1,6be7f16,codex/review-stage1-20261124; [карта](../audits/2026-11-24/stage1.md).
Тесты328/332;4 сбоя:day_close3/даты109,expenses XLSX1/assertions;дефекты не доказаны.
СборкиAPI/web,память9/9,OCR4/4,preflight OK; БД изолирована скриптом
scripts/review-isolated-api-tests.py. Чужие README/sync/reports/research исключены.
Далее:бизнес-правила,финсценарии,RBAC,browser offline;гипотезы не считать дефектами.

18–21.11: OCR/превью — DECISION-114–116, прод/локально, проверки OK.
17.11: снимок :00, локально :05, OCR :10 МСК — DECISION-113;
локальный iVend выключен; docs/operations/prod-access.md.
07–14.11: финансы/фото — DECISION-108–112, 9b24ba9.

## Проект и среды

- API: server.ts → routes/ → commands/; domain/, db/migrations.
  PWA: App.tsx/screens, db.ts/sync.ts. README об iVend/тестах устарел:030,api/tests/concurrency.test.ts.
- Windows-копия без .git: сначала LOCAL-README.md; исходники переносить в чистый
  Git checkout. Прод отдельно (077/078); не заменять его compose локальным. Автомиграция прода отключена (DECISION-104): сначала
  привилегированная миграция, затем новый API. Сохранить откат API/web и проверить HTTPS.
- API-тесты пересоздают схему (api/tests/helpers.ts). Перед запуском доказать,
  что это отдельная тестовая БД; порт 55432 сам по себе этого не доказывает.

## Важные правила

- Клешня: игрушки текущего обслуживания —091; ROI/индикатор — база предыдущего
  обслуживания; месячный roi3 — три обслуживания с добором до начала месяца (012/091).
- Счётчик призов не обязателен — DECISION-059 уточняет старые правила.
  Расписание iVend: DECISION-076 уточняет DECISION-032; проверять текущую конфигурацию.
- Бэкапы: DECISION-123 уточняет 088 (Mail.ru → этот ПК); проверять свежий успех.

## Незавершённое

- SSH отложен. Оповещения о сбоях бэкапа ждут решения
  (DECISION-088/104). Ограничения статистики клешни требуют отдельного решения
  (DECISION-091). Старые разборы данных проверять на актуальность перед действием.
- Редизайн ждёт макета (DECISION-095);7ffb8b9 отменён.
  Утверждены только карточка и вкладка аппаратов (099/100).
  Новая вкладка «Фото» отдельно разрешена владельцем (111).
