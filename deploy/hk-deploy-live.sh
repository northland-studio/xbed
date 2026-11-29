#!/bin/bash
set -e
APP=/var/www/xbed
echo "=== 后端（pm2 实际运行目录 apps/api）==="
cd $APP/apps/api
rm -rf dist.bak && cp -a dist dist.bak
rm -rf dist.tmp && mkdir dist.tmp
tar -xzf /root/api5.tgz -C dist.tmp
rm -rf dist && mv dist.tmp/dist dist
rm -rf dist.tmp
pm2 restart xbed-api --update-env >/dev/null
sleep 6
curl -s --max-time 8 http://127.0.0.1:3939/api/health; echo

echo "=== 前端 ==="
rm -rf $APP/web.tmp && mkdir -p $APP/web.tmp
tar -xzf /root/web5.tgz -C $APP/web.tmp
rm -rf $APP/web && mv $APP/web.tmp/dist $APP/web
rm -rf $APP/web.tmp
ls $APP/web/assets | grep -E "skinview3d|index-" | head -5

echo "=== nginx ==="
nginx -t 2>&1 | tail -1
systemctl reload nginx

echo "=== 线上验证（走 xbed vhost）==="
curl -s -o /dev/null -w "  首页 -> %{http_code}\n" -H 'Host: xbed.xuanjian.top' --max-time 10 http://127.0.0.1/
curl -s --max-time 10 "http://127.0.0.1:3939/api/seasons/1" | head -c 120; echo
curl -s -o /dev/null -w "  skinview3d chunk -> %{http_code}\n" -H 'Host: xbed.xuanjian.top' --max-time 10 "http://127.0.0.1/assets/skinview3d-ByDjYakw.js"
curl -s -o /dev/null -w "  skin 代理 -> %{http_code}\n" --max-time 10 "http://127.0.0.1:3939/api/skin/Morzane123"
