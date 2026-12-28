# Remote access to a studio Mini

Fix a Mini without driving to it. The agent installs Tailscale on request and runs it as the Mini's own user: no admin password, no visit. You then use Screen Sharing (and SSH, if Remote Login is on) from your Mac.

It is off until somebody sets it up: the install line on the Mini (next section), or a queued command. Module: `remote-access.js`. Op: `remote_access`, with `setup`, `status` and `remove`. Over the network only the relay queue can run it; the agent's HTTP route answers `not_found`.

## What it needs

- Apple silicon and **macOS 15 or later** (the pinned build does not run on older ones). Setup says `macos_too_old` or `unsupported_arch` and changes nothing.
- Screen Sharing on, and the password of the Mini's user.
- That user logged in. It is a user LaunchAgent (`com.es.remote-access`), so **nothing works before login**, after a reboot or a power cut included. The Mini at each property logs in by itself. So automatic login must be on and FileVault off; the install report has a line for each.

## Set up with the install line

A new Mini is asked for the account to sign in with. On a Mini that is already set up, add it to the line:

```bash
curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --remote-login OWNER@example.com --remote-tailnet TAILNET
```

(`--remote-tailnet` may be left out, but it can't be added later without removing remote access first. The line installs remote access only once the install pin points at a release that has this step.)

The sign-in link is shown on the Mini's own screen and nowhere else: not in the report, not in a log. Sign in there within 5 minutes, or press Return and run the line again later. The report states it:

| `remote access:` line | Meaning |
| --- | --- |
| `connected` | the expected account is signed in and the shields are down |
| `sign-in needed` | set up, nobody has signed in: run the line again for the link |
| `missing (…)` | not set up, or setup did not finish; the reason is in the brackets |
| `not checked (…)` | dry run, rollback, or the install did not finish |

`screen sharing:`, `automatic login:` and `FileVault:` are read, never changed. A run that cannot finish this step still finishes the install. It does not start while a take is recording or paused, or an upload is running (a Start in its first seconds is not seen). A Mini already connected as asked is left untouched, and a run without the flags keeps the stored account and tailnet. A different account or tailnet typed on a Mini that may be signed in changes nothing, so a typo cannot sign a working connection out. To move a Mini to another account, remove remote access first (queue `remove`, below, or delete the machine in the Tailscale console), then run the line with the new account. That move has not been tried on a real Mini.

## Why this and not Tailscale's system service

Chosen 28 Dec 2026 for the install line. The system service runs before login, which this does not. This one was chosen anyway:

- **The account guard.** Shields stay up until the named account is seen. The system service has no such check: whoever opens its sign-in link decides which network the Mini joins, and it accepts connections at once.
- **One line, no admin step.** No package to install, no admin password, nothing to click through.
- **One thing to support.** It is what both studio Minis run since 25 Dec 2026, and the Fleet heartbeat reports it.

The cost: after a restart nothing is reachable until the Mini's user is logged in. A studio Mini needs automatic login anyway, for OBS. Where a property will not allow automatic login, or wants FileVault on, set up the system service by hand instead, with an admin present.

## What setup does

1. Refuses while a take is recording or paused, or an upload is running.
2. Downloads Tailscale 1.106.7 (Homebrew's build, about 16 MB), checks its pinned SHA-256 before unpacking, and keeps only `tailscale` and `tailscaled` in `~/Library/Application Support/es-remote-access/`. A self-update never touches that folder.
3. Starts `tailscaled` in userspace mode from the LaunchAgent. The machine name is the room id (`room-1`). No DNS changes, no routes, no exit node, no Tailscale SSH.
4. Answers with a sign-in link if one is needed. The answer arrives when setup is done, not at once; `status` shows `running: setup` meanwhile. Only `setup` returns the link, and its result row keeps it until you strip it. The agent does not write it to its log.

The daemon prints the link too. Its output is discarded, and it runs with `TS_NO_LOGS_NO_SUPPORT=true`, so it writes no log file and uploads no logs; `TS_LOGS_DIR` keeps the one small log settings file it still writes inside `es-remote-access`, where `remove` deletes it. Two costs: Tailscale support cannot help with this machine, and a tailnet that requires device logs (network flow logs) will not run it.

## The wrong-account guard

Whoever opens the link decides which private network the Mini joins. So:

- The Mini comes up **shields up**: it accepts no incoming connection at all.
- The command names the expected login (`expect_login`, optionally `expect_tailnet`). The agent checks every 10 seconds until it matches, then lowers the shields. Only then does anything say `connected`.
- Any other login is logged out, its local key deleted and the daemon stopped. The result is `wrong_account`. Queue `setup` again to get a new link. If the result also has `not_done` (`shields_up`, `unload`), that step could not be confirmed: queue `remove`, check it says `ok`, and delete the machine in the console.
- If the agent is not running when someone signs in, the shields simply stay up.

A `setup` with a different `expect_login` than the one in use also logs the Mini out, so a typo costs one more sign-in (not a visit).

## Exposure: read before signing a Mini in

In userspace mode **every port that listens on the Mini's localhost is reachable from the tailnet**, TCP and UDP. Tailscale's `netstack.go` (1.106.7) forwards a connection to the Mini's tailnet address to `127.0.0.1` on the same port, and there is no local setting that limits it to some ports. Shields up is all or nothing.

That includes the agent (8787), OBS WebSocket (4455), the preview relay's control API (9997), and anything added later. Forwarded connections arrive **from 127.0.0.1**, so a service that trusts local callers will trust them.

The only limit is the tailnet's access rules. **A new tailnet's default allows everything, so it must be replaced.** It is this rule in `grants` ([grant examples](https://tailscale.com/docs/reference/examples/grants#allow-all)), or on an older tailnet the same thing in `acls` as `"dst": ["*:*"]`:

```jsonc
"grants": [{ "src": ["*"], "dst": ["*"], "ip": ["*"] }]
```

Remove the rule but keep the section as an empty list (`"grants": []`). Do not just delete the access sections: a policy with none falls back to allow-all ([ACLs](https://tailscale.com/docs/features/access-control/acls), [deny all](https://tailscale.com/docs/reference/examples/acls#deny-all)). Rules only add access: any rule in either section with `*`, `*:*` or `autogroup:self` that covers the Mini opens every port again.

In the Tailscale admin console, Access controls, with your own login in place of `OWNER@example.com` and the Mini's tailnet address in place of `100.x.y.z`:

```jsonc
{
  "hosts": {
    "room-1": "100.x.y.z"
  },
  "grants": [],
  "acls": [
    // Only the owner, only Screen Sharing and SSH. The Mini is never a source.
    { "action": "accept", "src": ["OWNER@example.com"], "dst": ["room-1:5900,22"] }
  ],
  "tests": [
    {
      "src": "OWNER@example.com",
      "accept": ["room-1:5900", "room-1:22"],
      "deny": ["room-1:8787", "room-1:4455", "room-1:9997"]
    }
  ]
}
```

If other devices in the tailnet need to reach each other, keep rules for them by name. Do not tag the Mini: a tagged machine has no user login, and the guard would reject it.

The Mini's address is known only after it signs in. So **remove the default allow-all rule first** (leaving the empty list; nothing can reach a new machine then), sign the Mini in, add its two lines.

Also in the console, on the Mini's row: **Disable key expiry**. Otherwise it drops off after about six months and needs a new sign-in.

## The database change (needed first, written in es-os-app, not applied)

The live `record_commands_op_check` does not allow `remote_access`. The migration belongs to es-os-app: `0166_record_commands_remote_access_op.sql`, with its rollback and test. Same method as 0149 and 0164: read the live list, append at the end, refuse any shape it does not know. No Worker change is needed: the poll already hands `payload` to the Mini and stores the result.

Reusing an op that is already allowed would avoid this, but would hide remote access under another name in the audit trail and could collide with an op the app can queue. One small migration is better.

Up:

```sql
DO $$
DECLARE
  op_attnum smallint;
  con_name text;
  con_def text;
  con_count int;
  allowed text[];
BEGIN
  SELECT attnum INTO op_attnum
  FROM pg_attribute
  WHERE attrelid = 'studios.record_commands'::regclass AND attname = 'op' AND NOT attisdropped;

  SELECT count(*) INTO con_count
  FROM pg_constraint
  WHERE conrelid = 'studios.record_commands'::regclass AND contype = 'c' AND conkey = ARRAY[op_attnum];

  IF con_count = 0 THEN
    RAISE NOTICE 'record_commands.op has no CHECK constraint; remote_access is already allowed';
    RETURN;
  END IF;
  IF con_count > 1 THEN
    RAISE EXCEPTION 'record_commands.op has % CHECK constraints; extend it by hand', con_count;
  END IF;

  SELECT conname, pg_get_constraintdef(oid) INTO con_name, con_def
  FROM pg_constraint
  WHERE conrelid = 'studios.record_commands'::regclass AND contype = 'c' AND conkey = ARRAY[op_attnum];

  IF con_def ~ '^CHECK \(\(\(?op\)?(::text)? = ANY \(\(?ARRAY\[''[a-z0-9_]+''::[a-z ]+(, ''[a-z0-9_]+''::[a-z ]+)*\]\)?(::text\[\])?\)\)\)$' THEN
    SELECT array_agg(m.match[1] ORDER BY m.n) INTO allowed
    FROM regexp_matches(con_def, '''([a-z0-9_]+)''', 'g') WITH ORDINALITY AS m(match, n);
  ELSIF con_def ~ '^CHECK \(\(\(?op\)?(::text)? = ANY \(''\{[a-z0-9_]+(,[a-z0-9_]+)*\}''::[a-z ]+\[\]\)\)\)$' THEN
    allowed := string_to_array(substring(con_def FROM '''\{([a-z0-9_,]+)\}'''), ',');
  ELSE
    RAISE EXCEPTION 'unexpected record_commands op CHECK %: %', con_name, con_def;
  END IF;

  IF 'remote_access' = ANY (allowed) THEN
    RAISE NOTICE 'record_commands op CHECK % already allows remote_access', con_name;
    RETURN;
  END IF;

  EXECUTE format('ALTER TABLE studios.record_commands DROP CONSTRAINT %I', con_name);
  EXECUTE format(
    'ALTER TABLE studios.record_commands ADD CONSTRAINT record_commands_op_check CHECK (op IN (%s))',
    (SELECT string_agg(quote_literal(o), ', ' ORDER BY n) FROM unnest(array_append(allowed, 'remote_access')) WITH ORDINALITY AS u(o, n))
  );
END $$;
```

Down (`supabase/rollback/…`, run with `psql -v ON_ERROR_STOP=1`):

```sql
begin;
set local lock_timeout = '5s';

do $$
declare
  v_held integer;
  op_attnum smallint;
  con_count integer;
  con_name text;
  con_def text;
  allowed text[];
  kept text[];
begin
  select count(*) into v_held from studios.record_commands where op = 'remote_access';
  if v_held > 0 then
    raise exception 'rollback: % record_commands row(s) use remote_access; export and remove them first', v_held
      using errcode = 'P0003';
  end if;

  select attnum into op_attnum from pg_attribute
   where attrelid = 'studios.record_commands'::regclass and attname = 'op' and not attisdropped;
  select count(*) into con_count from pg_constraint
   where conrelid = 'studios.record_commands'::regclass and contype = 'c' and conkey = array[op_attnum];
  if con_count = 0 then
    raise notice 'rollback: record_commands.op has no CHECK; nothing to restore';
    return;
  end if;
  if con_count <> 1 then
    raise exception 'rollback: expected one op CHECK, found %', con_count using errcode = 'P0003';
  end if;
  select conname, pg_get_constraintdef(oid) into con_name, con_def from pg_constraint
   where conrelid = 'studios.record_commands'::regclass and contype = 'c' and conkey = array[op_attnum];
  if con_def ~ '^CHECK \(\(\(?op\)?(::text)? = ANY \(\(?ARRAY\[''[a-z0-9_]+''::[a-z ]+(, ''[a-z0-9_]+''::[a-z ]+)*\]\)?(::text\[\])?\)\)\)$' then
    select array_agg(m.match[1] order by m.n) into allowed
      from regexp_matches(con_def, '''([a-z0-9_]+)''', 'g') with ordinality as m(match, n);
  elsif con_def ~ '^CHECK \(\(\(?op\)?(::text)? = ANY \(''\{[a-z0-9_]+(,[a-z0-9_]+)*\}''::[a-z ]+\[\]\)\)\)$' then
    allowed := string_to_array(substring(con_def from '''\{([a-z0-9_,]+)\}'''), ',');
  else
    raise exception 'rollback: unexpected op CHECK %: %', con_name, con_def using errcode = 'P0003';
  end if;
  if not ('remote_access' = any (allowed)) then
    raise notice 'rollback: op CHECK % does not hold remote_access; nothing to restore', con_name;
    return;
  end if;
  select array_agg(o order by n) into kept from unnest(allowed) with ordinality as u(o, n) where o <> 'remote_access';

  execute format('alter table studios.record_commands drop constraint %I', con_name);
  execute format('alter table studios.record_commands add constraint %I check (op in (%s))', con_name,
    (select string_agg(quote_literal(o), ', ' order by n) from unnest(kept) with ordinality as u(o, n)));
end $$;

notify pgrst, 'reload schema';

commit;
```

## Commands

A queued row must be picked up within 2 minutes, or the Mini ignores it. Replace the room id, login and tailnet. `TAILNET` is `CurrentTailnet.Name` in `tailscale status --json` on your Mac; without `expect_tailnet` the right login on another tailnet is accepted.

```bash
sb os "insert into studios.record_commands (building_id, op, payload) values ('bench-1', 'remote_access', '{\"action\":\"setup\",\"expect_login\":\"OWNER@example.com\",\"expect_tailnet\":\"TAILNET\"}'::jsonb) returning id"
sb os "insert into studios.record_commands (building_id, op, payload) values ('bench-1', 'remote_access', '{\"action\":\"status\"}'::jsonb) returning id"
sb os "insert into studios.record_commands (building_id, op, payload) values ('bench-1', 'remote_access', '{\"action\":\"remove\"}'::jsonb) returning id"
sb os "select status, result from studios.record_commands where id = '<id>'"
```

The heartbeat also carries `remote_access` (`connected`, `sign_in_needed`, `wrong_account`, `down`, `unverified`, `needs_approval`, `setting_up`) once set up. It is left out if the heartbeat has no room for it.

| Result | Meaning | Do |
|---|---|---|
| `sign_in_needed` | waiting for you | open `sign_in_url` from the `setup` result in a browser signed in to the expected account; lost or expired: queue `setup` again |
| `connected` | verified, shields down | connect |
| `needs_approval` | the tailnet asks for device approval | approve it in the console |
| `wrong_account` | signed in as someone else, undone | queue `setup` again |
| `down` | set up, daemon not answering | `status` again, then `setup` |
| `busy` | a take or an upload | wait, queue again |
| `download_failed`, `hash_mismatch` | the download did not check out; nothing installed | queue again; if it repeats, stop |

## Rollout

`update` pulls this repo's `main`, so a Mini can only get this after a merge (GitHub caches raw files for about 5 minutes). Always one test Mini first: `update`, `setup`, sign in, check the connection, one test recording, a restart that comes back `connected`. Only then a Mini at a property, with nothing booked. After sign-in, strip the link from the stored `setup` results. The step-by-step list is kept with the operator's private notes.

## Connect from your Mac

With Tailscale on your Mac signed in to the same account: Finder, Go, Connect to Server, `vnc://room-1` (or `open vnc://room-1` in Terminal). Sign in with the Mini user's name and password. If Remote Login is on: `ssh <user>@room-1`. If the name does not resolve, use the Mini's tailnet address from `status`.

## Rollback

- Turn remote access off: queue `remove`. It signs out, unloads the LaunchAgent and deletes only its own files. Then delete the machine in the Tailscale console (always do this if `logged_out` is false).
- `uninstall.sh` from this version also turns it off: it unloads the job and deletes its LaunchAgent and folder. It does not sign out, so delete the machine in the console.
- **A Mini that got this version through `update` still has its old `uninstall.sh`**, because `update` copies only the files in `modules.txt`. The old script leaves remote access running with nothing checking the account. On such a Mini, queue `remove` before uninstalling, or run `uninstall.sh` from a fresh copy of this repo.
- Cut access at once, without the Mini: delete or disable the machine in the console.
- Go back to older agent code: queue `remove` **first** (older code does not watch the account or know the op), then revert on `main`, wait 10 minutes and queue `update`, or run the package installer.
- The database change can stay. To undo it, use the down SQL above after removing the `remote_access` rows.

## Self-update on a package-installed Mini

`update` works there: the agent runs from `~/es-mini-agent-runtimes/<version>-<commit>/`, which its own user can write, and launchd (`KeepAlive`) restarts `server.js` from that folder. Reproduced on 2026-12-25 with a folder built from release 2026.12.16-2 (a small script stood in for launchd).

Two things to know:

- The folder keeps its old name, and `modules.txt` and `package.json` in it are not rewritten. The heartbeat's version and commit are right.
- Running the one line again while it still points at the old release **stops** with "the running folder no longer matches the package". Nothing breaks. Publish a new release once bench-1 has proven this.

A failed download or boot test leaves the old code running. There is no remote undo for code that passes the boot test and then fails, which is why bench-1 goes first.

## Not proven yet

- That no file holds the link after a real sign-in request. The two log settings were checked on the pinned daemon without signing in.
- A real sign-in and a real connection over the tailnet, Screen Sharing included.
- That shields up blocks forwarded connections on a live tailnet (read in Tailscale's source: the filter runs before the forwarding).
- The LaunchAgent on a real Mac, and its return after a restart.
- The macOS version of the Mini at each property.
- A power cut in the middle of writing one file during `update`. Between files the agent starts at every point (tested with the released updater). A half-written file could stop it, so run `update` when the power is safe. The updater had this limit before.
- Whether macOS shows a firewall or "background item" notice on the Mini's screen.
