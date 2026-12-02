"""Shared pytest fixtures: isolated forms_test schema + TestClient."""
import os
import sys
import pathlib

os.environ.setdefault("FORMS_SCHEMA", "forms_test")

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import pytest  # noqa: E402


@pytest.fixture(scope="session")
def client():
    from fastapi.testclient import TestClient

    from app import db as appdb

    appdb.close_pool()
    import psycopg

    with psycopg.connect(appdb.DATABASE_URL, autocommit=True) as conn:
        with conn.cursor() as cur:
            cur.execute(f"DROP SCHEMA IF EXISTS {appdb.FORMS_SCHEMA} CASCADE")
    from app import main as appmain

    with TestClient(appmain.app) as c:
        yield c
