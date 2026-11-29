#!/bin/bash
set -euo pipefail
WEB=/var/www/xbed/web
cd /root
rm -rf /root/web6 && mkdir -p /root/web6
tar -xzf /root/web6.tgz -C /root/web6
echo "=== 解包结果 ==="
find /root/web6 -maxdepth 2 -type f | head -12
cp -a "$WEB" "$WEB.bak2.$(date +%Y%m%d-%H%M%S)" || true
rm -rf "$WEB"
mkdir -p "$WEB"
cp -a /root/web6/. "$WEB"/
chown -R www-data:www-data "$WEB" 2>/dev/null || true
find "$WEB" -maxdepth 2 | head -15
echo "=== 校验 ==="
ENTRY=$(curl -s -H 'Host: xbed.xuanjian.top' http://127.0.0.1/ | grep -o '/assets/index-[A-Za-z0-9_-]*\.js' | head -1)
echo "entry=$ENTRY"
echo "entry_status=$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: xbed.xuanjian.top' "http://127.0.0.1$ENTRY")"
echo "skin3d_status=$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: xbed.xuanjian.top' http://127.0.0.1/assets/skinview3d-ByDjYakw.js)"
echo "defaultskin_status=$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: xbed.xuanjian.top' http://127.0.0.1/default-skin.png)"
nginx -t && systemctl reload nginx
echo "web deploy ok"
