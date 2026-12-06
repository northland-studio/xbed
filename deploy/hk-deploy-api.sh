#!/bin/bash
set -euo pipefail
APP=/var/www/xbed/apps/api
cd /root
rm -rf /root/api7 && mkdir -p /root/api7
tar -xzf /root/api7.tgz -C /root/api7
test -f /root/api7/dist/index.js || { echo "dist missing"; exit 1; }
test -f /root/api7/dist/routes/client.js || { echo "client route missing"; exit 1; }
grep -q 'client_devices' /root/api7/db/schema.sql || { echo "schema missing client tables"; exit 1; }

cp -a "$APP/dist" "$APP/dist.bak.$(date +%Y%m%d-%H%M%S)"
rm -rf "$APP/dist"
cp -a /root/api7/dist "$APP/dist"
chown -R www-data:www-data "$APP/dist" 2>/dev/null || true

# schema.sql 以源码形式提供，迁移在启动时执行
cp -a /root/api7/db/schema.sql "$APP/db/schema.sql"

pm2 restart xbed-api --update-env >/dev/null
sleep 4

echo "=== health ==="
curl -s -H 'Host: xbed.xuanjian.top' http://127.0.0.1/api/health
echo
echo "=== tables ==="
sqlite3 /var/www/xbed/data/xbed.db "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'client_%' OR name IN ('match_lifecycle_events','evidence_intents') ORDER BY name;"
echo "=== client endpoint (no token -> 401) ==="
curl -s -o /dev/null -w 'auth_start=%{http_code}\n' -X POST -H 'Content-Type: application/json' -H 'Host: xbed.xuanjian.top' \
  -d '{"codeChallenge":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","codeChallengeMethod":"S256"}' \
  http://127.0.0.1/api/client/auth/start
echo "=== pm2 ==="
pm2 jlist | python3 -c "import json,sys; d=json.load(sys.stdin); [print(a['name'], a['pm2_env']['status'], a['pm2_env'].get('pm_exec_path')) for a in d if a['name']=='xbed-api']"
