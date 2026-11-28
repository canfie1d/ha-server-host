# The host runs prebuilt server bundles, so the image needs Node (servers are built for this
# major version) and tar, which the base image has, plus PostgreSQL for the postgres database
# provider. Postgres starts only when an installed server asks for it. HA's default init (tini)
# is PID 1.
FROM node:24-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends postgresql \
  && rm -rf /var/lib/apt/lists/* \
  # The provider runs its own cluster under /data; the package's default cluster is unused.
  && rm -rf /var/lib/postgresql/*/main /etc/postgresql/*/main

WORKDIR /opt/server-host
COPY src ./src

CMD ["node", "src/index.mjs"]
