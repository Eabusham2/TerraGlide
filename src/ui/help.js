import { HAS_LINKS } from '../core/platform.js';
import { PAD_BINDS, PAD_STICKS } from '../camera/gamepad.js';
import { ONLINE } from '../core/boot.js';
import { keybinds } from '../core/keybinds.js';
import { settings } from '../core/settings.js';
import { formatHeight } from '../core/units.js';
import { readJSON, writeJSON } from '../core/storage.js';
import { escapeHtml } from './worldmap.js';

/** The controls card. Shown on a first visit, and any time you press the help key. */

const SEEN_KEY = 'seen-intro';

export const ROWS = [
  ['Move', ['forward', 'left', 'back', 'right']],
  ['Sprint / crouch', ['sprint', 'crouch']],
  ['Jump \u2014 press again in the air to open the wings, and again to stow them', ['jump']],
  ['Fire a rocket — opens the wings for you (or use the mouse)', ['rocket']],
  ['Swim — jump to rise, crouch to dive', ['jump', 'crouch']],
  ['Surge — 2.4x for twelve seconds, then it recharges', ['speedMode']],
  ['Yaw while gliding, with Do a Barrel Roll on (Settings \u00bb Controls) \u2014 the mouse rolls and pitches', ['left', 'right']],
  ['Open or stow the wings \u2014 works any time you are off the ground', ['wings']],
  ['Random teleport', ['rtp']],
  ['World map', ['worldMap']],
  ['Drop a waypoint \u2014 press twice quickly to remove the one you look at, point at on the map, or stand within 250 ft of', ['waypoint']],
  ['Copy coordinates', ['copyCoords']],
  ['Minimap zoom', ['minimapZoomOut', 'minimapZoomIn']],
  ['Freecam \u2014 the wheel changes its speed', ['freecam']],
  ['Change perspective', ['perspective']],
  ['Grow / shrink', ['scaleDown', 'scaleUp']],
  ['Swap mouse mode', ['mouseMode']],
  ['Rockets I to V', ['hotbar1', 'hotbar5']],
  ['Sword \u2014 click to swing; the rocket key still fires your last rocket', ['hotbar6']],
  ['Other worlds \u2014 the Moon, Mars and the rest', ['travel']],
  ['Set your lander down here \u2014 off Earth, where your suit refills', ['lander']],
  ['Play online \u2014 join a server, sign in', ['online']],
  ['Chat, or type a command (online)', ['chat', 'command']],
  ['Players \u2014 friends, party, teleport requests, trails, discoveries (online)', ['players']],
  ['Teleport menu \u2014 TPA or TPA here, type a name to find them (online)', ['teleportMenu']],
  ['Accept / deny a teleport request or party invite (online)', ['acceptRequest', 'denyRequest']],
  ['Push to talk, with proximity voice set to push (online)', ['pushToTalk']],
  ['Pause the world where it is', ['pause']],
  ['Show or hide the minimap', ['minimapToggle']],
  ['Show or hide the whole display', ['toggleHud']],
  ['This card', ['help']],
  ['What the engine is doing — tiles, memory, frame time', ['debug']],
  ['Copy a full diagnostics report, to paste into a bug report', ['diagnostics']],
  ['Settings', ['settings']],
];

/**
 * Every key the game binds appears above.
 *
 * "wtf is f" is what an incomplete list of keys feels like from the other side:
 * you press something, it does something, and there is nowhere that says what.
 * F was in fact listed; M, F1, F2 and F3 were not, which is the same problem
 * for four other keys and would have been the same problem for the next one
 * added. The self-test compares this list against the bindings themselves, so
 * the card cannot drift from the game again — a new binding with no line here
 * fails the build rather than reaching somebody's keyboard undocumented.
 *
 * Only the hotbar is exempt, and only because it is written as a range: the row
 * says "Rockets I to V" and names the two ends.
 */
export const DOCUMENTED_BY_RANGE = ['hotbar2', 'hotbar3', 'hotbar4'];

/**
 * The same game by thumb. The card used to answer a phone with forty keys it
 * does not have, and the stick and the buttons were written down nowhere.
 */
export const TOUCH_ROWS = [
  ['Stick', 'Walk, and steer in the air. All the way out is a sprint'],
  ['Drag the view', 'Look around'],
  ['Jump', 'Jump. Again in the air opens the wings, and once more stows them. In water, rise'],
  ['Boost', 'Fire a rocket, which opens the wings for you. With the sword out, swing it'],
  ['Dive', 'Nose down in the air, crouch on the ground, sink in water'],
  ['Surge', '2.4x for twelve seconds, then it recharges'],
  ['Random', 'Somewhere else, at random'],
  ['Map', 'Opens the world map; a tap on the small one does too. One finger moves it, two zoom'],
  ['Rocket pictures', 'Tap one to choose which rocket Boost fires'],
];

/** Whether whoever is reading this is playing with their thumbs. */
function byThumb() {
  return document.body.classList.contains('touch-active');
}

export class HelpCard {
  constructor(root) {
    this.element = document.createElement('div');
    this.element.className = 'panel help';
    this.element.hidden = true;
    root.appendChild(this.element);
    this.open = false;

    this.element.addEventListener('click', (event) => {
      if (event.target.closest('[data-close]')) this.close();
    });
    // Rebind a key with the card open and the card should say the new key,
    // not the one it was built with.
    keybinds.on('change', () => {
      if (this.open) this.render();
    });
  }

  get firstRun() {
    return !readJSON(SEEN_KEY, false);
  }

  markSeen() {
    writeJSON(SEEN_KEY, true);
  }

  render() {
    const thumbs = byThumb();
    const mouse =
      settings.get('mouseMode') === 'locked'
        ? 'Pointer is locked: move the mouse to look, <strong>either mouse button</strong> fires a rocket.'
        : settings.get('swapMouseButtons')
          ? 'Click and pan: <strong>drag with right</strong> to look, <strong>left click</strong> boosts, a plain right click lands.'
          : 'Click and pan: <strong>drag with left</strong> to look, <strong>right click</strong> boosts, a plain left click lands.';

    this.element.innerHTML = `
      <div class="panel-head">
        <h2>TerraGlide</h2>
        <button type="button" class="panel-close" data-close>Close</button>
      </div>
      <div class="help-body">
        <p class="help-lead">
          Fly the real world. ${thumbs ? 'Tap <strong>Random</strong>' : `Press <kbd>${escapeHtml(keybinds.labelFor('rtp'))}</kbd>`} to be dropped somewhere at random,
          open the wings and glide — dive to build speed, flare to trade it back for height, and use a rocket when
          you run out of either. You are ${escapeHtml(heightLabel())} tall and you can grow.
        </p>
        ${thumbs ? `<div class="help-grid help-touch">
          ${TOUCH_ROWS.map(([name, what]) => `
            <div class="help-row"><strong>${escapeHtml(name)}</strong><span>${escapeHtml(what)}</span></div>`).join('')}
        </div>
        <details class="help-pad">
          <summary>Keyboard and mouse</summary>` : ''}
        <p class="help-mouse">${mouse}</p>
        ${settings.get('barrelRoll') ? `<p class="help-note"><strong>Do a Barrel Roll is on.</strong> With the wings open,
          mouse left and right rolls you, up and down pitches you about your own wings, and
          <kbd>${escapeHtml(keybinds.labelFor('left'))}</kbd> <kbd>${escapeHtml(keybinds.labelFor('right'))}</kbd> yaw. A bank turns
          you, a loop goes all the way over, and you come back level when you land.</p>` : ''}
        <div class="help-grid">
          ${ROWS.filter(([, actions]) => ONLINE || !actions.includes('hotbar6')).map(
            ([label, actions]) => `
              <div class="help-row">
                <span class="help-keys">${actions
                  .map((a) => `<kbd>${escapeHtml(keybinds.labelFor(a))}</kbd>`)
                  .join('')}</span>
                <span>${label}</span>
              </div>`,
          ).join('')}
        </div>
        ${thumbs ? '</details>' : ''}
        <details class="help-pad">
          <summary>Controller and VR</summary>
          <p class="help-note">A game controller works as it is: plug it in or pair it and press a button. In VR
            (the <strong>VR</strong> button, on a headset's browser) you look with your head and fly with the hand
            controllers.</p>
          <div class="help-grid">
            ${[...PAD_STICKS, ...PAD_BINDS].map((b) => `
              <div class="help-row">
                <span class="help-keys"><kbd>${escapeHtml(b.label)}</kbd>${b.xr ? `<kbd class="help-xr">${escapeHtml(b.xr)}</kbd>` : ''}</span>
                <span>${escapeHtml(b.what)}</span>
              </div>`).join('')}
          </div>
        </details>
        <p class="help-note">
          Satellite imagery and elevation work with no account at all. <strong>Settings » Providers</strong>
          swaps in Google, Azure or Mapbox if you have a key. With no network there is nothing to fly
          over: the ground stays bare rather than being made up.
        </p>
        <p class="help-note">
          ${thumbs ? '' : 'On a touch screen the on-screen stick and buttons appear by themselves. '}${HAS_LINKS ? `To play with no internet
          at all, download <a href="./terraglide.html" download>terraglide.html</a> — one file, opens by
          double-clicking, no server needed.` : ''}
        </p>
      </div>`;
  }

  show() {
    this.render();
    this.open = true;
    this.element.hidden = false;
    this.markSeen();
  }

  close() {
    this.open = false;
    this.element.hidden = true;
  }

  toggle() {
    if (this.open) this.close();
    else this.show();
  }
}

function heightLabel() {
  // Through the formatter, and in the reader's own units. This built feet and
  // inches by hand and never looked at the units setting at all, so the help
  // card told a metric player they were 6 ft 0 in — while the HUD row two
  // panels away said 1.83 m.
  return formatHeight(settings.get('playerHeightM'), settings.get('units'));
}
