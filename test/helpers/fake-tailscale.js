'use strict';

// Stand-ins for the tailscale CLI and launchctl, shared by remote-access.test.js and
// bootstrap.test.js. Both keep their state in the JSON file named by FAKE_TS_WORLD.

const VERSION = '1.106.7';
const URL_SECRET = 'https://login.tailscale.com/a/TESTSIGNIN123';

const FAKE_TAILSCALE = `#!${process.execPath}
const fs = require('fs'); const path = require('path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('${VERSION}\\n  fake'); process.exit(0); }
const home = path.dirname(args.shift().slice('--socket='.length));
const file = process.env.FAKE_TS_WORLD;
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const w = read();
const save = () => fs.writeFileSync(file, JSON.stringify(w));
const cmd = args[0];
if (cmd !== 'status' && cmd !== 'debug') { w.calls.push(args.join(' ')); save(); }
if (!w.daemon) { process.stderr.write('failed to connect to local tailscaled'); process.exit(1); }
if (cmd === 'status') {
  // loginAfter: that many status reads after the link appeared, loginAs has signed in.
  if (w.loginAfter && w.authUrl && w.state !== 'Running') {
    w.reads = (w.reads || 0) + 1;
    if (w.reads >= w.loginAfter) { w.login = w.loginAs; w.state = 'Running'; }
    save();
  }
  const st = { BackendState: w.state, AuthURL: w.authUrl || '', Self: { HostName: w.hostname || 'fake', TailscaleIPs: w.state === 'Running' ? ['100.64.0.7', 'fd7a::7'] : [] } };
  if (w.login) { st.Self.UserID = 42; st.User = { 42: { LoginName: w.login } }; st.CurrentTailnet = { Name: w.tailnet || w.login }; st.Self.KeyExpiry = '2027-06-23T00:00:00Z'; }
  console.log(JSON.stringify(st));
} else if (cmd === 'debug') {
  console.log(JSON.stringify({ ShieldsUp: w.shields }));
} else if (cmd === 'set') {
  if (w.deafShields) process.exit(1);
  for (const a of args) if (a.startsWith('--shields-up=')) w.shields = a.endsWith('=true');
  save();
} else if (cmd === 'up') {
  w.shields = args.includes('--shields-up=true');
  if (w.instantLogin) { w.login = w.instantLogin; w.state = 'Running'; save(); process.exit(0); }
  w.authUrl = w.upUrl || '${URL_SECRET}'; save();
  process.stderr.write('To authenticate, visit: ${URL_SECRET}\\n');
  setTimeout(() => process.exit(1), 5000);
} else if (cmd === 'logout') {
  w.login = null; w.state = 'NeedsLogin'; w.authUrl = ''; save();
}
`;

const FAKE_LAUNCHCTL = `#!${process.execPath}
const fs = require('fs');
const file = process.env.FAKE_TS_WORLD;
const w = JSON.parse(fs.readFileSync(file, 'utf8'));
const [verb, arg] = process.argv.slice(2);
if (verb === 'list') process.exit(w.loaded ? 0 : 113);
w.launchctl.push(verb);
if (verb === 'load') { if (!fs.existsSync(arg)) process.exit(1); w.loaded = true; w.daemon = true; }
// stuck: 'unload' = only unload fails; 'all' = remove by label fails too.
if (verb === 'unload' && !w.stuck) { w.loaded = false; w.daemon = false; }
if (verb === 'remove') { if (w.stuck === 'all') { fs.writeFileSync(file, JSON.stringify(w)); process.exit(1); } w.loaded = false; w.daemon = false; }
fs.writeFileSync(file, JSON.stringify(w));
`;

module.exports = { VERSION, URL_SECRET, FAKE_TAILSCALE, FAKE_LAUNCHCTL };
