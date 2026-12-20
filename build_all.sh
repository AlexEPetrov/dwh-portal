(cd infra/scripts && bash export_openapi.sh)
(cd frontend/web && npm run gen-api)
(cd frontend/web && npm run build)