from fastapi.testclient import TestClient

from app.main import app

client = TestClient(app)


def test_live_is_ok():
    res = client.get("/health/live")
    assert res.status_code == 200
    assert res.json() == {"status": "ok"}


def test_ready_reports_media_binaries(monkeypatch):
    monkeypatch.setattr("app.api.routes.health.shutil.which", lambda _p: None)
    res = client.get("/health/ready")
    assert res.status_code == 503
    assert res.json()["checks"] == {"ffmpeg": "missing", "ffprobe": "missing"}


def test_ready_ok_when_binaries_exist(monkeypatch):
    monkeypatch.setattr("app.api.routes.health.shutil.which", lambda p: f"/usr/bin/{p}")
    res = client.get("/health/ready")
    assert res.status_code == 200
    assert res.json()["status"] == "ok"
