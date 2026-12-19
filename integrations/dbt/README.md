# dbt Core: публикация артефактов и мониторинг

Portal не управляет выполнением dbt. Airflow (или другой оркестратор) по-прежнему
вызывает dbt Core в универсальном контейнере. Один контейнер поддерживает разные
проекты и targets. Git остаётся источником кода; Portal — источником истории
фактического выполнения и наблюдаемых версий графа.

## 1. Wrapper контейнера

Скопируйте (или смонтируйте) **оба** файла `dbt.sh` и `dbt_publish.py` в одну
директорию, например `/opt/dbt-wrapper`. Python 3 уже есть в контейнере dbt Core;
дополнительные пакеты Portal не нужны.

```bash
export DBT_ARTIFACT_ROOT=/artifacts
# Если wrapper назван dbt или помещён раньше dbt в PATH, укажите реальный бинарник:
export DBT_EXECUTABLE=/usr/local/bin/dbt
# Необязательно: Git commit фактически развёрнутого проекта (7–64 hex).
export DBT_PROJECT_GIT_COMMIT=0123456789abcdef

/opt/dbt-wrapper/dbt.sh build \
  --project-dir /projects/commercial \
  --profiles-dir /profiles \
  --target prod \
  --select tag:commercial
```

Это прямой вызов исходного CLI с теми же аргументами, рабочим каталогом,
stdout/stderr и кодом завершения. Wrapper не требует новых CLI-аргументов:
`deps`, `test`, `run`, `docs generate` и прочие dbt-команды можно передавать
без изменений. Публикация выполняется только для `build`. Без
`DBT_ARTIFACT_ROOT` скрипт просто запускает исходный dbt.

Wrapper **не** изменяет `target/`, не добавляет `--target-path`, не удаляет и
не переносит partial parse cache. Путь артефактов определяется по
`--project-dir`, `--target-path`, соответствующим переменным окружения и
нетемплейтным значениям dbt_project.yml; по умолчанию это `<project>/target`.
Для нестандартных/шаблонизированных путей задайте стандартный dbt CLI
`--target-path` явно. Для production явно передайте обычный `--target prod`
(или DBT_TARGET). Target также извлекается из run_results и обычного profiles.yml,
если есть; неизвестный target получает `unknown` и не считается prod.
Название проекта определяется из manifest или dbt_project.yml, имена проектов
должны быть уникальны в рамках одного Portal. При раннем отказе без разрешимого
имени проекта публиковать историю под выдуманным именем нельзя.

Если глобальные опции стоят до команды, завершённый build опознаётся через
`run_results.args.which`. Ранний отказ без новых артефактов надёжно записывается
для обычной формы `dbt.sh build ...` (именно её используйте в PROD).
Не задавайте `--no-write-json`, если необходимы подробные результаты.

**Конкурентность:** не запускайте параллельно два dbt процесса, пишущих в один
и тот же target. Это ограничение dbt, а не Portal. Для параллельной сборки
используйте естественно раздельные каталоги разных checkout или стандартный
`--target-path` для каждой параллельной задачи. Оркестратор по-прежнему
отвечает за конкурирующие DWH-записи. Wrapper не блокирует и не сериализует
запуски и не добавляет новых dbt-команд.

## 2. Volume с неизменяемыми публикациями

Подключите общую host directory к dbt-контейнеру на запись и к Portal на чтение
(существующий mount `APP_DWH_DBT_ROOT_HOST` → `APP_DWH_DBT_ROOT`).
Используйте общий UID/group, например shared setgid directory. Файлы публикации
имеют mode 0640, каталоги 0750; доступ к raw JSON ограничьте, так как manifest
может содержать SQL и другую чувствительную metadata.

```text
/artifacts/
  existing-project.json                  # legacy flat manifest поддерживается
  runs/
    commercial/
      prod/
        <UUID>/
          run.json
          manifest.json
          run_results.json
        <UUID>/
          run.json                        # ранний отказ/нет согласованного отчёта
    other_project/
      dev/
        <UUID>/
          run.json
          manifest.json
          run_results.json
```

После завершения build wrapper проверяет, что оба артефакта изменились
относительно начала запуска и содержат совпадающий invocation_id.
Только согласованная пара копируется в отдельный скрытый staging-каталог;
атомарный rename делает её видимой Portal. При раннем отказе, отсутствии
новых JSON или несовпадении invocation_id публикуется только run.json
с `artifact_error` и фактическим exit code dbt. Вчерашний manifest/run_results
не выдаются за сегодняшние. Если dbt вернул 0, но отчёт не получен, код остаётся
0, а пробел телеметрии отражается отдельно. Ошибка volume не приводит к
повторному выполнению уже успешного build: wrapper выдаёт предупреждение и
сохраняет код dbt. SIGKILL, потеря хоста, I/O failure или неизвестный проект
могут оставить запуск без публикации; удобнее контролировать stderr и сами
Airflow task logs.

## 3. Portal: импорт без DWH-запросов

- `APP_PORTAL_STORE=sql`.
- `APP_DWH_DBT_ROOT_HOST` — host directory; `APP_DWH_DBT_ROOT` — путь в Portal.
- При обычном сборе каталога `APP_DWH_LINEAGE_ADAPTERS` оставьте пустым либо
  включите `dbt`.
- Примените Portal Alembic revision `0004_dbt_monitoring` (upgrade head) штатным механизмом
  деплоя (это миграция **служебной БД Portal**, не DWH).
- Сбор истории можно выполнять независимо от основного каталога:

```bash
# Из штатной среды Portal, с теми же env и Python dependencies:
cd backend/core-service
PYTHONPATH=src python -m domains.catalog.collect --dbt-history-only
```

Например, запланируйте эту команду каждую 5-ю минуту в существующем Airflow,
cron или scheduler, с одним экземпляром задачи (max_active_runs=1 или flock).
Она не запускает dbt, не сканирует DWH и не обновляет production Lineage.
На каждом проходе читаются маленькие маркеры сохранённых комплектов;
SQL проверяет только их UUID пакетами по 1000, а большие JSON разбираются
только для ещё не импортированных run_id. Импорт идемпотентен; одновременно
запущенный полный сбор каталога не создаст дубликаты истории. По возможности
разведите расписания полного и лёгкого сборщиков. PARTIAL/FAILED возвращают
ненулевой код импортёра (это состояние импорта, не dbt).

Обычный collection продолжает строить актуальный declared Lineage из
последнего импортированного полного успешного prod build/run; отказавший,
non-prod или неполный запуск не меняет его. Legacy flat manifests и
явные DBT_MANIFESTS сохранены. Граф не доказывает материализацию всех моделей:
`--select` может запускать подмножество. Не удаляйте с volume последний
успешный production-комплект каждого проекта, пока текущий Lineage использует
исходный manifest.

## 4. Модель хранения Portal

| Таблица (sol_dwh_portal) | Гранулярность | Содержимое |
|---|---|---|
| portal_dbt_runs | Один run_id | project, environment, времена, exit code, dbt version, invocation_id, git_commit, elapsed_time, counts, graph_hash, graph_complete, состояние артефактов |
| portal_dbt_node_results | run_id + unique_id | тип ресурса, статус, секунды, число нарушений, реальные timing, thread_id |
| portal_dbt_manifest_snapshots | Один graph_hash на уникальную проекцию в project/target | unique_id → тип, materialization, relation, depends_on |

Hash SHA-256 считается по канонической нормализованной проекции, а не raw
manifest: изменение invocation_id, timestamp, Git commit, SQL, порядка
ключей не создаёт новый снимок, если граф и физические привязки неизменны.
Изменение зависимости, набора ресурсов, materialization или relation
формирует новую версию. Внутри разных project/target графы намеренно независимы.
`manifest_sha256` в run используется для проверки неизменности исходных байтов,
а `graph_hash` — для дедупликации. Исходные SQL, compiled code, dbt из Git,
произвольные adapter_response, сообщения тестов и raw JSON в БД не хранятся.
Reset каталога не удаляет историю.

Read-only API (authenticated):

- GET `/api/v1/dbt/monitoring/overview?days=7&project=...&environment=...` —
  обзор всех project/target, latest import status и выбранный scope performance;
- GET `/api/v1/dbt/monitoring/runs?days=7&offset=0&limit=50` —
  заголовки, total и страницы;
- GET `/api/v1/dbt/monitoring/runs/{run_id}?offset=0&limit=50` —
  заголовок, страница результатов и только относящиеся к ней определения.

UI: Мониторинг → dbt. KPI показывают успех CLI и отдельно неполные публикации,
ошибки моделей и результаты тестов; есть обзор targets, история, детали,
Gantt compile/execute по реально записанным интервалам страницы, таблица до
100 моделей с P95, средним, максимумом, последним временем и числом наблюдений.
P95 вычисляется PostgreSQL percentile_cont по успешным model executions
выбранного scope за период; успешная модель в неуспешном build участвует.
Это не P95 полного build и не доказательство соблюдения SLA.
Окно ограничено 1–90 днями, страницы — максимум 200 строк. UI не читает
артефакты напрямую и не инициирует импорт/выполнение dbt.

## 5. Retention (предложение, не автоматическая политика)

- Raw JSON на volume — технический транспорт/краткий аудит (например, 30–90
  дней); удалять только после подтверждённого успешного импорта, за исключением
  обязательного последнего успешного prod-комплекта каждого проекта.
- Нормализованные runs/results — например, 365 дней по принятой retention policy.
- Graph snapshots — пока на них ссылается хотя бы один run. FK защищает от
  удаления нужной версии, а удаление run каскадно удаляет node results.
- Долгосрочные raw JSON при необходимости можно вынести в отдельно защищённый
  архив. Это не Git backup. Автоматических удалений или архиватора в патче нет.

Импортёр не удаляет файлы и history rows; retention необходимо согласовать с
политикой организации. Не используйте общую файловую очистку до проверки
импорта. Для большого объёма измерьте объём marker scan и P95 query первого
периода, после чего настройте частоту и срок хранения.

## 6. Генерация контрактов и сборка

Патч изменяет только исходники; сгенерированные OpenAPI и TypeScript-клиент
должны быть обновлены в штатной подготовленной среде репозитория **до** сборки:
из корня репозитория:

```bash
(cd infra/scripts && bash export_openapi.sh)
(cd frontend/web && npm run gen-api)
(cd frontend/web && npm run build)
```

Тесты backend в существующей среде (без отдельной установки dbt/DWH для unit):
```bash
cd backend/core-service
PYTHONPATH=. .venv/bin/pytest tests/unit/test_catalog/test_dbt_history.py -v
```

### Единая миграция истории и мониторинга

`0004_dbt_monitoring` следует непосредственно за `0003_atlas_visibility`
и создаёт три таблицы истории в окончательном виде. Отдельная
`0003_dbt_history` не нужна; DDL для старой промежуточной схемы и перенос
данных исключены. Прежние `0002_dbt_enrichment` и `0003_atlas_visibility`
не изменяются.

**Это объединение допускается только до выполнения любой из двух
предварительных миграций истории (`0003_dbt_history` или прежней
merge-версии `0004_dbt_monitoring`) на БД Portal.** Если они уже применялись,
используйте прежнюю последовательность миграций и не подменяйте ревизии.
Перед штатным upgrade head остановите сборщики и сделайте резервную копию
служебной БД Portal. Архивированные raw JSON можно импортировать в новую
схему обычным сборщиком.
