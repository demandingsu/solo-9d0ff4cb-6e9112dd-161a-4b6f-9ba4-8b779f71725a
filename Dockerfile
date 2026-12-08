FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TAPE_DB_PATH=/app/data/tape.db \
    PORT=8000

WORKDIR /app

# 先装依赖（利用层缓存）
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# 复制应用代码与前端资源
COPY app ./app
COPY templates ./templates
COPY static ./static

# 数据目录（Compose 命名卷挂载到此处持久化 SQLite）
RUN mkdir -p /app/data && \
    useradd --create-home --uid 10001 tape && \
    chown -R tape:tape /app
USER tape

EXPOSE 8000

HEALTHCHECK --interval=10s --timeout=5s --start-period=8s --retries=5 \
    CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=4).status==200 else 1)"

# 与 docker-compose.yml 中命令一致；单 worker + 多线程适配 SQLite
CMD ["gunicorn", "--bind", "0.0.0.0:8000", "--workers", "1", "--threads", "4", "--timeout", "60", "app.server:app"]
