#!/bin/bash
set -e
DB=/var/www/xbed/data/xbed.db
SID=$(openssl rand -hex 32)
sqlite3 "$DB" "INSERT INTO sessions (id,user_id,level_snapshot,ip,user_agent,expires_at) VALUES ('$SID',1,2,'127.0.0.1','credit-script',strftime('%Y-%m-%dT%H:%M:%fZ','now','+2 hours'));"
echo "session=$SID"
echo "=== 补录 match 30 ==="
curl -s --max-time 20 -X POST "http://127.0.0.1:3939/api/admin/matches/30/credit-player" \
  -H "Content-Type: application/json" -H "Cookie: xbed_sess=$SID" \
  -d '{"gameId":"cjlzhitong","reason":"比赛结束后才注册账号并补报，补录本场成绩"}' ; echo
echo "=== 补录 match 31（pending，仅绑定不结算）==="
curl -s --max-time 20 -X POST "http://127.0.0.1:3939/api/admin/matches/31/credit-player" \
  -H "Content-Type: application/json" -H "Cookie: xbed_sess=$SID" \
  -d '{"gameId":"cjlzhitong","reason":"比赛结束后才注册账号并补报，补录本场成绩"}' ; echo
echo "=== 结果核对 ==="
sqlite3 -header -column "$DB" "SELECT id,match_id,user_id,game_id FROM match_players WHERE lower(game_id)='cjlzhitong';"
sqlite3 -header -column "$DB" "SELECT id,season_id,match_id,delta,reason,balance_after,created_by FROM point_transactions WHERE user_id=11;"
sqlite3 -header -column "$DB" "SELECT * FROM player_statistics WHERE user_id=11;"
sqlite3 -header -column "$DB" "SELECT * FROM lifetime_statistics WHERE user_id=11;"
echo "=== 审计 ==="
sqlite3 -header -column "$DB" "SELECT id,actor_id,action,target,created_at FROM audit_logs WHERE action='match.credit_player' ORDER BY id DESC LIMIT 3;"
sqlite3 "$DB" "DELETE FROM sessions WHERE id='$SID';"
echo "session cleaned"
