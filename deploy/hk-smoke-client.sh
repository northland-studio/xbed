#!/bin/bash
# 生产冒烟：HMAC 上报生命周期事件 → 设备令牌拉取 → 清理
set -euo pipefail
APP=/var/www/xbed/apps/api
DB=/var/www/xbed/data/xbed.db
SECRET=854593b35b4a09cb37b776d9b1fbc0b67e5185dd0f1e568910da796af543ade0
TS_TAG=$(date +%s)
MATCH_ID="smoke-$TS_TAG"
EVENT_ID="evt-smoke-$TS_TAG"
NOW=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
BODY=$(cat <<JSON
{"schemaVersion":1,"events":[{"eventId":"$EVENT_ID","type":"match.started","matchId":"$MATCH_ID","occurredAt":"$NOW","arena":"smoke","mode":"1v1","participants":["Morzane123"]}]}
JSON
)

read -r NONCE TS SIG < <(BODY="$BODY" SECRET="$SECRET" node -e '
const crypto=require("crypto");
const body=process.env.BODY, secret=process.env.SECRET;
const ts=Math.floor(Date.now()/1000).toString();
const nonce=crypto.randomBytes(16).toString("hex");
const sha=crypto.createHash("sha256").update(body).digest("hex");
const canonical=["POST","/api/ingest/events",ts,nonce,sha].join("\n");
const sig=crypto.createHmac("sha256",secret).update(canonical).digest("hex");
console.log(nonce, ts, sig);
')

echo "=== 1. ingest/events ==="
curl -s -X POST http://127.0.0.1:3939/api/ingest/events \
  -H "Content-Type: application/json" \
  -H "X-XBed-Server: s1" -H "X-XBed-Timestamp: $TS" -H "X-XBed-Nonce: $NONCE" -H "X-XBed-Signature: $SIG" \
  --data-binary "$BODY"
echo

echo "=== 2. 占位比赛 ==="
sqlite3 -header -column "$DB" "SELECT id,external_match_id,state,arena,mode,started_at,season_id FROM matches WHERE external_match_id='$MATCH_ID';"

echo "=== 3. 造临时设备令牌（user 1）==="
DEVICE="smoke-$TS_TAG"
TOKEN=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')
HASH=$(node -e 'console.log(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$TOKEN")
sqlite3 "$DB" "INSERT INTO client_devices (device_id,user_id,device_name,platform,refresh_family,created_at,last_seen_at) VALUES ('$DEVICE',1,'smoke-test','linux','smoke-family-$TS_TAG','$NOW','$NOW');"
sqlite3 "$DB" "INSERT INTO client_access_tokens (token_hash,device_id,user_id,issued_at,expires_at) VALUES ('$HASH','$DEVICE',1,'$NOW','$(date -u -d '+10 minutes' +%Y-%m-%dT%H:%M:%S.000Z)');"

echo "=== 4. GET /api/client/me ==="
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3939/api/client/me; echo

echo "=== 5. GET /api/client/matches/events ==="
curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:3939/api/client/matches/events?cursor=0&limit=10"; echo

echo "=== 6. 清理 ==="
sqlite3 "$DB" "DELETE FROM client_access_tokens WHERE device_id='$DEVICE';"
sqlite3 "$DB" "DELETE FROM client_devices WHERE device_id LIKE 'smoke-%';"
sqlite3 "$DB" "DELETE FROM match_lifecycle_events WHERE match_external_id='$MATCH_ID';"
sqlite3 "$DB" "DELETE FROM match_players WHERE match_id IN (SELECT id FROM matches WHERE external_match_id='$MATCH_ID');"
sqlite3 "$DB" "DELETE FROM matches WHERE external_match_id='$MATCH_ID';"
sqlite3 "$DB" "SELECT 'leftover_matches=' || COUNT(*) FROM matches WHERE external_match_id='$MATCH_ID';"
sqlite3 "$DB" "SELECT 'leftover_events=' || COUNT(*) FROM match_lifecycle_events WHERE match_external_id='$MATCH_ID';"
sqlite3 "$DB" "SELECT 'leftover_devices=' || COUNT(*) FROM client_devices WHERE device_id='$DEVICE';"
echo "smoke done"
