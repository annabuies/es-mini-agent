'use strict';

// Stands in for macOS's sound devices: audio-rate.js reads and sets through it, so no
// test ever touches the sound settings of the machine it runs on.

const fs = require('node:fs');
const path = require('node:path');

const EVO_UID = 'AppleUSBAudioEngine:Audient:EVO8:2000000:1';
const RATES = [[44100, 44100], [48000, 48000], [88200, 88200], [96000, 96000]];

function devices({ rate = 48000, loopback = 48000, present = true, rates = RATES } = {}) {
  return [
    ...(present ? [{ id: 50, uid: EVO_UID, name: 'EVO8', maker: 'Audient', transport: 'usb ', rate, rates }] : []),
    { id: 60, uid: 'com.rogueamoeba.loopback.ch1', name: 'EVO Ch1', maker: 'Rogue Amoeba', transport: 'virt', rate: loopback, rates: RATES },
    { id: 70, uid: 'BuiltInSpeakerDevice', name: 'Mac mini Speakers', maker: 'Apple Inc.', transport: 'bltn', rate: 44100, rates: RATES },
  ];
}

/** For createRateGuard({ exec }). mac.hold = true keeps writes pending until killed. */
function fakeMac(over = {}) {
  const mac = Object.assign({ rate: 48000, loopback: 48000, present: true, rates: RATES, revert: null, stuckAt: null, hold: false }, over);
  mac.writes = [];
  mac.killed = 0;
  mac.exec = (args) => {
    if (args[0] === 'read') return { promise: Promise.resolve(JSON.stringify({ devices: devices(mac) })), kill() {} };
    const [, uid, hz] = args;
    if (mac.hold) {
      let done;
      return { promise: new Promise((resolve) => { done = resolve; }), kill() { mac.killed += 1; done(null); } };
    }
    mac.writes.push([uid, Number(hz)]);
    if (mac.stuckAt === null) mac.rate = mac.revert !== null ? mac.revert : Number(hz);
    return { promise: Promise.resolve('{"rc":0}'), kill() {} };
  };
  return mac;
}

/** An executable to hand audio-rate.js as ES_OSASCRIPT. -> { bin, rate(), writes() } */
function stubOsascript(dir, { rate = 96000, loopback = 48000 } = {}) {
  const state = path.join(dir, 'sound-rate');
  const log = path.join(dir, 'sound-writes');
  const bin = path.join(dir, 'fake-osascript');
  fs.writeFileSync(state, String(rate));
  fs.writeFileSync(log, '');
  const list = JSON.stringify({ devices: devices({ rate: 0, loopback }) });
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('fs');
const [cmd, uid, hz] = process.argv.slice(6);
if (cmd === 'set') { fs.writeFileSync(${JSON.stringify(state)}, hz); fs.appendFileSync(${JSON.stringify(log)}, uid + ' ' + hz + '\\n'); console.log('{"rc":0}'); }
else { const out = ${list}; out.devices[0].rate = Number(fs.readFileSync(${JSON.stringify(state)}, 'utf8')); console.log(JSON.stringify(out)); }
`, { mode: 0o755 });
  return {
    bin,
    rate: () => Number(fs.readFileSync(state, 'utf8')),
    writes: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
  };
}

module.exports = { EVO_UID, devices, fakeMac, stubOsascript };
