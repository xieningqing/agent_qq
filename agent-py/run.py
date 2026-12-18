"""Entry point: python run.py [config/agent.yaml]"""

import sys

import uvicorn

from app.config import load_settings
from app.main import build_app

if __name__ == "__main__":
    path = sys.argv[1] if len(sys.argv) > 1 else None
    settings = load_settings(path)
    uvicorn.run(
        build_app(settings),
        host=settings.service.host,
        port=settings.service.port,
        log_level=settings.service.log_level,
    )
