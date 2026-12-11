# New property: from "signed" to "first take" (repo side)

The full SOP lives in the wiki: **`Clients/ES/SOP-NEW-PROPERTY-ONBOARDING-2026-11-06.md`** (ab-wiki; written on branch `claude/es-mini-one-command-20261106-wiki`). It has an owner, an input, the exact command or form, and a check for each of 7 steps. This page lists what the Mini repo provides for each step.

| Step | Owner | What the repo gives you |
|---|---|---|
| 1. Decide (`building_id`, Mini owner, login policy, support path) | Anna + Robbie + the partner | `building_id` rule: lowercase, digits, dashes, never reused (`fsu-1`). It is the S3 prefix `recordings/<building_id>/…` (`upload-queue.js:546`) and the heartbeat row key. Login policy: the installer reports FileVault and `pmset autorestart`, never changes them (`install.sh` preflight). |
| 2. Network | the partner's IT | Outbound HTTPS needed by the agent: `RECORD_POLL_URL` (`https://api.evrybdystudios.com`), the storage host, the upload webhook host. The installer also downloads from GitHub releases; with no GitHub access, use the local-tar path in [INSTALL.md](INSTALL.md). |
| 3. Cloud row | Anna | The agent reads its room config from `studios.fleet_buildings` through the Worker (`obs_sources`, `cameras`, `looks`, `default_look`, `upload_webhook_url`). A Mini set up with a code gets its own room key (`bench-1` still uses the shared `RECORD_CONTROL_KEY`; never mint a code for it). The SOP has the insert template. The row must have `upload_webhook_url` before a setup code works (the endpoint answers 503 and the code is not used). |
| 4. Hardware bench | Robbie | [../SETUP-MAC-MINI.md](../SETUP-MAC-MINI.md) steps 2–5 (OBS, Source Record, obs-websocket, scenes). |
| 5. Mini prep + **one line** | Anna makes a setup code; Robbie runs the line in Terminal on the Mini | Robbie follows [setup/index.html](setup/index.html): the line once (prep, then it stops at OBS's own setup), then again. Anna mints the code when the second run asks: `sb os "select studios.mint_mini_enroll_code('<building_id>', 'anna', interval '1 hour')"` (works once; [RUNBOOK-one-stop-install.md](RUNBOOK-one-stop-install.md) step 8). Robbie: `curl -fsSL https://evrybdystudios.com/install/mini \| bash -s -- --code`, then types the code and the room settings (OBS folder, OBS password, camera login; power strip only after Form 4). No settings file to type, no secret in Slack. [INSTALL.md](INSTALL.md) "One line". The long `ES_MINI_CONFIG` line stays as the fallback ("Fresh Mini"). |
| 6. Acceptance | Robbie, Anna approves | The installer's report covers readbacks R1–R3 and R7. The rest (heartbeat, mic routes, cameras, takes A1–A8, lights refusal, headless) is on the S6 forms. |
| 7. Hand to operations | Anna | The report block gives the backup folder, the runtime folder and version, and the env key names (never values). |

Updates after go-live: `curl -fsSL https://evrybdystudios.com/install/mini | bash` ([INSTALL.md](INSTALL.md) "One line"; no code). Never the `update` op, never `main`.

**Preview relay (optional, per room):** Anna issues the room's certificate on her Mac (lego) and copies `<host>.crt` + `<host>.key` into the Mini's `~/es-preview-certs-inbox`. The next run of the line installs the relay for that host and the room's `BUILDING_ID`. With no certificate it prints "skipped". See [LOCAL-PREVIEW.md](LOCAL-PREVIEW.md).
