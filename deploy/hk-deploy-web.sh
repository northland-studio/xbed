#!/bin/bash
set -euo pipefail
WEB=/var/www/xbed/web
cd /root
rm -rf /root/web7 && mkdir -p /root/web7
tar -xzf /root/web7.tgz -C /root/web7
test -f /root/web7/index.html || { echo "index.html missing"; exit 1; }

cp -a "$WEB" "$WEB.bak2.$(date +%Y%m%d-%H%M%S)" || true
rm -rf "$WEB"
mkdir -p "$WEB"
cp -a /root/web7/. "$WEB"/
chown -R www-data:www-data "$WEB" 2>/dev/null || true

ENTRY=$(curl -s -H 'Host: xbed.xuanjian.top' http://127.0.0.1/ | grep -o '/assets/index-[A-Za-z0-9_-]*\.js' | head -1)
echo "entry=$ENTRY"
echo "entry_status=$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: xbed.xuanjian.top' "http://127.0.0.1$ENTRY")"
echo "devices_route_status=$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: xbed.xuanjian.top' http://127.0.0.1/me/devices)"
echo "api_client_status=$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: xbed.xuanjian.top' http://127.0.0.1/api/client/me)"
nginx -t && systemctl reload nginx
echo "web deploy ok"
