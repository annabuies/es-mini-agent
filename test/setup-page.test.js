'use strict';

// docs/setup/index.html: every command on the page must be one bootstrap.sh itself documents,
// at the one address the /install/mini route serves, and the page must carry nothing private.
//
// The route lives in another repo (ab-wiki, es-site-edge). Set ES_SITE_EDGE_SRC to its
// src/install.js to check the page against the real route; without it that one test is skipped.
//
// What this cannot prove: how the page looks, that the Copy button works in Safari, or that
// the iPad wording matches the app (those strings live in es-os-app).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

const projectDir = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(projectDir, 'docs', 'setup', 'index.html'), 'utf8');
const boot = fs.readFileSync(path.join(projectDir, 'bootstrap.sh'), 'utf8');
const installer = fs.readFileSync(path.join(projectDir, 'install.sh'), 'utf8');

const INSTALL_URL = 'https://evrybdystudios.com/install/mini';
const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const bare = html.replace(/data:image\/jpeg;base64,[A-Za-z0-9+/=]+/g, 'data:image/jpeg;base64,');
const text = unescape(bare.replace(/<(style|script)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' '));

const usage = boot.slice(boot.indexOf("cat <<'EOF'", boot.indexOf('boot_usage() {')), boot.indexOf('\nEOF\n'));
const documented = usage.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('curl '));
const blocks = [...html.matchAll(/<div class="copy"><code id="([^"]+)">([^<]*)<\/code><button type="button" data-copy="([^"]+)">Copy<\/button><\/div>/g)]
  .map(([, id, code, target]) => ({ id, code: unescape(code), target }));

test('every copy block is a command from bootstrap.sh\'s usage text, and all three are on the page', () => {
  assert.equal(documented.length, 3, documented.join('\n'));
  assert.ok(blocks.length >= 4);
  assert.equal(blocks.length, (html.match(/<code/g) || []).length, 'a command outside a copy block');
  assert.equal(blocks.length, (html.match(/data-copy="/g) || []).length);
  assert.equal(new Set(blocks.map((b) => b.id)).size, blocks.length);
  for (const b of blocks) {
    assert.equal(b.target, b.id, 'the button copies its own block');
    assert.ok(documented.includes(b.code), `not in bootstrap.sh usage: ${b.code}`);
    assert.ok(b.code.startsWith(`curl -fsSL ${INSTALL_URL} | bash`), b.code);
    assert.doesNotMatch(b.code, /sudo|--code\s+\S/, 'no sudo and no code written into a command');
  }
  for (const c of documented) assert.ok(blocks.some((b) => b.code === c), `missing from the page: ${c}`);
});

test('the paths use the right command: new Mini twice with --code, update with none', () => {
  const section = (id) => html.slice(html.indexOf(`<h2 id="${id}"`), html.indexOf('<h2', html.indexOf(`<h2 id="${id}"`) + 4) + 1 || undefined);
  const codes = (id) => blocks.filter((b) => section(id).includes(`id="${b.id}"`)).map((b) => b.code.replace(`curl -fsSL ${INSTALL_URL} | bash`, '').trim());
  assert.deepEqual(codes('mini'), ['-s -- --code', '-s -- --check', '-s -- --code', '']);
  assert.deepEqual(codes('update'), ['']);
  assert.deepEqual(codes('ipad'), []);
});

test('what the page says Robbie will see is what the scripts print', () => {
  for (const said of ['What this Mac has', 'OBS NEEDS ITS OWN SETUP']) {
    assert.ok(text.includes(said) && boot.includes(said), said);
  }
  for (const said of ['Type yes and press Return', 'ALREADY INSTALLED (no change)']) {
    assert.ok(text.includes(said) && installer.includes(said), said);
  }
  for (const said of ['===== ES MINI STARTER REPORT =====', '===== END OF REPORT =====']) {
    assert.ok(text.includes(said) && boot.includes(said), said);
  }
  for (const link of ['https://github.com/exeldro/obs-source-record/releases/latest', 'https://github.com/DistroAV/DistroAV/releases/latest', 'https://distroav.org/ndi/redist-macos']) {
    assert.ok(html.includes(`href="${link}"`) && boot.includes(link), link);
  }
});

test('the step counts on the first screen match the steps, and every step can be walked', () => {
  for (const flow of ['mini', 'ipad', 'update']) {
    const body = html.slice(html.indexOf(`<div data-flow="${flow}">`)).split(/<div data-flow="|<div class="done"/)[1];
    const steps = body.split('<section class="step"').slice(1);
    const card = html.match(new RegExp(`<a href="#${flow}">.*?<span>(\\d+) (?:short )?steps?,`));
    assert.equal(Number(card[1]), steps.length, flow);
    for (const s of steps) {
      assert.match(s, /^ data-next="[^"]+">\n<h3 tabindex="-1">/);
    }
  }
});

test('the text copied for Claude keeps the code and password rules, and says who runs the commands', () => {
  for (const said of ['Never ask me for a setup code, a password, a passcode or a room token', 'Do not run the commands yourself', 'tell me to call Anna', 'Remind me to remove the setup code']) {
    assert.ok(html.includes(said), said);
  }
});

test('the Claude text is built with the rules, every step and the step you are on', () => {
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const from = script.indexOf('  function prompt(');
  const source = script.slice(from, script.indexOf('\n  }\n', from) + 4);
  const list = ['First', 'Second'].map((title) => ({ title, querySelector: () => ({ title }) }));
  const context = vm.createContext({ names: { mini: 'Mac mini' }, steps: () => list, flat: (el) => el.title, text: (el) => `body of ${el.title}` });
  const [fresh, midway] = vm.runInContext(`${source}\n[prompt(null), prompt({ flow: 'mini', at: 2 })]`, context);
  for (const said of ['Never ask me for a setup code', 'Start with step 1.', '## Step 1 of 2: First\nbody of First', '## Step 2 of 2: Second\nbody of Second']) {
    assert.ok(fresh.includes(said), said);
  }
  assert.ok(midway.includes('I am on step 2 of 2 (Second)'));
  assert.match(script, /getElementById\('ask-text'\)\.value = prompt\(r\)/, 'the box is filled from it');
  assert.match(script, /writeText\(box\.value\)/, 'and the button copies the box');
});

test('one static file: nothing is loaded from another site', () => {
  assert.doesNotMatch(bare, /<script[^>]+src=|<link\b|@import|url\(\s*['"]?https?:|<iframe\b|\bfetch\(|XMLHttpRequest/i);
  for (const [, src] of bare.matchAll(/\ssrc="([^"]*)"/g)) assert.match(src, /^data:image\/jpeg;base64,/);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script); // parses
});

test('nothing private: no setup code, key, id, email or room name', () => {
  assert.doesNotMatch(bare, /\b[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}\b/, 'looks like a setup code');
  assert.doesNotMatch(bare, /esrk_|sk_live|AKIA[0-9A-Z]{8}|eyJ[A-Za-z0-9_-]{10}/);
  assert.doesNotMatch(bare, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  assert.doesNotMatch(bare, /[\w.+-]+@[\w-]+\.[a-z]{2,}/i);
  assert.doesNotMatch(bare, /bench-1|florence|fsu-1|RECORD_CONTROL_KEY|supabase/i);
});

test('it speaks as one person and says the code rule', () => {
  assert.doesNotMatch(text, /\b(we|we're|we'll|our|us)\b/i);
  assert.match(text, /message me on Slack\. I make it and send it to you there/);
  assert.match(text, /Paste the code only into Terminal/);
  assert.doesNotMatch(text, /[Cc]all me/);
  assert.match(text, /I add the room in the cloud/);
});

const edge = process.env.ES_SITE_EDGE_SRC;
test('the page\'s address is the one the /install/mini route answers', { skip: !edge && 'set ES_SITE_EDGE_SRC to es-site-edge/src/install.js' }, async () => {
  const { INSTALL_MINI_PATH, INSTALL_MINI_REPO, installTarget } = await import(pathToFileURL(edge));
  assert.equal(new URL(INSTALL_URL).pathname, INSTALL_MINI_PATH);
  assert.ok(boot.includes(`BOOT_REPO_URL="${INSTALL_MINI_REPO}"`));
  assert.equal(installTarget('v2026.11.09-1'), `${INSTALL_MINI_REPO}/releases/download/v2026.11.09-1/bootstrap.sh`);
});

test('the page and the starter say the same thing about uploads, lights and mics (The Florence, 2026-12-17)', () => {
  const boot = fs.readFileSync(path.join(__dirname, '..', 'bootstrap.sh'), 'utf8');
  // the questions the page lists, in the starter's own words
  assert.ok(boot.includes('Power strip for the room lights: its address (like 192.168.1.40)'));
  assert.ok(boot.includes('Mics in OBS, in track order, with commas (like Mic 1,Mic 2)'));
  assert.ok(html.includes('<dt>Power strip for the room lights</dt>') && html.includes('<dt>Mics in OBS</dt>'));
  // the report lines the page tells people to look for are the ones the starter prints
  for (const line of ['uploads: on', 'lights: power strip http://', 'mics:', 'uploads: missing', 'lights: missing', 'not usable']) {
    assert.ok(html.includes(line), `page: ${line}`);
  }
  assert.match(boot, /^uploads: \$CHK_UP$/m);
  assert.match(boot, /^lights: \$CHK_LIGHTS$/m);
  assert.match(boot, /^mics: \$CHK_MICS$/m);
  assert.ok(boot.includes('CHK_LIGHTS="power strip $pv"') && boot.includes('CHK_UP="on (') && boot.includes('CHK_UP="missing:') && boot.includes('CHK_LIGHTS="missing:') && boot.includes('CHK_LIGHTS="not usable:'));
  // no yes gate before the power strip any more
  assert.doesNotMatch(boot, /Type yes to set it up now/);
});

test('a bad room check asks for the report, not a second run that only re-reads (audit P2-6)', () => {
  // An update run asks no room questions, so running the line again cannot fix a "missing".
  assert.doesNotMatch(text, /Run the line again with no code/);
  assert.match(text, /"not usable"\? Send me .*I fix it from my side/);
  // The per-mic Audio Track boxes exist only in OBS's Advanced output mode.
  assert.match(text, /Output Mode\s*, choose\s+Advanced\s*\.[\s\S]*At Audio Track/);
});

test('nobody leaves before the take came back and the screen was opened; what each new step asks', () => {
  const mini = html.slice(html.indexOf('<div data-flow="mini">'), html.indexOf('<div data-flow="ipad">'));
  const titles = [...mini.matchAll(/<h3 tabindex="-1">([^<]+)<\/h3>/g)].map((m) => m[1]);
  const at = (title) => { const i = titles.indexOf(title); assert.ok(i >= 0, `missing step: ${title}`); return i; };
  assert.ok(at('Let me reach the Mini') < at('Run the same line again'), 'the settings are on before the report reads them');
  assert.ok(at('Check it worked') < at('One test take'));
  assert.ok(at('One test take') < at('Pull the plug'));
  assert.ok(at('Pull the plug') < at('Run the line once more'), 'the saved OBS settings are the tested ones');
  assert.equal(at('Before you leave'), titles.length - 1);
  assert.match(text, /Nobody leaves before the test take came back edited and I have opened the Mini's screen from my desk/);
  assert.match(mini, /bookmark it/);
  assert.match(mini, /href="https:\/\/api\.evrybdystudios\.com\/guide"/);
  // the report words the page quotes are the ones the scripts print
  for (const said of ['REMOTE ACCESS: sign in now']) {
    assert.ok(mini.includes(said) && fs.readFileSync(path.join(projectDir, 'remote-access.js'), 'utf8').includes(said), said);
  }
  assert.ok(mini.includes('Remote access: the account I sign in with') && boot.includes('Remote access: the account Anna signs in with'));
  for (const line of ['remote access: connected', 'screen sharing: on', 'automatic login: on', 'FileVault: off']) assert.ok(mini.includes(line), line);
  assert.ok(mini.includes('OBS settings backup: copied and verified'));
  assert.match(installer, /^OBS settings backup: \$OBS_BACKUP$/m);
  assert.match(installer, /OBS_BACKUP="copied and verified"/);
});

test('the recording gets its own encoder, and an update says what to do at a sign-in screen', () => {
  const tracks = text.slice(text.indexOf('One track per mic'), text.indexOf('Let me reach the Mini'));
  assert.match(tracks, /Video Encoder[\s\S]*Apple VT H264 Hardware Encoder/);
  assert.match(tracks, /never\s+"?\(?Use stream encoder/);
  const update = text.slice(text.indexOf('Run the line, with no code'), text.indexOf('Tell me the iPad is on the waiting screen'));
  assert.match(update, /REMOTE ACCESS: sign in now[\s\S]*press\s+Return/);
});
