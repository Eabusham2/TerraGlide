import { settings } from './settings.js';

/**
 * Keep the graphics preset at the heaviest tier this machine actually holds.
 *
 * There was a setting called `autoQuality`, defaulting to true, with a comment
 * pointing at this file. The file did not exist and nothing read the setting,
 * so "auto" has never done anything at all: every machine sat on whatever tier
 * it started at, which was High for everybody. That is most of "it's so
 * laggy", and it is why the first-run guess had to be right first time —
 * nothing was ever going to correct it.
 *
 * This corrects it, by watching the frame clock, which is the only thing that
 * knows. The first thing to go is Best graphics, because that is a finer drawing
 * of the same world, and a level lower is less of the world: so High is two
 * steps, without it and with it. Two rules keep it from being worse than doing
 * nothing:
 *
 *  - It moves one tier at a time and then waits. A dial that drops two tiers on
 *    one bad second, in a game that streams its scenery, will drop them during
 *    the arrival stutter that was always going to end by itself.
 *  - It needs far more headroom to climb than to fall. Equal thresholds give a
 *    machine that sits exactly on the boundary flipping between two tiers for
 *    ever, which looks worse than either of them. That headroom is measured in
 *    *time* rather than in frames per second, because frames per second is
 *    capped by the display and time is not — see RAISE_AT.
 */

const TIERS = ['low', 'medium', 'high', 'ultra'];
/** Seconds of frames to judge on. Long enough to outlast a tile arriving. */
const WINDOW_S = 4;
/**
 * A frame this many times as long as most, and no less than a tenth of a second, is the
 * game standing still for something: a model that turned up, a hill being built. It is not
 * how fast this machine draws, and no level would have spared it. One such frame of a third
 * of a second on arrival was enough to take Best graphics away from a machine that holds it.
 */
const STALL = 4;
const STALL_S = 0.1;
/** Wait after a change before judging again, so a step can take effect. */
const COOLDOWN_S = 6;
/** Below this share of the target, drop a tier. */
const DROP_BELOW = 0.85;
/**
 * And for the two steps at the top, Best graphics and Ultra: fifty-five frames a second of
 * sixty. Without them it is the same world, drawn less finely, so they are for a machine that
 * has the time. At fifty-one, one frame in six came late, for as long as you went on walking,
 * on a machine that kept every one of them without.
 */
const DROP_FINERY_BELOW = 0.92;
/**
 * A climb is a try, and nothing can say beforehand that it will hold: sixty frames a second
 * is all the screen shows, with a third of the time to spare or with none. So it is looked at
 * sooner than anything else. Waiting the whole of the cooldown and a window after it had a
 * machine that could not hold the level go on for ten seconds at half the rate to find out.
 * Two seconds for the ground to begin to come in finer, and then two at a time; and it has to
 * be a good deal too slow, as some of that is only the ground.
 */
const TRY_AFTER_S = 2;
const TRY_WINDOW_S = 2;
const TRY_BELOW = 0.7;
/**
 * At or above this share of the target, the machine is keeping up.
 *
 * It used to want 1.35 — thirty-five per cent *more* than the target — before
 * it would climb, as headroom against a machine on the boundary flapping
 * between two tiers. With the default target of 60 that asks for 81 fps, and
 * vsync caps a 60 Hz display at 60. So on the ordinary case the raise
 * condition was unreachable and the tier was a one-way ratchet: every dip
 * dropped it, nothing ever brought it back, and it walked down to Low and
 * stayed there. That is "it flickers to super low quality", and it is also why
 * ground that was sharp goes blurry and stays blurry — Low is a smaller
 * texture budget and less anisotropy.
 *
 * The headroom is still there; it is measured in time now rather than in
 * frames per second, which is the axis that is not capped. Hitting the target
 * for one window proves nothing, so it takes several in a row.
 */
const RAISE_AT = 0.97;
/** Consecutive good windows before climbing. Four seconds each. */
const RAISE_WINDOWS = 3;
/**
 * The share of a window you have to have been going somewhere in for it to count towards a climb.
 *
 * Standing still is the lightest thing there is: no new ground, no trail, nothing that turns. A
 * machine at sixty on the spot where it arrived went up to Ultra after sixteen seconds and was at
 * thirty-six the moment it did, and would not have held it on the move either. So it says nothing
 * for a climb, and nothing against one: what had been counted before you stopped is kept.
 */
const MOVING_SHARE = 0.5;
/**
 * How much longer that run has to be to climb back into a tier this machine
 * has already been dropped out of.
 *
 * This is where the anti-flap lives now. A machine sitting exactly on a
 * boundary will climb, fail, drop, and climb again for ever if every attempt
 * costs the same; remembering the tier that did not hold makes the second
 * attempt expensive and the third one no cheaper. It does not forbid the
 * climb — a machine that has genuinely got faster, because the scenery
 * stopped streaming or a heavy setting went off, still gets there.
 */
const BURNT_FACTOR = 3;
/**
 * And how many times over, for a tier that keeps failing.
 *
 * One threefold wait was enough while the tiers differed by how far you could
 * see. High and Medium now differ by the whole look of the world — Best
 * graphics goes on with High — so a machine that holds High for ten seconds and
 * loses it again would have the clouds and the sea come and go every three
 * quarters of a minute, for as long as it was played. So each further fall out
 * of the same tier triples the wait again: thirty-six seconds, then not quite
 * two minutes, then five and a half, and no longer than that.
 */
const MOST_FALLS = 3;
/** Windows a tier has to be held for its falls to be forgotten: two minutes. */
const HELD_WINDOWS = 30;
/** The step between High and Ultra: High with Best graphics on. */
const BEST = 'best';

export class AutoQuality {
  constructor() {
    /** Seconds of frames so far, and how long each of them took. */
    this.window = 0;
    this.frames = [];
    /** How much of it you were going somewhere in, seconds. See MOVING_SHARE. */
    this.moved = 0;
    this.cooldown = 0;
    /** Whether that is the cooldown of a climb, which may yet turn out not to hold. */
    this.trying = false;
    this.lastChange = null;
    /** Consecutive windows that met the target. See RAISE_WINDOWS. */
    this.good = 0;
    /** The tier this machine was last dropped out of. See BURNT_FACTOR. */
    this.burnt = null;
    /** How many times it has been dropped out of each tier. See MOST_FALLS. */
    this.falls = {};
    /** Windows spent in the present tier. See HELD_WINDOWS. */
    this.held = 0;
  }

  /** Good windows in a row it takes to climb into this tier. */
  needed(tier) {
    const falls = this.falls[tier] ?? 0;
    // One fall counts only for the tier it came out of last, as it always has.
    const times = falls > 1 ? falls : tier === this.burnt ? 1 : 0;
    return RAISE_WINDOWS * BURNT_FACTOR ** Math.min(MOST_FALLS, times);
  }

  /** True when the player has left this to the game rather than picking. */
  get engaged() {
    return settings.get('graphics') === 'auto';
  }

  /** A new window. */
  empty() {
    this.window = 0;
    this.moved = 0;
    this.frames.length = 0;
  }

  /** Frames a second in this window, but for those it stood still for. */
  rate() {
    const { frames } = this;
    const most = [...frames].sort((a, b) => a - b)[frames.length >> 1];
    const drawn = frames.filter((s) => s <= Math.max(STALL_S, most * STALL));
    return drawn.length / drawn.reduce((sum, s) => sum + s, 0);
  }

  /**
   * @param {number} dt seconds of wall clock this frame took
   * @param {boolean} [arriving] whether the ground in view is still coming in. That is a few seconds of
   *   more work than there will be after it, at any level
   * @param {boolean} [moving] whether you are going anywhere
   * @returns {null | { from: string, to: string, fps: number, best?: boolean }} `best` when what
   *   changed is Best graphics and not the level
   */
  update(dt, arriving = false, moving = true) {
    if (!this.engaged || !Number.isFinite(dt) || dt <= 0) return null;
    if (this.cooldown > 0) this.cooldown -= dt;
    const early = this.cooldown > 0;
    if (!early && this.trying) {
      // Held so far. What is judged from here on has its whole window.
      this.trying = false;
      this.empty();
    }
    if (arriving || (early && !(this.trying && this.cooldown <= COOLDOWN_S - TRY_AFTER_S))) {
      // Frames during the cooldown are not evidence about the new tier yet.
      this.empty();
      return null;
    }
    this.window += dt;
    this.frames.push(dt);
    if (moving) this.moved += dt;
    if (this.window < (early ? TRY_WINDOW_S : WINDOW_S)) return null;

    const fps = this.rate();
    const went = this.moved >= this.window * MOVING_SHARE;
    this.empty();

    const target = Math.max(20, Number(settings.get('fpsTarget')) || 60);
    if (early && fps >= target * TRY_BELOW) return null;
    const current = settings.get('autoTier');
    const index = TIERS.indexOf(current);
    if (index < 0) return null;
    // Unless you have switched Best graphics yourself: then it stays as you have
    // it, and there are only the levels to go up and down.
    const steps = current === 'high' && !settings.get('bestByHand');
    const best = settings.get('bestGraphics');
    const step = steps && best ? BEST : current;

    let next = index;
    let nextBest = best;
    this.held++;
    if (fps < target * (step === BEST || step === 'ultra' ? DROP_FINERY_BELOW : DROP_BELOW)) {
      if (step === BEST) nextBest = false;
      else next = Math.max(0, index - 1);
      if (next !== index || nextBest !== best) {
        this.burnt = step;
        this.falls[step] = (this.falls[step] ?? 0) + 1;
      }
      this.good = 0;
    } else if (fps >= target * RAISE_AT) {
      if (went) this.good++;
      const up = Math.min(TIERS.length - 1, index + 1);
      const to = steps && !best ? BEST : TIERS[up];
      if (went && this.good >= this.needed(to)) {
        if (to === BEST) nextBest = true;
        else next = up;
        // Earned its way back in; the mark has done its job. Leaving it set
        // would go on charging for a tier this machine has just held.
        if (to === this.burnt) this.burnt = null;
      }
    } else {
      // Between the two: keeping up well enough to stay, not well enough to
      // count towards climbing. The run has to be unbroken or a machine that
      // meets the target every other window would climb on the strength of
      // half its evidence.
      this.good = 0;
    }
    if (next === index && nextBest === best) {
      if (this.held >= HELD_WINDOWS) {
        this.falls[step] = 0;
        this.falls[current] = 0;
      }
      return null;
    }

    this.lastChange = { from: current, to: TIERS[next], fps: Math.round(fps) };
    if (next === index) {
      settings.autoBest(nextBest);
      this.lastChange.best = nextBest;
    } else {
      settings.set('autoTier', TIERS[next]);
      // Up into High is into High without it. That has to hold first.
      if (next > index && TIERS[next] === 'high') settings.autoBest(false);
    }
    this.cooldown = COOLDOWN_S;
    this.trying = next > index || (next === index && nextBest);
    this.good = 0;
    this.held = 0;
    return this.lastChange;
  }
}

export const TIER_ORDER = TIERS;
