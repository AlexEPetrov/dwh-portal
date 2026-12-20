# Разделение источников

Применяются корневой и оба scoped AGENTS.md, high-risk-semantics и api-contract. UUID вызова служит ключом импорта target. Время окончания берётся из generated_at, начало вычисляется по elapsed_time. Проверка совпадения проекта и вызова предшествует привязке графа. Публикации остаются приоритетными.

FastAPI DbtPublication → common/contracts/openapi/openapi.json → frontend/web/src/shared/api/generated → DbtMonitoringPage. Одобрение пользователя получено до реализации. Проверки: CORE-PYTEST-TARGET, OPENAPI-EXPORT, FRONTEND-GEN-API, PORTAL-MCP-CONTRACT-DIFF, FRONTEND-BUILD, OPENSPEC-VALIDATE-SPECS.
