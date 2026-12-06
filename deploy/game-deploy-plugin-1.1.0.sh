#!/bin/bash
set -euo pipefail
cd /opt/xbed-bedwars
PLUG=plugins/XBedSync
TS=$(date +%Y%m%d-%H%M%S)
systemctl stop xbed-bedwars
sleep 3
mkdir -p /root/xbedsync-backup-$TS
[ -f plugins/XBedSync.jar ] && cp -a plugins/XBedSync.jar /root/xbedsync-backup-$TS/
rm -f "$PLUG/XBedSync-1.1.0.jar"
cp -f /tmp/XBedSync-1.1.0.jar plugins/XBedSync.jar
chown root:root plugins/XBedSync.jar

mkdir -p "$PLUG/queue/events" "$PLUG/queue/events/failed"
systemctl start xbed-bedwars
sleep 50
echo "=== status ==="
systemctl is-active xbed-bedwars
echo "=== version ==="
grep -iE "Loading XBedSync|Enabling XBedSync|已启用|生命周期" logs/latest.log | tail -8
echo "=== errors ==="
grep -iE "xbedsync.*(error|exception|failed)" logs/latest.log | tail -5 || true
