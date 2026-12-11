# Robbie messages, 2026-11-09 (drafts, Anna sends, never Claude)

Written for Robbie. Short lines, no em dashes, no client names. Fill the `<…>` parts before sending. Never paste a setup code into Slack: say it by phone or in person.

---

## Draft 1: the new install line (send after runbook steps 1 to 5 are done)

Hey Robbie, the Mini install is now one line, like Homebrew.

To update a Mini, open Terminal on the Mini itself (not over SSH) and paste:

```
curl -fsSL https://evrybdystudios.com/install/mini | bash
```

It checks everything, shows a plan, and asks you to type yes.
Pick a time with nothing booked for about 30 minutes.

For a brand-new Mini, I make a setup code for that room first.
It works once. I'll tell you the code on a call, right before you run it.
Then you paste:

```
curl -fsSL https://evrybdystudios.com/install/mini | bash -s -- --code
```

It asks for the code, then the room settings:
- the OBS recording folder (press Return for the default)
- the OBS WebSocket password
- the camera web login
- the power strip, only if it passed the bench test

Passwords are hidden while you type.
Nothing secret goes in Slack or in a file you have to make.

When it finishes it says DONE.
Please send me everything from the line "===== ES MINI INSTALL REPORT =====" to the end.
It only has names and versions, never a password.

If it says STOPPED, nothing was changed. The line above tells you why.
If it says INSTALL FAILED, the Mini went back to the old version by itself. Send me the whole window.

The preview relay is built in now.
Once I copy the room's certificate onto the Mini, the same line sets the relay up too.
Until then it just says "skipped".

Could you run the update line on bench-1 this week as a test?
It should say "ALREADY INSTALLED", since bench-1 is already on the latest version.

---

## Draft 2: questions for the next rooms (send with draft 1, or on its own)

A few questions so the next installs go smoothly:

1. Should studio.evrybdystudios.com get an "Install" page on your Netlify site, or is a link from us enough?
2. Who runs installs: only you, or also the property's IT or other installers? That decides who needs a sign-in to make setup codes later.
3. For the upcoming rooms, does the property buy the Minis, or do you set them up on your bench and ship them?
4. Is there a standard OBS scene set per room type (Creator, Conversation)? If so, we can install it automatically later.
5. Which camera models and admin users will the new rooms use?
6. Does the property's IT allow the Mini to reach github.com and api.evrybdystudios.com?

---

## Notes for Anna (not for Robbie)

- Draft 1 assumes runbook steps 1 to 5 are live: the line 404s or fails until the release assets and the edge redirect are up.
- bench-1's update run also installs the relay if its certificate is already in `~/es-preview-certs-inbox` (runbook step 7). If you don't want that yet, send the `--no-relay` line instead.
- Open from 2026-11-08 (memory): Robbie said "let's talk this week" about installs, delivery and auto-editing, and two questions are still unanswered. Questions 2 and 3 above overlap with that thread. Read it before sending.
