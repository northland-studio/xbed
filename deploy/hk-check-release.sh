#!/bin/bash
set -u
HOSTHDR="Host: xbed.xuanjian.top"
BASE="http://127.0.0.1"
echo "=== 首页入口 JS ==="
ENTRY=$(curl -s -H "$HOSTHDR" "$BASE/" | grep -o '/assets/index-[A-Za-z0-9_-]*\.js' | head -1)
echo "$ENTRY"
echo "=== assets 目录里 skinview3d chunk ==="
ls -l /var/www/xbed/web/assets/ | grep -i skinview || echo "(无 skinview3d chunk)"
echo "=== 入口 JS 关键字符串计数 ==="
curl -s -H "$HOSTHDR" "$BASE$ENTRY" > /tmp/entry.js
echo "credit-player: $(grep -c 'credit-player' /tmp/entry.js)"
echo "补录: $(grep -c '补录' /tmp/entry.js)"
echo "default-skin.png: $(grep -c 'default-skin.png' /tmp/entry.js)"
echo "skinview3d import ref: $(grep -c 'skinview3d' /tmp/entry.js)"
echo "=== api dist 是否含 creditLatePlayer ==="
grep -rl 'credit-player' /var/www/xbed/apps/api/dist/ | head -5
grep -rl 'creditLatePlayer' /var/www/xbed/apps/api/dist/ | head -5
echo "=== pm2 状态 ==="
pm2 jlist | python3 -c "import json,sys; d=json.load(sys.stdin); [print(a['name'], a['pm2_env']['status'], a['pm2_env'].get('pm_exec_path'), a['pm2_env'].get('pm_cwd')) for a in d if a['name']=='xbed-api']"
