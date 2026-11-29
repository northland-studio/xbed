#!/bin/bash
set -euo pipefail
APP=/var/www/xbed/apps/api
cd /root
rm -rf /root/api6 && mkdir -p /root/api6
tar -xzf /root/api6.tgz -C /root/api6
test -f /root/api6/dist/index.js || { echo "dist missing"; exit 1; }
grep -q 'Math.max(0, points)' /root/api6/dist/lib/tiers.js || { echo "tiers 未更新"; exit 1; }
cp -a "$APP/dist" "$APP/dist.bak.$(date +%Y%m%d-%H%M%S)"
rm -rf "$APP/dist"
cp -a /root/api6/dist "$APP/dist"
chown -R www-data:www-data "$APP/dist" 2>/dev/null || true
pm2 restart xbed-api --update-env >/dev/null
sleep 3
echo "=== health ==="
curl -s -H 'Host: xbed.xuanjian.top' http://127.0.0.1/api/health
echo
echo "=== pm2 ==="
pm2 jlist | python3 -c "import json,sys; d=json.load(sys.stdin); [print(a['name'], a['pm2_env']['status'], a['pm2_env'].get('pm_exec_path')) for a in d if a['name']=='xbed-api']"
echo "=== 玩家 11 的段位 ==="
curl -s -H 'Host: xbed.xuanjian.top' http://127.0.0.1/api/players/11 | python3 -c "import json,sys; d=json.load(sys.stdin); print('season tier:', (d.get('stats') or {}).get('tier') or d.get('tier')); print('lifetime tier:', (d.get('lifetime') or {}).get('tier') or d.get('lifetimeTier')); print('points:', (d.get('stats') or {}).get('points'), 'total:', (d.get('lifetime') or {}).get('totalPoints'))"
