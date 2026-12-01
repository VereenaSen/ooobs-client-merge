import json
import os
from pathlib import Path
import subprocess
import sys

import streamlit as st
from streamlit.errors import StreamlitSecretNotFoundError


ROOT = Path(__file__).resolve().parent
METRICS = (
    ("crm_fetched", "Лидов CRM"),
    ("erp_fetched", "Клиентов 1С"),
    ("records_dropped", "Исключено записей"),
    ("duplicates_merged", "Объединено дублей"),
    ("unique_clients", "Клиентов в результате"),
)


def load_result(token):
    try:
        result = subprocess.run(
            [sys.executable, "-m", "nodejs_wheel", str(ROOT / "export-clients.mjs")],
            cwd=ROOT,
            env={**os.environ, "OOOBS_API_TOKEN": token},
            capture_output=True,
            encoding="utf-8",
            timeout=120,
            check=False,
        )
    except FileNotFoundError as error:
        raise RuntimeError("Для загрузки нужен Node.js. Проверьте установку зависимостей.") from error
    except subprocess.TimeoutExpired as error:
        raise RuntimeError("Загрузка заняла больше двух минут. Попробуйте обновить выгрузку.") from error
    try:
        payload = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError("Не удалось получить результат от обработчика данных.") from error
    if result.returncode != 0:
        raise RuntimeError("Не удалось получить полную выгрузку. Проверьте токен и доступность CRM и 1С.")
    return payload


def show_result(payload):
    columns = st.columns(len(METRICS))
    for column, (key, label) in zip(columns, METRICS):
        column.metric(label, payload["stats"][key])

    st.download_button(
        "Скачать JSON",
        data=json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False),
        file_name="clients.json",
        mime="application/json",
        on_click="ignore",
    )
    if not payload["clients"]:
        st.info("В выгрузке нет клиентов с действительными личными контактами.")
        return

    st.dataframe(
        [
            {
                "Имя": client["name"],
                "Телефоны": ", ".join(client["phones"]),
                "Email": ", ".join(client["emails"]),
                "Сумма": client["amount"],
                "Источники": ", ".join(client["sources"]),
            }
            for client in payload["clients"]
        ],
        hide_index=True,
        width="stretch",
    )


def main():
    st.set_page_config(page_title="Клиенты CRM и 1С", layout="wide")
    st.title("Клиенты CRM и 1С")
    st.write("Объедините записи из двух источников и скачайте результат в JSON.")

    token = os.environ.get("OOOBS_API_TOKEN", "").strip()
    if not token:
        try:
            token = str(st.secrets.get("OOOBS_API_TOKEN", "")).strip()
        except StreamlitSecretNotFoundError:
            token = ""
    if not token:
        st.warning("Добавьте OOOBS_API_TOKEN в настройки Secrets приложения.")
        return

    if st.button("Загрузить и объединить", type="primary"):
        st.session_state.pop("clients_result", None)
        with st.spinner("Загружаю страницы CRM и 1С…"):
            try:
                st.session_state.clients_result = load_result(token)
            except RuntimeError as error:
                st.error(str(error))

    if "clients_result" in st.session_state:
        show_result(st.session_state.clients_result)


if __name__ == "__main__":
    main()
