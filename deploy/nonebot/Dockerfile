FROM python:3.12-slim

ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_INDEX_URL=${PIP_INDEX_URL} \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_DEFAULT_TIMEOUT=120 \
    PIP_RETRIES=10
WORKDIR /app

COPY pyproject.toml ./
COPY nonebot_bridge ./nonebot_bridge
COPY bot.py ./bot.py
RUN pip install --no-cache-dir --prefer-binary .

EXPOSE 8080
CMD ["python", "bot.py"]
