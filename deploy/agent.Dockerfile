FROM python:3.12-slim

ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONIOENCODING=utf-8 \
    PIP_INDEX_URL=${PIP_INDEX_URL} \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_DEFAULT_TIMEOUT=120 \
    PIP_RETRIES=10
WORKDIR /app

COPY agent-py/requirements.txt /app/agent-py/requirements.txt
RUN pip install --no-cache-dir --prefer-binary -r /app/agent-py/requirements.txt \
    && pip install --no-cache-dir --prefer-binary "duckduckgo-mcp-server[browser]==0.7.0"

COPY agent-py /app/agent-py
RUN mkdir -p /app/data/sandbox /app/output

EXPOSE 8000
CMD ["python", "/app/agent-py/run.py"]
