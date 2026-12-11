#!/bin/bash

set -e
set -u

# MySQL's entrypoint has read MYSQL_ROOT_PASSWORD from its file
# (MYSQL_ROOT_PASSWORD_FILE) before it runs this. MYSQL_PWD keeps it out of
# the client's arguments.
if [ -n "$MYSQL_MULTIPLE_DATABASES" ]; then
  echo "Creating multiple databases: $MYSQL_MULTIPLE_DATABASES"

  for db in $(echo "$MYSQL_MULTIPLE_DATABASES" | tr ',' ' '); do
    echo "Creating database: $db"
    MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -u root <<-EOSQL
      CREATE DATABASE IF NOT EXISTS \`$db\`;
      GRANT ALL ON \`$db\`.* TO '$MYSQL_USER'@'%';
EOSQL
  done

  echo "Multiple databases created"
fi
