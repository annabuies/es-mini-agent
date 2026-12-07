# The Florence, room `florence-1`: worksheet (2026-12-07)

**Nothing here has been run.** Every command that writes is Anna's, in her own terminal, one yes each. No passcode, key, code or token belongs in this file.

## Values

| Item | Value | State |
| --- | --- | --- |
| Property | The Florence, `fccbc9d1-b365-43ea-98d1-9c22b7ce1d89` | name read from `studios.properties`, 12-07 |
| Room id (`building_id`) | `florence-1` | **Decided: Anna, 2026-12-07.** Not `the-florence-room-1` (the 12-04 setup sheet's name). Read live 12-07: neither id exists yet in `fleet_buildings`, `physical_rooms` or `portal_clients`. A room id is never renamed or reused |
| Cameras | 2 | **UNCONFIRMED** (12-04 setup sheet, from the contract summary). Confirm with Robbie |
| Mics | 3 | **UNCONFIRMED** (same source). Confirm with Robbie |
| Rooms today | one: `bench-1` | `studios.physical_rooms` and `studios.fleet_buildings`, read 12-07 |
| Setup codes and room keys today | none | `studios.mini_enroll_codes` and `studios.mini_room_credentials` are empty, read 12-07 |

## Never use `bench-1`

**Never mint or redeem a setup code for `bench-1`.** Redeeming a code gives the building its own room key, and from that moment `api/record.js:758-773` and `:885-892` refuse the shared key for it (403 `room_key_required`). The live Mini in Charlotte uses the shared key, so it would stop taking commands until it was set up again.

## Order

| Step | What | From the SQL below | Note |
| --- | --- | --- | --- |
| A | The Mini's building row | STEP 3a | Needed before any code. It must have `upload_webhook_url`, or the code exchange answers 503 and the code is not used. Adds no physical room |
| B | The probe | runbook step 6 | Proves the cloud side from Anna's Mac |
| C | Room and ops rows | STEP 3d | **Read "What a second live room still needs" first.** This is the step that makes it a second live room |
| D | Room iPad login | STEP 3c | Fill the placeholders in the terminal only |
| E | Setup code, then the Mini | command below, runbook step 8 | Mint right before the run that asks for it |

## The setup code

Mint it when Robbie is on the phone and the Mini has stopped to ask for it (the second run of the line). It prints once. It works once. Making a new one cancels the unused one.

```
sb os "select studios.mint_mini_enroll_code('florence-1', 'anna', interval '1 hour')"
```

Read it to Robbie by phone. Never Slack, email, chat or a file. (The SQL output below mentions 24 hours; 1 hour is enough.)

## What a second live room still needs

None of these is changed by this work. Each one is **Anna decides**.

| # | What | Where (es-os-app) | What happens if nothing changes | Who |
| --- | --- | --- | --- | --- |
| 1 | One booking calendar for all rooms | `lib/availability.js:65-69`, `api/reserve.js:345-351` | A booking in Charlotte blocks that time (and the reset buffer) at The Florence, and the other way round. Plan: settle before 12-14 | **Anna decides** |
| 2 | `RECORD_TARGET_BUILDING_ID` is one value | `lib/authz.js:177-184` | The ops key always acts on that one room, whatever a request names | **Anna decides** |
| 3 | A member with no booking, once there are two physical rooms | `lib/authz.js:197-199` | Today, with one room, a Charlotte member or staff member with no booking still reaches it. After STEP 3d they get `no_building` | **Anna decides**, before STEP 3d |
| 4 | The shared record key | `api/record.js:878-893`, `api/mini-enroll.js:19-24` | A Mini set up by code gets its own key, so `florence-1` does not share. The shared key stays for `bench-1` and ops | **Anna decides** whether `bench-1` ever moves to its own key |

## Room SQL (printed, not run)

Printed on 2026-12-07 by es-os-app, with no network and no secrets:

```
node scripts/os-room-setup-sql.mjs --property fccbc9d1-b365-43ea-98d1-9c22b7ce1d89 --room florence-1 --cameras 2 --mics 3
```

Camera and mic counts in it are **UNCONFIRMED**.

```sql
-- Room setup for review. Nothing here has been run. This script never connects to anything.
-- Property fccbc9d1-b365-43ea-98d1-9c22b7ce1d89, room florence-1, 2 camera(s), 3 mic(s).
-- Fill every <PLACEHOLDER> in your own terminal. Credentials never go in this output, a file or a chat.
-- The room id (building_id) and physical_room_id are the same value by convention (SOP 3d).
-- No admin op exists for these rows today; staff create the property, Anna runs the rows below.

-- STEP 3a. The Mini's building row (one per room)
insert into studios.fleet_buildings (building_id, obs_sources, cameras, looks, default_look, upload_webhook_url, note)
values (
  'florence-1',
  array['cam1','cam2'],
  '[{"name":"cam1","host":"<cam1 ip>","capture":"rtsp"},{"name":"cam2","host":"<cam2 ip>","capture":"rtsp"}]'::jsonb,
  '{}'::jsonb,
  null,
  '<UPLOAD_WEBHOOK_URL from 1Password>',
  '<property>, florence-1. 2 cameras, 3 mics. Mini <model>. Onboarded <YYYY-MM-DD>.'
);

-- STEP 3d. The room and its ops row, linked to the property
insert into studios.physical_rooms (physical_room_id, reservation_resource, studio_id, note)
values ('florence-1', '<RESERVATION_RESOURCE_KEY>', '<studio_id>', '<property>, florence-1')
on conflict do nothing;

insert into studios.fleet_building_ops (building_id, property_id, label, owner_name, alert_channel, expected_online_by, notes)
values ('florence-1', 'fccbc9d1-b365-43ea-98d1-9c22b7ce1d89', '<Property · room>', '<WHO_TO_CALL>', '<ALERT_CHANNEL_ID or null>', '<install day> 23:00+00', '<login policy; where the Mini sits>')
on conflict (building_id) do nothing;

-- STEP 3c. The kiosk iPad room login (a room account, account_kind = room)
-- The iPad signs in as this account (api/login.js, op "room"), or staff sign it in with op "room_staff".
-- <ROOM_PASSWORD_VALUE>: a long random value from 1Password; the kiosk never types it.
-- <ROOM_TOKEN_SHA256>: run `node scripts/room-token.js` in your terminal; store the token in 1Password and paste only the sha256 line here.
insert into studios.portal_clients (code, password, label, studio_id, building_id, account_kind, active, is_demo, record_booking_exempt, owns_studio, brand_key, room_token_hash)
values ('room-florence-1', '<ROOM_PASSWORD_VALUE>', '<Property · room>', '<studio_id>', 'florence-1', 'room', true, false, false, false, 'evrybdy', '<ROOM_TOKEN_SHA256>');

-- READ BACK (read-only). Expect one row each; the webhook and the token hash print only as yes/no.
-- sb os "select building_id, obs_sources, jsonb_array_length(cameras) n_cam, (upload_webhook_url is not null) has_webhook from studios.fleet_buildings where building_id = 'florence-1'"
-- sb os "select r.physical_room_id, o.property_id, o.label, o.expected_online_by from studios.physical_rooms r join studios.fleet_building_ops o on o.building_id = r.physical_room_id where r.physical_room_id = 'florence-1'"
-- sb os "select code, label, studio_id, building_id, account_kind, active, (room_token_hash is not null) has_token from studios.portal_clients where code = 'room-florence-1'"

-- SETUP CODE for the Mini (one step per line; run each yourself, then read the code to Robbie by phone)
-- 1. Confirm the building row exists (the read-back above).
-- 2. Mint the code. It prints once, as XXXX-XXXX, and expires in 24 hours:
--    sb os "select studios.mint_mini_enroll_code('florence-1', 'anna', interval '24 hours')"
-- 3. Do not paste the code into chat, a ticket or a file. Say it by phone.
-- 4. Robbie types it on the Mini when bootstrap.sh asks.
```
