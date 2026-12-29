import { Emitter } from './events.js';
import { readJSON, removeKey, writeJSON } from './storage.js';

/**
 * Bindings are stored as `KeyboardEvent.code`, so the physical key matters and
 * not the character it produces (AZERTY/QWERTZ keep the same WASD triangle).
 */
export const ACTIONS = [
  { id: 'forward', label: 'Walk forward', group: 'Movement', required: true },
  { id: 'back', label: 'Walk back', group: 'Movement', required: true },
  { id: 'left', label: 'Strafe left', group: 'Movement', required: true },
  { id: 'right', label: 'Strafe right', group: 'Movement', required: true },
  { id: 'jump', label: 'Jump / ascend', group: 'Movement', required: true },
  { id: 'sprint', label: 'Sprint / descend', group: 'Movement' },
  { id: 'crouch', label: 'Crouch / dive / descend', group: 'Movement' },
  { id: 'rocket', label: 'Fire rocket (keyboard)', group: 'Flight' },
  { id: 'speedMode', label: 'Surge', group: 'Flight' },
  { id: 'rtp', label: 'Random teleport', group: 'Map' },
  { id: 'freecam', label: 'Freecam', group: 'View' },
  { id: 'perspective', label: 'Change perspective', group: 'View' },
  { id: 'wings', label: 'Open or stow the wings', group: 'Flight' },
  { id: 'worldMap', label: 'Open world map', group: 'Map' },
  { id: 'waypoint', label: 'Place waypoint here (twice: remove one)', group: 'Map' },
  { id: 'copyCoords', label: 'Copy coordinates', group: 'Map' },
  { id: 'minimapZoomIn', label: 'Minimap zoom in', group: 'Map' },
  { id: 'minimapZoomOut', label: 'Minimap zoom out', group: 'Map' },
  { id: 'minimapToggle', label: 'Toggle minimap', group: 'Map' },
  { id: 'scaleUp', label: 'Grow', group: 'View' },
  { id: 'scaleDown', label: 'Shrink', group: 'View' },
  { id: 'mouseMode', label: 'Swap mouse mode', group: 'View' },
  { id: 'toggleHud', label: 'Toggle HUD', group: 'System' },
  { id: 'settings', label: 'Settings', group: 'System' },
  { id: 'pause', label: 'Pause \u2014 stop the world without opening anything', group: 'System' },
  { id: 'help', label: 'Controls help', group: 'System' },
  { id: 'debug', label: 'Debug overlay', group: 'System' },
  { id: 'diagnostics', label: 'Copy diagnostics', group: 'System' },
  { id: 'hotbar1', label: 'Hotbar 1', group: 'Hotbar' },
  { id: 'hotbar2', label: 'Hotbar 2', group: 'Hotbar' },
  { id: 'hotbar3', label: 'Hotbar 3', group: 'Hotbar' },
  { id: 'hotbar4', label: 'Hotbar 4', group: 'Hotbar' },
  { id: 'hotbar5', label: 'Hotbar 5', group: 'Hotbar' },
  { id: 'hotbar6', label: 'Hotbar 6 \u2014 sword', group: 'Hotbar' },
  { id: 'travel', label: 'Other worlds', group: 'Map' },
  { id: 'lander', label: 'Set your lander down here (off Earth)', group: 'Map' },
  { id: 'chat', label: 'Chat (online)', group: 'Online' },
  { id: 'command', label: 'Type a command (online)', group: 'Online' },
  { id: 'players', label: 'Players list (online)', group: 'Online' },
  { id: 'teleportMenu', label: 'Teleport menu \u2014 pick TPA or TPA here, type a name (online)', group: 'Online' },
  { id: 'acceptRequest', label: 'Accept a teleport request', group: 'Online' },
  { id: 'denyRequest', label: 'Deny a teleport request', group: 'Online' },
  { id: 'pushToTalk', label: 'Push to talk (proximity voice)', group: 'Online' },
  { id: 'online', label: 'Online panel', group: 'Online' },
];

/**
 * The physical key each action starts on.
 *
 * This and ACTIONS above are two lists that have to agree, and the failure
 * when they do not is silent: `reindex` walks ACTIONS, so a key named here
 * with no entry there is never indexed, `actionsFor` returns nothing, and the
 * key simply does nothing when pressed. No error, no warning. That is exactly
 * how `diagnostics` shipped dead — bound here, documented on the help card,
 * wired to a handler, and unreachable. The self test now fails when the two
 * lists disagree in either direction.
 */
export const DEFAULT_BINDS = {
  forward: 'KeyW',
  back: 'KeyS',
  left: 'KeyA',
  right: 'KeyD',
  jump: 'Space',
  sprint: 'ShiftLeft',
  crouch: 'KeyC',
  rocket: 'KeyE',
  speedMode: 'KeyV',
  rtp: 'KeyR',
  freecam: 'KeyQ',
  perspective: 'F5',
  wings: 'KeyF',
  worldMap: 'KeyG',
  waypoint: 'KeyB',
  copyCoords: 'KeyP',
  minimapZoomIn: 'Equal',
  minimapZoomOut: 'Minus',
  minimapToggle: 'KeyM',
  scaleUp: 'BracketRight',
  scaleDown: 'BracketLeft',
  mouseMode: 'KeyL',
  toggleHud: 'F1',
  settings: 'Escape',
  pause: 'KeyO',
  help: 'F2',
  debug: 'F3',
  diagnostics: 'F4',
  hotbar1: 'Digit1',
  hotbar2: 'Digit2',
  hotbar3: 'Digit3',
  hotbar4: 'Digit4',
  hotbar5: 'Digit5',
  hotbar6: 'Digit6',
  travel: 'KeyU',
  lander: 'KeyH',
  chat: 'KeyT',
  command: 'Slash',
  players: 'Tab',
  teleportMenu: 'KeyJ',
  acceptRequest: 'KeyY',
  denyRequest: 'KeyN',
  pushToTalk: 'KeyZ',
  online: 'KeyK',
};

const NAMED_KEYS = {
  Space: 'Space',
  Escape: 'Esc',
  Enter: 'Enter',
  Tab: 'Tab',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  ShiftLeft: 'L Shift',
  ShiftRight: 'R Shift',
  ControlLeft: 'L Ctrl',
  ControlRight: 'R Ctrl',
  AltLeft: 'L Alt',
  AltRight: 'R Alt',
  CapsLock: 'Caps',
};

/** Human readable name for a KeyboardEvent.code. */
export function keyLabel(code) {
  if (!code) return 'Unbound';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return 'Num ' + code.slice(6);
  if (code.startsWith('Arrow')) return code.slice(5) + ' Arrow';
  return NAMED_KEYS[code] ?? code;
}

const STORAGE_KEY = 'keybinds';

class KeybindStore extends Emitter {
  constructor() {
    super();
    const saved = readJSON(STORAGE_KEY, {});
    this.binds = { ...DEFAULT_BINDS };
    for (const action of ACTIONS) {
      if (typeof saved[action.id] === 'string') this.binds[action.id] = saved[action.id];
    }
    this.byCode = new Map();
    this.reindex();
  }

  /** Actions bound to a physical key. */
  actionsFor(code) {
    return this.byCode.get(code) ?? [];
  }

  codeFor(action) {
    return this.binds[action] ?? '';
  }

  labelFor(action) {
    return keyLabel(this.binds[action] ?? '');
  }

  /**
   * Point an action at a physical key.
   *
   * A key drives one action at a time, so whoever held it has to give it up —
   * and gets this action's old key in exchange. It used to only take keys off
   * actions that were not required, which meant binding anything to W left
   * *both* it and Walk forward on W: press W and you walked forward and did
   * the other thing at once, which reads as the binding not working.
   *
   * Returns false, changing nothing, when the swap would leave a required
   * action with no key at all.
   */
  rebind(action, code) {
    const previous = this.binds[action] ?? '';
    const displaced = ACTIONS.filter((a) => a.id !== action && this.binds[a.id] === code);
    if (!previous && displaced.some((a) => a.required)) return false;
    for (const other of displaced) this.binds[other.id] = previous;
    this.binds[action] = code;
    this.save();
    return true;
  }

  clear(action) {
    const meta = ACTIONS.find((a) => a.id === action);
    if (meta && meta.required) return;
    this.binds[action] = '';
    this.save();
  }

  reset() {
    Object.assign(this.binds, DEFAULT_BINDS);
    removeKey(STORAGE_KEY);
    this.reindex();
    this.emit('change', this.binds);
  }

  save() {
    writeJSON(STORAGE_KEY, this.binds);
    this.reindex();
    this.emit('change', this.binds);
  }

  reindex() {
    this.byCode.clear();
    for (const action of ACTIONS) {
      const code = this.binds[action.id];
      if (!code) continue;
      const list = this.byCode.get(code);
      if (list) list.push(action.id);
      else this.byCode.set(code, [action.id]);
    }
  }
}

export const keybinds = new KeybindStore();
