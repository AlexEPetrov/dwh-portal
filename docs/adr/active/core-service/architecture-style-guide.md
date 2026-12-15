# Архитектурный style guide для `backend/core-service`

## Status

Draft

## Purpose

Этот документ фиксирует ежедневные архитектурные и coding conventions для работы с `backend/core-service/`.

Он нужен для того, чтобы в процессе обычной разработки:

- не смешивались слои ответственности;
- не закреплялись неправильные архитектурные паттерны;
- новые изменения были согласованы с целевой архитектурой;
- implementation details не становились неявным источником business semantics.

Это operational style guide: здесь допустимы прямые запреты и рекомендуемые практики.

Этот документ **не является governing spec для business/calculation semantics**. Конкретная current semantics определяется current specs в `openspec/specs/**`, разрешаемыми через `rules/README.md` и `rules/policy.yaml`. Semantic changes проходят соответствующие canonical workflows из `rules/workflows/**`.

---

## 1. Общие правила размещения логики

### Обязательно

- Новую логику сначала классифицировать как `api`, `application/orchestration`, `domain semantics` или `infrastructure`.
- Размещать код по bounded context, а не по техническому типу файла.
- Application layer размещать в `src/application/**` — sibling к `src/domains/**` и `src/infrastructure/**`.
- В `src/application/**` держать только: Command/Query models, handlers, workflows.
- Новые CQRS use cases писать в `src/application/**`. Legacy `domains/*/commands` и `domains/*/workflows` мигрировать туда постепенно, без big-bang.
- Если логика cross-cutting и техническая, выносить её в `src/infrastructure/`.
- Если логика меняет business/calculation semantics, до implementation разрешить applicable topic, governing spec/evidence и `approval_policy`.

### Запрещено

- Класть сложную прикладную логику в router только потому, что так быстрее.
- Добавлять новый runtime-specific wiring прямо в reporting/risk service, если он может быть adapter-ом.
- Смешивать semantic policy и framework wiring в одном месте без явной причины.
- Хостить новый application/CQRS orchestration внутри `src/domains/**/services/**`.
- Класть в `src/application/**` domain models, calculation semantics, repositories, persistence adapters или HTTP routers.
- Использовать этот style guide как единственное место определения конкретной business semantics.

---

## 2. Command / Workflow / CQRS-style orchestration

### Обязательно

- Для прикладных операций предпочитать явные `Command`-модели и `Workflow`-точки orchestration.
- Cross-boundary calls разрешать только внутри явно выделенных workflow/use-case paths.
- Если orchestration затрагивает несколько bounded contexts или несколько technical adapters, она должна быть выражена как workflow, а не как случайная цепочка вызовов из router/service.
- Transport normalization и business decision должны оставаться различимыми в mapping code.

### Намеренно допускается

- На API-уровне проект сознательно упрощает контрактную модель, используя `Command`-объекты как рабочую входную форму вместо избыточного слоя отдельных DTO-иерархий.
- Такое упрощение считается осознанным архитектурным выбором, если оно не размывает semantic boundary и не прячет бизнес-правила.

### Запрещено

- Делать cross-boundary calls напрямую между контекстами как локальное удобство, если для этого нет workflow-level orchestration.
- Размазывать одну прикладную операцию по router, domain service и infrastructure adapter без единой orchestration entry point.
- Вводить DTO-слой только ради механического дублирования `Command`-структур, если он не добавляет отдельной transport semantics.
- Незаметно менять semantic meaning входного command payload внутри workflow/mapping layer.

### Рекомендация

- Если операция выглядит как use case, она должна читаться как use case.
- Если операция пересекает границы контекстов, сначала определить её workflow.
- Если API command почти совпадает с внутренней application command model, предпочтительно сохранить эту простоту, а не наслаивать искусственные DTO.
- `build_valuation_request_model()` считать architecture-sensitive mapping boundary; behavior-affecting changes маршрутизировать через governing valuation/filter topic и high-risk semantic workflow.

### Отдельный документ

По теме `Command` / `Workflow` / `CQRS` для `backend/core-service/` должен появиться отдельный design document. Этот style guide фиксирует operational rules до появления более подробной design note.

---

## 3. Правила для `src/api/`

### Разрешено

- request parsing;
- response assembly;
- dependency wiring;
- вызов application layer.

### Обязательно

- Один router должен соответствовать одной прикладной области ответственности.
- Общие security, health и shared dependency rules следует поднимать на подходящий router/application level, а не дублировать в каждом endpoint.
- Для сложных входных структур предпочитать явные request models вместо неограниченного роста query parameters.
- Resource-oriented endpoint naming является предпочтительным; action-style endpoint допустим, когда операция естественно не представляется как CRUD/resource retrieval.

### Запрещено

- скрывать business rules в `Depends`;
- использовать dependency provider для неявного semantic decision;
- принимать orchestration decisions в router, если они относятся к application semantics;
- держать в router materialization сложных фильтров или selection rules;
- смешивать management, valuation, reporting и другие application boundaries в одном router без явно одобренной архитектурной причины;
- hand-edit published OpenAPI или generated frontend client.

### Рекомендация

Если endpoint начинает знать слишком много о том:

- как именно считается valuation;
- как выбираются contracts;
- как подготавливаются curves,

это сигнал, что логика должна уйти в domain/application layer.

Public API shape или consumer-visible semantic change дополнительно активирует canonical API workflow.

---

## 4. Правила для `src/domains/`

### Разрешено

- domain semantics;
- application orchestration;
- explicit workflows/use cases;
- semantic repositories и policy objects.

### Обязательно

- Конкретная business semantics должна соответствовать governing active spec.
- Behavior-affecting high-risk changes должны проходить `SPEC-WF-HIGH-RISK-SEMANTICS`.
- Комментарии и docstrings не заменяют governing spec.

### Запрещено

- держать в domain service инлайн-конфигурирование внешних runtime clients;
- тащить в domain код storage/backend-specific branching;
- делать `services/` свалкой всего сложного;
- закреплять новую business semantics только кодом, тестом или комментарием без governing spec/approval process.

### Рекомендация

Если метод одновременно:

- готовит входные данные;
- решает orchestration branching;
- настраивает внешний client;
- выполняет query/streaming;
- собирает output,

такой метод нужно дробить по responsibility boundaries.

---

## 5. Правила для `src/infrastructure/`

### Обязательно

- Infrastructure должен адаптировать внешние технологии к модели проекта.
- Infrastructure adapters должны опираться на существующие project abstractions, а не дублировать их смысл.
- Один сложный external integration concern должен оформляться как цельный adapter/service.

### Запрещено

- размещать в infrastructure скрытую business-semantic логику;
- заново изобретать storage semantics поверх `StoragePath`;
- разносить сложный integration concern по набору случайных util-функций.

### Правильный паттерн

- `DuckDbStorageAdapter`

### Неправильный паттерн

Набор функций:

- `helper_a()`;
- `helper_b()`;
- `normalize_x()`;
- `detect_y()`;

если вместе они составляют один runtime wiring concern и не имеют самостоятельной ответственности.

---

## 6. Storage и file-backed computation

### Обязательно

Источником архитектурных abstractions для file access считать:

- `FileStoreRegistry`;
- `StorageFS`;
- `StoragePath`.

Новые file-backed runtimes должны адаптировать эти abstractions.

### Запрещено

- заново определять local/S3 semantics вне storage abstraction;
- вручную собирать backend-specific URI в domain/reporting code;
- дублировать знание о backend type по нескольким слоям.

### Рекомендация

Если новый runtime умеет работать с local и S3, для него должен появиться infrastructure adapter вокруг project storage abstraction.

Конкретные storage semantics, если они становятся нормативной platform policy, должны быть отражены в governing platform spec.

---

## 7. Analytics runtimes и DuckDB

### Обязательно

- Любая инициализация DuckDB, `httpfs`, `s3_*` и backend-specific session wiring должна жить вне domain/reporting orchestration.
- SQL engine должен получать уже адаптированный путь из infrastructure adapter.

### Запрещено

- писать `INSTALL httpfs`, `LOAD httpfs`, `SET s3_*` прямо в report-building code;
- смешивать analytics query и runtime init в одном длинном service method.

### Рекомендация

Для новых analytics use cases переиспользовать `src/infrastructure/analytics/`, а не создавать новый ad-hoc integration path.

---

## 8. Критичные semantic зоны

Критичные зоны определяют **routing и required review**, но сам факт изменения sensitive file не доказывает semantic change.

```text
sensitive path touched
-> inspect semantic impact
```

Если behavior сохраняется, change может оставаться mechanical/workflow-gated.

Если меняется intended business/calculation behavior:

```text
approval_policy: human_required
```

и применяется `SPEC-WF-HIGH-RISK-SEMANTICS`.

### Sensitive areas

- `src/domains/catalog/*`;

### Обязательно

- Behavior-affecting изменения filter semantics, curve availability, dependency ordering и nullable/default/fallback behavior документировать через governing spec/workflow.
- Critical selection/materialization changes сопровождать targeted regression evidence.
- Любое behavior-affecting изменение `CurveDataObjects.get_effective_curve_points()` считать high-risk semantic change.

### Запрещено

- маскировать semantic change под technical cleanup;
- менять critical selection/materialization behavior без required approval и regression evidence;
- считать любое механическое изменение sensitive файла semantic change автоматически.

### Рекомендация

В критичных точках по возможности разделять:

- raw data fetch;
- selection policy;
- materialization;

даже если это делается постепенно.

Известные semantic symbols, которые должны описываться governing curve spec, а не этим style guide:

- `point_interval`;
- `report_date_aheads`;
- `observ_date_aheads`;
- `CurveElement.aggregation`.

---

### Обязательно

- При API/filter changes явно классифицировать UI/airflow dags (clients) impact.
- Behavior-preserving refactor подтверждать verification evidence.

---

## 10. Reporting

### Разрешено

- report composition;
- presentation-focused aggregation;
- export assembly.

### Запрещено

- превращать reporting в место, где живут cross-cutting infra concerns;
- дублировать в reporting orchestration, уже существующий в risk context;
- добавлять runtime init как временный код без плана выноса;
- переносить в reporting business policy, governing другой domain.

### Рекомендация

Reporting должен orchestration-но собирать output, но не быть точкой сосредоточения всех технических интеграций проекта.

---

## 11. Documentation of Python business/application code

### Обязательно

Все public classes и public methods в business/application layer **MUST** иметь meaningful docstrings.

Private (`_`) methods не обязаны иметь docstring, если их behavior очевиден и не содержит значимых invariants.

Boilerplate docstring, который только повторяет symbol name, не считается достаточной документацией.

### Назначение docstrings/comments

Docstring/comment должен описывать, когда это необходимо:

- ответственность и contract symbol;
- non-obvious invariants;
- orchestration stage ordering;
- compatibility constraints;
- failure/fallback behavior;
- representation assumptions.

Комментарии и docstrings **не являются normative business specification**.

### Mapping layers

В mapping code комментариями полезно явно отделять:

- transport normalization;
- representation conversion;
- business decisions.

Нельзя закреплять новую business semantics только комментарием.

### Optional / fallback behavior

Если `None`, empty, missing, fallback или default handling локально неочевидны:

- объяснить local implementation intent;
- при необходимости указать governing spec;
- не определять новую field semantics только локальным комментарием.

### pandas / numpy / pyarrow

Для non-obvious преобразований пояснять business meaning shape, indexing и type assumptions, если они существенны для correctness.

### Exception handling

Для non-obvious `try/except` пояснять, является ли ветка:

- compatibility behavior;
- expected degradation;
- retry/fallback;
- exceptional failure handling.

Нельзя превращать exception в semantic fallback без governing semantic rule.

---

## 12. Как распознавать плохой архитектурный паттерн

Если метод одновременно:

- читает config;
- определяет backend type;
- инициализирует внешний runtime;
- читает файлы/БД;
- применяет semantic rules;
- строит final output,

то почти наверняка нарушено разделение ответственности.

Это не означает, что код надо немедленно переписывать целиком, но означает:

- проблему нужно признать явно;
- новый код рядом не должен повторять тот же паттерн;
- при следующем изменении стоит дробить ответственность;
- drive-by refactor не требуется, если он не входит в scope.

---

## 13. Правила для разработчиков и AI-агентов

1. Сначала определить architectural responsibility нового кода.
2. Затем разрешить applicable routing через root `AGENTS.md`, `backend/core-service/AGENTS.md`, `rules/README.md` и `rules/policy.yaml`.
3. Если это integration concern — искать/создавать adapter в infrastructure.
4. Если это semantic concern — определить governing spec/workflow и `approval_policy` до implementation.
5. Не использовать временный inline runtime wiring как нормальный паттерн.
6. Предпочитать один цельный adapter набору разрозненных helper-функций.
7. При сомнении усиливать существующие архитектурные границы, а не обходить их.
8. Не считать deterministic routing разрешением на автономное изменение business semantics.
9. При `SEMANTIC_CONFLICT`, `UNRESOLVED_AUTHORITY` или `BROKEN_ROUTING` не принимать semantic decision самостоятельно.

---

## 14. Separation of concerns между документами

Этот style guide отвечает на вопрос:

> **Как структурировать и писать core-service code?**

Он не отвечает на вопросы:

> **Какова текущая business semantics?**
> **Можно ли агенту автономно изменить эту semantics?**
> **Как выполнить cross-boundary reconciliation?**

Для них используются:

- `rules/README.md` — routing, authority, approval policy;
- `rules/policy.yaml` — topics, contract matrix, registered verification;
- `openspec/specs/**` — current behavioral semantics;
- `rules/workflows/high-risk-semantics.md` — high-risk semantic change process;
- ADRs — decision rationale;
- plans — future/target work.

---

## Related Documents

- `core-service-architecture.md`
- `core-service-architecture-roadmap.md`
- `../../../../../backend/core-service/AGENTS.md`
- `../../../../../rules/README.md`
- `../../../../../rules/policy.yaml`
- `../../../../../rules/workflows/high-risk-semantics.md`
