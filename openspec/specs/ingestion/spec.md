# Наполнение каталога снимками

## Purpose

Коллекторы периодически собирают операционные метаданные DWH, реестра
загрузки и логического хранения, сохраняют канонические снимки и
диагностику. Это позволяет порталу показывать каталог, размеры, lineage
и изменения без metadata-сканирования в момент открытия страницы.
Журнал фактически загруженных файлов (`sys.log_files`) в снимок не
копируется: его читает Portal API постранично.

## Requirements

### Requirement: Снимочный сбор отдельно от чтения API

Коллекторы MUST выполняться вне пользовательского запроса страницы.
Нормальный путь `UI -> Portal API -> Portal DB` MUST NOT запускать
полное сканирование DWH.

Операторский запуск MUST быть доступен через CLI
`python -m domains.catalog.collect` и через `POST /api/v1/collect`,
чтобы Airflow DAG мог инициировать снимочный сбор. Этот путь MUST
запускать полный сбор и MUST NOT вызываться страницами UI.

Коллектор каталога MUST читать PostgreSQL system catalog через
выделенное read-only соединение и MUST NOT выполнять `COUNT(*)` по
крупным таблицам только ради UI.

Коллекторы MUST NOT копировать `sys.log_files` в Portal DB. Фактически
загруженные файлы registry `EXTRACTION_SOURCE` читаются live и
постранично через `GET /api/v1/assets/{asset_id}/loads`.

#### Scenario: Повторный запуск идемпотентен

- GIVEN объект уже есть в Portal DB с тем же каноническим identity
- WHEN коллектор запускается повторно
- THEN новый канонический `Asset` не создаётся только из-за смены
  отображаемого имени
- AND обновляются `last_seen_at` и связанные снимки

### Requirement: Опциональный сброс снимков перед сбором

Сбор MUST поддерживать явный сброс Portal DB перед прогоном. Сброс MUST
удалять только снимки схемы `sol_dwh_portal` и MUST NOT изменять
сканируемый DWH.

Сброс MUST включаться флагом `--reset`, полем `reset` в
`POST /api/v1/collect` или `APP_PORTAL_RESET_ON_COLLECT=true` и MUST
быть выключен по умолчанию.

#### Scenario: Collect с --reset очищает старый lineage

- GIVEN в Portal DB остались `DATA_SOURCE` от предыдущего адаптера
- WHEN запускается `python -m domains.catalog.collect --reset`
- THEN предыдущие снимки удалены до нового прогона
- AND новый прогон записывает только текущие адаптеры

### Requirement: Канонические identity

Коллекторы MUST использовать устойчивые identity:

- база PostgreSQL: provider + connection identity + имя базы;
- схема: актив базы + имя схемы;
- таблица/представление: актив схемы + имя объекта;
- extraction source: `sys.data_extraction_sources.id`;
- data source из реестра: `sys.data_source_items.id`;
- process из реестра: id источника извлечения + стабильный ключ handler;
- process из Airflow: модуль файла с конструктором `DAG(...)` относительно корня DAG;
- extraction source из Airflow: `airflow:{dag_id}` или модуль, если `dag_id` не найден;
- storage location: нормализованный дескриптор расположения.

Секреты, credentials и host-specific детали MUST NOT сохраняться в
Portal DB.

#### Scenario: Storage options без секретов

- GIVEN `storage_options` содержит путь и credentials
- WHEN коллектор материализует `STORAGE_LOCATION`
- THEN в атрибутах остаётся логический `path` и шаблоны
- AND credentials отсутствуют

### Requirement: Lineage собирается независимыми адаптерами

Коллекторы lineage MUST запускаться как независимые адаптеры после
каталожного снимка. Отказ или пропуск одного адаптера MUST NOT отменять
остальные адаптеры и MUST NOT скрывать каталог.

Встроенные адаптеры:

```text
postgres_sql
extraction_registry
python_modules
airflow_dags
```

Список адаптеров MUST задаваться конфигурацией. Если список не задан,
MUST использоваться перечисленные встроенные имена. `airflow_dags` и
`python_modules` без своих корней MUST завершаться `SUCCESS` со
`skipped`, а не исключаться из пайплайна молча без записи статуса.

Дополнительный адаптер MUST загружаться по спецификации `module:Class`
без исполнения DAG/loader-кода и без изменения канонической модели.
Неизвестный или неконструируемый адаптер MUST давать локализованный
`FAILED` своего прогона и MUST NOT останавливать остальные.

Каждый адаптер MUST писать отдельный `collection-status` с именем
адаптера. Пропуск из-за отсутствующего источника MUST быть `SUCCESS` с
явным `skipped` в details, а не `FAILED`.

#### Scenario: Реестр извлечения отсутствует, каталог успешен

- GIVEN в целевой БД нет `sys.data_extraction_sources`
- AND каталожный коллектор завершился успешно
- WHEN запускается ежедневный сбор
- THEN адаптер `extraction_registry` завершается `SUCCESS` со `skipped`
- AND адаптер `postgres_sql` всё равно выполняется
- AND объекты каталога остаются доступны для чтения

#### Scenario: Плагин module:Class подключается

- GIVEN в конфигурации указан адаптер `package.module:ClassName`
- AND класс реализует контракт адаптера lineage
- WHEN запускается ежедневный сбор
- THEN этот адаптер выполняется вместе со встроенными
- AND его ошибки не отменяют прогон `postgres_sql`

### Requirement: SQL lineage между tables и views

Адаптер `postgres_sql` MUST восстанавливать рёбра `DERIVED_FROM` из
системного каталога PostgreSQL для `VIEW` и `MATERIALIZED_VIEW` на
таблицы, представления и материализованные представления, от которых
они зависят.

Рёбра MUST резолвиться к уже снятым каталожным объектам. Нерешённая
зависимость MUST сохраняться как unresolved reference и диагностика
адаптера, а не валить прогон.

`PROCESS` MUST NOT создаваться этим адаптером. `CONTAINS` /
`BELONGS_TO` MUST NOT считаться результатом этого адаптера.

#### Scenario: Представление зависит от таблицы

- GIVEN в каталоге есть таблица `dwh.raw.ice_brent`
- AND представление `dwh.raw.v_ice_brent_latest` зависит от неё в
  PostgreSQL
- WHEN выполняется адаптер `postgres_sql`
- THEN между ними есть ребро `DERIVED_FROM`
- AND `GET /api/v1/assets/{view}/lineage` возвращает оба узла

#### Scenario: База без extraction sources показывает только SQL lineage

- GIVEN `sys.data_extraction_sources` отсутствует
- AND в каталоге есть table→view зависимость
- WHEN клиент запрашивает lineage представления
- THEN в ответе есть SQL-рёбра `DERIVED_FROM`
- AND узлов `EXTRACTION_SOURCE` нет

### Requirement: Source-to-DWH lineage из реестра извлечения

Если `sys.data_extraction_sources` присутствует, адаптер
`extraction_registry` MUST восстанавливать цепочку:

```text
DATA_SOURCE -> EXTRACTION_SOURCE -> STORAGE_LOCATION -> PROCESS
```

`load_options.handlers[]` MUST порождать `PROCESS` для `PythonV0`,
`Python` и `RestApi`.

Для `Python` / `PythonV0` адаптер MUST NOT вызывать `get_metadata()`
и MUST NOT импортировать модуль лоадера. PROCESS MUST сохранять
`attributes.module` и получать `metadata_status=DEFERRED` и
`lineage_status=UNRESOLVED`, пока цели записи не допишет адаптер
`python_modules` (или пока оператор не смонтирует корень).

Для `RestApi` MUST вызываться `GET {url_path}/metadata` без runtime
payload; `writes_to` из REST MUST резолвиться по снимку каталога как
раньше.

Нерешённая цель MUST сохраняться как unresolved reference и
диагностика, а не валить весь прогон.

Если таблицы `sys.data_extraction_sources` нет, адаптер MUST пропустить
прогон (`SUCCESS` + `skipped`) и MUST NOT удалять SQL-, Python-module-
или Airflow-рёбра других адаптеров.

#### Scenario: Python handler без исполнения модуля

- GIVEN Python handler с `module=company.loaders.brent`
- WHEN коллектор `extraction_registry` обрабатывает handler
- THEN PROCESS создаётся
- AND `metadata_status=DEFERRED`, `lineage_status=UNRESOLVED`
- AND модуль не импортируется
- AND глобальный отказ прогона не происходит

#### Scenario: REST metadata недоступен

- GIVEN `GET {url_path}/metadata` не отвечает
- WHEN коллектор обрабатывает RestApi handler
- THEN создаётся диагностика по процессу
- AND ранее валидный lineage сохраняется, пока политика stale не скажет иное
- AND остальной каталог остаётся доступен

#### Scenario: Реестр извлечения отсутствует

- GIVEN целевая БД не содержит `sys.data_extraction_sources`
- WHEN адаптер `extraction_registry` запускается
- THEN статус прогона `SUCCESS` со `skipped`
- AND остальные адаптеры lineage продолжают работу

### Requirement: Python module lineage из отдельных корней исходников

Адаптер `python_modules` MUST сканировать локальные корни
`APP_DWH_PYTHON_MODULES_ROOT` через синтаксический разбор (`ast`) и
MUST NOT импортировать и MUST NOT исполнять код loader-модулей.

Настройка MUST сохранять имя и строковый тип и MUST принимать произвольное
количество корней, разделённых `;`. Пробелы вокруг компонентов MUST удаляться,
пустые компоненты MUST игнорироваться, а корни MUST дедуплицироваться по
разрешённому физическому пути, включая нормализованные пути и symlink aliases.
Один путь MUST сохранять обратную совместимость. Недоступный корень MUST давать
диагностику без абсолютного пути сервера и MUST NOT мешать доступным корням.
Если доступных корней нет, адаптер MUST завершаться `SUCCESS` + `skipped`.

Корни MUST быть отдельными от `APP_DWH_AIRFLOW_DAGS_ROOT`. Адаптер
MUST NOT читать Airflow DAG root для резолва registry PROCESS.

Адаптер MUST брать уже существующие `PROCESS` с
`source_provider=extraction_registry` и `handler_type` в
`Python` / `PythonV0`, у которых задан `attributes.module`.
Адаптер MUST NOT создавать новый `PROCESS` или `EXTRACTION_SOURCE`.

По dotted `module` адаптер MUST искать файл во всех настроенных корнях
(`a.b.c` → `a/b/c.py` или пакет с `__init__.py`) и восстанавливать `WRITES_TO`
при свидетельстве записи и идентичности таблицы. Несколько разных физических
кандидатов входного модуля MUST давать `MODULE_AMBIGUOUS`, без выбора первого
и без новых целей записи. Повторное достижение того же физического файла MUST
NOT считаться неоднозначностью.

Абсолютные зависимости MUST использовать тот же поиск по всем корням и MUST
отклонять неоднозначные модули, включая совпадающие имена обычных родительских
пакетов: уникальный дочерний модуль MUST NOT молча объединять такие пакеты.
Неоднозначная зависимость MUST давать диагностику и MUST NOT предоставлять
значения, writers или storage paths; независимые подтверждённые записи MAY
сохраняться как partial lineage. Относительные импорты MUST оставаться в
объявляющем пакете/корне и MUST NOT искать одноимённую замену в другом корне.
При вложенных корнях owning root MUST быть наиболее специфичным содержащим
корнем. Каждый кандидат MUST оставаться внутри своего корня после разрешения
symlink; выход за границу MUST NOT разрешаться даже в другой настроенный корень.

Provenance в существующих `source_files`, `write_evidence` и диагностике MUST
использовать относительные POSIX-пути. Для нескольких доступных корней MUST
добавляться метка `root_N/` по порядку нормализованных уникальных доступных
корней; для одного корня формат MUST оставаться прежним. Абсолютные пути
исходников сервера MUST NOT сохраняться в Portal DB. Эти метки MUST NOT менять
identity registry PROCESS. Storage closure в режиме `code` MUST применять тот
же ambiguity-safe resolver и изолировать граф/константы каждого процесса.

Режим сопоставления MUST задаваться
`APP_DWH_PYTHON_MODULES_LINEAGE_MODE` со значениями `catalog` (по
умолчанию) и `code`, с семантикой, аналогичной
`APP_DWH_AIRFLOW_LINEAGE_MODE`.

Отсутствие корня MUST быть пропуском адаптера (`SUCCESS` + `skipped`),
не `FAILED`. Отсутствие файла модуля под корнем MUST оставлять
PROCESS видимым, писать диагностику на PROCESS и MUST NOT валить
прогон.

#### Scenario: Registry PROCESS получает WRITES_TO из AST модулей

- GIVEN `APP_DWH_PYTHON_MODULES_ROOT` указывает на дерево с модулем
  `loaders.ice_brent`
- AND registry создал PROCESS с `module=loaders.ice_brent`
- AND в модуле есть свидетельство записи в `raw.ice_brent`
- AND таблица есть в снимке каталога
- WHEN выполняется адаптер `python_modules` в режиме `catalog`
- THEN у того же PROCESS есть ребро `WRITES_TO` на таблицу
- AND новый PROCESS не создаётся

#### Scenario: Корень модулей не задан

- GIVEN `APP_DWH_PYTHON_MODULES_ROOT` пуст
- WHEN выполняется адаптер `python_modules`
- THEN статус прогона `SUCCESS` со `skipped`
- AND рёбра registry PROCESS не меняются этим адаптером

#### Scenario: Модуль в пятом корне и повторные компоненты

- GIVEN строка настройки содержит пять корней, пробелы, пустые и повторные компоненты
- AND входной модуль существует только в пятом уникальном доступном корне
- WHEN выполняется адаптер `python_modules`
- THEN модуль найден, а provenance использует `root_5/` без абсолютного пути
- AND повторные компоненты не создают неоднозначность

#### Scenario: Неоднозначные входной модуль или абсолютная зависимость

- GIVEN одно абсолютное имя модуля соответствует разным файлам в двух корнях
- WHEN это имя используется как registry module или абсолютная зависимость
- THEN выдаётся `MODULE_AMBIGUOUS` без выбора по порядку корней
- AND неоднозначный модуль не предоставляет новых целей записи или storage paths

#### Scenario: Уникальная зависимость из другого корня

- GIVEN входной модуль находится в одном корне, а импортированный helper только в другом
- WHEN абсолютный импорт достигает helper с подтверждённой записью
- THEN цель сохраняется на том же PROCESS с provenance корня helper
- AND относительный импорт не подменяется одноимённым модулем другого корня

### Requirement: Source-aware Python loader TABLE lineage

Registry MUST сохранять безопасный идентификатор `entry_point` на существующем
PROCESS без изменения его identity и без копирования произвольных handler
options. Некорректный явно заданный идентификатор MUST NOT включать неявный
выбор другого загрузчика.

Python-адаптер MUST начинать анализ с настроенного класса или callable.
Для класса MUST использоваться `load_file`, включая наследование и вызовы
`cls` / `self` / `super`. Для callable MUST анализироваться его тело и
достижимые локальные помощники. Без `entry_point` MAY выбираться единственный
класс с доступным локальным `load_file`; если таких классов нет, MAY выбираться
единственная функция верхнего уровня. Неоднозначность или отсутствие entry
point MUST давать диагностику, а не объединение соседних загрузчиков.

Резолв MUST учитывать пространство имён модуля, import aliases, относительные
и транзитивные импорты, известные литералы, tuple assignments, schema dictionaries,
их `get`/subscript и наследуемые ORM-атрибуты. Известные значения MUST
передаваться через локальные присваивания, реальные сигнатуры помощников,
возвращаемые значения и конечные циклы по dict/tuple. Неизвестные runtime-значения
MUST NOT угадываться. Все файлы MUST оставаться внутри настроенных Python roots;
недостающие модули MUST NOT искаться в независимом Airflow root.

Имена таблиц и схем MAY определяться в импортированных соседних сущностях,
базовых классах, объектах конфигурации, конструкторах, статически разрешимых
properties и ORM metadata. Резолв MUST учитывать порядок определений, области
видимости, наследование C3 и фактический receiver. Неизвестное переопределение
MUST NOT подменяться значением базового класса. Объявление таблицы само по себе
MUST NOT считаться записью.

Анализ MUST иметь конечные бюджеты числа модулей, размера файлов/AST, шагов,
глубины, вызовов и итераций. Циклы вызовов/резолва, превышение бюджета,
недоступные исходники и неизвестная идентичность цели записи MUST давать
диагностику без исполнения исходников и без отказа всего прогона.

Адаптер MUST собирать все независимо подтверждённые достижимые TABLE-цели:
`to_sql`, DML SQL, переданный в вызов исполнения, и распознанные ORM-записи.
Поддерживаемые операции включают SQLAlchemy Core/ORM DML, pandas `to_sql`,
PostgreSQL driver execution и COPY FROM. COPY TO, чтение, SQL-комментарии и
строковые литералы внутри SQL MUST NOT создавать цели записи. Статически
разрешимые SQL/Identifier expressions MAY определять цель. Для ORM session
операций MUST учитываться происхождение receiver, а не имя переменной.
Совместимые синтаксические паттерны `to_sql` и исполнения распознанного DML
MAY сохраняться при неизвестном типе receiver; runtime-успех не гарантируется.
Локальные wrappers MUST анализироваться по исходникам, а не по предположению
о позициях аргументов или имени функции. Неиспользованные SQL-строки, docstrings,
ORM-декларации/чтение, неисполненные insert-конструкции и соседние загрузчики
MUST NOT сами создавать `WRITES_TO`. Для подтверждённых целей MUST сохраняться
относительный файл, строка и pattern в атрибутах PROCESS.

Schema-qualified цель MUST сопоставляться только по schema+name, без fallback
на одноимённую таблицу другой схемы. Unqualified цель MUST требовать уникального
имени. В `catalog` отсутствующая/неоднозначная цель MUST оставаться диагностикой;
в `code` MUST сохраняться существующая материализация unresolved TABLE.
Неопределённость наряду с подтверждёнными записями MUST отражаться как partial
lineage. Эта логика MUST NOT изменять PostgreSQL view dependencies,
`dependent_matviews`, Airflow inference или публичную HTTP shape.

#### Scenario: Выбранный subclass пишет несколько таблиц через помощники

- GIVEN выбран класс загрузчика с импортированной ORM-метаинформацией
- AND наследуемый writer и локальный helper пишут разные таблицы
- WHEN выполняется Python-адаптер
- THEN все подтверждённые TABLE-цели привязаны к тому же registry PROCESS
- AND sibling loaders и модели, используемые только для чтения, исключены
- AND provenance содержит относительный файл, строку и pattern записи

#### Scenario: Конечная конфигурация нескольких таблиц

- GIVEN выбранный loader перебирает литеральный dict с schema/table tuples
- WHEN значения через unpacking и helper parameters достигают `to_sql`
- THEN каждая подтверждённая цель сохраняется
- AND runtime-dependent значения остаются диагностикой без угадывания

#### Scenario: Несовпадение явно указанной схемы

- GIVEN подтверждена запись в `inbox.measurements`
- AND в каталоге есть только `other.measurements`
- WHEN выполняется сопоставление
- THEN режим `catalog` не создаёт ребро на другую схему
- AND режим `code` создаёт unresolved TABLE для `inbox.measurements`

### Requirement: Обратная цепочка из исходников Airflow

Адаптер `airflow_dags` MUST сканировать локальный корень исходников DAG
через синтаксический разбор (`ast`) и MUST NOT импортировать и MUST NOT
исполнять Python DAG. Неразбираемый файл MUST пропускаться.

Адаптер MUST начинать с модулей, где есть конструктор `DAG(...)` /
`@dag(...)`, и MUST строить замыкание локальных импортов под корнем
DAG (`dags.*` относительно корня, относительные импорты). Импорты
`airflow` / `plugins` / `shared` и сторонних пакетов MUST NOT
входить в замыкание. Соседний файл MUST учитываться только если DAG
(прямо или транзитивно) его импортирует.

`PROCESS` MUST называться по модулю файла с конструктором DAG
относительно корня. `EXTRACTION_SOURCE` MUST брать `description` из
`DAG(...)`, если он есть, и MUST иметь `EXTRACTS_TO` на `PROCESS`.

Режим сопоставления целей `WRITES_TO` MUST задаваться
`APP_DWH_AIRFLOW_LINEAGE_MODE`, CLI `--airflow-lineage-mode` или
полем `airflow_lineage_mode` в `POST /api/v1/collect`. Допустимые
значения:

```text
catalog
code
```

По умолчанию MUST быть `catalog`. Неизвестный режим MUST
отклоняться на границе конфигурации или HTTP.

В режиме `catalog` таблица MUST попадать в `WRITES_TO` только если она
уже есть в снимке каталога (уникальное совпадение schema+name или
уникальное имя) и в замыкании DAG есть свидетельство записи.
Отсутствие таблицы в снимке MUST пропускать этот DAG, а не создавать
узел.

В режиме `code` адаптер MUST материализовать цель из исходников DAG даже
если таблицы нет в снимке каталога: при уникальном совпадении MUST
использовать каталожный объект, иначе MUST создать unresolved `TABLE`.
Адаптер MUST NOT запрашивать сканируемый DWH, чтобы решить, существует
ли таблица.

Объекты, которые адаптер создаёт или обновляет, MUST получать атрибут
`source_files` — относительные пути файлов в корне DAG, из которых
объект разобран. Это MUST относиться к `PROCESS`, `EXTRACTION_SOURCE`,
unresolved `TABLE` и `STORAGE_LOCATION`.

В режиме `code` path-литералы в замыкании импортов MUST материализоваться
как `STORAGE_LOCATION` только если это landing/object-store путь
(`s3://`, `/data/...`, Windows-путь с landing/airflow_files), а не
веб-ресурс (`/Content/img/...`, `/static/...`, `.png`/`.css`/`.js` на
POSIX-пути). Такой `STORAGE_LOCATION` MUST порождаться из
`EXTRACTION_SOURCE` (`EXTRACTS_TO`) и MUST NOT быть корневым родителем
цепочки. `PROCESS` MAY иметь `READS_FROM` на эту локацию. Неимпортированный
соседний файл MUST NOT порождать `STORAGE_LOCATION`. Блок
`if __name__ == "__main__"` MUST игнорироваться целиком: пути, SQL и
прочие объекты внутри него MUST NOT попадать в каталог.
HTTP-константы MUST NOT становиться `DATA_SOURCE`.

В режиме `catalog` адаптер MUST NOT создавать `DATA_SOURCE` и MUST NOT
создавать `STORAGE_LOCATION`. Цепочка Airflow MUST быть:

```text
EXTRACTION_SOURCE -> PROCESS -> TABLE
```

В режиме `code` цепочка MAY включать storage:

```text
EXTRACTION_SOURCE -> STORAGE_LOCATION
EXTRACTION_SOURCE -> PROCESS -> TABLE
PROCESS -> STORAGE_LOCATION
```

В обоих режимах таблица MUST попадать в `WRITES_TO` только если в
замыкании DAG есть и идентичность таблицы, и свидетельство записи.
Идентичность MAY браться из:

- `__tablename__` / `__table_args__['schema']` SQLAlchemy-класса
  (в том числе из констант модуля);
- `DbModelAdapter(..., table, schema)`;
- аргументов `schema=` / `table=` / `tablename=` / `name=` у
  `insert_to_db`, `to_sql`, `CSVtoPostgresUpsert` и родственных вызовов;
- SQL `INSERT INTO` / `UPDATE` / `MERGE` `schema.table`.

Свидетельство записи MUST быть вызовом `INSERT`/`UPDATE` SQL,
`postgresql.insert` / `on_conflict_do_update`, `session.merge` /
`session.add`, `upsert` / `upsert_db` / `insert_to_db` /
`insert_values_to_db` / `to_sql` / `CSVtoPostgresUpsert` в том же
замыкании. Упоминание таблицы в `SELECT` или в модуле без записи
MUST NOT создавать `WRITES_TO`. HTTP-константы в `scrapers/` MUST NOT
становиться `DATA_SOURCE`.

Адаптер MUST NOT создавать `DATA_SOURCE`. В режиме `catalog` адаптер
MUST NOT создавать `STORAGE_LOCATION`.

Рёбра `VIEW` / `MATERIALIZED_VIEW` `DERIVED_FROM` таблицу MUST писать
адаптер `postgres_sql`. Вместе адаптеры MUST образовывать:

```text
EXTRACTION_SOURCE -> PROCESS -> TABLE -> VIEW
```

Несколько DAG на одну таблицу MUST сохраняться как несколько
процессов. Отсутствие корня исходников MUST быть пропуском адаптера,
не `FAILED`.

#### Scenario: Имя модуля DAG становится PROCESS

- GIVEN каталог содержит таблицу `raw.ice_brent`
- AND файл `load_platts_egd.py` содержит `DAG(dag_id="load_platts_egd",
  description="Загрузка Platts")` и запись в `raw.ice_brent`
- WHEN выполняется адаптер `airflow_dags`
- THEN создаётся `PROCESS` с именем `load_platts_egd`
- AND создаётся `EXTRACTION_SOURCE` с description «Загрузка Platts»
- AND есть ребро `EXTRACTS_TO` на процесс и `WRITES_TO` на таблицу
- AND `DATA_SOURCE` и `STORAGE_LOCATION` не создаются

#### Scenario: DAG импортирует scraper и модуль записи

- GIVEN DAG уровнем выше импортирует `scrapers.fetch.get_online_data`
  с HTTP-константой и отдельно `db_models` с `__tablename__` и
  `insert`/`upsert`
- WHEN выполняется адаптер `airflow_dags`
- THEN `PROCESS` — модуль DAG
- AND `WRITES_TO` указывает на таблицу из `db_models`
- AND HTTP из scraper не становится `DATA_SOURCE`

#### Scenario: SELECT без записи не создаёт lineage

- GIVEN DAG содержит `SELECT ... FROM raw.ice_brent` и не содержит
  команд записи
- WHEN выполняется адаптер
- THEN ребра `WRITES_TO` нет

#### Scenario: Режим catalog не создаёт таблицу вне снимка

- GIVEN режим `catalog`
- AND DAG пишет в `src_gassco.gassco_flows`
- AND этой таблицы нет в снимке каталога
- WHEN выполняется адаптер `airflow_dags`
- THEN `PROCESS` и `WRITES_TO` для этого DAG не создаются

#### Scenario: Режим code материализует unresolved цель

- GIVEN режим `code`
- AND DAG содержит `INSERT INTO src_gassco.gassco_flows`
- AND этой таблицы нет в снимке каталога
- WHEN выполняется адаптер `airflow_dags`
- THEN создаётся `PROCESS` и unresolved `TABLE`
- AND есть ребро `WRITES_TO` на эту цель
- AND у `PROCESS` и таблицы в `source_files` есть файл DAG

#### Scenario: Пути в DAG не становятся storage

- GIVEN DAG пишет в таблицу
- AND соседний неимпортируемый `paths.py` содержит
  `"/data/landing/platts/egd"`
- WHEN выполняется адаптер `airflow_dags`
- THEN `STORAGE_LOCATION` не создаётся
- AND цепочка остаётся `EXTRACTION_SOURCE -> PROCESS -> TABLE`

#### Scenario: Режим code ставит source_files на storage

- GIVEN режим `code`
- AND DAG импортирует `paths.py` с `LANDING = "/data/landing/platts/egd"`
- AND в замыкании есть запись в таблицу
- WHEN выполняется адаптер `airflow_dags`
- THEN создаётся `STORAGE_LOCATION` для этого пути
- AND `source_files` содержит `paths.py`
- AND `EXTRACTION_SOURCE` имеет `EXTRACTS_TO` на storage
- AND есть ребро `READS_FROM` от процесса

#### Scenario: Блок __main__ не порождает объекты

- GIVEN режим `code`
- AND после `if __name__ == "__main__"` есть `/data/landing/x` и `INSERT`
- AND вне блока есть запись в другую таблицу
- WHEN выполняется адаптер
- THEN объекты из `__main__` не создаются

#### Scenario: Веб-путь не становится STORAGE_LOCATION

- GIVEN режим `code`
- AND в DAG есть `"/Content/img/word.png"`
- WHEN выполняется адаптер
- THEN `STORAGE_LOCATION` для этого пути нет

#### Scenario: Корень DAG не задан

- GIVEN `airflow_dags` включён, но корень исходников пуст или отсутствует
- WHEN выполняется адаптер
- THEN прогон `SUCCESS` со `skipped`
- AND каталог и SQL lineage остаются доступны

### Requirement: HTTP-запуск снимочного сбора

`POST /api/v1/collect` MUST запускать ту же последовательность сборщиков,
что и CLI. Запрос MUST принимать:

```text
reset
airflow_lineage_mode
```

Флаги MUST приниматься как query-параметры и как JSON-тело. Если поле
задано в теле, оно MUST иметь приоритет над query. Опущенный
`airflow_lineage_mode` MUST брать значение из
`APP_DWH_AIRFLOW_LINEAGE_MODE`.

Опциональный список `schemas` MUST ограничивать чтение каталога
PostgreSQL (схемы, отношения, колонки, `pg_*_relation_size` и SQL
lineage view/matview) этими именами `pg_namespace`. Опущенный или пустой
список MUST означать все пользовательские схемы. Имя, которого нет среди
пользовательских схем, MUST завершать прогон каталога `FAILED` до
`mark_missing_as_deleted` и до запросов размера отношений.

Без reset удаление MUST ограничиваться успешно полностью проверенными
схемами конкретного подключения и БД. Вне охвата сохраняются объекты,
связи и last_seen, без повторных или ложных событий изменений.
`auto_collect_dependencies` (query или JSON, CLI `--auto-collect-dependencies`,
по умолчанию false) при true расширяет этот фильтр только подтверждёнными
источниками PostgreSQL view/matview рекурсивно с защитой от циклов.
Включаются их схемы, колонки, размеры, оценки строк и зависимости, но не
соседи или цели DAG. Частичный сбор MUST NOT удалять соседей.
Независимо от флага подтверждённые связи unresolved MUST переноситься
на физическую таблицу, view или matview без изменения её ID и типа,
с сохранением направления и провайдера, без дублей и осиротевших узлов.
Для PG обязательны подключение, БД, схема и имя; для Python/Airflow —
единственное совпадение схемы и имени, без подмены БД подключением.

Ответ MUST содержать применённые `reset`, `airflow_lineage_mode` и
`schemas` (`null`, если фильтр не задан), сводку прогонов по имени
коллектора и `failed`. HTTP-статус MUST быть
`200`, если ни один коллектор не `FAILED`, и `500`, если хотя бы один
прогон `FAILED`. Страницы UI MUST NOT вызывать этот метод.

#### Scenario: DAG запускает collect в режиме code

- GIVEN оператор вызывает `POST /api/v1/collect` с
  `airflow_lineage_mode=code` и `reset=true`
- WHEN сбор завершается без `FAILED`
- THEN ответ `200` содержит `airflow_lineage_mode=code` и `reset=true`
- AND снимки собраны в выбранном режиме

#### Scenario: Охват схем наращивается в одном запросе

- GIVEN предыдущий collect с `schemas=raw` записал объекты `raw`
- WHEN следующий collect вызывается с `schemas=raw,core`
- THEN объекты `raw` остаются активными
- AND объекты `core` добавляются
- AND запросы размера отношений не читают прочие пользовательские схемы

#### Scenario: Схема вне списка сохраняется

- GIVEN в Portal DB активны объекты схем `raw` и `core`
- WHEN collect вызывается с `schemas=core`
- THEN объекты `raw` сохраняются без обновления last_seen
- AND объекты `core` остаются активными

#### Scenario: Неизвестная схема не стирает снимок

- GIVEN в Portal DB есть активный каталог
- WHEN collect вызывается с именем схемы, которого нет в DWH
- THEN прогон каталога `FAILED` с сообщением, что схема не найдена
- AND предыдущие активные объекты не soft-delete

#### Scenario: Отказ коллектора виден DAG

- GIVEN хотя бы один коллектор завершился `FAILED`
- WHEN DAG вызывает `POST /api/v1/collect`
- THEN HTTP-статус `500`
- AND тело содержит сводку прогонов

### Requirement: Атомарная публикация обычного сбора

При сборе без сброса в SQL-хранилище изменения данных портала и статусы прогонов
MUST публиковаться одной транзакцией Portal DB. Каждый этап сбора MUST выполняться
в отдельной точке сохранения этой транзакции. Чтение DWH не входит в транзакцию
Portal DB и не должно изменять данные DWH. Поведение сбора со сбросом не меняется.

#### Scenario: Сбой одного этапа не отменяет успешные этапы

- GIVEN обычный сбор запущен без сброса в SQL-хранилище
- WHEN этап возвращает `FAILED` после записи части результата
- THEN записи этого этапа откатываются до точки сохранения
- AND остальные этапы могут продолжить работу
- AND при успешной фиксации публикуются данные остальных этапов и статус `FAILED` сбойного этапа
- AND существующий статус `PARTIAL` сам по себе не вызывает откат этапа

#### Scenario: Прерывание всего сбора до фиксации

- GIVEN обычный сбор уже выполнил один или несколько этапов
- WHEN весь запуск прерывается до фиксации транзакции Portal DB
- THEN ни данные, ни статусы этого запуска не публикуются
- AND предыдущие опубликованные данные остаются доступными

### Requirement: Обогащение физических объектов по манифестам dbt

При заданном `APP_DWH_DBT_ROOT` или `APP_DWH_DBT_MANIFESTS` адаптер `dbt` MUST добавляться после
стандартных адаптеров. Если `APP_DWH_LINEAGE_ADAPTERS` задан явно, импорт
MUST выполняться только при наличии `dbt` в списке. Без настроенных файлов
явно выбранный адаптер MUST сообщать `SUCCESS` со `skipped`.

При `APP_DWH_DBT_ROOT` сборщик MUST при каждом запуске читать обычные файлы
с расширением `.json` непосредственно в каталоге, без подкаталогов, скрытых
файлов и символических ссылок. Имя проекта MUST браться из `metadata.project_name`,
а окружение — `prod`. Файлы одного проекта при дублировании MUST пропускаться
с ошибкой без изменения прежних данных; другие проекты обрабатываются независимо.
Пустой каталог MUST давать `skipped`. Явный список и каталог взаимоисключающие.

#### Scenario: Публикация нового проекта без изменения настроек

- GIVEN в каталоге есть один манифест и успешно прошёл сбор
- WHEN оператор добавляет второй JSON с другим проектом
- THEN следующий сбор импортирует оба проекта без изменения конфигурации

### Requirement: Явные цели и правила привязки dbt

Альтернативная настройка `APP_DWH_DBT_MANIFESTS` содержит JSON-массив записей `project`, `environment`, `path`.
Пара проекта и окружения MUST быть уникальной. Каждый элемент указывает на
полный локальный артефакт одного целевого окружения; имя проекта MUST совпадать
с `metadata.project_name`. Окружение задаёт оператор. Файлы MUST обрабатываться
последовательно, с отдельным статусом для каждой пары, без исполнения dbt или SQL
проекта и без сохранения исходного манифеста, SQL и локальных путей.

Ресурсы `model`, `snapshot`, `seed`, `source` MUST привязываться только к
однозначно найденным активным физическим объектам PostgreSQL по подключению,
базе, схеме и фактическому имени (`alias` или `identifier`, иначе `name`).
Неразрешённые ресурсы MUST учитываться в счётчике без создания объектов.
Для `model` и `snapshot` зависимости `depends_on.nodes` MUST давать рёбра
`DERIVED_FROM` от результата к входу, сворачивая только `ephemeral`.
Данные PostgreSQL MUST NOT заменяться данными dbt.

Успешный импорт MUST атомарно заменять привязки и подтверждения лишь текущей
пары. Повторное подтверждение MUST NOT дублировать ребро. Удаление последнего
подтверждения dbt MUST NOT удалять связь другого поставщика. Отсутствие пары
в конфигурации не является командой удаления. Нечитаемый, циклический, пустой
или не имеющий физических совпадений манифест MUST давать `FAILED` без замены
прошлого результата этой пары.

#### Scenario: Два проекта подтверждают одну зависимость

- GIVEN два проекта подтверждают зависимость одной витрины от одной таблицы
- WHEN первый проект убирает зависимость, а файл второго повреждён
- THEN второе подтверждение и единственное ребро остаются в каталоге
- AND первый проект получает `SUCCESS`, а второй `FAILED`

#### Scenario: Промежуточный расчёт без таблицы

- GIVEN модель витрины зависит от `ephemeral`, читающей физический источник
- WHEN импорт успешно завершается
- THEN витрина получает `DERIVED_FROM` к источнику без дополнительного объекта

### Requirement: Прореживание истории снимков

После успешного сбора каталога и сравнения структуры, если ни один этап не завершился
ошибкой, система MUST автоматически прореживать только историю снимков объектов
портала. Для каждой пары объект/календарный месяц MUST сохраняться последний
снимок (при равном времени — с наибольшим идентификатором). Все снимки MUST
сохраняться включительно по соответствующее число следующего месяца по Москве;
если такого числа нет — по последний день следующего месяца. Журнал изменений
и данные DWH не затрагиваются. При пропуске каталога или ошибке этапа удаление
MUST NOT выполняться.

Каждый завершённый запуск MUST записывать в лог число удалённых снимков и прогноз
по имеющимся данным: ближайшую будущую дату удаления при успешном ежедневном
сборе, даты снимков, число снимков и объектов либо отсутствие кандидатов.

#### Scenario: Месяц включительно

- GIVEN для одного объекта есть снимки от 10 и 30 ноября
- WHEN сбор завершается 10 декабря по Москве
- THEN оба снимка остаются, а прогноз указывает удаление снимка от 10 ноября с 11 декабря
- AND успешный сбор 11 декабря удаляет только снимок от 10 ноября

#### Scenario: Короткий февраль

- GIVEN есть два снимка одного объекта от 31 января
- WHEN наступает 1 марта и сбор завершается успешно
- THEN остаётся последний январский снимок

### Requirement: Изменения структуры

После каталожного прогона система MUST сравнивать нормализованный
`structure_hash` двух новейших снимков объекта и создавать события:

```text
ADDED
REMOVED
RENAMED
STRUCTURE_CHANGED
DESCRIPTION_CHANGED
```

Сравнение MUST читать только эти два снимка и MUST обойти каждый
отслеживаемый объект, включая страницы после первой. Один прогон MUST
NOT дописывать второй снимок размера без `structure_hash`: байты уже
лежат на снимке каталога, а более поздняя строка без хеша скрывает
`STRUCTURE_CHANGED`.

Удалённый объект MUST soft-delete, чтобы история снимков оставалась
запрашиваемой. Native OID MAY использоваться как вспомогательный
признак rename внутри одного lifecycle базы и MUST NOT считаться
глобально стабильным.

#### Scenario: Повторный снимок размера не скрывает хеш

- GIVEN каталог записал снимок таблицы с `structure_hash`
- WHEN в том же прогоне фиксируется статус хранения
- THEN у таблицы остаётся один снимок
- AND у этого снимка сохраняется `structure_hash`

#### Scenario: Добавлена колонка

- GIVEN вчерашняя таблица имела три колонки
- AND сегодняшний снимок содержит четвёртую колонку
- WHEN детектор изменений сравнивает hash
- THEN создаётся `STRUCTURE_CHANGED` с детальным diff колонок

### Requirement: Локализованные отказы и свежесть

Прогон MUST завершаться сводкой полноты, а не all-or-nothing.
`GET /api/v1/collection-status` MUST различать:

```text
SUCCESS
PARTIAL
FAILED
STALE
```

Частичный отказ loader metadata MUST NOT скрывать остальной каталог.

#### Scenario: S3 недоступен, каталог успешен

- GIVEN каталожный коллектор завершился успешно
- AND коллектор S3/file storage завершился с ошибкой
- WHEN клиент читает collection-status
- THEN статус хранения `FAILED` или `PARTIAL`
- AND каталог остаётся доступен для чтения
