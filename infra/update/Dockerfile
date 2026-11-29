# Update-Dienst (siehe infra/update/README.md). Build-Kontext ist das
# Repo-Root, weil Schemaabgleich, Schema und Stack-Dateien mitreisen.
FROM python:3.12-slim

ARG DOCKER_VERSION=27.3.1
ARG COMPOSE_VERSION=2.29.7
ARG TARGETARCH

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    SCHEMA_SYNC_SCHEMA=/app/0001_schema.sql

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl tzdata \
    && rm -rf /var/lib/apt/lists/*

# Nur der Docker-Client und das Compose-Plugin - die Engine ist die des
# Hosts (ueber /var/run/docker.sock). Der Client handelt die API-Version mit
# einer aelteren Engine selbst aus.
RUN set -eux; \
    case "${TARGETARCH:-amd64}" in \
      amd64) arch=x86_64 ;; \
      arm64) arch=aarch64 ;; \
      *) echo "Architektur ${TARGETARCH} nicht unterstuetzt" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://download.docker.com/linux/static/stable/${arch}/docker-${DOCKER_VERSION}.tgz" \
      | tar -xz -C /tmp docker/docker; \
    mv /tmp/docker/docker /usr/local/bin/docker; \
    mkdir -p /usr/local/lib/docker/cli-plugins; \
    curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-compose \
      "https://github.com/docker/compose/releases/download/v${COMPOSE_VERSION}/docker-compose-linux-${arch}"; \
    chmod +x /usr/local/lib/docker/cli-plugins/docker-compose; \
    docker --version; docker compose version

# Vergleichswerkzeug fuer scripts/schema_sync.py (braucht noch pkg_resources).
RUN pip install migra==3.0.1663481299 schemainspect==3.1.1663587362 sqlbag==0.1.1617247075 \
    SQLAlchemy==2.1.9 psycopg2-binary==2.9.13 "setuptools<81"

WORKDIR /app
COPY VERSION /app/VERSION
COPY scripts/schema_sync.py /app/schema_sync.py
COPY supabase/migrations/0001_schema.sql /app/0001_schema.sql
COPY infra/update/updater.py /app/updater.py

# Stack-Dateien dieses Release - beim Update ins Stack-Verzeichnis kopiert.
COPY docker-compose.yml docker-compose.prod.yml /app/stack/
COPY infra/caddy /app/stack/infra/caddy
COPY infra/docker /app/stack/infra/docker
COPY infra/update/docker-compose.release.yml /app/stack/infra/update/docker-compose.release.yml

RUN printf '#!/bin/sh\nexec python /app/updater.py "$@"\n' > /usr/local/bin/wosmeigeld-update \
    && chmod +x /usr/local/bin/wosmeigeld-update

ENTRYPOINT ["python", "/app/updater.py"]
CMD ["dienst"]
