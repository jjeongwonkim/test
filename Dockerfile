FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
    && mkdir /data \
    && chown 10001:10001 /data
COPY relay.py .
ENV RELAY_DB_PATH=/data/relay.sqlite3 \
    PYTHONDONTWRITEBYTECODE=1
USER 10001:10001
EXPOSE 8080
VOLUME ["/data"]
CMD ["uvicorn", "relay:create_app", "--factory", "--host", "0.0.0.0", "--port", "8080", "--no-access-log"]
