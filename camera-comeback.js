'use strict';

// Preset 1 when a camera comes back (a power cut leaves it at its home position).
// A camera that goes from down, or unknown (the first probe after the agent
// starts), to up gets look 1, for that camera only. A camera that was up is down
// only after two missed checks in a row: one must not move a framed camera. The agent can restart in the
// middle of a take, so its own memory is never proof: OBS must confirm that
// nothing is recording. A comeback that a take, a pause or a person's look gets
// in the way of is dropped, not saved up for later.

const PERSON_LOOK_MS = 2 * 60 * 1000;
// How long a camera waits for OBS to answer (the next probe asks again).
const OBS_HOLD_MS = 10 * 60 * 1000;
// Two checks closer together than this are one miss: the timed check and the one
// after a config refresh can run a moment apart.
const MISS_GAP_MS = 30 * 1000;
const LOOK = '1';

const has = (obj, key) => !!obj && Object.prototype.hasOwnProperty.call(obj, key);

/**
 * busy(): true while a take is starting, running or paused.
 * config(): { cameras, looks, looksArrived }.
 * recordingActive(): true / false from OBS, or null when it gives no answer.
 * recall(names): queues look 1 for those cameras.
 */
function createCameraComeback({ busy, config, recordingActive, recall, now = Date.now, personLookMs = PERSON_LOOK_MS, holdMs = OBS_HOLD_MS, missGapMs = MISS_GAP_MS, log = console.log }) {
  const seenUp = new Map(); // "name host" -> was up at the last probe
  const missed = new Map(); // "name host" -> { count, at } since the last probe that found it
  const pending = new Map(); // name -> { unansweredAt }
  let personLookAt = null;
  let skipped = null;
  let running = false;

  const personRecent = () => personLookAt !== null && now() - personLookAt < personLookMs;
  const blocked = () => busy() || personRecent();

  function cancel() { pending.clear(); }

  function personLook() {
    personLookAt = now();
    cancel();
  }

  async function attempt() {
    if (running || !pending.size) return;
    running = true;
    try {
      if (blocked()) return cancel();
      const { looks, looksArrived } = config();
      // The first probe can beat the looks config: wait for it.
      if (!looksArrived) return;
      if (!has(looks, LOOK)) {
        skipped = 'no_looks';
        return cancel();
      }
      let active = null;
      try { active = await recordingActive(); } catch (_) { /* no answer */ }
      if (active !== true && active !== false) {
        for (const [name, p] of pending) {
          if (p.unansweredAt === null) p.unansweredAt = now();
          else if (now() - p.unansweredAt >= holdMs) {
            pending.delete(name);
            log(`[es-mini-agent] camera ${name} came back, but OBS never answered: preset not recalled`);
          }
        }
        return;
      }
      // Asked again: a Start or a person's look can arrive while OBS answers.
      if (active || blocked()) return cancel();
      const map = config().looks[LOOK] || {};
      const names = [...pending.keys()].filter((name) => has(map, name));
      cancel();
      if (names.length) {
        log(`[es-mini-agent] camera back: recalling look ${LOOK} for ${names.join(', ')}`);
        recall(names);
      }
    } finally {
      running = false;
    }
  }

  /** One probeCameras() result. */
  function observe(reach) {
    if (!reach || reach.error) return Promise.resolve();
    for (const camera of config().cameras || []) {
      const key = `${camera.name} ${camera.host}`;
      if ((reach.down || []).includes(camera.name)) {
        const miss = missed.get(key) || { count: 0, at: null };
        if (miss.at === null || now() - miss.at >= missGapMs) missed.set(key, { count: miss.count + 1, at: now() });
        // A camera still waiting for its preset has not had it: ask again at its next up.
        if (pending.delete(camera.name) || missed.get(key).count >= 2) seenUp.set(key, false);
      } else if ((reach.up || []).includes(camera.name)) {
        missed.delete(key);
        if (seenUp.get(key) !== true) pending.set(camera.name, { unansweredAt: null });
        seenUp.set(key, true);
      }
    }
    return attempt();
  }

  /** The relay's camera / looks config was applied. */
  function configChanged() {
    const { looks, looksArrived } = config();
    if (looksArrived && has(looks, LOOK)) skipped = null;
    return attempt();
  }

  return { observe, configChanged, personLook, personRecent, cancel, skipped: () => skipped };
}

module.exports = { createCameraComeback, MISS_GAP_MS, OBS_HOLD_MS, PERSON_LOOK_MS };
