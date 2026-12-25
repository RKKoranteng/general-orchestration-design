#!/usr/bin/env bash
# Runs on the shadow server as root. Isolates it, restores the pgBackRest backup to
# just before the breach, masks it, and only then lets anyone connect.
# Settings arrive on stdin as "NAME base64" lines, ending with "END -".
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
conf=/etc/pgbackrest/pgbackrest.conf
key=/etc/pgbackrest/repo.key
cleanup() { rm -f "$key" "$conf"; rm -rf "$here"; }
trap cleanup EXIT

while read -r name value; do
  case "$name" in
    STANZA|REPO_HOST|REPO_PORT|REPO_USER|REPO_PATH|REPO_KEY|TARGET_TIME|MAX_AGE_HOURS|TIMEOUT_MIN|DB_NAME|DB_OWNER|DB_OWNER_PASSWORD)
      printf -v "$name" '%s' "$(base64 -d <<<"$value")" ;;
    END) break ;;
    *) echo "Unexpected setting: $name" >&2; exit 1 ;;
  esac
done
for name in STANZA REPO_HOST REPO_PORT REPO_USER REPO_PATH REPO_KEY TARGET_TIME MAX_AGE_HOURS TIMEOUT_MIN DB_NAME DB_OWNER DB_OWNER_PASSWORD; do
  [ -n "${!name:-}" ] || { echo "$name is missing" >&2; exit 1; }
done

# Last check that this is a disposable server.
[[ "$(hostname)" == shadow-* ]] || { echo "$(hostname) isn't a shadow server. Refusing to touch it." >&2; exit 1; }

version="$(ls /etc/postgresql)"
[[ "$version" =~ ^[0-9]+$ ]] || { echo "Expected one PostgreSQL version, found: $version" >&2; exit 1; }
service="postgresql@$version-main"
hba="/etc/postgresql/$version/main/pg_hba.conf"
data="$(pg_conftool -s "$version" main show data_directory)"
[[ "$data" == /var/lib/postgresql/?* ]] || { echo "Unexpected data directory: $data" >&2; exit 1; }
as_postgres() { (cd / && runuser -u postgres -- "$@"); }

echo "Installing pgBackRest"
export DEBIAN_FRONTEND=noninteractive
apt-get install -y -qq pgbackrest ufw >/dev/null

echo "Isolating the server"
repo_ip="$(getent ahostsv4 "$REPO_HOST" | awk 'NR==1 {print $1}')"
[ -n "$repo_ip" ] || { echo "Can't resolve $REPO_HOST" >&2; exit 1; }
grep -q "[[:space:]]$REPO_HOST\$" /etc/hosts || [ "$repo_ip" = "$REPO_HOST" ] || echo "$repo_ip $REPO_HOST" >>/etc/hosts
ufw --force reset >/dev/null
ufw default deny incoming >/dev/null
ufw default deny outgoing >/dev/null
ufw allow in 22/tcp >/dev/null
ufw allow in 5432/tcp >/dev/null
ufw allow out 67/udp >/dev/null                                      # keep the DHCP address
ufw allow out to "$repo_ip" port "$REPO_PORT" proto tcp >/dev/null   # removed after the restore
ufw --force enable >/dev/null

install -d -o postgres -g postgres -m 700 /etc/pgbackrest
install -o postgres -g postgres -m 600 /dev/null "$key"
printf '%s\n' "$REPO_KEY" >"$key"
install -o postgres -g postgres -m 600 /dev/null "$conf"
cat >"$conf" <<CONF
[global]
repo1-type=sftp
repo1-path=$REPO_PATH
repo1-sftp-host=$REPO_HOST
repo1-sftp-host-port=$REPO_PORT
repo1-sftp-host-user=$REPO_USER
repo1-sftp-private-key-file=$key
repo1-sftp-host-key-check-type=accept-new
repo1-sftp-host-key-hash-type=sha256
log-level-console=warn
log-level-file=off

[$STANZA]
pg1-path=$data
CONF

echo "Checking the backup"
as_postgres pgbackrest --stanza="$STANZA" --output=json info | python3 -c '
import json, sys, time
max_hours, version = float(sys.argv[1]), sys.argv[2]
stanzas = json.load(sys.stdin)
backups = stanzas[0].get("backup", []) if stanzas else []
if not backups: sys.exit("No backups found")
if stanzas[0]["db"][-1]["version"] != version:
    sys.exit("The backup is PostgreSQL %s but the server has %s" % (stanzas[0]["db"][-1]["version"], version))
age = (time.time() - backups[-1]["timestamp"]["stop"]) / 3600
if age > max_hours: sys.exit("The latest backup is %.1f hours old, the limit is %g" % (age, max_hours))
print("Latest backup: %s, %.1f hours old" % (backups[-1]["label"], age))
' "$MAX_AGE_HOURS" "$version"

echo "Restoring to $TARGET_TIME"
systemctl stop "$service"
cp -p "$hba" "$hba.open"
echo "local all postgres peer" >"$hba"      # nobody else until the data is masked
cat >"/etc/postgresql/$version/main/conf.d/95-shadow.conf" <<CONF
# Shadow server: never do production's background work.
cluster_name = '$(hostname)'
archive_mode = off
hot_standby = off
max_logical_replication_workers = 0
cron.launch_active_jobs = off
CONF
find "$data" -mindepth 1 -delete
# archive-mode=off: this copy must never write to production's backup repository.
if [ "$TARGET_TIME" = latest ]; then
  target=(--type=immediate)      # golden copy: stop as soon as the backup is consistent
else
  target=(--type=time --target="$TARGET_TIME")
fi
as_postgres pgbackrest --stanza="$STANZA" "${target[@]}" --target-action=promote --archive-mode=off restore

systemctl start --no-block "$service"
deadline=$((SECONDS + TIMEOUT_MIN * 60))
until [ "$(as_postgres psql -XAtc 'select pg_is_in_recovery()' 2>/dev/null || true)" = f ]; do
  if systemctl is-failed --quiet "$service" || [ "$SECONDS" -ge "$deadline" ]; then
    echo "PostgreSQL didn't finish recovery" >&2
    tail -n 40 "/var/log/postgresql/postgresql-$version-main.log" >&2 || true
    exit 1
  fi
  sleep 5
done

echo "Closing the connection to the backup server"
rm -f "$key" "$conf"
ufw delete allow out to "$repo_ip" port "$REPO_PORT" proto tcp >/dev/null

echo "Masking $DB_NAME"
as_postgres psql -X -v ON_ERROR_STOP=1 --quiet --single-transaction -d "$DB_NAME" <"$here/masking.sql"
as_postgres vacuumdb --quiet -d "$DB_NAME"

# Production's password must not work here.
as_postgres psql -X -v ON_ERROR_STOP=1 --quiet -d "$DB_NAME" <<SQL
ALTER ROLE "$DB_OWNER" LOGIN PASSWORD '${DB_OWNER_PASSWORD//\'/\'\'}';
-- For the tuning run, which connects from this server through SSH.
DROP ROLE IF EXISTS shadow_admin;
CREATE ROLE shadow_admin SUPERUSER LOGIN PASSWORD '${DB_OWNER_PASSWORD//\'/\'\'}';
SQL

echo "Opening the database"
mv "$hba.open" "$hba"
systemctl reload "$service"
echo "$DB_NAME is restored, masked and ready"
