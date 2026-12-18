"""Ежедневный сбор Portal для Airflow 3.x (нужен requests на worker).

Перед включением проверьте на Portal: APP_PORTAL_RESET_ON_COLLECT=false.
Серверный сброс нельзя отменить параметром запроса.
Создайте Airflow Connection portal_collect (Generic): Host — DNS-имя без
схемы и пути, Schema — https, Port — при необходимости, Password — сервисный
ключ Portal. После таймаута проверьте статус сбора перед ручным повтором.
"""

import pendulum
from airflow.sdk import DAG, Connection, task

with DAG(
    dag_id="portal_collect_daily",
    start_date=pendulum.datetime(2026, 1, 1, tz="Europe/Moscow"),
    schedule="0 3 * * *",
    catchup=False,
    max_active_runs=1,
    doc_md=__doc__,
    tags=["portal"],
):

    @task(retries=0, do_xcom_push=False)
    def collect() -> None:
        import requests

        conn = Connection.get("portal_collect")
        if not conn.host or not conn.password:
            raise ValueError("Для portal_collect нужны Host и Password")
        scheme = conn.schema or "https"
        if scheme not in {"http", "https"}:
            raise ValueError("Schema должна быть http или https")
        port = f":{conn.port}" if conn.port else ""
        response = requests.post(
            f"{scheme}://{conn.host}{port}/api/v1/collect",
            headers={"x-api-key": conn.password},
            json={"reset": False},
            timeout=(10, 3600),
            allow_redirects=False,
        )
        if response.status_code != 200:
            raise RuntimeError(f"Portal collect: HTTP {response.status_code}")
        result = response.json()
        if result.get("failed") is not False:
            raise RuntimeError("Portal не подтвердил успешный сбор")
        if result.get("reset") is True:
            raise RuntimeError("Portal выполнил сброс: проверьте APP_PORTAL_RESET_ON_COLLECT")

    collect()
