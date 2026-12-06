#!/bin/bash
set -euo pipefail
DB=/var/www/xbed/data/xbed.db
sqlite3 "$DB" "DELETE FROM match_players WHERE match_id IN (SELECT id FROM matches WHERE external_match_id LIKE 'smoke-%');"
sqlite3 "$DB" "DELETE FROM match_lifecycle_events WHERE match_external_id LIKE 'smoke-%';"
sqlite3 "$DB" "DELETE FROM matches WHERE external_match_id LIKE 'smoke-%';"
sqlite3 "$DB" "DELETE FROM client_access_tokens WHERE device_id LIKE 'smoke-%';"
sqlite3 "$DB" "DELETE FROM client_devices WHERE device_id LIKE 'smoke-%';"
echo -n "matches_left="; sqlite3 "$DB" "SELECT COUNT(*) FROM matches WHERE external_match_id LIKE 'smoke-%';"
echo -n "events_left="; sqlite3 "$DB" "SELECT COUNT(*) FROM match_lifecycle_events WHERE match_external_id LIKE 'smoke-%';"
echo -n "devices_left="; sqlite3 "$DB" "SELECT COUNT(*) FROM client_devices WHERE device_id LIKE 'smoke-%';"
echo -n "total_matches="; sqlite3 "$DB" "SELECT COUNT(*) FROM matches;"
