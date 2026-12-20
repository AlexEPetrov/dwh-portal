## ADDED Requirements

### Requirement: Импорт из изменяемых target dbt

Для APP_DWH_DBT_ROOT вида `/app2/dbt/*/target/` каждый сбор MUST проверять только manifest.json и run_results.json на одном уровне проектов без перехода по символическим ссылкам. Обычные настройки не меняются.

#### Scenario: Смена вызова

- WHEN появился новый invocation_id в run_results.json
- THEN история MUST сохранить один запуск для имени каталога и prod с generated_at, elapsed_time, реальными статусами и неизвестным exit_code даже без подходящего манифеста
- AND граф запуска MUST NOT использовать манифест другого проекта или вызова
- AND текущий lineage MUST обновляться независимо по манифесту с сохранением приоритета опубликованных запусков
