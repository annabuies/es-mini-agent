# S09 Mini result — local candidate, pending independent audit

Requirements: R46 downgrade protection, R47 installer safety, R45 shared version order, R67 room key carried by the installer. No production Mini command, release, push or PR was run.

Base `c2b719f31d533b3dbd2f170fe49081bb7b171295`; merged current `origin/main` containing `d63bf49cec644b4304c9a7db903cb45915d50722`; code tip `5beda99479a8780706b54c30289d91f00370f461` (preceded by S09 `09d21514f5739fe358e94629ffaa2416b9e4e8a2`). Direct S09 files: `bootstrap.sh`, `install.sh`, `scripts/build-mini-package.sh`, `self-update.js`, fleet-release fixture and tests. The main merge also changes `server.js` and other runtime files; S09 did not edit `server.js` directly.

The installer now refuses when recording, paused, upload queued/active, watch copy pending, upload state absent, or a durable upload webhook outbox is pending/unreadable. It refuses older, malformed, same-version/different-commit, and unknown-running-version targets as specified by fleet-release/1. The `update` op has no pinned target from current `server.js`; it refuses before download, so no S08 `server.js` change is needed for the current safe default. If remote pinned updates become a later product decision, S08 must pass the target and extend `busyReason` to paused and webhook-outbox state before enabling them.

## Evidence from clean archive of code tip

- `bash -n install.sh`, `node --check test/install-v2.test.js`: exit 0.
- `nice -n 10 node --test --test-concurrency=1 test/fleet-release-v1.test.js test/bootstrap.test.js`: exit 0, 44 pass / 0 fail / 0 skip; `evidence/mini-focused.log`.
- `nice -n 10 node --test --test-concurrency=1 --test-name-pattern='R47: v2 refuses' test/install-v2.test.js`: exit 0, 1/1 pass; `evidence/mini-outbox-tip.log`. This one test runs both a pending and a malformed outbox in separate sandbox Minis and asserts no runtime change or secret output.
- Fail-before: the same new test with `ES_MINI_TEST_INSTALLER` pointed at `09d2151:install.sh` exits 1, 0 pass / 1 fail: the old installer returns success with a pending webhook outbox. `evidence/mini-outbox-base.log`. This is an expected red baseline, not a tip failure.
- Full `test/install-v2.test.js` and `npm test`: **not run at this result checkpoint**; the A01B `heavy-cpu-2.lock` was still held and the pack permits one heavy job at a time. The pre-reboot unexplained install-v2 failure remains unclassified until the whole file runs under the lease. Do not turn this into a GO claim.

The fixture-secret string scan of the three cited logs found zero matches. Test export: `/Users/annabui/code/_worktrees/es-unified/_scratch/s09/mini-5beda-export` (archive plus local git object metadata for the historical test fixture). No real `launchd`, room, or installer endpoint was touched.

Contract `fleet-release/1`: `/Users/annabui/code/ab-wiki/Clients/ES/JUMPSTARTS/2026-11-12-unified-next-build/contracts/fleet-release-v1.md`, SHA-256 `26d62eb4a32a3cb360e22312094bb6cd21db527dfa7dec38d41ac3f52f008975`. This is the local frozen text pending C00 recording. New published agent version must be at least `2026.11.12-1`; S08/I01 owns that integrated bump. Rollback is only through the guarded backup path or an explicitly authorized exact older target. Field installation and busy-state readback remain separate Anna-approved gates.
