import * as THREE from '../vendor/three/three.module.js';
import { cheats } from './core/cheats.js';
import { clamp, damp } from './core/math.js';
import { MAX_FRAME_S, PerfGovernor } from './core/perf.js';
import { Benchmark } from './core/benchmark.js';
import { settings } from './core/settings.js';
import { byTouch, detectTier, gpuName } from './core/deviceTier.js';
import { AutoQuality } from './core/autoQuality.js';
import { readJSON, writeJSON } from './core/storage.js';
import { formatDistance, formatHeight, formatLatLon, formatSpeed } from './core/units.js';
import { GamepadInput } from './camera/gamepad.js';
import { InputManager } from './camera/input.js';
import { VRMode } from './camera/vr.js';
import { CameraRig } from './camera/cameraRig.js';
import { LocalFrame } from './geo/frame.js';
import { clearImageryAges, describeImagery, imageryAt } from './geo/imageryAge.js';
import { geocoder } from './geo/geocode.js';
import { WORLD_RADIUS, bearing, haversine, latToNormY, lonToNormX } from './geo/mercator.js';
import { waterMap } from './geo/water.js';
import { observedWeather } from './geo/observed.js';
import { weatherAt } from './geo/weather.js';
import { Autopilot } from './player/autopilot.js';
import { Avatar } from './player/avatar.js';
import { RocketTrail } from './player/effects.js';
import { PlayerShadows } from './world/playerShadows.js';
import { PlayerController } from './player/controller.js';
import { OXYGEN_SECONDS, Player, SURGE_FACTOR } from './player/player.js';
import { ElevationField } from './tiles/elevation.js';
import {
  IMAGERY_PROVIDERS,
  createElevationSource,
  createBodySources,
  createImagerySource,
  providerChain,
} from './tiles/providers.js';
import { LocalAuto } from './tiles/localAuto.js';
import { ImageryStreamer } from './tiles/streamer.js';
import { createTileWorker } from './tiles/workerHost.js';
import { Buildings } from './world/buildings.js';
import { Panorama } from './world/panorama.js';
import { pickRandomDestination } from './world/rtp.js';
import { createSharedUniforms, SEA_SKY_SHARE } from './world/shaders.js';
import { Ahead } from './world/ahead.js';
import { LOOK, differs, lookOf, setLook } from './world/bestGraphics.js';
import { HillShadows } from './world/hillShadows.js';
import { Pinned } from './world/pinned.js';
import { Waves } from './world/waves.js';
import { Clouds } from './world/clouds.js';
import { FAR_M, NEAR_M, allowEarlyDepth } from './world/depthBound.js';
import { EdgeWall } from './world/edgeWall.js';
import { Beacons } from './world/beacons.js';
import { SeaFloor } from './world/seaFloor.js';
import { Woodland } from './world/woodland.js';
import { Landers } from './world/lander.js';
import { Sky } from './world/sky.js';
import { Terrain } from './world/terrain.js';
import { Snow } from './world/snow.js';
import { PrintedGround } from './world/printedGround.js';
import { Weather } from './world/weather.js';
import { CheatPanel } from './ui/cheatPanel.js';
import { exploration } from './ui/exploration.js';
import { HelpCard } from './ui/help.js';
import { HUD } from './ui/hud.js';
import { mapTiles, streetTiles } from './ui/mapTiles.js';
import { Minimap } from './ui/minimap.js';
import { SettingsPanel, watchLocalAuto } from './ui/settingsPanel.js';
import { TouchControls } from './ui/touch.js';
import { trail } from './ui/trail.js';
import { WaypointKey, waypoints } from './ui/waypoints.js';
import { WorldMap } from './ui/worldmap.js';
import { BOOT, ONLINE, takeRelaunchReason } from './core/boot.js';
import { BODIES, BODY, ON_EARTH } from './geo/bodies.js';
import { describePlace, randomFeature } from './geo/gazetteer.js';
import { ATTACK_COOLDOWN_S, COMBAT_TAG_S, LANDER_EVERY_S, REACH_M, REFILL_AGL_M, REFILL_M, SWORD_SLOT, taggedName } from './net/protocol.js';
import { OnlineSession, SOCIAL_PREFS, markPrefUnsent } from './net/session.js';
import { findTarget } from './player/combat.js';
import { ChatBox } from './ui/chat.js';
import { DeathScreen } from './ui/deathScreen.js';
import { AdminPanel } from './ui/adminPanel.js';
import { interlude } from './core/ads.js';
import { keybinds } from './core/keybinds.js';
import { HAS_VOICE, PLATFORM, platformEvent, soundAllowed } from './core/platform.js';
import { OnlinePanel } from './ui/onlinePanel.js';
import { PlayersPanel, RequestPrompts, askMarkName } from './ui/playersPanel.js';
import { TeleportMenu } from './ui/teleportMenu.js';
import { ProximityVoice } from './net/voice.js';
import { TravelPanel } from './ui/travelPanel.js';

/**
 * The game: wiring, the frame loop, and the handful of decisions that only make
 * sense once everything is in one place — when to re-anchor the world, how a
 * teleport settles onto ground that has not streamed in yet, and which system
 * gets the frame's remaining milliseconds.
 */

/** The weather anywhere but Earth, as far as this game can draw it. */
const OFFWORLD_WEATHER = Object.freeze({ cloudCover: 0, precipitation: 0, kind: 'none', label: 'Clear' });
/** The wind the sea is given where nobody has measured one, km/h: a gentle breeze. */
const CALM_WIND_KPH = 14;
const DEFAULT_SPAWN = { lat: BODY.spawn.lat, lon: BODY.spawn.lon }; // Lauterbrunnen valley, on Earth
/** How often the lander can be moved, seconds. */
const POSITION_KEY = 'last-position';
const SETTLE_MS = 2600;
/**
 * How much longer than the settle to wait for ground that has not arrived.
 *
 * Not a guess at how long elevation takes — a limit on how long a provider
 * that has stopped answering may hold you in the sky before you are handed the
 * controls anyway and told why.
 */
const GROUND_WAIT_MS = 20000;
/**
 * How many zoom levels short of the finest elevation still counts as ground
 * you can be stood on. See `groundIsReal` for the measurement behind it.
 */
const GROUND_TRUST_LEVELS = 2;
/**
 * How far the ground has to move before the arrival hold follows it.
 *
 * Under this, a late tile refining the relief by a few metres is ignored, so
 * the world does not slide past you. Over it, the ground was not merely soft
 * but wrong, and staying put would leave you inside it.
 */
const GROUND_JUMP_M = 30;
/**
 * How long the ground has to have been trustworthy before the controls are
 * handed back. Long enough that the correction the fine tile brings lands
 * while the player is still being held, rather than on the frame they take
 * over.
 */
const READY_DWELL_MS = 350;
/**
 * How long the ground under the player has to hold still before it counts as
 * settled, and how much movement resets that clock.
 *
 * Sized from the thing it has to separate: over the Antarctic plateau the
 * coarse answer of 944 m stood for about half a second before the real 3,656 m
 * arrived, so anything under that would have accepted it.
 */
const GROUND_STILL_MS = 900;
const GROUND_STILL_M = 5;
/**
 * How long booting waits for the first arrival before starting regardless.
 * Long enough that an ordinary connection never sees it; short enough that one
 * which is never going to answer cannot hold the game behind a boot screen.
 */
const START_PATIENCE_MS = 9000;
/** How many times as much of the ground is built in a frame while the loading screen is still up. */
const HIDDEN_BUDGET = 3;
/** How long what you carry waits for the ground, seconds: see fetchCarried(). */
const CARRIED_BY_S = 8;
/** For how long after an arrival how slow it is may be put down to the ground coming in, seconds. */
const ARRIVING_S = 12;
/** How fast you have to be for the graphics preset to take you as going somewhere, metres a second. */
const GOING_MPS = 1;
/** Random teleports drop you here, high enough to open the wings. */
const SPAWN_HEIGHT_M = 420;
/** Seconds of oxygen left at which the suit says so: a toast and a tone. */
const OXYGEN_WARNINGS = [60, 30, 10, 0];
/**
 * The keys that still reach the game while a panel with keys of its own is
 * open: the players list and the teleport menu. A click in one used to hand
 * the keyboard back to the page, so B dropped a waypoint and R took a random
 * teleport from behind the list, and Esc opened Settings over the menu
 * instead of closing it. What gets through is what opens, closes or swaps a
 * panel, and the few keys a panel itself answers to. The rest wait until
 * it closes. See bindEvents.
 */
const PANEL_KEYS = new Set([
  'settings', 'help', 'worldMap', 'players', 'teleportMenu', 'online', 'travel',
  'chat', 'command', 'pause', 'acceptRequest', 'denyRequest', 'pushToTalk',
]);

export class Game {
  constructor({ canvas, ui, onStatus }) {
    this.canvas = canvas;
    this.ui = ui;
    this.onStatus = onStatus ?? (() => {});
    this.running = false;
    this.oxygenWarned = Infinity;
    this.lastTime = 0;
    this.perf = new PerfGovernor();
    // The dial that was promised in a comment and never built.
    this.autoQuality = new AutoQuality();
    this.benchmark = new Benchmark();
    /** Resolves on the next drawn frame, with its length in ms. */
    this.frameWaiters = [];
    this.settleUntil = 0;
    this.arrivalHeld = false;
    this._readySince = 0;
    this._lastGroundSample = NaN;
    this._groundMovedAt = 0;
    this._holdY = NaN;
    this.teleporting = false;
    this.debugVisible = false;
    this.landFraction = 0.6;
    this.saveTimer = 0;
    this.lastYaw = 0;
    this.notice = '';

    this.onStatus('Creating renderer');
    // Antialiasing is decided when the context is created and can never be
    // switched on afterwards, so it is always asked for. Tying it to the
    // graphics preset meant that booting on a slow machine — or letting the
    // automatic preset drop a tier and then reloading — left the world with
    // permanently stepped edges and no setting anywhere that would bring them
    // back. Multisampling is one of the cheapest things on this list; the
    // preset gives up tile detail and pixels instead.
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
      stencil: false,
      logarithmicDepthBuffer: true,
    });
    allowEarlyDepth(this.renderer);
    this.watchContext(canvas);
    this.watchErrors();
    this.pickFirstRunQuality();
    this.renderer.setClearColor(0x0d0f12, 1);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // No tone curve. Everything in this scene is already display-referred —
    // the imagery is a finished photograph, the sky colours are authored as
    // the colours they should be, the fog colour is taken from the sky. There
    // is no high-dynamic-range content here for a film curve to bring into
    // range, so applying one only grades a picture that was already graded.
    this.renderer.toneMapping = THREE.NoToneMapping;
    // For the scanned body in first person, which is cut off below the collar
    // so looking down does not put the camera inside it. See Avatar.scanClip.
    this.renderer.localClippingEnabled = true;

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0xaebccd, 1 / 26000);
    // A near plane close enough to see your own legs when you look down.
    this.camera = new THREE.PerspectiveCamera(settings.get('fov'), 1, NEAR_M, FAR_M);
    this.scene.add(this.camera);
    // A headset, where there is one to go into. See camera/vr.js.
    this.vr = new VRMode(this.renderer, this.camera);
    // What everything is drawn with, made before it is drawn with. See world/ahead.js.
    this.ahead = new Ahead(this.renderer, this.scene, this.camera);

    this.onStatus('Starting tile worker');
    this.worker = createTileWorker();

    this.frame = new LocalFrame(DEFAULT_SPAWN.lat, DEFAULT_SPAWN.lon);
    // Before anything is made, so nothing is compiled in the look it will not wear.
    this.chooseLook();
    this.shared = createSharedUniforms();
    this.streamer = new ImageryStreamer(this.worker, this.renderer);
    this.elevation = new ElevationField(this.worker);
    this.terrain = new Terrain({
      scene: this.scene,
      frame: this.frame,
      streamer: this.streamer,
      elevation: this.elevation,
      shared: this.shared,
    });
    // Distant mode asks the explored map whether a far tile is worth drawing.
    // The terrain does not know about the UI, so it is handed the question.
    this.terrain.explored = (tile) => exploration.isExplored(tile.z, tile.x, tile.y);
    this.sky = new Sky(this.scene, this.shared);
    this.edgeWall = new EdgeWall(this.scene, this.shared);
    this.seaFloor = new SeaFloor(this.scene, this.shared);
    // What the mountains stand in the light of when the sun is low.
    this.hills = ON_EARTH ? new HillShadows(this.shared) : null;
    // The waves on the water, and what keeps them where they are when the
    // world's origin moves.
    this.waves = new Waves(this.shared);
    this.pinned = new Pinned();
    /** Clouds in the round, where this machine can draw them. See world/clouds.js. */
    this.clouds = ON_EARTH && Clouds.able(this.renderer) ? new Clouds(this.scene, this.shared) : null;
    // A beam of light on every waypoint, so a saved place is findable from the
    // air rather than only on a map. See world/beacons.js.
    this.beacons = new Beacons({
      scene: this.scene,
      store: waypoints,
      terrain: this.terrain,
      frame: this.frame,
    });
    // The waypoint key: a press drops one, a double press removes one. See
    // pressWaypoint and ui/waypoints.js.
    this.waypointKey = new WaypointKey(waypoints);
    this.weather = new Weather(this.scene, this.shared);
    /** Real photogrammetry, loaded on demand — see loadWorld3D(). */
    this.tiles3d = null;
    this.buildings = new Buildings({ scene: this.scene, frame: this.frame, terrain: this.terrain, shared: this.shared });
    // Where the woods are, from the same survey the buildings come from and
    // through the same Overpass queue. It draws nothing; it hands the ground
    // shader a mask so a forest reads as canopy instead of as green paint.
    this.woodland = new Woodland({ frame: this.frame });
    this.terrain.woods = this.woodland;
    this.panorama = new Panorama({ scene: this.scene, frame: this.frame, worker: this.worker });

    this.player = new Player(this.frame, { online: ONLINE });
    this.controller = new PlayerController({
      player: this.player,
      terrain: this.terrain,
      buildings: this.buildings,
    });
    // What is lying on the ground, and what has been trodden into it.
    this.snow = new Snow(this.shared, {
      size: () => (settings.tier === 'low' ? 512 : settings.tier === 'medium' || byTouch() ? 1024 : 2048),
    });
    this.controller.snow = this.snow;
    this.printed = new PrintedGround();
    this.avatar = new Avatar(this.scene, this.shared);
    // A shadow to stand on and a trail behind the fireworks. Both are drawn
    // rather than shadow-mapped; see player/effects.js for why.
    this.shadows = new PlayerShadows(this.shared);
    this.rocketTrail = new RocketTrail(this.scene);
    this.avatar.loadTextures();
    this.avatar.loadModel();
    /** Whether what you carry has been asked for. */
    this.carried = false;
    /** When you got to where you are, or when the loading screen went. */
    this.arrivedAt = performance.now();
    // The held view model rides the camera, so it is hung off it rather than
    // off the scene root.
    this.avatar.attachTo(this.camera);
    this.rig = new CameraRig(this.camera);
    this.input = new InputManager(canvas);
    // Game controllers, and in VR the hand controllers. See camera/gamepad.js.
    this.gamepad = new GamepadInput({ xrSources: () => this.vr.inputSources() });
    this.input.attachGamepad(this.gamepad);
    this.autopilot = new Autopilot({
      player: this.player,
      terrain: this.terrain,
      fireRocket: () => this.fireRocket(),
      onNotice: (message) => this.toast(message),
    });

    this.onStatus('Building interface');
    this.hud = new HUD(ui, { online: ONLINE });
    const mapLayers = {
      tiles: mapTiles,
      street: streetTiles,
      exploration,
      waypointStore: waypoints,
      trail,
      // Everybody else, on a server: their markers, and their trails and
      // discoveries where you have switched them on. See mapRenderer.
      others: {
        list: () => this.othersForMap(),
        overlays: () => this.overlaysForMap(),
        marks: () => this.session?.partyWaypoints() ?? [],
        // What everybody on the server has explored: it lifts the fog too.
        shared: () => (this.session?.watchingAll.explored ? this.session.shared : null),
        // The same map whether it is shown or not, for the world map's count.
        everyone: () => this.session?.shared ?? null,
      },
    };
    this.minimap = new Minimap(ui, mapLayers);
    this.worldmap = new WorldMap(ui, mapLayers);
    // The store itself, reachable from the console and from tools/shots.mjs.
    // `window.terraglide` is the handle everything debugging goes through, and
    // not being able to change a setting from it made the game harder to poke
    // at than it needed to be.
    this.settings = settings;
    this.settingsPanel = new SettingsPanel(ui);
    this.help = new HelpCard(ui);
    this.cheatPanel = new CheatPanel(ui);
    this.touch = new TouchControls(ui);
    this.input.attachTouch(this.touch);

    // Playing on a server, when that is what this page is. See core/boot.js:
    // the choice was made before anything loaded and holds until a reload.
    this.session = ONLINE ? new OnlineSession(this) : null;
    // Everybody else walks in the snow as well, and leaves a trail in it.
    if (this.session) this.session.remote.footing = (...who) => this.footingOf(...who);
    // The friend choices in Settings → Online can be changed playing alone,
    // and the account's own would replace them at the next sign-in: marked
    // to be sent instead, as a change made while disconnected is.
    if (!this.session) {
      // Only the choices that actually changed: a reset, or an imported file
      // that never mentioned them, used to send all four over the account's.
      const friendChoices = () => Object.fromEntries(SOCIAL_PREFS.map((key) => [key, settings.get(key)]));
      let choices = friendChoices();
      settings.on('change', ({ key }) => {
        markPrefUnsent(key);
        choices = friendChoices();
      });
      settings.on('bulk', () => {
        const now = friendChoices();
        for (const key of SOCIAL_PREFS) if (now[key] !== choices[key]) markPrefUnsent(key);
        choices = now;
      });
    }
    this.onlinePanel = new OnlinePanel(ui, this.session);
    this.travelPanel = new TravelPanel(ui, { session: this.session, canLeave: () => this.canLeaveWorld(), before: (go) => this.pauseFor('world', go) });
    this.travelPanel.onNotice = (message) => this.toast(message, 'warn');
    this.deathScreen = new DeathScreen(ui);
    if (this.session) {
      this.chat = new ChatBox(ui, this.session);
      this.chat.onOff = () => this.toast('Chat is switched off', 'warn');
      this.playersPanel = new PlayersPanel(ui, this.session, () => ({ lat: this.player.lat, lon: this.player.lon }));
      this.playersPanel.onWhisper = (name) => {
        this.playersPanel.close();
        this.chat.show(`/msg ${name} `);
      };
      this.playersPanel.onReport = (name) => {
        this.playersPanel.close();
        this.chat.show(`/report ${name} `);
      };
      this.requestPrompts = new RequestPrompts(ui, this.session);
      // An admin's: see ui/adminPanel.js. Opened from the Online panel.
      this.adminPanel = new AdminPanel(ui, this.session);
      this.onlinePanel.onAdmin = () => {
        this.onlinePanel.close();
        this.adminPanel.show();
      };
      // TPA or TPA here, and a name found by typing part of it. See
      // ui/teleportMenu.js.
      this.teleportMenu = new TeleportMenu(ui, this.session, () => ({ lat: this.player.lat, lon: this.player.lon }));
      this.teleportMenu.onSent = (message, tone) => this.toast(message, tone);
      // Proximity voice: peer to peer between players near each other, the
      // server only introducing them. It follows the voiceMode setting by
      // itself; see net/voice.js.
      if (HAS_VOICE) this.startVoice();
    }
    /**
     * Your lander and the base, off Earth: the two places the suit refills,
     * stood up as beams so you can find your way back to air from a long way
     * off. See placeLander().
     */
    this.lander = ON_EARTH ? null : readJSON('lander', null);
    this.sites = { waypoints: [] };
    this.siteBeacons = ON_EARTH ? null : new Beacons({
      scene: this.scene,
      store: this.sites,
      terrain: this.terrain,
      frame: this.frame,
    });
    // The party's waypoints stand in the world the same way, on a server: a
    // mark made for the party is somewhere to fly to, and a dot on a map is
    // easy to lose from the air: a beam stands up over the hills from far
    // further off. Filled each frame from the session, for this world only;
    // see update().
    this.partySites = { waypoints: [] };
    this.partyBeacons = ONLINE ? new Beacons({
      scene: this.scene,
      store: this.partySites,
      terrain: this.terrain,
      frame: this.frame,
    }) : null;
    // And the things standing there: your lander, and the base. See
    // world/lander.js.
    this.landers = ON_EARTH ? null : new Landers({
      scene: this.scene,
      terrain: this.terrain,
      frame: this.frame,
      worldRadius: WORLD_RADIUS,
      bodyId: BODY.id,
      landmark: BODY.landmark ?? null,
    });
    this.lastAttackAt = -Infinity;

    // Auto that means *here*. Built before the first applyProviders so the
    // very first resolution goes through it, and given a callback rather than
    // polled: a probe takes a second or two over the network and the frame it
    // settles on is not the frame it started on.
    this.localAuto = new LocalAuto({
      onDecided: (kind, decision) => this.onLocalAuto(kind, decision),
    });

    this.bindEvents();
    this.applyProviders();
    this.resize();
  }

  /* ---------------------------------------------------------------- setup */

  bindEvents() {
    this.input.on('action', ({ id, repeat }) => {
      // While a panel that takes keys of its own is open, the game keeps out
      // of them. Clicking in the players list handed the keyboard back to the
      // page: B dropped a waypoint behind it, and R took a random teleport —
      // a real one, with a toast and a hold, from the
      // server from behind the players list. Only the keys that work panels
      // get through; the dead have their own rules (see onAction).
      if (this.panelHasKeys && !this.player.dead && !PANEL_KEYS.has(id)) return;
      this.onAction(id, repeat);
    });
    this.input.on('look', ({ dx, dy }) => this.rig.applyLook(this.player, dx, dy));
    // With the sword in hand the primary button swings it and the other one
    // still lights a rocket, so you can fight and fly without swapping. With a
    // rocket in hand both buttons fire, exactly as before.
    this.input.on('boost', ({ button }) => {
      if (this.player.holdingSword && button === (settings.get('swapMouseButtons') ? 2 : 0)) this.attack();
      else this.fireRocket();
    });
    this.input.on('land', () => {
      if (this.player.holdingSword) this.attack();
      else this.toggleWings();
    });
    this.input.on('actionUp', ({ id }) => this.onActionUp(id));
    this.bindGamepad();
    this.bindVR();
    // Out of air. Somewhere you can breathe, which is what a random teleport
    // is for, and it says so rather than silently moving you.
    // Hearts. Hurt flashes the edges and jolts the view; dying puts up the
    // screen with the one button on it.
    this.player.on('hurt', (how) => {
      this.hud.hurtFlash();
      this.rig.kick(0.06 + Math.min(0.2, how.amount * 0.02));
    });
    this.player.on('died', (how) => {
      this.deathCause = how;
      this.autopilot.disengage();
      this.player.toggleElytra(false);
      this.deathScreen.show(how);
      this.input.exitPointerLock();
    });
    // Alive again by any road — a respawn, or a server that brought you back
    // when you reconnected — and the death screen goes with it. It used to
    // stay up over full hearts, holding every key, until the page reloaded.
    this.player.on('revived', () => {
      if (this.deathScreen.open) this.deathScreen.close();
    });
    this.deathScreen.onRespawn = () => this.respawn();
    this.input.on('wheel', ({ delta }) => {
      if (this.rig.isFreecam) {
        const speed = this.rig.adjustFreecamSpeed(delta);
        this.toast(`Freecam ${formatSpeed(speed, settings.get('units'), 'second')}`);
      } else {
        this.player.cycleSlot(delta);
      }
    });

    this.hud.onAction = (action) => {
      if (action === 'vr') {
        this.enterVR();
        return;
      }
      if (action.startsWith('slot:')) {
        this.player.selectSlot(Number(action.slice(5)));
        return;
      }
      const map = {
        rtp: 'rtp',
        map: 'worldMap',
        waypoint: 'waypoint',
        copy: 'copyCoords',
        settings: 'settings',
        help: 'help',
        online: 'online',
        worlds: 'travel',
        players: 'players',
        teleport: 'teleportMenu',
        chat: 'chat',
      };
      if (map[action]) this.onAction(map[action]);
    };

    this.touch.onAction = (id) => {
      if (id === 'boost') {
        if (this.player.holdingSword) this.attack();
        else this.fireRocket();
      } else if (id === 'cheats' || id === 'cheatsUnlocked') {
        // Not on a server: nobody gets dials the other players do not have.
        if (ONLINE) this.toast('Cheats are off on servers', 'warn');
        else if (id === 'cheats') this.cheatPanel.toggle();
        else this.onCheatsUnlocked();
      } else this.onAction(id);
    };
    this.touch.onLook = (dx, dy) => this.rig.applyLook(this.player, dx, dy);
    this.touch.watchForTouch();

    // Clicking the minimap opens the big map centred where you are.
    this.minimap.onOpenMap = () => {
      this.worldmap.show({ lat: this.player.lat, lon: this.player.lon, heading: this.player.yaw });
    };

    this.worldmap.onTeleport = (lat, lon) => {
      // On a server a teleport is the server's to make; the map does not offer it.
      if (ONLINE) return;
      this.worldmap.close();
      this.teleportTo(lat, lon, { reason: 'map' });
    };
    this.worldmap.onRandomTeleport = () => {
      this.worldmap.close();
      this.randomTeleport();
    };
    this.worldmap.onNotice = (message) => this.toast(message);
    this.worldmap.onPartyMark = (lat, lon) => {
      if (!this.session?.party) return this.toast('Join or start a party first — Players (Tab)', 'warn');
      this.session.partyMark(askMarkName(), lat, lon);
    };

    // Listen to the store, not to the widget.
    //
    // This was `settingsPanel.onChange`, so a setting only took effect if a
    // hand had moved that particular control. Everything else that writes a
    // setting — and there is a lot of it — changed the stored value and the
    // game went on as before:
    //
    //  - choosing a graphics preset. `set('graphics', …)` cascades the preset's
    //    own keys through applyPreset, which emits a change for each. The panel
    //    reports only the key you touched, so meshDetail, renderDistanceKm and
    //    the rest were written and never applied. That is "changing a graphics
    //    preset does nothing" and "ensure graphics presets update".
    //  - auto quality stepping the tier, which is now what everybody starts on.
    //    It moved the number and never the picture.
    //  - importing a save.
    //
    // Both of the panel's own call sites already go through settings.set, so
    // nothing is lost by dropping the direct route, and there is now exactly
    // one path from a changed setting to the game reacting to it.
    settings.on('change', ({ key }) => this.noteSettingChanged(key));
    this.settingsPanel.onDataAction = (name, payload) => this.onDataAction(name, payload);
    // Test the providers where you actually are. Asking about a fixed tile
    // somewhere in Europe would happily report USGS as broken while you stand
    // in Utah, and report it working while you stand in Rome.
    this.settingsPanel.onBenchmark = (onProgress) => {
      this.benchmark.onProgress = onProgress;
      return this.benchmark.run(this.perf, () => new Promise((resolve) => this.frameWaiters.push(resolve)));
    };
    this.settingsPanel.playerAt = () => ({ lat: this.player.lat, lon: this.player.lon });
    // So the Auto rows can say what was decided *here* rather than reciting
    // the rule, and so the button hurries the real thing along instead of
    // running a private copy of it.
    watchLocalAuto(this.localAuto, () => ({ lat: this.player.lat, lon: this.player.lon }));
    this.settingsPanel.testTile = () => {
      const zoom = 14;
      const n = Math.pow(2, zoom);
      return {
        z: zoom,
        x: Math.floor(lonToNormX(this.player.lon) * n),
        y: Math.floor(clamp(latToNormY(this.player.lat), 0, 0.999999) * n),
      };
    };

    this.cheatPanel.onNotice = (message) => this.toast(message);
    this.cheatPanel.onTeleport = (lat, lon, label) => {
      this.autopilot.disengage();
      this.teleportTo(lat, lon, { reason: 'cheat', quiet: true });
      this.toast(`Teleported to ${label}`);
    };
    this.cheatPanel.onTravel = (lat, lon, label) => {
      this.cheatPanel.close();
      this.autopilot.engage(lat, lon, label);
    };
    this.cheatPanel.onStopTravel = () => this.autopilot.disengage('Auto-travel stopped');

    // The cheat code. Its own listener, in the capture phase so the letters of
    // the code never reach the game's own bindings on the way past.
    window.addEventListener('keydown', (event) => this.onCheatKey(event), true);
    cheats.on('change', () => this.onCheatChanged());

    geocoder.on('address', (place) => {
      this.address = place.label;
    });

    if (this.session) {
      const session = this.session;
      session.on('auth', (m) => {
        this.toast(`${m.you.tag === 'guest' ? 'Playing on' : 'Signed in to'} ${session.serverName} as ${taggedName(m.you)}`, 'good');
      });
      session.on('hit', (m) => { if (m.by) this.lastFightAt = performance.now(); });
      session.on('hitConfirm', (m) => {
        this.lastFightAt = performance.now();
        this.hud.hitMarker(m.crit);
      });
      session.on('password', (m) => this.toast(
        m.ok ? 'Password changed — other devices have been signed out' : m.error,
        m.ok ? 'good' : 'warn',
      ));
      // Notices from friends and the party, in the corner as well as in chat:
      // somebody coming online or asking is easy to miss in a scrolling log.
      session.on('chat', (m) => {
        if (m.kind === 'friend' && settings.get('friendNotices') !== false) this.toast(m.text, 'good');
        else if (m.kind === 'party' && !m.from) this.toast(m.text, 'info');
      });
      // Somebody's discoveries or path arrived or grew: both maps show it now.
      session.on('overlays', () => {
        this.worldmap.dirty = true;
        this.minimap.timer = 1e6;
      });
      session.on('lander', (lander) => {
        this.lander = lander;
        this.refreshSites();
      });
      session.on('auth', () => {
        this.lander = session.lander;
        this.refreshSites();
      });
      session.on('kicked', (m) => this.toast(m.restart ? `${m.reason} — reconnecting when it is back` : `Disconnected: ${m.reason}`, 'bad'));
      session.on('auth', () => platformEvent('online'));
      session.on('status', ({ status, detail }) => {
        if (status === 'closed') platformEvent('offline');
        if (status === 'closed' && session.you && detail) this.toast(detail, 'warn');
      });
    }

    this.streamer.on('degraded', () => {
      mapTiles.setDegraded(true);
      this.toast('Imagery provider unreachable — the ground stays bare', 'warn');
    });

    // And the way back. The warning above used to be the last word: degraded
    // stopped the streamer asking for anything, so nothing could arrive to
    // disprove it, and the map stayed in its bare state for the rest of the
    // session. A probe still goes out now, and when one lands the world says so
    // rather than quietly filling in.
    this.streamer.on('recovered', () => {
      mapTiles.setDegraded(false);
      this.toast('Imagery is reaching us again', 'good');
    });

    window.addEventListener('resize', () => this.resize());
    // Back from the background, the game carries on from where it stopped:
    // none of the time away is flown. The server is told, or it reads the
    // tab's sleep as a pilot dawdling on a dive's speed (see OnlineSession.woke);
    // and online a speed burst has run on meanwhile, as the server's has
    // (Player.awayFor).
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.hiddenAt = performance.now();
        this.notePlaying();
        return;
      }
      const away = (performance.now() - (this.hiddenAt ?? performance.now())) / 1000;
      this.lastTime = performance.now();
      if (ONLINE) this.player.awayFor(away);
      this.session?.woke();
    });
    window.addEventListener('beforeunload', () => {
      exploration.save();
      trail.save();
      this.savePosition();
      // Hang up at once rather than leaving everyone to notice we left.
      this.voice?.dispose();
    });
  }

  /**
   * On the very first run, start at a quality this machine can actually manage.
   *
   * The preset defaulted to "high" for everybody. That is right on a desktop
   * and wrong on exactly the machines that most need it to be right: a low-end
   * Chromebook started at high, ran at single figures, and auto-quality then
   * spent the first minute of play climbing down from somewhere it should
   * never have started. The first minute is the one that decides whether the
   * thing is worth using.
   *
   * Only when nothing has been chosen. The moment you pick a preset yourself —
   * or auto-quality picks one — that is the answer and this never runs again.
   */
  pickFirstRunQuality() {
    // Read whatever this machine calls its GPU, always. The diagnostics report
    // needs it on every run, and the two early returns below mean the tier
    // seeding itself usually does not happen at all.
    this.gpuName = gpuName(this.renderer.getContext());
    // Seeds where auto *starts*; it measures from there.
    if (settings.wasChosen('autoTier') || settings.wasChosen('graphics')) return;
    const tier = detectTier(this.renderer.getContext());
    if (tier === settings.get('autoTier')) return;
    settings.set('autoTier', tier);
    // Announced from `start`, not here: this runs in the constructor, before
    // there is a HUD to say it to.
    this.firstRunTier = tier;
  }

  /**
   * Survive the graphics context being taken away.
   *
   * There was no handling for this at all, and on a low-memory machine it is
   * not an edge case — it is Tuesday. Chrome kills the GPU process when it is
   * squeezed, every texture and buffer goes with it, and the frame loop
   * carries on drawing into a context that no longer exists: a frozen or black
   * canvas, no error, nothing on screen to say what happened. That is what
   * "doesn't work on Chromebook" looks like from the inside.
   *
   * Two things matter here. Calling preventDefault on the lost event is what
   * makes the context restorable at all — without it the browser will never
   * offer one back, so a recoverable blip becomes permanent. And on restore
   * everything uploaded to the old context is gone, so the world is rebuilt
   * from scratch rather than drawn with handles that point at nothing.
   */
  /**
   * Keep the last few errors, so the report can carry them.
   *
   * A boot that hangs or a tab that dies leaves its reason in the console and
   * nowhere else, and nobody reporting a bug is going to have the console
   * open. Eight is enough to see a pattern and short enough that it is not a
   * leak.
   */
  watchErrors() {
    this.recentErrors = [];
    const note = (what) => {
      const line = String(what).slice(0, 200);
      if (this.recentErrors[this.recentErrors.length - 1] === line) return;
      this.recentErrors.push(line);
      if (this.recentErrors.length > 8) this.recentErrors.shift();
    };
    globalThis.addEventListener?.('error', (event) => {
      note(event.message || event.error?.message || 'error');
    });
    globalThis.addEventListener?.('unhandledrejection', (event) => {
      note(`unhandled: ${event.reason?.message ?? event.reason}`);
    });
  }

  watchContext(canvas) {
    canvas.addEventListener('webglcontextlost', (event) => {
      // Without this the context is gone for good.
      event.preventDefault();
      this.contextLost = true;
      this.running = false;
      // Counted because it is the signal behind three separate reports — the
      // tab dying, the world going flat-coloured, and the Chromebook — and
      // none of them could be told apart without knowing it had happened.
      this.contextLosses = (this.contextLosses ?? 0) + 1;
      this.onStatus('Graphics context lost — recovering');
      this.toast('The graphics driver dropped the world. Getting it back…', 'warn');
    });

    canvas.addEventListener('webglcontextrestored', () => {
      this.contextLost = false;
      // Everything that lived on the old context is gone. Rebuilding is the
      // honest response: the alternative is drawing with handles to nothing.
      try {
        allowEarlyDepth(this.renderer);
        this.ahead.forget();
        this.streamer.clear();
        this.terrain.rebase();
        this.terrain.pass?.forget();
        this.buildings.rebase();
        this.beacons.rebase();
        this.panorama.clear();
      } catch (err) {
        console.error('rebuild after context restore failed', err);
      }
      this.running = true;
      this.lastTime = performance.now();
      this.startLoop();
      this.toast('Graphics recovered', 'good');
    });
  }

  /* ----------------------------------------------------------------- cheats */

  onCheatKey(event) {
    // On a server the code does nothing at all — not even swallow the letters.
    if (ONLINE) return;
    const target = event.target;
    if (target instanceof HTMLElement) {
      const tag = target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
    }
    const result = cheats.offerKey(event);
    if (!result) return;
    event.preventDefault();
    event.stopPropagation();
    if (result === 'unlock') this.onCheatsUnlocked();
    else if (result === 'panel') this.cheatPanel.toggle();
  }

  onCheatsUnlocked() {
    this.toast('Cheats unlocked — press ` for the panel', 'warn');
    this.cheatPanel.show();
  }

  /** A dial moved: some of them need the rest of the game told. */
  onCheatChanged() {
    // Lifting the fog changes what both maps should be drawing right now.
    this.minimap.timer = 1e6;
    this.worldmap.dirty = true;
    if (cheats.fly) {
      this.player.toggleElytra(false);
      this.player.onGround = false;
    }
    if (!cheats.unlocked) this.autopilot.disengage();
  }

  /**
   * @param {boolean} rebuild throw away the terrain meshes as well. Only an
   *   elevation change needs that; swapping imagery keeps the geometry and just
   *   re-resolves textures, which is the difference between a seamless swap and
   *   a second of blank ground you cannot move on.
   */
  applyProviders({ rebuild = true } = {}) {
    if (!ON_EARTH) {
      this.applyBodyProviders({ rebuild });
      return;
    }
    // "Auto" is a choice about providers rather than a provider, so it is
    // resolved to a real one here — once — and everything downstream sees an
    // ordinary id. Resolved every time providers are applied, so adding a key
    // in the settings panel changes what you are flying over without anybody
    // reopening the dropdown.
    //
    // Resolved *where you are standing*, not in the abstract. localAuto has
    // asked the providers what they actually serve over this square and keeps
    // the answer; until it has, this falls back to the published ranking, so
    // there is never a frame with no provider at all. See tiles/localAuto.js.
    const at = { lat: this.player?.lat ?? 0, lon: this.player?.lon ?? 0 };
    const chosenId = this.localAuto.resolve(
      'imagery', settings.get('imageryProvider'), settings.values, at.lat, at.lon,
    );
    const elevationId = this.localAuto.resolve(
      'elevation', settings.get('elevationProvider'), settings.values, at.lat, at.lon,
    );
    this.applied = { imagery: chosenId, elevation: elevationId };
    const values = { ...settings.values, imageryProvider: chosenId };
    this.imagerySource = createImagerySource(values);
    this.elevationSource = createElevationSource({
      ...settings.values, elevationProvider: elevationId,
    });
    this.streamer.setSource(this.imagerySource);
    // Standbys for the ground itself, in the order asked for: providers you
    // hold a key for first, then the free ones, deepest first. A tile the
    // chosen provider will not serve moves down the list rather than leaving a
    // bare square — and there is nothing invented behind the list any more.
    this.streamer.setStandbys(
      providerChain(IMAGERY_PROVIDERS, chosenId, values)
        .filter((p) => p.id !== this.imagerySource.descriptor.id)
        .slice(0, 3)
        .map((p) => createImagerySource({ ...values, imageryProvider: p.id })),
    );
    this.elevation.setSource(this.elevationSource);
    mapTiles.setSource(this.imagerySource);
    // Whatever you chose to fly over, the flat maps fall back to the keyless
    // cloudless mosaic rather than to nothing.
    mapTiles.setFallback(
      this.imagerySource.descriptor.id === 'sentinel2'
        ? null
        : createImagerySource({ ...values, imageryProvider: 'sentinel2' }),
    );
    mapTiles.setDegraded(false);
    // The second tile set: the drawn street map the flat maps show for ground
    // you have not seen yet. Esri's street basemap first because it is raster
    // and goes to zoom 19, OpenFreeMap behind it because it is explicitly
    // unmetered and so is the one that survives a map being panned about.
    // Neither needs a key, and neither depends on which imagery you chose to
    // fly over — the fog should not change when you swap satellites.
    // A drawn map may be stretched one level and no further. Past that its
    // labels and road widths are plainly wrong for what they cover — two levels
    // writes the city's name across the whole city and draws residential
    // streets at motorway width — and next to a sharp tile that reads as a
    // broken map rather than a loading one. A photograph has no such problem:
    // stretched, it is simply a soft photograph, so it keeps the wide default.
    streetTiles.maxStretch = 1;
    streetTiles.setSource(createImagerySource({ ...values, imageryProvider: 'esri-street' }));
    streetTiles.setFallback([
      createImagerySource({ ...values, imageryProvider: 'openfreemap' }),
    ]);
    // The water probe gets the standbys too: whether somewhere is the sea must
    // not depend on which company has flown over it.
    waterMap.setSource(this.imagerySource, this.streamer.standbys ?? []);
    if (rebuild) this.terrain.resettle();
    this.imagerySource.prepare();
    this.elevationSource.prepare();
    streetTiles.source?.prepare();
  }

  /**
   * Another world's ground: NASA's and the USGS's photographs over their
   * heights, from tiles/planetary.js. There is one map of each world and
   * nobody local to ask, so there is no auto and no probing here, and no
   * street map behind the fog — unexplored ground is just unexplored.
   */
  applyBodyProviders({ rebuild = true } = {}) {
    const sources = createBodySources(BODY.id, settings.values);
    if (!sources) return;
    this.imagerySource = sources.imagery;
    this.elevationSource = sources.elevation;
    this.applied = {
      imagery: sources.imagery.descriptor.id,
      elevation: sources.elevation?.descriptor.id ?? 'none',
    };
    this.streamer.setSource(sources.imagery);
    this.streamer.setStandbys(sources.standbys ?? []);
    // No relief measured (Europa, Ganymede, Callisto) is no source at all, and
    // the ground stays flat rather than invented — flat and *known*, so the
    // arrival does not sit waiting for heights that are never coming.
    this.elevation.setSource(sources.elevation ?? null, { flat: !sources.elevation });
    mapTiles.setSource(sources.imagery);
    mapTiles.setFallback(sources.mapFallback ?? null);
    mapTiles.setDegraded(false);
    streetTiles.setSource(null);
    streetTiles.setFallback([]);
    if (rebuild) this.terrain.resettle();
    sources.imagery.prepare();
    sources.elevation?.prepare();
  }

  /**
   * Photorealistic 3D is a big optional dependency — the glTF and Draco
   * decoders — so it is fetched only when it is switched on and there is a key
   * to use it with. The single-file build has no module loader to fetch it
   * with, and says so instead of failing quietly.
   */
  async loadWorld3D() {
    // Photogrammetry is of Earth's cities; there is none of anywhere else.
    if (!ON_EARTH) return null;
    if (this.tiles3d || this.loading3d) return this.tiles3d;
    if (settings.get('world3d') === 'off') return null;
    const cesium = settings.get('world3d') === 'cesium';
    if (!(cesium ? settings.get('cesiumToken') : settings.get('googleKey')).trim()) {
      // Google is the default, so with no key at all that is the ordinary
      // keyless world and not something to complain about on the status line.
      // Cesium is only ever picked on purpose, so a missing token is news.
      this.notice3d = cesium ? 'Photorealistic 3D needs a Cesium ion access token' : '';
      return null;
    }
    this.loading3d = true;
    // We have a credential and we are about to use it; whatever the panel was
    // complaining about is answered, and the status line takes over from here.
    this.notice3d = '';
    try {
      // The single-file build has no module loader to resolve a specifier
      // with, so the bundler registers the on-demand modules and leaves a
      // resolver behind. It used to simply refuse here, which read as the
      // feature being make-believe rather than as a packaging limitation.
      const inline = globalThis.__TERRAGLIDE_REQUIRE__;
      const module = inline
        ? inline('src/world/tiles3d.js')
        : await import('./world/tiles3d.js');
      this.tiles3d = new module.Tiles3D({
        scene: this.scene,
        frame: this.frame,
        camera: this.camera,
        renderer: this.renderer,
        shared: this.shared,
        elevation: this.elevation,
      });
      await this.tiles3d.start();
      if (this.tiles3d.state === 'ready') this.toast('Photorealistic 3D connected');
      else this.toast(`Photorealistic 3D: ${this.tiles3d.error}`, 'bad');
    } catch (error) {
      this.notice3d = `Photorealistic 3D unavailable: ${error.message ?? error}`;
      this.toast(this.notice3d, 'bad');
    } finally {
      this.loading3d = false;
    }
    return this.tiles3d;
  }

  /**
   * Remember that a setting changed; act on it once, before the next frame.
   *
   * Coalesced because a preset writes half a dozen keys in a row and two of
   * the responses — rebuilding every terrain mesh, resizing the render target
   * — are far too heavy to run once per key. Applied at the top of the frame
   * so a change made mid-frame is never half-applied to it.
   */
  noteSettingChanged(key) {
    (this.pendingSettings ??= new Set()).add(key);
  }

  applyPendingSettings() {
    const keys = this.pendingSettings;
    if (!keys || keys.size === 0) return;
    this.pendingSettings = null;
    for (const key of keys) this.onSettingChanged(key);
  }

  /**
   * The look the settings ask for: Best graphics, and the parts of it that have
   * a switch of their own as well.
   *
   * Asked every frame rather than on a change, like the sea's share of the sky
   * is, so there is no way of writing a setting that leaves the picture behind.
   * It is three comparisons unless something did change; then every shader in
   * play is made again, once, and nothing is fetched or rebuilt. That goes on on
   * the side, and the old look stays until the new one is there as a whole.
   */
  chooseLook() {
    const next = lookOf({
      best: settings.get('bestGraphics'),
      water: settings.get('waterShading'),
      // Not in a headset: they are made for one eye, and it keeps the flat deck.
      clouds: settings.get('weather') && this.clouds && !this.vr?.presenting,
      snow: settings.get('realSnow'),
    });
    if (!differs(next)) {
      this.ahead.undress();
      return;
    }
    if (this.ahead.open && !this.vr.presenting
      && !this.ahead.dressed(next, this.terrain.pass?.worn(next) ?? [], () => this.sendPictures(next))) return;
    setLook(next);
  }

  /** What is drawn before a frame for it to read, in a look: what those are drawn with, made ahead. */
  sendPictures(look) {
    if (look.water) this.waves.send(this.renderer);
    if (look.clouds) this.clouds.send(this.renderer);
  }

  /**
   * How much snow is lying, before anybody moves: what you are about to walk on.
   *
   * The weather service says, and while its first answer is on the way nothing is
   * changed; where it cannot be reached the season does. See geo/snowCover.js.
   */
  laySnow(dt) {
    if (this.frame.anchorSerial !== this.snowLaidOut) this.snow.moved(null);
    this.snowLaidOut = this.frame.anchorSerial;
    const { lat, lon } = this.player;
    const seen = ON_EARTH ? observedWeather.here(lat, lon) : null;
    const climateLineM = this.sky.climate?.snowFromM;
    const waiting = climateLineM === undefined || (!seen && !observedWeather.failed);
    if (seen) observedWeather.lookAround(climateLineM);
    this.snow.lay(dt, {
      on: LOOK.snow, climateLineM, seen, waiting, groundM: this.controller.bareGround,
    });
    this.player.snowLaid = this.controller.onScan ? 0 : this.snow.depthAt(this.controller.bareGround);
  }

  /**
   * How far above the ground to draw somebody else: as far up in the snow as
   * their own steps leave them. What they send is where they would be with none,
   * because how much there is and whether it is drawn at all is this page's
   * affair and not theirs. See OnlineSession.sendState.
   */
  footingOf(p, pose, dt, alt) {
    if (!pose) {
      this.snow.gone(p.id);
      return 0;
    }
    if (!LOOK.snow || !(p.distance < 400)) return 0;
    const { x, z } = pose.position;
    const ground = this.terrain.heightAt(x, z);
    return this.snow.walkOther(p.id, dt, {
      x,
      y: alt,
      z,
      vx: pose.velocity.x,
      vy: pose.velocity.y,
      vz: pose.velocity.z,
      yaw: pose.yaw,
      height: pose.height,
      onGround: pose.onGround,
      // On a roof, or on a street of the scan's that is nowhere near the map's ground.
      clear: pose.swimming || (pose.onGround && Math.abs(alt - ground) > 3)
        || Boolean(this.terrain.covered3d?.(x, z)),
    }, p.avatar, ground, (nx, nz) => this.terrain.normalAt(nx, nz));
  }

  /** Your own feet in it, once you have been posed for this frame. */
  walkInSnow(dt) {
    const { player, controller, snow } = this;
    const normalAt = (x, z) => this.terrain.normalAt(x, z);
    snow.walk(dt, {
      x: player.position.x,
      y: player.position.y,
      z: player.position.z,
      vx: player.velocity.x,
      vy: player.velocity.y,
      vz: player.velocity.z,
      yaw: player.yaw,
      height: player.height,
      onGround: player.onGround,
      // Out of it for one reason or another: in the sea, or up on a roof.
      clear: player.swimming || player.dead || !controller.onSnow,
    }, this.avatar, controller.bareGround, normalAt);
  }

  /**
   * A probe came back with somebody better over this square.
   *
   * Only ever reached for a setting left on Auto, and only when the winner is
   * not what is already drawing — LocalAuto keeps the incumbent on a tie, so
   * crossing a border between two equally good providers cannot start a swap.
   *
   * Imagery keeps the geometry and re-resolves textures; elevation is the
   * shape of the ground, so it rebuilds. The line says which and why, because
   * the ground changing under you without explanation reads as a fault.
   */
  onLocalAuto(kind, decision) {
    this.applyProviders({ rebuild: kind === 'elevation' });
    if (kind === 'imagery') clearImageryAges();
    this.toast(`${decision.label} — sharpest here (z${decision.zoom})`);
  }

  onSettingChanged(key) {
    const providerKeys = ['imageryProvider', 'elevationProvider', 'googleKey', 'mapboxKey', 'bingKey', 'azureKey'];
    if (providerKeys.includes(key)) {
      this.applyProviders({ rebuild: key === 'elevationProvider' });
      // The dates belong to whoever's photographs they were.
      clearImageryAges();
      this.toast('Provider updated');
    }
    if (key === 'panoramaProvider' || key === 'mapillaryToken') this.panorama.clear();
    if (key === 'world3d' || key === 'googleKey' || key === 'cesiumToken') {
      if (settings.get('world3d') === 'off') {
        if (this.tiles3d) this.tiles3d.clear();
      } else if (this.tiles3d) {
        // Different provider or a new credential: drop the old account's
        // session and let the next frame reconnect.
        this.tiles3d.reconfigure();
        this.notice3d = '';
      } else {
        this.loadWorld3D();
      }
    }
    if (key === 'detailedPlayerModel') {
      this.avatar.loadModel().then(() => this.avatar.applyModelMode());
    }
    // The scanned body brings the scanned firework with it: one switch for
    // all the detailed models.
    if (key === 'detailedPlayerModel') {
      this.avatar.loadRocketModel().then(() => this.avatar.applyRocketModel());
      // And its sword, generated the same way.
      if (ONLINE) this.avatar.loadSwordModel().then(() => this.avatar.applySwordModel());
    }
    if (key === 'resolutionScale' || key === 'graphics' || key === 'autoTier') this.resize();
    // The mesh grid is read from the preset, so a preset that changes changes
    // it — and an existing mesh keeps whatever grid it was built with until
    // something asks for it again. Nothing did, so a new preset only reached
    // ground you had not visited yet.
    if (key === 'meshDetail' || key === 'graphics' || key === 'autoTier' || key === 'detailLimit') {
      this.terrain.resettle();
    }
    if (key === 'mouseMode' && settings.get('mouseMode') === 'locked') this.input.requestPointerLock();
  }

  onDataAction(name, payload) {
    if (name === 'export') {
      const data = {
        version: 1,
        // Places belong to a world: Earth's waypoints mean nothing on the Moon.
        world: BOOT.world,
        // A server's places are that server's: a save made online brings
        // back its settings, never its map, here or anywhere else.
        ...(ONLINE ? { online: true, server: BOOT.server } : {}),
        settings: settings.values,
        waypoints: waypoints.export(),
        trail: trail.legs,
        explored: [...exploration.cells],
        position: { lat: this.player.lat, lon: this.player.lon },
      };
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'terraglide-save.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      this.toast('Save exported');
    } else if (name === 'import' && payload) {
      payload
        .text()
        .then((text) => {
          const data = JSON.parse(text);
          if (data.settings) settings.patch(data.settings);
          // Settings travel; places do not. A save from another world, or any
          // save while on a server — where what you have explored is the
          // server's to keep — brings its settings and nothing else.
          const from = data.world ?? 'earth';
          if (ONLINE || data.online || from !== BOOT.world) {
            this.toast(ONLINE
              ? 'Settings imported — on a server your places belong to the server, so they stay as they are'
              : data.online
                ? 'Settings imported — the places in it were made on a server, so they stay there'
                : `Settings imported — the places in it are on ${BODIES[from]?.name ?? from}, so they wait there`, 'warn');
            return;
          }
          if (data.waypoints) waypoints.import(data.waypoints);
          if (Array.isArray(data.trail)) {
            trail.legs = data.trail;
            trail.dirty = true;
            trail.save();
          }
          if (Array.isArray(data.explored)) {
            // Carried onto this world's squares if the save is older than
            // them (ui/exploration.js), like the browser's own save.
            exploration.mergeCells(data.explored);
            exploration.dirty = true;
            exploration.save();
          }
          if (data.position) this.teleportTo(data.position.lat, data.position.lon, { reason: 'import' });
          this.toast('Save imported');
        })
        .catch(() => this.toast('That file could not be read', 'bad'));
    } else if (name === 'clear-explored') {
      // On a server the map is the server's record of where you have been.
      if (ONLINE) return;
      exploration.clear();
      this.toast('Explored areas cleared');
    } else if (name === 'clear-marks') {
      // Waypoints go to the server as they change; the path is its record.
      waypoints.clearAll();
      if (ONLINE) {
        this.toast('Waypoints deleted');
        return;
      }
      trail.clear();
      this.toast('Waypoints and trail deleted');
    } else if (name === 'reset-settings') {
      this.applyProviders();
      this.toast('Settings reset');
    }
  }

  /** Proximity voice, and what shows it. Not on a page that has none. */
  startVoice() {
    this.voice = new ProximityVoice({ session: this.session });
    this.playersPanel.voice = this.voice;
    // Muted is muted, however it was done.
    this.session.on('mute', ({ key, muted }) => {
      const p = this.session.remote.byKey(key);
      if (p) this.voice.mute(p.id, muted);
    });
    const showVoice = () => this.hud.setVoice(this.voice.info());
    for (const event of ['status', 'talking', 'transmit', 'speakers', 'mute']) this.voice.on(event, showVoice);
    showVoice();
    // A touchscreen has no key to hold: push-to-talk gets a button.
    const showTalk = () => this.touch.showTalkButton(settings.get('voiceMode') === 'push');
    settings.on('change', ({ key }) => key === 'voiceMode' && showTalk());
    settings.on('bulk', showTalk);
    showTalk();
    this.touch.onHold = (id, down) => {
      if (id === 'talk') this.voice.setPushed(down);
    };
  }

  /* ------------------------------------------------- stopping for something */

  /**
   * Do something that stops play anyway - respawn, leave for another world,
   * teleport - after whatever there is to show first (core/ads.js). With
   * nothing to show, which is nearly always, it is done at once.
   *
   * While something is showing the game is frozen: nothing moves, no key
   * reaches it, and a server is told, so that nobody can hit somebody who
   * cannot see them.
   */
  pauseFor(reason, then) {
    if (this.frozen) return Promise.resolve();
    // In a fight the server lets nobody go anywhere, nor stop.
    const fighting = this.session && !this.player.dead && performance.now() - (this.lastFightAt ?? -Infinity) < COMBAT_TAG_S * 1000;
    const wait = fighting ? null : interlude(reason);
    if (!wait) return Promise.resolve(then());
    this.freeze();
    return Promise.resolve(wait).catch(() => {}).then(() => {
      this.thaw();
      return then();
    });
  }

  freeze() {
    this.frozen = true;
    this.frozenAt = performance.now();
    this.input.setSuspended(true);
    this.uiSuspended = true;
    this.voice?.setPushed(false);
    this.session?.away(true);
    this.notePlaying();
  }

  thaw() {
    if (!this.frozen) return;
    this.frozen = false;
    // As a tab back from the background: see the visibilitychange listener.
    const now = performance.now();
    if (ONLINE) this.player.awayFor((now - this.frozenAt) / 1000);
    this.lastTime = now;
    this.session?.away(false);
    this.session?.woke();
  }

  /** Whether somebody is playing just now, said once each time it changes. */
  notePlaying() {
    const playing = Boolean(this.running && !this.frozen && !document.hidden && !this.takingKeys);
    if (playing === this.wasPlaying) return;
    this.wasPlaying = playing;
    platformEvent(playing ? 'playing' : 'stopped');
  }

  /* ------------------------------------------------------------- lifecycle */

  async start() {
    this.onStatus('Finding a place to stand');
    this.chooseLook();
    const pass = (this.terrain.pass ??= this.terrain.makePass());
    pass.after = (renderer, scene, camera) => this.ahead.tryOut(renderer, scene, camera);
    this.ahead.start(
      () => this.sendPictures(LOOK),
      () => pass.send(this.renderer, this.scene, this.camera),
    );
    const why = takeRelaunchReason();
    this.refreshSites();
    const saved = readJSON(POSITION_KEY, null);
    if (ONLINE) {
      // Somewhere to stand while signing in: this world's spawn. The server
      // says where you really are the moment it knows who you are.
      await this.patiently(
        this.teleportTo(DEFAULT_SPAWN.lat, DEFAULT_SPAWN.lon, { reason: 'spawn', quiet: true, flying: false }),
      );
      this.session.start();
      this.onlinePanel.show();
    } else if (!ON_EARTH && !(saved && Number.isFinite(saved.lat))) {
      // The first time on another world: the landing site, on your feet.
      await this.patiently(
        this.teleportTo(DEFAULT_SPAWN.lat, DEFAULT_SPAWN.lon, { reason: 'spawn', quiet: true, flying: false }),
      );
    } else if (saved && Number.isFinite(saved.lat)) {
      // Back where you were, doing what you were doing. `flying` is absent from
      // records written before this, and an old save should not silently start
      // landing people who left mid-glide, so it falls back to the setting.
      const wasFlying = typeof saved.flying === 'boolean' ? saved.flying : true;
      await this.patiently(
        this.teleportTo(saved.lat, saved.lon, { reason: 'spawn', quiet: true, flying: wasFlying }),
      );
      // Back with the hearts and the oxygen you left with.
      if (Number.isFinite(saved.health) && saved.health > 0) this.player.health = Math.min(this.player.maxHealth, saved.health);
      if (Number.isFinite(saved.oxygen)) this.player.oxygen = Math.max(0, saved.oxygen);
    } else {
      // First run: somewhere new, not the same Swiss valley for everybody
      // forever. The same search a random teleport uses, so it lands on
      // land, near something, and not in the middle of an ocean.
      //
      // On your feet, and this is the whole of that bug. "Arrive doing what you
      // were doing" reads what you were doing off the player — `!onGround ||
      // elytraDeployed` — and a player who has existed for one frame and has
      // never touched anything is not on the ground, so a brand new save was
      // read as *mid-flight* and dropped four hundred and twenty metres up.
      // Over ground that has not streamed in yet, which is why looking down
      // there showed a void and read as having been teleported somewhere
      // empty. There is no before on the first spawn; standing is the honest
      // answer to a question with no answer.
      await this.patiently(this.randomTeleport({ quiet: true, flying: false, reason: 'spawn' }));
    }

    this.running = true;
    this.lastTime = performance.now();
    this.startLoop();

    if (this.firstRunTier === 'low') {
      // A Latin-1 guillemet, not a rightwards arrow. This is the first thing a
      // low-end machine is told, and a minimal Android or embedded font set is
      // exactly where U+2192 draws as an empty box — the same fault I16 found
      // in the map's zoom buttons, in the worst possible place for it.
      this.toast('Starting on Low for this machine — change it in Settings » Graphics');
    }
    platformEvent('ready');
    if (PLATFORM?.lobby) this.firstKeys();
    else if (this.help.firstRun && !ONLINE) this.help.show();
    if (why) this.toast(why);
    if (!ON_EARTH) {
      this.toast(`${BODY.name} — ${BODY.spawn.label}. Your suit has ${Math.round(this.player.oxygen / 60)} minutes of oxygen; it refills at the base and at your lander.`);
    }
  }

  /** The first time, somewhere that starts straight in: the few keys there is no flying without. */
  firstKeys() {
    if (!this.help.firstRun) return;
    this.help.markSeen();
    const key = (id) => keybinds.labelFor(id);
    const touch = globalThis.matchMedia?.('(pointer: coarse)').matches;
    const lines = touch
      ? ['The stick moves you, dragging looks round. Jump, then jump again in the air to open your wings',
        'Rocket boosts you forward. Dive to build speed, pull up to climb']
      : [`${key('forward')} ${key('left')} ${key('back')} ${key('right')} to move, ${key('jump')} to jump, and again in the air to open your wings`,
        `${key('rocket')} fires a rocket. ${key('rtp')} drops you somewhere at random, ${key('worldMap')} is the map, ${key('help')} every control`];
    lines.forEach((line, i) => setTimeout(() => this.hud.toast(line, 'info', 9000), 1500 + i * 9500));
  }

  /**
   * A stand-in camera parked where the player is, facing where they face.
   *
   * Used while the freecam is out, so the world keeps loading around the
   * person rather than around the roaming eye.
   */
  streamCamera(player) {
    const cam = this._streamCamera ?? (this._streamCamera = this.camera.clone());
    cam.fov = this.camera.fov;
    cam.aspect = this.camera.aspect;
    cam.near = this.camera.near;
    cam.far = this.camera.far;
    cam.position.set(player.position.x, player.position.y + player.eyeHeight, player.position.z);
    cam.rotation.set(player.pitch, -player.yaw, 0, 'YXZ');
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    return cam;
  }

  resize() {
    // A headset sizes its own frames; three.js refuses to be resized meanwhile.
    if (this.vr?.presenting) return;
    const width = window.innerWidth;
    const height = window.innerHeight;
    const cap = settings.preset().pixelRatioCap;
    const ratio = clamp((window.devicePixelRatio || 1) * this.perf.scale, 0.5, cap);
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
    if (this.worldmap.open) this.worldmap.resize();
    // The minimap caps itself against the window, so it has to be told when
    // the window changes shape.
    this.minimap.onResize();
  }

  /**
   * Start drawing. Through the renderer's own loop rather than the window's:
   * in a VR session the window's animation frames stop, and the headset's
   * take over (three.js switches between them; see camera/vr.js).
   */
  startLoop() {
    this.renderer.setAnimationLoop((t) => this.runFrame(t));
  }

  /**
   * One frame, whatever it throws. three.js asks for the next frame only once
   * this one has returned, so a frame that threw was the last: the game stood
   * still on it for good. (The window's loop it replaced asked for the next
   * frame first.) Thrown again on its own, the error still reaches the
   * console and recentErrors.
   */
  runFrame(now) {
    try {
      this.loop(now);
    } catch (error) {
      setTimeout(() => {
        throw error;
      });
    }
  }

  /** Whether any of the ground in view has yet to come in as sharp as it gets, so many seconds after you got here and no longer. */
  arriving(most) {
    const { exact, stretched, bare } = this.streamer.stats;
    return (!exact || stretched > 0 || bare > 0) && performance.now() - this.arrivedAt < most * 1000;
  }

  /**
   * The scanned firework, and online the sword, once the ground in view is all there.
   *
   * Seven megabytes between them, as much as everything you see from where you start, and
   * they came down the same line at the same time: on a slow one the ground stood
   * blurred for it. What is in your hand until then is the firework that is built here.
   */
  fetchCarried() {
    if (this.carried || this.arriving(CARRIED_BY_S)) return;
    this.carried = true;
    this.avatar.loadRocketModel();
    if (ONLINE) this.avatar.loadSwordModel();
  }

  loop(now) {
    if (!this.running) return;

    // Clamped to the fixed step's own catch-up ceiling rather than to a number
    // that happens to match it. A machine drawing slower than this throws the
    // difference on the floor and the whole world moves in slow motion — which
    // is what 'falling too slowly' and 'is there gravity?' actually were.
    const elapsed = clamp((now - this.lastTime) / 1000, 0, MAX_FRAME_S);
    this.lastTime = now;
    // A headset's browser can call the page hidden while it draws into the
    // headset; the frames are the headset's then.
    if (document.hidden && !this.vr.presenting) return;
    // Stopped for something in front of the game: the picture stays, and nothing else.
    if (this.frozen) {
      this.renderer.render(this.scene, this.camera);
      return;
    }
    this.notePlaying();
    // In a headset, the head pose this frame was read with: see VRMode.
    this.vr.frameStart();

    // Anything that changed a setting since the last frame takes effect now,
    // before anything reads one.
    this.applyPendingSettings();

    // The frame-rate governor wants real seconds; everything else runs on the
    // game clock, which the game-speed cheat is allowed to stretch.
    this.perf.update(elapsed);
    // Seconds, not milliseconds: `elapsed` is already divided above. Dividing
    // again put auto-quality's four-second window an hour out of reach, so the
    // tier everyone now starts on never once moved.
    // Not before there is anything to see: that is not how fast the game runs.
    const { open } = this.ahead;
    if (!open) this.arrivedAt = now;
    const tierChange = open
      ? this.autoQuality.update(elapsed, this.arriving(ARRIVING_S), this.player.velocity.length() > GOING_MPS) : null;
    if (tierChange) {
      const { to, fps, best } = tierChange;
      this.toast(best === undefined ? `Graphics: ${to} (${fps} fps)`
        : best ? `Best graphics back on (${fps} fps)` : `Best graphics off to keep up (${fps} fps)`);
    }
    // Anything waiting on a real drawn frame — the benchmark, and nothing else
    // — is told how long this one took. Measuring the game is the only honest
    // way to measure the game.
    if (this.frameWaiters.length > 0) {
      const waiters = this.frameWaiters;
      this.frameWaiters = [];
      for (const resolve of waiters) resolve(elapsed * 1000);
    }
    // The governor only decides a scale — something has to act on it. Applied
    // in steps, and only when it has really moved, so it never oscillates a
    // few percent per frame and turns into the stutter it exists to prevent.
    if (Math.abs(this.perf.scale - (this.appliedScale ?? 1)) > 0.04) {
      this.appliedScale = this.perf.scale;
      this.resize();
    }
    // A menu pauses the world, the way it does in Minecraft. The frame is
    // still built and tiles still stream — you want the ground to have
    // finished arriving when you close the menu, not to start then — but the
    // clock that drives movement, timers and the burn on a firework stops, so
    // opening the settings mid-glide does not cost you the glide.
    // A controller, read in real time: a menu that stops the world still
    // has to be worked. See camera/gamepad.js.
    this.gamepad.poll(elapsed, { menu: this.takingKeys, vr: this.vr.presenting });
    this.streamer.hidden = !open;
    this.update(this.paused ? 0 : elapsed * cheats.gameSpeed);
    if (this.vr.presenting) this.vrFrame(elapsed);
    this.fetchCarried();
    // Until all of it can be drawn nothing is, and the loading screen stays where it is.
    if (!open && !this.ahead.behind(!this.avatar.loadingModel)) return;
    this.drawAhead();
    this.ahead.before(this.terrain.pass?.still ?? 0);
    this.renderer.render(this.scene, this.camera);
    this.ahead.after();
  }

  /**
   * What has to be drawn before the frame that reads it: the prints in the snow,
   * where there are any, and with Best graphics on the waves and the clouds.
   */
  drawAhead() {
    // Before the first step into it: there is some near enough to walk to.
    if (LOOK.snow && this.terrain.pass?.nearSnow && !this.snow.target) this.snow.send(this.renderer);
    this.snow.frameTrail(this.renderer);
    this.printed.follow(this);
    if (this.printed.seen) this.snow.draw(this.renderer);
    this.terrain.pass?.follow(this);
    if (!LOOK.best) {
      // Switched off with a sky full of them, they would hang there for good.
      if (this.clouds) this.clouds.mesh.visible = false;
      return;
    }
    this.pinned.follow(this.frame, this.camera.position);
    // A river runs through a scanned city, and how high nobody has said.
    const water = Boolean(this.tiles3d) || (this.terrain.pass?.seaInView() ?? true);
    this.waves.update(this.renderer, this.weather.time, this.weatherState?.windKph ?? CALM_WIND_KPH, this.pinned, water);
    this.clouds?.update(this.renderer, this.camera, {
      cover: this.shared.uCloudCover.value,
      rain: this.weatherState?.precipitation ?? 0,
      time: this.weather.time,
      pinned: this.pinned,
      terrain: this.terrain,
      sunlight: this.sky.cloudSun,
      sky: this.sky.cloudSky,
      things: this.solidThings(),
      // A scanned city brings its mountains with it, and how high they are nobody has said.
      sure: !this.tiles3d,
    });
  }

  /** What is solid and is not ground, for the clouds to be laid round: the buildings, and everybody else. */
  solidThings() {
    const list = (this.solid ??= []);
    list.length = 0;
    for (const { geometry, matrixWorld } of this.buildings?.group.children ?? []) {
      const ball = geometry?.boundingSphere;
      const { elements: at } = matrixWorld;
      if (ball) list.push({ x: at[12] + ball.center.x, y: at[13] + ball.center.y, z: at[14] + ball.center.z, r: ball.radius });
    }
    for (const { avatar } of this.session?.remote.players.values() ?? []) {
      if (avatar?.root) list.push({ x: avatar.root.position.x, y: avatar.root.position.y, z: avatar.root.position.z, r: 30 });
    }
    return list;
  }

  /* ------------------------------------------------------------------ tick */

  /**
   * Anything modal on screen means the world is stopped. Escape is the key
   * that gets you here and the key that gets you out, and while you are here
   * nothing moves, nothing burns down and nothing lands on you.
   */
  get paused() {
    // Online nothing pauses: the world is everyone's, and its clock with it.
    // Menus still take your keys — see menuOpen and takingKeys.
    if (ONLINE) return false;
    // A menu stops the world, and so does the pause key on its own — there was
    // no way to freeze the game and look at it without a panel over half the
    // screen. The freecam is deliberately not on this list: looking around a
    // stopped world is exactly what it is for.
    //
    // Neither is the world map, any more. It was, and "opening the map should
    // not stop the game" is fair: a map is something you read while the world
    // carries on, not a menu you retreat into. See takingKeys for the half of
    // this that still has to happen.
    return Boolean(
      this.pausedByKey ||
        this.settingsPanel.open ||
        this.help.open ||
        this.cheatPanel.open,
    );
  }

  /**
   * Something on screen wants the keyboard, so the player must not have it.
   *
   * This used to be the same question as `paused`, which is why the map had to
   * stop the world to stop W from flying you into a mountain while you typed a
   * place name. They are two different things: the map takes your keys and
   * leaves the clock running; a menu takes both.
   */
  /** A menu is open, whether or not it stops the clock. */
  get menuOpen() {
    return Boolean(this.settingsPanel.open || this.help.open || this.cheatPanel.open);
  }

  get takingKeys() {
    return Boolean(
      this.paused
        || this.menuOpen
        || this.worldmap.open
        || this.onlinePanel.open
        || this.travelPanel.open
        || this.chat?.open
        || this.playersPanel?.open
        || this.adminPanel?.open
        || this.teleportMenu?.open
        || this.deathScreen.open,
    );
  }

  /**
   * A panel that keeps keys of its own is up: the players list, the teleport
   * menu, or the death screen. A click in one hands the keyboard back to the
   * page rather than to the panel, so while one is up only PANEL_KEYS reach
   * the game; see bindEvents.
   */
  get panelHasKeys() {
    return Boolean(
      this.playersPanel?.open
        || this.teleportMenu?.open
        || this.deathScreen.open,
    );
  }

  update(dt) {
    const player = this.player;
    const takingKeys = this.takingKeys;
    if (takingKeys !== this.uiSuspended) {
      this.uiSuspended = takingKeys;
      this.input.setSuspended(takingKeys);
    }
    this.canvas.classList.toggle('pan', settings.get('mouseMode') === 'pan');

    this.watchGround();
    let movement = this.input.movement();
    this.laySnow(dt);
    // In a headset the head looks, before anything moves. See camera/vr.js.
    this.vr.readHead(player, this.rig.isFreecam ? this.rig.freecam : null);
    // Auto-travel flies the wings itself, level; Do a Barrel Roll steps aside
    // while it does. See CameraRig.barrelActive.
    this.rig.autopilot = this.autopilot.active;
    if (this.autopilot.active && !this.rig.isFreecam) {
      movement = this.autopilot.step(dt, movement);
    }

    if (player.dead) {
      // Where you fell, until you respawn.
      player.velocity.set(0, 0, 0);
      player.snapRender();
    } else if (this.rig.isFreecam) {
      const ground = this.terrain.heightAt(this.rig.freecam.position.x, this.rig.freecam.position.z);
      this.rig.updateFreecam(dt, movement, ground + this.snow.depthAt(ground));
      player.tickTimers(dt);
      player.snapRender();
    } else if (this.settling && !this.wantsControl(movement)) {
      this.settle(dt);
      player.snapRender();
    } else if (this.settling) {
      // Asked to move before the ground was real. Give them the controls and
      // keep the floor: the controller runs, so looking and walking work, and
      // then the height is put back where the hold has it.
      //
      // It has to be recomputed here, not just read. Holding a key skips
      // settle(), which is where the held height tracks the ground — so the
      // held height froze at whatever it was when the key went down, and a
      // coarse tile that later corrected by kilometres left the player buried
      // in it. Measured over the Antarctic plateau with W held: held at 420 m
      // while the ground went 0, 944, 3,656.
      this.updateHoldHeight(dt);
      this.controller.update(dt, movement);
      player.position.y = this._holdY;
      player.velocity.y = 0;
      // Standing if you arrived standing. Forcing this false put a ground
      // arrival into air control for the whole wait — which is not walking,
      // and is the other half of "I can't move when it starts".
      player.onGround = !this.holdInAir;
      player.snapRender();
    } else {
      this.releaseSettle();
      this.controller.update(dt, movement);
    }

    // Keep the world numerically comfortable around the player. A rebase moves
    // the origin under you, so the drawn position has to come with it rather
    // than be interpolated across the jump.
    let rebasedX = 0;
    let rebasedZ = 0;
    if (this.frame.needsRebase(player.position.x, player.position.z)) {
      const wasX = player.position.x;
      const wasZ = player.position.z;
      this.rebase();
      player.snapRender();
      // How far the origin moved, so anything holding world-space points can
      // come with it. A trail written in world space would otherwise be left
      // behind by the rebase in a visible streak.
      rebasedX = player.position.x - wasX;
      rebasedZ = player.position.z - wasZ;
      this.snow.moved({ x: rebasedX, z: rebasedZ });
      this.snowLaidOut = this.frame.anchorSerial;
    }
    player.syncGeo();

    this.rig.update(player, dt, this.terrain, movement);
    // Everything after this that culls or projects against the camera — the
    // ground, the waypoint labels — needs where it points now, not where it
    // pointed when the last frame was drawn. See Terrain.update.
    this.camera.updateMatrixWorld();
    // The flight model reads the bank off the player; the rig owns it because
    // that is where the input for it lands.
    player.roll = this.rig.roll;
    // The headset: any turn since the head set the bearing comes round with
    // the world, the right stick turns a step, and the headset's origin goes
    // to the eye the rig has just worked out.
    if (this.vr.presenting) {
      this.vr.afterUpdate(player, this.gamepad, this.rig.isFreecam ? this.rig.freecam : null);
      this.vr.place(this.rig.isFreecam ? this.rig.freecam.position : this.rig.eye);
    }

    // The shader shades unphotographed ground by slope, which means nothing
    // on a flat plate, so it needs to know whether any relief has arrived.
    this.shared.uHasRelief.value = this.elevation.hasRelief ? 1 : 0;

    // With the loading screen up there is no frame to be late with.
    const budget = this.perf.budgetMs() * (this.ahead.open ? 1 : HIDDEN_BUDGET);
    // Freecam looks around the world; it does not go and fetch more of it.
    // Streaming from the free camera meant flying it a hundred kilometres out
    // pulled a hundred kilometres of new tiles down behind it — which is the
    // opposite of what a look-around camera is for, and the reason it could
    // stall the game. The terrain keeps streaming around the player.
    // Two cameras on purpose in freecam: the ground is built for where the
    // player is, so flying the camera off does not re-cut the quadtree, but it
    // is culled against what is actually on screen so nothing in view is
    // missing. They are the same camera the rest of the time.
    this.terrain.update(
      this.rig.isFreecam ? this.streamCamera(player) : this.camera,
      budget,
      this.camera,
    );
    this.terrain.invalidateStale(this.camera.position.x, this.camera.position.z);
    // Close the far edge off. The terrain has just worked out how far it is
    // drawing this frame, so the wall goes exactly there rather than at some
    // guess that would either float in front of the last tiles or leave a gap.
    this.edgeWall.update(this.camera, this.terrain.edgeProfile);
    // Only Earth has a sea to see the floor of.
    this.seaFloor.mesh.visible = ON_EARTH;
    if (ON_EARTH) this.seaFloor.update(this.camera, this.terrain.farDistance);
    this.beacons.update(this.camera, player);
    this.siteBeacons?.update(this.camera, player);
    // The party's marks on this world, as beams like everything else here.
    if (this.partyBeacons) {
      this.partySites.waypoints = (this.session?.partyWaypoints() ?? []).map((w) => ({
        id: `party:${w.id}`, name: `${w.name} (party)`, lat: w.lat, lon: w.lon, colour: w.colour,
      }));
      this.partyBeacons.update(this.camera, player);
    }
    this.hud.setBeacons([
      ...this.beacons.labels,
      ...(this.siteBeacons?.labels ?? []),
      ...(this.partyBeacons?.labels ?? []),
    ], settings.get('units'));
    // The suit refills at your lander and at the base, on the ground beside
    // them — not flying past at altitude. And it says when it is running out:
    // a toast and a tone at a minute, thirty seconds, ten and empty, and the
    // screen edged red while there is nothing left to breathe.
    if (!ON_EARTH) player.oxygenSource = this.nearAir(player);
    this.warnOxygen(player);
    this.landers?.update(this.camera, this.lander, this.session?.spawn ?? BODY.spawn);
    // Which of that disc is actually sea. A few rows a frame, off the same
    // elevation field the ground is built from.
    if (ON_EARTH) this.seaFloor.updateMask(this.terrain, this.camera, this.terrain.farDistance);

    const groundHeight = player.groundHeight;
    this.sky.setLandFraction(this.landFraction);
    this.sky.pixelRatio = this.renderer.getPixelRatio();
    this.chooseLook();
    this.sky.update(this.camera, player.lat, player.lon, groundHeight);
    if (LOOK.best) {
      this.hills.update(this.camera.position, this.terrain, this.shared.uSunDir.value,
        this.shared.uLowSun.value > 0.004 && this.sky.solar.altitudeDeg > -0.6);
    }
    this.scene.fog.color.copy(this.sky.horizonColor);
    this.renderer.setClearColor(this.sky.horizonColor, 1);

    // The weather that is actually happening here, if it can be reached.
    //
    // Open-Meteo is keyless and CORS-open, so this needs no account and no
    // proxy: one request per place you arrive at, cached for ten minutes.
    // Failing that, the climatology below — which is a good model of what this
    // place tends to get in this month, and is labelled as one, so "light rain"
    // over somewhere in bright sun is never presented as fact.
    //
    // Nowhere else has a weather service, or weather this could draw: no
    // cloud, no rain, and the deck stays put away.
    if (ON_EARTH) {
      observedWeather.fetch(player.lat, player.lon, this.controller.bareGround);
      this.weatherState = observedWeather.fresh(player.lat, player.lon)
        ? observedWeather.current
        : weatherAt({
            lat: player.lat,
            lon: player.lon,
            date: this.sky.date,
            avgC: this.sky.climate ? this.sky.climate.avgC : 12,
            landFraction: this.landFraction,
          });
    } else {
      this.weatherState = OFFWORLD_WEATHER;
    }
    this.weather.setState(this.weatherState);
    this.weather.update(this.camera, dt, this.sky);
    // After the weather, which may have put falling snow in the air.
    this.scene.fog.density = this.shared.uFogDensity.value;

    // Real photogrammetry first, where it is switched on and reaching Google.
    // Where its tiles are drawn, our own terrain and extruded
    // footprints step aside rather than fighting them for the same ground.
    if (ON_EARTH && settings.get('world3d') !== 'off' && !this.tiles3d) this.loadWorld3D();
    if (this.tiles3d) this.tiles3d.update(this.camera, player);
    // The handover is per square of ground, not all-or-nothing.
    //
    // One photogrammetry tile arriving used to hide the entire terrain. Three
    // tiles over a city centre took the horizon with them, and as tiles
    // trickled in and out of the frustum the whole world came and went —
    // ground that is invisible because something better covers *some other*
    // part of the view is just missing ground. The quadtree now asks, tile by
    // tile, whether this exact square is already drawn as photogrammetry, and
    // only that square steps aside.
    this.terrain.covered3d = this.tiles3d ? (x, z) => this.tiles3d.covers(x, z) : null;
    // And back the other way: the tiles need to know what the height field says
    // the ground is, because the two are measured against different surfaces —
    // the tiles against the ellipsoid, the heights against the geoid — and the
    // difference is tens of metres nearly everywhere. See measureDatum().
    if (this.tiles3d && !this.tiles3d.groundHeightAt) {
      this.tiles3d.groundHeightAt = (x, z) => this.terrain.heightAt(x, z);
    }
    // And so you can stand on the scanned city rather than inside it. The
    // controller collided with the heightfield alone, which under a
    // photogrammetric city is its bare landform — so the ground was right and
    // the walls were not there. See G22.
    this.controller.scanned = this.tiles3d?.state === 'ready' ? this.tiles3d : null;
    this.terrain.group.visible = true;

    // Scenery and extruded footprints are decided in one go rather than per
    // tile, so what matters for them is whether the ground you are actually
    // standing over is covered — not whether anything anywhere is.
    //
    // Held in both directions. The old test needed three frames to hand over
    // and a single frame to hand back, so a momentary dip in the tile count
    // flashed a town's worth of boxes on and off again.
    const here = Boolean(this.tiles3d?.covers(player.position.x, player.position.z));
    this.photorealHold = clamp((this.photorealHold ?? 0) + (here ? 1 : -1), 0, 30);
    if (!this.photoreal && this.photorealHold >= 4) this.photoreal = true;
    else if (this.photoreal && this.photorealHold === 0) this.photoreal = false;
    const photoreal = Boolean(this.photoreal);
    // Buildings, woods and street photographs are all surveys of Earth.
    const surveyed = ON_EARTH;
    this.buildings.setVisible(surveyed && !photoreal && settings.get('buildings'));

    // Trees, scrub and rock, in the places OpenStreetMap says they are. Where
    // it has nothing mapped, nothing is drawn.
    // Nothing to extrude where Google is already handing us the real thing:
    // asking Overpass for footprints we are not going to draw is a request
    // against a shared community endpoint for nothing at all.
    if (surveyed && !photoreal) this.buildings.update(player.lat, player.lon, player.altitudeAboveGround);
    // Same reasoning: the scanned world already has its trees in the mesh, so
    // there is nothing for a canopy mask to improve and nothing worth asking
    // Overpass for.
    this.woodland.enabled = surveyed && !photoreal && settings.get('woodlandRelief');
    this.woodland.update(this.camera);
    this.shared.uHasWood.value = this.woodland.painted && this.woodland.enabled ? 1 : 0;
    if (this.woodland.painted) this.shared.uWoodMask.value = this.woodland.texture;
    this.shared.uWoodOrigin.value.copy(this.woodland.origin);
    this.shared.uWoodSpan.value = this.woodland.span;
    // The toggle has to turn the whole thing off, not just the survey half.
    // It only ever governed the OpenStreetMap mask, so with the survey missing
    // — which is most of the world — the photograph's own canopy score kept
    // bumping the trees with the setting switched off. It reads "Woodland
    // canopy relief", so it governs woodland canopy relief. The scanned world
    // has its trees in the mesh already and gets none of it either way.
    this.shared.uWoodStrength.value = surveyed && !photoreal && settings.get('woodlandRelief') ? 1 : 0;
    // Realistic water: how much sky the sea reflects. The scan's half of the
    // same switch is in Tiles3D.updateWaterMap.
    this.shared.uSeaSkyShare.value = settings.get('waterShading') ? SEA_SKY_SHARE.on : SEA_SKY_SHARE.off;

    if (surveyed) {
      this.panorama.update(
        {
          lat: player.lat,
          lon: player.lon,
          altitudeAboveGround: player.altitudeAboveGround,
          speed: player.speed,
          groundHeight,
        },
        dt,
      );
    }

    // The body is drawn in first person too, minus the head, so you can see
    // your own legs and the wings you are flying on.
    // Second person is an outside view too: the body is drawn in full and the
    // camera is not behind your eyes, so it wants exactly the third-person
    // treatment — full head, no first-person offset.
    const outside =
      this.rig.perspective !== 'first' || this.rig.isFreecam;
    const thirdPerson = outside;
    // In a headset, on foot, the eye is on the body's axis (see
    // CameraRig.perspective) and the body would be drawn round it: the hands
    // are what show, as in most things made for a headset. Gliding, the body
    // is behind the eye and the wings are worth seeing; and with the freecam
    // out the eye is not in the body at all.
    const vrOnFoot = this.vr.presenting && !outside && !(player.elytraDeployed && !player.onGround);
    const showAvatar = (thirdPerson || settings.get('showBody')) && !vrOnFoot;
    this.avatar.setVisible(showAvatar);
    this.rocketTrail.update(player, dt, rebasedX, rebasedZ, this.camera.position);
    // Everyone else: what they are doing, drawn; what you are doing, sent.
    this.session?.update(dt, this.camera, movement, rebasedX, rebasedZ);
    this.voice?.update(this.camera);
    this.avatar.setFirstPerson(!thirdPerson);
    // Always update, even with the body switched off: the held view model
    // hangs off the camera rather than off the avatar root, and it is drawn in
    // first person whatever the body setting says — the same way every game
    // that has a first-person body still draws the thing in your hand.
    // The avatar rolls with the camera, so a barrel roll is something you do
    // rather than something that happens to the horizon.
    this.avatar.rollSource = () => this.rig.roll;
    this.avatar.update(player, dt, this.camera);
    // Shadows, yours and everyone near you, cast along the sun onto whatever is
    // under them — the relief, the sea, a scanned street. After both the body
    // and the other players have been posed for this frame. See playerShadows.js.
    this.shadows.update(this.camera, { avatar: this.avatar, dead: player.dead }, this.session?.remote.players.values());
    this.walkInSnow(dt);

    const fresh = exploration.visit(player.lat, player.lon, player.altitudeAboveGround, this.seenRadius());
    // Onto everybody's map at once as well, so its count on the world map moves
    // as you fly; the server sends the same squares back, which add nothing.
    // Not a guest's, which are nobody's but theirs.
    if (fresh.length && this.session?.shared && !this.session.isGuest) this.session.shared.merge(fresh);
    exploration.tick(dt);
    trail.record(player.lat, player.lon);
    trail.tick(dt);

    this.address = ON_EARTH
      ? geocoder.lookup(player.lat, player.lon)?.label ?? this.address
      : this.offworldAddress(player);
    this.refreshGoogleAttribution(player);
    // Has the ground under you changed hands? Asked once per zoom-8 square and
    // free everywhere else, so this costs a Map lookup on an ordinary frame.
    // Off Earth there is one map of the whole world and nobody to ask.
    if (ON_EARTH) {
      this.localAuto.tick(
        player,
        settings.values,
        {
          imagery: settings.get('imageryProvider'),
          elevation: settings.get('elevationProvider'),
        },
        this.applied,
      );
    }

    this.hud.update({
      player,
      climate: this.sky.climate,
      weather: this.weatherState,
      address: this.address,
      status: this.statusLine(),
      // The connection's round trip, for the ping beside the frame rate, and
      // who is on: everybody, and your friends.
      net: this.session ? this.netForHud() : null,
      attribution: this.attributionLine(),
      freecam: this.rig.isFreecam,
      onWater: this.terrain.isWaterAt(player.position.x, player.position.z),
      landAway: this.landAway,
      cheats: cheats.active ? cheats.labels.join(' · ') : '',
      autopilot: this.autopilot.status(),
      debug: this.debugVisible ? this.debugText() : '',
      // Hearts are always on show where something can take them: online,
      // and anywhere the air runs out.
      showHearts: ONLINE || !ON_EARTH,
      others: this.othersForHud(),
      marks: this.siteMarks(),
      attackCharge: this.attackCharge,
    });

    this.cheatPanel.setStatus(this.autopilot.status());

    this.minimap.update(
      { lat: player.lat, lon: player.lon, heading: player.yaw },
      dt,
    );
    // The big map only redraws when something on it changed. Other players
    // move without you touching it, so while it is open with anyone else on
    // it, it is redrawn a few times a second — or their arrows stand still
    // where they were when you opened it.
    if (this.session && this.worldmap.open && this.session.remote.players.size) {
      this.worldmapLive = (this.worldmapLive ?? 0) + dt;
      if (this.worldmapLive >= 0.25) {
        this.worldmapLive = 0;
        this.worldmap.dirty = true;
      }
    }
    this.worldmap.update({ lat: player.lat, lon: player.lon, heading: player.yaw });

    this.updateWaterReadout(dt);

    this.saveTimer += dt;
    if (this.saveTimer > 8) {
      this.saveTimer = 0;
      this.savePosition();
    }
  }

  /** The suit's tank, said and not only drawn: nobody reads a gauge while flying. */
  warnOxygen(player) {
    const left = player.needsSuit && !player.dead && !player.oxygenSource ? player.oxygen : Infinity;
    if (left <= 0) this.hud.hurtFlash();
    const mark = OXYGEN_WARNINGS.find((s) => left <= s && s < this.oxygenWarned);
    this.oxygenWarned = left === Infinity ? Infinity : mark ?? this.oxygenWarned;
    if (mark === undefined) return;
    this.toast(mark > 0 ? `${Math.ceil(left)} s of oxygen left — back to your lander or the base` : 'Out of oxygen', 'bad');
    if (!soundAllowed()) return;
    try {
      this.audio ??= new AudioContext();
      const beep = this.audio.createOscillator();
      beep.frequency.value = mark > 0 ? 880 : 440;
      beep.connect(this.audio.destination);
      beep.start();
      beep.stop(this.audio.currentTime + 0.15);
    } catch { /* no sound to be had here: the toast still says it */ }
  }

  /** Is there air to be had here: at your lander or the base, on the ground? */
  nearAir(player) {
    // On the ground, as the server has it: flying low over the base counted
    // here and not there, and the gauge jumped back once a second.
    if (!player.onGround) return false;
    const here = { lat: player.lat, lon: player.lon };
    const base = this.session?.spawn ?? BODY.spawn;
    for (const site of [this.lander, base]) {
      if (!site) continue;
      if (haversine(here, site) <= REFILL_M && player.altitudeAboveGround < REFILL_AGL_M) return true;
    }
    return false;
  }

  /** The others, as the HUD's locator bar and compass want them. */
  othersForHud() {
    if (!this.session) return [];
    const me = { lat: this.player.lat, lon: this.player.lon };
    const eyeY = this.player.position.y + this.player.eyeHeight;
    const out = [];
    for (const p of this.session.remote.list()) {
      if (!p.now || p.dead) continue;
      const sameWorld = p.world === BOOT.world;
      if (!sameWorld) continue;
      const distance = haversine(me, p.now);
      out.push({
        key: p.id,
        name: p.shown,
        colour: p.colour,
        sameWorld,
        distance,
        bearing: bearing(me, p.now),
        elevation: Math.atan2(p.now.alt - eyeY, Math.max(1, distance)),
        // Yours, among everybody: a ring on the compass and the locator bar.
        tie: this.session.inParty(p) ? 'party' : this.session.isFriend(p) ? 'friend' : '',
      });
    }
    return out;
  }

  /** The base and your lander on the compass, off Earth. */
  siteMarks() {
    const me = { lat: this.player.lat, lon: this.player.lon };
    // The party's waypoints, on every world, so the compass points the way.
    const party = (this.session?.partyWaypoints() ?? []).map((w) => ({
      key: `party-${w.id}`, bearing: bearing(me, w), colour: w.colour, label: 'P', title: `${w.name} (party)`,
    }));
    if (ON_EARTH) return party;
    const base = this.session?.spawn ?? BODY.spawn;
    const marks = [{ key: 'base', bearing: bearing(me, base), colour: '#9fd3ff', label: 'B', title: 'Base' }];
    if (this.lander) marks.push({ key: 'lander', bearing: bearing(me, this.lander), colour: '#ffd27a', label: 'L', title: 'Your lander' });
    return [...marks, ...party];
  }

  /** Everybody else for the maps: a marker each, where they are now. */
  othersForMap() {
    if (!this.session) return [];
    return this.session.remote.list()
      .filter((p) => p.now && !p.dead && p.world === BOOT.world)
      .map((p) => ({ name: p.shown, colour: p.colour, lat: p.now.lat, lon: p.now.lon, heading: p.now.yaw }));
  }

  /** Other players' discoveries and trails, where they are switched on. */
  overlaysForMap() {
    if (!this.session) return [];
    const list = [...this.session.overlays.values()].filter((o) => (o.showExplored && o.explored) || (o.showTrail && o.legs));
    const shared = this.session.watchingAll.explored ? this.session.shared : null;
    // Everybody's discoveries as one faint wash, over the ground others found
    // and you have not — your own stays clear.
    if (shared) list.unshift({ key: '*', name: 'Everyone', colour: '#f1e4c2', explored: shared, showExplored: true, exclude: exploration, wash: 0.2 });
    return list;
  }

  /**
   * Put the player back where the server last agreed they were.
   *
   * Almost always a few metres — a move the server would not accept, nudged
   * back — so it is a nudge rather than a teleport with a hold and a toast.
   */
  correctTo(lat, lon, alt) {
    const player = this.player;
    const here = { lat: player.lat, lon: player.lon };
    if (haversine(here, { lat, lon }) > 5000) {
      this.teleportTo(lat, lon, { reason: 'server', quiet: true, altitude: Number.isFinite(alt) ? alt : undefined });
      return;
    }
    const at = this.frame.toWorld(lat, lon);
    player.position.x = at.x;
    player.position.z = at.z;
    if (Number.isFinite(alt)) player.position.y = alt;
    player.velocity.set(0, 0, 0);
    player.stopRockets();
    player.snapRender();
    player.syncGeo();
  }

  /**
   * Over open water, work out how far the nearest land is by walking outwards
   * through the elevation field. Cheap, and only while you are actually at sea.
   */
  updateWaterReadout(dt) {
    this.waterTimer = (this.waterTimer ?? 0) - dt;
    if (this.waterTimer > 0) return;
    this.waterTimer = 0.75;

    const player = this.player;
    if (!this.terrain.isWaterAt(player.position.x, player.position.z)) {
      this.landAway = '';
      return;
    }
    let nearest = Infinity;
    for (let ring = 1; ring <= 14; ring++) {
      const radius = ring * ring * 260;
      for (let i = 0; i < 12; i++) {
        const angle = (i / 12) * Math.PI * 2;
        const x = player.position.x + Math.cos(angle) * radius;
        const z = player.position.z + Math.sin(angle) * radius;
        if (!this.terrain.isWaterAt(x, z)) nearest = Math.min(nearest, radius);
      }
      if (nearest < Infinity) break;
    }
    this.landAway = Number.isFinite(nearest)
      ? `land ~${formatDistance(nearest, settings.get('units'), 0)}`
      : 'open ocean';
  }

  /**
   * How far you can actually see, in metres.
   *
   * The geometric horizon at your height — sqrt(2Rh) — capped by how far the
   * terrain is being drawn, because ground beyond the render distance is not
   * on the screen however high you are. This is what the explored map reveals,
   * so the map says you have seen what you have seen.
   */
  seenRadius() {
    const alt = Math.max(2, this.player.altitudeAboveGround);
    const horizon = Math.sqrt(2 * WORLD_RADIUS * alt);
    return Math.max(240, Math.min(horizon, this.terrain.renderDistance));
  }

  /**
   * Is the ground under the player something the game has actually measured?
   *
   * Not "is heightAt finite" — heightAt answers 0 for ground nobody has sent
   * yet, and 0 is a perfectly plausible height, which is the whole trap. The
   * elevation field can tell the two apart and this asks it.
   */
  get groundIsReal() {
    const p = this.player.position;
    // "Has any data" is not enough on its own — a zoom-3 tile covers a
    // continent, and on the Antarctic plateau the coarse tiles read 944 m for
    // 3,656 m of ice:
    //
    //   zoom  6   944 m        zoom 12   3,656 m
    //   zoom  8   944 m        zoom 14   3,656 m
    //   zoom 10   945 m
    //
    // But demanding the finest data cannot work either: high up, the game
    // deliberately asks for coarse elevation, so a fine tile is never fetched
    // and the hold would run to its cap every time — measured at Vienna,
    // still held after nine seconds, which is its own bug.
    //
    // So this asks for data as fine as the game is currently requesting for
    // this altitude. Low down that is the fine tile and the ice sheet is
    // resolved before you are set on it; high up it is the coarse one, which
    // is all that is needed, because a number that is kilometres out cannot
    // hurt someone four hundred metres in the air — see the hold, which keeps
    // its distance from the ground rather than its height above the sea.
    const zoom = this.terrain.elevationZoomAt(p.x, p.z);
    if (zoom < this.terrain.wantedElevationZoom - GROUND_TRUST_LEVELS) return false;
    // And the number has to have stopped moving. Zoom alone cannot tell you
    // the answer is final — at four hundred metres up the game only asks for
    // coarse elevation, so coarse *is* as fine as requested, and over the
    // Antarctic plateau coarse says 944 m for 3,656 m of ice. What separates
    // the two is that the wrong answer is still on its way to being replaced:
    // 944 held for about half a second before the real tile landed, where a
    // settled height sits still. So the last thing the hold waits for is the
    // ground under the player being the same ground it was a moment ago.
    return performance.now() - this._groundMovedAt > GROUND_STILL_MS;
  }

  /** Watch the ground under the player for the movement `groundIsReal` waits out. */
  watchGround() {
    const p = this.player.position;
    const here = this.terrain.heightAt(p.x, p.z);
    if (!Number.isFinite(this._lastGroundSample)
      || Math.abs(here - this._lastGroundSample) > GROUND_STILL_M) {
      this._lastGroundSample = here;
      this._groundMovedAt = performance.now();
    }
  }

  get settling() {
    // A stopwatch was the bug. The hold ran for 2.6 seconds and then handed
    // over whether or not the ground had arrived, so an arrival somewhere the
    // elevation was slow left you standing on unmeasured ground — which reads
    // as sea level — until the real relief landed and threw you up to meet it.
    // Measured on a fresh launch into Antarctica: ground 0 m at 1.8 s, 945 m
    // at 4.6 s, 3,656 m at 8.6 s, with the player carried up every time. Two
    // and a half seconds of held camera, then six seconds of being launched up
    // an ice sheet, and it looks exactly like the world restarting.
    if (performance.now() < this.settleUntil) return true;
    // So the hold now ends on the thing it was always waiting for. The cap is
    // not a fallback that guesses — it is there so a provider that never
    // answers cannot pin you in the sky for ever, and when it fires the status
    // line says the ground never came.
    return this.arrivalHeld && !this.groundIsReal
      && performance.now() < this.settleUntil + GROUND_WAIT_MS;
  }

  /**
   * Has the player asked to do something? Then stop holding them *still* —
   * but not stop holding them *up*.
   *
   * These were the same thing, and that is the other half of the same bug:
   * pressing a key skipped the hold entirely and put you on ground that did
   * not exist yet, so the first thing moving did was launch you. Looking and
   * walking are yours immediately; only the vertical waits, and only until
   * there is something real to stand on.
   */
  wantsControl(movement) {
    return !!(movement.forward || movement.back || movement.left || movement.right || movement.jump);
  }

  /**
   * End the arrival hold early.
   *
   * The hold exists to stop a teleport stuttering while the ground streams in.
   * It was ending only on its own clock, which meant two and a half seconds
   * after every arrival where the controls did nothing and every frame reset
   * your velocity to zero — you could not walk, and a rocket lit in that
   * window did nothing at all. Anything you press now ends it instead.
   */
  releaseSettle() {
    // Guarded on there being a hold to release, not on the hold still being
    // *active*. It used to read `if (!this.settling) return`, and the loop
    // calls this from the one branch where `settling` is false — so the only
    // call that ever reached the body was the early one, from a keypress. When
    // the hold ended on its own cap instead, nothing released it: `arrivalHeld`
    // stayed true for the rest of the session, `_holdY` was never handed back,
    // and `finishArrival` never ran.
    //
    // That latch is what pins you in the air. `settling` is
    // `arrivalHeld && !groundIsReal && within the cap`, and `groundIsReal`
    // flaps — traced live, it went true at 54.8 s, false at 64.3 s, true again
    // at 65.5 s as tiles refined under a stationary player. With `arrivalHeld`
    // stuck on, every one of those dips switched the hold back on, and
    // `settle()` pinned the player to a `_holdY` that rises with the ground and
    // never sinks with it. Measured: held at 4065.37 m with the ground at
    // 4070.58 m and the velocity zeroed every frame — which is exactly "I
    // cannot stop flying", and it is not flight at all.
    if (!this.arrivalHeld && !this.settleUntil) return;
    this.settleUntil = 0;
    this.arrivalHeld = false;
    // A ground arrival off Earth is placed before any elevation exists, 1.2 m
    // above a datum the ground can be kilometres under — the Moon's landing
    // site is 1,926 m below it. Handed over at the held height, the release
    // was a thirty-second fall to the real surface. Once the ground is real,
    // the hand-over is onto it.
    if (!this.holdInAir && this.groundIsReal) {
      this._holdY = this.terrain.heightAt(this.player.position.x, this.player.position.z) + 1.2;
    }
    // Hand over at exactly the height we were holding, so the release is not
    // a step either.
    if (Number.isFinite(this._holdY)) this.player.position.y = this._holdY;
    this._holdY = NaN;
    if (this.arrivalPending) this.finishArrival();
  }

  /**
   * Right after a teleport the elevation for the new place has not arrived, so
   * hold the player just above whatever the ground currently claims to be until
   * real data lands (or we give up waiting).
   */
  /**
   * Where the arrival hold wants the player, updated for the ground as it is
   * now. Called from settle() and from the branch that hands over the controls
   * early, so there is one definition of the held height rather than two.
   */
  updateHoldHeight(dt) {
    const player = this.player;
    const ground = this.terrain.heightAt(player.position.x, player.position.z);
    if (this.holdInAir) {
      // Held at a height above the ground, not at an absolute altitude. It was
      // absolute, on the reasoning that four hundred metres up it makes no
      // difference whether the ground is sea level or an alp — true right up
      // until the ground turns out to be 3,656 m of Antarctic ice and you are
      // inside it. Big corrections are followed, small ones ignored, so a
      // refinement of a few metres cannot slide the world past you.
      // Held at the height you were sent to when there is one — beside a
      // friend in the air — and four hundred metres up otherwise. Never inside
      // the ground either way.
      const above = Number.isFinite(this.holdAltitude)
        ? Math.max(this.holdAltitude, ground + 20)
        : ground + SPAWN_HEIGHT_M;
      if (!Number.isFinite(this._holdY)) this._holdY = player.position.y;
      else if (Math.abs(this._holdY - above) > GROUND_JUMP_M) this._holdY = above;
      const norm = this.frame.worldToNorm(player.position.x, player.position.z);
      if (!this.reliefLanded && this.elevation.hasData(norm.nx, norm.ny)) {
        this.reliefLanded = true;
        if (this._holdY < ground + SPAWN_HEIGHT_M * 0.5) this._holdY = ground + SPAWN_HEIGHT_M;
      }
      const clearance = ground + SPAWN_HEIGHT_M * 0.1;
      if (this._holdY < clearance) this._holdY = damp(this._holdY, clearance, 6, dt);
    } else if (!this.groundIsReal) {
      // Waiting for ground worth standing on — but never *under* it.
      //
      // This held the height it was given and refused to track at all, on the
      // reasoning that the coarse ground is a lie not worth following. It is
      // worth following in one direction. A ground arrival is placed at
      // "ground + 1.2" before any elevation exists, which is 1.2 m above sea
      // level; hold that over country whose real surface is 172 m and the
      // whole wait is spent buried in a hillside seeing nothing, then snapped
      // to the surface when the truth lands. That is the rubber-band, and it
      // is why it reads as not being able to move: you can move perfectly
      // well, inside a hill.
      //
      // Rise with the ground, never sink with it.
      const floor = ground + 1.2;
      if (!Number.isFinite(this._holdY)) this._holdY = floor;
      else if (this._holdY < floor) this._holdY = floor;
    } else {
      const target = ground + 1.2;
      // The one correct placement, taken whole rather than eased into: easing
      // toward it from a number that was kilometres out is a long slow slide
      // through the inside of a mountain.
      if (!Number.isFinite(this._holdY)) this._holdY = target;
      else if (Math.abs(this._holdY - target) > GROUND_JUMP_M) this._holdY = target;
      else this._holdY = damp(this._holdY, target, 6, dt);
    }
    return ground;
  }

  settle(dt) {
    const player = this.player;
    const ground = this.terrain.heightAt(player.position.x, player.position.z);
    player.groundHeight = ground;
    player.velocity.set(0, 0, 0);
    player.tickTimers(dt);
    // The held height is worked out in one place, because holding a key runs
    // the other branch and the two used to disagree.
    this.updateHoldHeight(dt);
    player.position.y = this._holdY;
    player.onGround = !this.holdInAir;

    // Release once real elevation has landed, the tiles under you have been
    // built, and it has had a moment to settle.
    const waited = performance.now() - (this.settleUntil - SETTLE_MS);
    const norm = this.frame.worldToNorm(player.position.x, player.position.z);
    const ready = this.groundIsReal && this.terrain.stats.drawn > 6;
    if (ready) this.arrivalHeld = false;
    // Ready has to have been true for a moment, not just this instant. The
    // frame the fine tile lands is the frame the ground jumps — releasing on
    // it hands the player over mid-correction, which is the jerk seen from
    // one frame later. A short dwell puts the correction inside the hold,
    // where it is a placement rather than something that happens to you.
    if (!ready) this._readySince = 0;
    else if (!this._readySince) this._readySince = performance.now();
    const held = ready && performance.now() - this._readySince > READY_DWELL_MS;
    // And never hand control back while the ground is still above your head.
    // Releasing into a hillside is the same bug seen from the other end.
    const clear = !this.holdInAir || player.position.y > ground + 2;
    if (waited > 650 && held && clear) this.releaseSettle();
  }

  /**
   * Once the ground is real, put the arrival where the settings asked for:
   * inside a building if there is one, and with street-level photography on if
   * the provider has any.
   */
  finishArrival() {
    this.arrivalPending = false;
    const player = this.player;

    // Arriving indoors used to be one of the things that could happen here. It
    // cannot any more: there is no indoors. A building is the shell OpenStreetMap
    // surveyed, and everything that used to be behind its walls was invented.

    if (settings.get('panoramaProvider') !== 'none') {
      settings.set('streetLevel', true);
    }
  }

  rebase() {
    const geo = this.player.syncGeo();
    const y = this.player.position.y;
    this.frame.setAnchor(geo.lat, geo.lon);
    this.player.position.set(0, y, 0);
    this.terrain.rebase();
    this.buildings.rebase();
    // The beams stand at world coordinates, and a rebase moves where those are.
    this.beacons.rebase();
    this.panorama.rebase();
    this.camera.position.set(0, y + this.player.eyeHeight, 0);
    if (this.rig.isFreecam) this.rig.freecam.position.set(0, y + 40, 0);
  }

  /* ------------------------------------------------------------- teleports */

  /**
   * @param {object} [options]
   * @param {string} [options.reason]
   * @param {boolean} [options.quiet]
   * @param {boolean} [options.flying]  what you were doing before, when the
   *   player object cannot say — a spawn, where there is no "before" in memory.
   */
  async teleportTo(lat, lon, { reason = 'manual', quiet = false, flying, altitude, yaw } = {}) {
    this.teleporting = true;
    this.arrivedAt = performance.now();
    // Being somewhere else makes the old destination somebody else's problem.
    this.autopilot.disengage();
    const player = this.player;
    const previous = { lat: player.lat, lon: player.lon };

    this.frame.setAnchor(lat, lon);
    this.terrain.rebase();
    this.buildings.rebase();
    this.panorama.clear();
    this.streamer.clear();
    // The sparks you left behind belong to the sky you were in.
    this.rocketTrail?.clear();

    // Prime elevation for the new area: the ground under your feet, and the
    // shape of everything you can see from there.
    this.elevation.ensureAround(lonToNormX(lon), latToNormY(lat), this.elevation.maxZoom, this.terrain.sight());

    // Sea level is a floor on Earth, where below it is water. Elsewhere there
    // is no sea, and below the datum is just ground: Tranquility Base is at
    // -1,926 m and Jezero at -2,564, and floored at nought every arrival there
    // began two kilometres up and fell for half a minute.
    const sampled = this.elevation.sampleLatLon(lat, lon);
    const ground = ON_EARTH ? Math.max(0, sampled) : sampled;
    // Arrive in the air with the wings out: you are here to look around, and a
    // teleport that dumps you in a field facing a hedge wastes the trip. Turn
    // "arrives in the sky" off in Settings → World to land on your feet instead.
    // Arrive doing what you were doing. With the setting on, a teleport called
    // while you are flying puts you back in the air and one called while you
    // are standing puts you back on your feet — the first load has no previous
    // state to match, so it takes the setting at its word.
    const wasFlying = !player.onGround || player.elytraDeployed;
    // A spawn knows what you were doing when you left, and says so; every other
    // reason reads it off the player, who is standing right here.
    const flyingBefore = typeof flying === 'boolean' ? flying : wasFlying;
    // A teleport the server sends to someone's side arrives at their height, in
    // the air if they were in the air: a request answered by a friend flying
    // at two thousand metres puts you beside them, not on the hill below.
    const server = reason === 'server' || reason === 'online';
    const airborne = server
      ? !!flying
      : settings.get('rtpSkySpawn')
        && (reason === 'spawn' ? flyingBefore : (reason === 'rtp' || reason === 'map') && wasFlying);
    const atHeight = server && Number.isFinite(altitude) && airborne;
    player.teleport(lat, lon, ground, atHeight ? Math.max(20, altitude - ground) : airborne ? SPAWN_HEIGHT_M : 1.2);
    if (Number.isFinite(yaw)) player.yaw = yaw;
    this.holdAltitude = atHeight ? altitude : NaN;
    // Arrive looking at the country rather than at your own boots. Teleporting
    // while you happened to be looking down dropped you four hundred metres up
    // staring into ground that had not streamed in yet, which reads as a
    // teleport into an empty void. Heading is yours; the pitch is levelled.
    player.pitch = clamp(player.pitch, -0.25, 0.25);
    if (airborne) {
      player.onGround = false;
      player.toggleElytra(true);
    }
    trail.break();
    this.camera.position.set(0, ground + player.eyeHeight, 0);
    // Hold still either way until the ground under you actually exists. Being
    // dropped into a hole while the tiles stream in is what made an arrival
    // feel like a stutter, and what left the ground invisible underfoot.
    this.holdInAir = airborne;
    // The arrival is holding until the ground under this spot is real; see
    // the `settling` getter.
    this.arrivalHeld = true;
    this._holdY = NaN; // re-seeded on the first settle frame
    this._readySince = 0;
    this._lastGroundSample = NaN;
    this._groundMovedAt = performance.now();
    this.reliefLanded = false; // see settle(): the first real relief jumps you clear
    this.settleUntil = performance.now() + SETTLE_MS;
    this.arrivalPending = !airborne;
    this.address = 'Locating…';

    if (!quiet) {
      const distance = haversine(previous, { lat, lon });
      this.toast(`Travelled ${formatDistance(distance, settings.get('units'))} · ${formatLatLon(lat, lon, 4)}`);
    }

    this.savePosition();
    this.refreshLandFraction(lat, lon);
    this.teleporting = false;
  }

  /**
   * Wait for the first arrival, but not for ever.
   *
   * Booting used to be a bare await on it, and picking somewhere to stand
   * reads imagery to check the spot is dry land. On a connection where that
   * never comes back — a school Chromebook behind a filter, a captive portal,
   * a provider having a bad minute — `start` never resolved, the frame loop
   * never began, and the boot screen sat on its message for ever with nothing
   * said. A hang with no diagnosis is the worst failure there is, because from
   * the outside it is identical to being broken.
   *
   * So it is raced. If the arrival is slow the game starts anyway and the
   * teleport lands when it lands — a world you can look at while it makes up
   * its mind beats a screen that never changes.
   */
  async patiently(arrival) {
    let slow = false;
    arrival.catch(() => {
      /* the loop runs regardless; the status line carries the bad news */
    });
    await Promise.race([
      arrival,
      new Promise((resolve) => { setTimeout(() => { slow = true; resolve(); }, START_PATIENCE_MS); }),
    ]);
    if (slow) this.onStatus('Still looking for the map — starting anyway');
  }

  /**
   * @param {object} [options]
   * @param {boolean} [options.flying] what you were doing before, for the
   *   arrivals where the player object cannot say — the first spawn of all,
   *   where there is no before.
   * @param {string} [options.reason]
   */
  async randomTeleport({ quiet = false, flying, reason = 'rtp' } = {}) {
    // On a server the server picks, so nobody can pick for themselves.
    if (this.session && reason !== 'spawn') {
      // The server says no while it recharges, and then nothing else happens.
      if (this.session.rtpReady) await this.pauseFor('teleport', () => this.session.randomTeleport());
      else this.session.randomTeleport();
      return;
    }
    if (reason === 'rtp' && !this.rtpBusy && !this.pausedForTeleport) {
      this.pausedForTeleport = true;
      try {
        await this.pauseFor('teleport', () => this.randomTeleport({ quiet, flying, reason }));
      } finally {
        this.pausedForTeleport = false;
      }
      return;
    }
    if (!ON_EARTH) {
      // Off Earth there is no sea to avoid and no town to land near: somewhere
      // the IAU has named instead — a crater, a mountain, a plain — or, on a
      // world with no names, anywhere away from the poles.
      const feature = randomFeature(BODY.id);
      const lat = feature?.lat ?? (Math.asin(Math.random() * 2 - 1) * 180) / Math.PI * 0.8;
      const lon = feature?.lon ?? Math.random() * 360 - 180;
      await this.teleportTo(lat, lon, { reason, quiet: true, flying });
      if (!quiet) this.toast(feature ? `Dropped at ${feature.label} · ${formatLatLon(lat, lon, 3)}` : `Dropped at ${formatLatLon(lat, lon, 3)}`);
      return;
    }
    if (this.rtpBusy) return;
    this.rtpBusy = true;
    if (!quiet) this.toast('Looking for somewhere to land…');
    try {
      const destination = await pickRandomDestination({ waterMap });
      await this.teleportTo(destination.lat, destination.lon, { reason, quiet: true, flying });
      const where = formatLatLon(destination.lat, destination.lon, 4);
      if (quiet) {
        /* the first arrival of a session announces itself in the HUD already */
      } else if (!destination.onLand && !settings.get('exploreSeas')) {
        this.toast(`Dropped at ${where} — could not confirm dry land`, 'warn');
      } else if (destination.place) {
        this.toast(`Dropped near ${destination.place} · ${where}`);
      } else {
        this.toast(`Dropped at ${where}`);
      }
    } catch (err) {
      this.toast(`Teleport failed: ${err.message ?? err}`, 'bad');
    } finally {
      this.rtpBusy = false;
    }
  }

  refreshLandFraction(lat, lon) {
    // All of every other world is land.
    if (!ON_EARTH) {
      this.landFraction = 1;
      return;
    }
    waterMap
      .landFraction(lat, lon, 320)
      .then((value) => {
        this.landFraction = value;
      })
      .catch(() => {
        this.landFraction = 0.6;
      });
  }

  savePosition() {
    this.terrain.pass?.remember();
    // Whether you were flying, as well as where you were. Coming back always
    // threw you into the air with the wings out, because the spawn took the
    // "arrive in the sky" setting at its word and had nothing else to go on —
    // which is "why is it forcing me to fly". Now it has something to go on.
    // Dead, the save is the respawn: off Earth your lander or the base, and
    // either way full hearts and a full tank. It kept the place you fell with
    // an empty tank, so a reload brought you back alive, to suffocate again
    // ten seconds later.
    const player = this.player;
    const at = player.dead && !ON_EARTH ? this.lander ?? BODY.spawn : player;
    writeJSON(POSITION_KEY, {
      lat: at.lat,
      lon: at.lon,
      flying: !player.dead && (!player.onGround || player.elytraDeployed),
      // Hearts and the suit's tank, so a reload is not a refill here either.
      // Online the server keeps both; this is the local save.
      ...(ONLINE ? {} : {
        health: player.dead ? player.maxHealth : player.health,
        oxygen: player.dead ? OXYGEN_SECONDS : player.oxygen,
      }),
    });
  }

  /* --------------------------------------------------------------- actions */

  onAction(id, repeat = false) {
    if (repeat && id !== 'scaleUp' && id !== 'scaleDown') return;
    if (this.frozen) return;
    const player = this.player;

    // Dead, the one thing that does anything is getting back up.
    if (player.dead) {
      if ((id === 'jump' || id === 'settings') && this.deathScreen.ready) this.respawn();
      if (id !== 'chat' && id !== 'command' && id !== 'players') return;
    }

    // What a server does not allow, said rather than silently ignored.
    if (ONLINE) {
      const refused = {
        freecam: 'Freecam is off on servers',
        scaleUp: 'Everyone is the same size on a server',
        scaleDown: 'Everyone is the same size on a server',
        pause: 'A server cannot be paused — everyone else is still flying',
      }[id];
      if (refused) {
        if (!repeat) this.toast(refused, 'warn');
        return;
      }
    }

    switch (id) {
      case 'rtp':
        this.randomTeleport();
        break;
      case 'chat':
      case 'command':
        if (this.chat) this.chat.show(id === 'command' ? '/' : '');
        else this.toast('Chat is for servers — join one from Online', 'warn');
        break;
      case 'players':
        if (this.playersPanel) {
          this.teleportMenu?.close();
          this.playersPanel.toggle();
        }
        else this.toast('The players list is for servers — join one from Online', 'warn');
        break;
      case 'pushToTalk':
        // Voice starts off - nobody's microphone is opened unasked - so the
        // key says where it is turned on, rather than nothing at all.
        if (!HAS_VOICE) break;
        if (this.voice && settings.get('voiceMode') === 'off') {
          if (!repeat) this.toast('Proximity voice is off — turn it on in Settings, under Online', 'warn');
        } else if (this.voice) this.voice.setPushed(true);
        else if (!repeat) this.toast('Voice is for servers — join one from Online', 'warn');
        break;
      case 'teleportMenu':
        if (this.teleportMenu) {
          // One panel at a time: the players list covers the same corner.
          this.playersPanel?.close();
          this.teleportMenu.toggle();
        } else this.toast('Teleport requests are for servers — join one from Online', 'warn');
        break;
      case 'acceptRequest':
      case 'denyRequest':
        this.requestPrompts?.answerNewest(id === 'acceptRequest');
        break;
      case 'online':
        this.onlinePanel.toggle();
        break;
      case 'travel':
        this.travelPanel.toggle();
        break;
      case 'lander':
        this.placeLander();
        break;
      case 'rocket':
        this.fireRocket();
        break;
      case 'speedMode':
        // With unlimited speed mode on there is no timer to wait out, so the
        // key has to be able to switch it back off again.
        if (cheats.speedFree && player.speedActive) {
          player.stopSpeedMode();
          this.toast('Surge off');
        } else if (player.startSpeedMode()) this.toast(`Surge \u2014 ${SURGE_FACTOR}x`);
        else if (player.speedCooldown > 0) {
          this.toast(`Surge recharging (${Math.ceil(player.speedCooldown)}s)`, 'warn');
        }
        break;
      case 'freecam': {
        const active = this.rig.toggleFreecam(player);
        this.toast(active ? 'Freecam on — wheel changes speed' : 'Freecam off');
        break;
      }
      case 'perspective': {
        if (this.vr.presenting) {
          this.toast('In VR you see through your own eyes');
          break;
        }
        const order = ['first', 'third', 'second'];
        const label = { first: 'First person', third: 'Third person', second: 'Second person' };
        const next = order[(order.indexOf(settings.get('perspective')) + 1) % order.length];
        settings.set('perspective', next);
        this.toast(label[next]);
        break;
      }
      case 'worldMap':
        this.worldmap.toggle({ lat: player.lat, lon: player.lon, heading: player.yaw });
        break;
      case 'waypoint':
        this.pressWaypoint();
        break;
      case 'copyCoords':
        this.copyCoords();
        break;
      case 'minimapZoomIn':
        this.minimap.zoomBy(1);
        break;
      case 'minimapZoomOut':
        this.minimap.zoomBy(-1);
        break;
      case 'minimapToggle':
        this.minimap.toggle();
        break;
      case 'scaleUp':
      case 'scaleDown': {
        // Written to the store the player reads.
        //
        // `player.scale` has read cheats.playerScale ever since size moved
        // there, and this key was left behind pointing at settings — where
        // there is no `playerScale` at all. So it read undefined, multiplied
        // it, and clamp passed NaN straight through, because NaN < lo and
        // NaN > hi are both false. That was written to a setting nothing reads,
        // the toast said "Size NaNx . NaN m", and you stayed exactly the size
        // you were. Both size keys did nothing, in every build.
        const factor = id === 'scaleUp' ? 1.12 : 1 / 1.12;
        cheats.set('playerScale', this.player.scale * factor);
        const next = this.player.scale;
        // The HUD's own height row reads 6' 0" in imperial; this printed metres
        // beside it, from the same keypress.
        this.toast(`Size ${next.toFixed(2)}x · ${formatHeight(this.player.height, settings.get('units'))}`);
        break;
      }
      case 'mouseMode': {
        const next = settings.get('mouseMode') === 'locked' ? 'pan' : 'locked';
        settings.set('mouseMode', next);
        this.toast(next === 'locked' ? 'Locked pointer — click to capture' : 'Click and pan');
        break;
      }
      case 'toggleHud':
        settings.set('hudVisible', !settings.get('hudVisible'));
        break;
      case 'settings':
        // Escape is the pause key: it closes whatever is open, and when
        // nothing is, it opens the settings — which is the pause menu, since
        // any menu stops the world. See `paused`.
        if (this.worldmap.open) this.worldmap.close();
        else if (this.help.open) this.help.close();
        else if (this.cheatPanel.open) this.cheatPanel.close();
        else if (this.teleportMenu?.open) this.teleportMenu.close();
        else if (this.playersPanel?.open) this.playersPanel.close();
        else if (this.adminPanel?.open) this.adminPanel.close();
        else if (this.travelPanel.open) this.travelPanel.close();
        // A sign-in the server is waiting for stays up; Esc is no way out of
        // that one. See onlinePanel.mustStay.
        else if (this.onlinePanel.open && !this.onlinePanel.mustStay) this.onlinePanel.close();
        else this.settingsPanel.toggle();
        break;
      case 'pause':
        this.pausedByKey = !this.pausedByKey;
        this.toast(this.pausedByKey ? 'Paused' : 'Running');
        break;
      case 'wings':
        this.toggleWings();
        break;
      case 'help':
        this.help.toggle();
        break;
      case 'debug':
        this.debugVisible = !this.debugVisible;
        break;
      case 'diagnostics':
        this.copyDiagnostics();
        break;
      default:
        if (id.startsWith('hotbar')) {
          const index = Number(id.slice(6)) - 1;
          this.useSlot(index);
        }
        break;
    }
  }

  /**
   * Picking a hotbar slot chooses which rocket you fire next — and pressing the
   * number you are already on fires it, so a rocket is one key, not two. The
   * sword's number just draws the sword: pressing it again does nothing.
   */
  useSlot(index) {
    if (index === SWORD_SLOT) {
      if (ONLINE) this.player.selectSlot(index);
    }
    else if (index === this.player.selectedSlot) this.fireRocket();
    else this.player.selectSlot(index);
  }

  /** Keys that do something when they come back up: push to talk. */
  onActionUp(id) {
    if (id === 'pushToTalk') this.voice?.setPushed(false);
  }

  /**
   * Swing the sword.
   *
   * Always a swing — you see it and so does everyone near you — and, if the
   * blade passes through somebody within reach, a hit for the server to
   * judge. Swinging again before the blade has come round is allowed, and
   * hits for less, which is Minecraft's rule and the server's.
   */
  attack() {
    const player = this.player;
    if (!ONLINE || player.dead || this.rig.isFreecam || !player.holdingSword) return;
    this.releaseSettle();
    player.swings += 1;
    player.lastSwingAt = player.clock;
    this.avatar.swing?.();
    this.lastAttackAt = performance.now();
    if (!this.session) return;
    const eye = {
      x: player.position.x,
      y: player.position.y + player.eyeHeight,
      z: player.position.z,
    };
    const look = player.lookVector();
    const bodies = [];
    for (const other of this.session.remote.list()) {
      if (!other.visible || other.dead || !other.now) continue;
      const pose = other.pose;
      bodies.push({
        id: other.id,
        feet: pose.position,
        height: pose.height,
        lying: pose.mode === 'glide',
        along: pose.velocity.lengthSq() > 1 ? pose.velocity : null,
      });
    }
    const hit = findTarget(eye, look, bodies, REACH_M);
    if (hit) this.session.attack(hit.id);
  }

  /** How far the next swing is charged, 0 to 1. See attack(). */
  get attackCharge() {
    return Math.min(1, (performance.now() - this.lastAttackAt) / (ATTACK_COOLDOWN_S * 1000));
  }

  /**
   * Back on your feet after dying.
   *
   * On a server, the server decides where — the world's spawn, or your lander
   * off Earth — and sends you there. Locally: on Earth the only thing that can
   * kill you is the sea, so it is somewhere you can breathe, which is what a
   * random teleport is for; anywhere else it is your lander, or the base.
   */
  respawn() {
    if (!this.player.dead || this.frozen) return;
    this.deathScreen.close();
    this.pauseFor('respawn', () => this.getUp());
  }

  getUp() {
    const player = this.player;
    if (!player.dead) return;
    if (this.session) {
      this.session.respawn();
      return;
    }
    player.revive();
    if (ON_EARTH) {
      this.randomTeleport({ reason: 'respawn', flying: false });
    } else {
      const at = this.lander ?? BODY.spawn;
      this.teleportTo(at.lat, at.lon, { reason: 'respawn', quiet: true, flying: false });
    }
  }

  /**
   * Off Earth, put your lander down where you stand: the place the suit
   * refills, and where you come back to if you die.
   */
  placeLander() {
    const player = this.player;
    if (ON_EARTH) {
      this.toast('No lander on Earth — you can breathe here', 'warn');
      return;
    }
    if (!player.onGround) {
      this.toast('Land first — a lander goes down on solid ground', 'warn');
      return;
    }
    const now = performance.now();
    if (now - (this.landerMovedAt ?? -Infinity) < LANDER_EVERY_S * 1000) {
      this.toast(`The lander can move again in ${Math.ceil((LANDER_EVERY_S * 1000 - (now - this.landerMovedAt)) / 1000)} s`, 'warn');
      return;
    }
    this.landerMovedAt = now;
    this.lander = { lat: player.lat, lon: player.lon, alt: player.position.y };
    if (this.session) this.session.placeLander();
    else writeJSON('lander', this.lander);
    this.refreshSites();
    this.toast('Lander set down here — your suit refills beside it');
  }

  /** The base and your lander, as beams. */
  refreshSites() {
    if (!this.siteBeacons) return;
    const base = this.session?.spawn ?? BODY.spawn;
    const list = [{ id: 'site:base', name: `Base · ${BODY.spawn.label}`, lat: base.lat, lon: base.lon, colour: '#9fd3ff' }];
    if (this.lander) list.push({ id: 'site:lander', name: 'Your lander', lat: this.lander.lat, lon: this.lander.lon, colour: '#ffd27a' });
    this.sites.waypoints = list;
  }

  /** Can you leave this world right now? true, or why not. */
  canLeaveWorld() {
    if (this.player.dead) return 'Respawn first';
    if (this.settling) return 'Wait until you have landed';
    return true;
  }

  fireRocket() {
    const player = this.player;
    if (this.rig.isFreecam) return;
    // Lighting one is asking to move, so it ends the arrival hold too.
    this.releaseSettle();
    if (!player.elytraDeployed) {
      if (!player.onGround) {
        player.toggleElytra(true);
      } else {
        this.toast('Jump, then open the wings before boosting', 'warn');
        return;
      }
    }
    if (player.fireRocket()) {
      this.rig.kick(0.1 + player.rocketDuration * 0.02);
      this.gamepad.rumble(0.25, 90);
    }
  }

  /**
   * Open the wings, or fold them away again.
   *
   * One key that always does the obvious thing, and the reason it exists is
   * timing. The double jump is Minecraft's gesture and it is the right default,
   * but it asks you to land a second press inside the half second you are off
   * the ground — and on a machine drawing at a handful of frames a second that
   * window can be shorter than the gap between two frames, so the press arrives
   * after you have already come back down and spends itself on another jump.
   * This key has no window at all: press it and the wings are out.
   *
   * Folding them in the air is the other half of it — you can drop out of a
   * glide deliberately rather than flying all the way down to something solid.
   */
  toggleWings() {
    const player = this.player;
    if (this.rig.isFreecam) return;
    this.releaseSettle();
    if (player.elytraDeployed) {
      player.toggleElytra(false);
      this.toast(player.onGround ? 'Wings stowed' : 'Wings stowed — falling');
      return;
    }
    if (player.onGround) {
      this.toast('Jump first — wings only open off the ground', 'warn');
      return;
    }
    player.toggleElytra(true);
    this.toast('Wings out');
  }

  /**
   * The waypoint key, the HUD's Waypoint button, d-pad down and Left Y in VR.
   *
   * One press drops a waypoint where you are. A double press removes one: with
   * the world map open, the one under the pointer; otherwise the one whose beam
   * you are looking at; failing either, the nearest one you are standing within
   * 250 ft of. The first press of the double has already dropped a waypoint;
   * WaypointKey takes that back before choosing.
   */
  pressWaypoint(now = performance.now()) {
    const player = this.player;
    const result = this.waypointKey.press({
      now,
      lat: player.lat,
      lon: player.lon,
      altitude: player.position.y,
      hovered: () => (this.worldmap.open ? this.worldmap.hoveredWaypointId() : null),
      aimed: () => (this.worldmap.open ? null : this.beacons.aimedAt(this.camera)),
    });
    if (result.kind === 'saved') this.toast(`${result.waypoint.name} saved`);
    else if (result.kind === 'removed') this.toast(`${result.waypoint.name} removed`);
    else {
      const reach = settings.get('units') === 'imperial' ? '250 ft' : '76 m';
      this.toast(`No waypoint to remove \u2014 look at one, point at one on the map, or stand within ${reach} of one`, 'warn');
    }
  }

  async copyCoords() {
    const text = formatLatLon(this.player.lat, this.player.lon, 6);
    try {
      await navigator.clipboard.writeText(text);
      this.toast(`Copied ${text}`);
    } catch {
      this.toast(`Clipboard blocked — ${text}`, 'warn');
    }
  }

  /**
   * Everything needed to tell the open reports apart, on the clipboard.
   *
   * Nine items in the backlog are stuck at "it happened on your machine, not
   * this one" — the boot hang, the Chromebook, the tab reloading, ground going
   * missing, the griddy ground, chunks disappearing, broken letters, and the
   * lag. Every one of them has two or three candidate causes that are already
   * distinguishable *from inside the running game*, and no way to get that
   * information off the machine it happened on. A screenshot of the frame-time
   * readout is not it: the numbers that separate the candidates are the tier
   * auto actually settled on, the texture budget in bytes rather than tiles,
   * whether the graphics context has been lost, whether the degraded latch is
   * set, and how much of the ground is stretched or bare.
   *
   * So: one key, one block of text, no screenshots.
   */
  diagnosticsReport() {
    const s = this.streamer;
    const t = this.terrain.stats;
    const preset = settings.preset();
    const mb = (bytes) => `${(bytes / 1048576).toFixed(0)} MB`;
    const nav = globalThis.navigator ?? {};
    const drawnShare = t.drawn && preset.maxDrawnTiles
      ? ` (cap ${preset.maxDrawnTiles}${t.drawn >= preset.maxDrawnTiles ? ' — BITING' : ''})`
      : '';
    const exact = s.stats.exact ?? 0;
    const stretched = s.stats.stretched ?? 0;
    const bare = s.stats.bare ?? 0;
    const shown = exact + stretched;
    const pct = (n, of) => (of > 0 ? `${((n / of) * 100).toFixed(1)}%` : 'n/a');
    return [
      `TerraGlide diagnostics — ${new Date().toISOString()}`,
      `up ${((performance.now()) / 1000).toFixed(0)}s`,
      '',
      '[machine]',
      `gpu           ${this.gpuName || 'unknown'}`,
      `memory        ${nav.deviceMemory ? `${nav.deviceMemory} GB (browser cap is 8)` : 'not reported'}`,
      `cores         ${nav.hardwareConcurrency ?? 'not reported'}`,
      `pointer       ${byTouch() ? 'coarse (touch)' : 'fine'}`,
      `screen        ${globalThis.innerWidth}x${globalThis.innerHeight} @ ${globalThis.devicePixelRatio ?? 1}x`,
      `agent         ${String(nav.userAgent ?? '').slice(0, 160)}`,
      '',
      '[graphics]',
      `setting       ${settings.get('graphics')}`,
      `tier in force ${settings.tier}${settings.get('graphics') === 'auto' ? ' (auto)' : ''}`,
      `fps           ${this.perf.fps.toFixed(1)} now, frame ${this.perf.frameMs.toFixed(1)} ms, render scale ${this.perf.scale.toFixed(2)}`,
      `context lost  ${this.contextLosses ?? 0} time(s)${this.contextLost ? ' — LOST RIGHT NOW' : ''}`,
      `draws         ${this.renderer.info.render.calls}, ${(this.renderer.info.render.triangles / 1000).toFixed(0)}k triangles`,
      '',
      '[ground]',
      `squares drawn ${t.drawn}${drawnShare}, nodes ${t.nodes}, z ${t.baseZoom}-${t.maxZoom}`,
      `own picture   ${pct(exact, shown)}   stretched ${pct(stretched, shown)}   bare ${bare}`,
      `queue         ${s.queue.length} waiting, ${s.active} in flight of ${preset.maxConcurrentRequests}`,
      `texture cache ${s.entries.size} entries, budget ${s.textureLimit()} tiles at ${s.tileSizeHint || 256} px = ${mb((s.textureLimit() * (s.tileSizeHint || 256) ** 2 * 4))}`,
      `loaded/failed ${s.stats.loaded} / ${s.stats.failed}`,
      `degraded      ${s.degraded ? 'YES — nothing is reaching any provider' : 'no'}`,
      `depth limit   ${Number.isFinite(s.depthLimit) ? `z${s.depthLimit}` : 'none'}`,
      '',
      '[providers]',
      `imagery       ${this.imagerySource?.descriptor?.label ?? 'none'} — ${this.imagerySource?.state ?? 'n/a'}${this.imagerySource?.error ? ` (${this.imagerySource.error})` : ''}`,
      `elevation     ${this.elevation.source?.descriptor?.label ?? 'none'}${this.elevation.unreachable ? ' — UNREACHABLE' : this.elevation.hasRelief ? '' : ' — still loading'}`,
      `3d            ${this.tiles3d ? this.tiles3d.status() || 'on' : 'off'}`,
      `buildings     ${this.buildings.stats.buildings} built, ${this.buildings.stats.failed} squares failed`,
      '',
      '[where]',
      // units-exempt: an engineering readout, metric on purpose — it goes into
      // a bug report, where SI is the unit that cannot be misread.
      `geo           ${this.player.lat.toFixed(5)}, ${this.player.lon.toFixed(5)}  ground ${this.player.groundHeight.toFixed(1)} m`, // units-exempt
      `mode          ${this.player.mode}, ${this.player.velocity.length().toFixed(1)} m/s`, // units-exempt
      '',
      '[recent errors]',
      ...(this.recentErrors?.length ? this.recentErrors.slice(-8) : ['none']),
    ].join('\n');
  }

  async copyDiagnostics() {
    const text = this.diagnosticsReport();
    try {
      await navigator.clipboard.writeText(text);
      this.toast('Diagnostics copied — paste them into the report');
    } catch {
      // A clipboard write needs a user gesture and a secure context, and a
      // page opened from file:// has neither. Printing it is the fallback that
      // always works, because it can be copied out of the console by hand.
      console.log(text);
      this.toast('Clipboard blocked — diagnostics printed to the console', 'warn');
    }
  }

  /**
   * A game controller (camera/gamepad.js): the same actions as the keys, the
   * mouse's two buttons as the triggers, and the wheel as the bumpers.
   */
  bindGamepad() {
    const pad = this.gamepad;
    pad.on('action', ({ id, repeat }) => {
      if (this.panelHasKeys && !this.player.dead && !PANEL_KEYS.has(id)) return;
      this.onAction(id, repeat);
    });
    pad.on('actionUp', ({ id }) => this.onActionUp(id));
    pad.on('look', ({ dx, dy }) => this.rig.applyLook(this.player, dx, dy));
    pad.on('boost', ({ kind }) => {
      if (this.takingKeys || this.player.dead) return;
      if (kind === 'use' && this.player.holdingSword) this.attack();
      else this.fireRocket();
    });
    pad.on('wheel', ({ delta }) => {
      if (this.takingKeys) return;
      if (this.rig.isFreecam) {
        const speed = this.rig.adjustFreecamSpeed(delta);
        this.toast(`Freecam ${formatSpeed(speed, settings.get('units'), 'second')}`);
      } else this.player.cycleSlot(delta);
    });
    pad.on('connected', ({ id, standard }) => {
      const name = id.replace(/\s*\(.*$/, '').slice(0, 40) || 'Controller';
      this.toast(standard
        ? `${name} connected — Back shows its buttons`
        : `${name} connected, but its buttons are not in a layout the browser knows`, standard ? 'good' : 'warn');
    });
    pad.on('disconnected', () => this.toast('Controller disconnected'));
    // A shake in the hand for a hit taken, and a smaller one for a rocket.
    this.player.on('hurt', (how) => this.gamepad.rumble(0.35 + Math.min(0.6, how.amount * 0.08), 200));
    this.player.on('died', () => {
      this.gamepad.rumble(1, 400);
      if (this.vr.presenting) this.vr.say('You died — A to respawn');
    });
  }

  /** The VR button, and what going into a headset and out again changes. See camera/vr.js. */
  bindVR() {
    const vr = this.vr;
    vr.on('support', (ok) => this.hud.showVR(ok));
    this.hud.showVR(vr.supported);
    vr.on('start', () => {
      // Your head is your eye: first person, and no pointer to lock.
      this.rig.forceFirst = true;
      this.input.exitPointerLock();
      // Banking with the stick is part of Do a Barrel Roll, so it is only
      // offered with that on. See CameraRig.barrelActive.
      const bank = settings.get('barrelRoll') ? 'walks and banks' : 'walks';
      this.toast(`VR: look where you want to fly. Left stick ${bank}, right stick turns, right trigger fires a rocket`, 'good');
    });
    vr.on('end', () => {
      this.rig.forceFirst = false;
      this.resize();
      this.toast('Out of VR');
    });
  }

  /** Into the headset, from the VR button. */
  enterVR() {
    if (this.vr.presenting) {
      this.vr.exit();
      return;
    }
    this.vr.enter(this.player.yaw).catch((error) => {
      this.toast(`Could not start VR: ${String(error?.message ?? error).slice(0, 120)}`, 'bad');
    });
  }

  /** In a headset, before drawing: the panel's numbers, and the eyes drawn from where the eye is now, not a frame ago. */
  vrFrame(elapsed) {
    this.vr.updateHud(elapsed, this.vrReadout());
    this.vr.beforeRender(this.camera);
  }

  /** What the headset's panel shows. See VRMode.updateHud. */
  vrReadout() {
    const player = this.player;
    const units = settings.get('units');
    const item = player.holdingSword ? 'Sword' : `Rocket ${['I', 'II', 'III', 'IV', 'V'][player.selectedSlot] ?? ''}`.trim();
    return {
      speed: formatSpeed(player.horizontalSpeed, units, 'hour'),
      height: formatHeight(Math.max(0, player.position.y - player.groundHeight), units),
      hearts: player.health ?? 20,
      item,
    };
  }

  toast(message, tone = 'info') {
    this.hud.toast(message, tone);
    // The page's HUD is not in a headset; its panel says it there.
    if (this.vr?.presenting) this.vr.say(message);
  }

  /* --------------------------------------------------------------- readouts */

  /**
   * The connection for the HUD's corner: the ping, everybody on the server -
   * the roster is every world's, and it does not list you - and your friends,
   * whose list the server sends again whenever one of them comes or goes.
   */
  netForHud() {
    const session = this.session;
    const known = session.signedIn;
    const friends = session.friends;
    return {
      status: session.net.status,
      rtt: session.net.rtt,
      lastPong: session.net.lastPong,
      players: known ? session.remote.players.size + 1 : NaN,
      friends: known && friends.prefs ? { online: friends.friends.filter((f) => f.online).length, total: friends.friends.length } : null,
    };
  }

  statusLine() {
    const parts = [];
    if (this.paused) parts.push('paused — Esc to carry on');
    const source = this.imagerySource;
    if (source) {
      const name = source.substitutedFor
        ? `${source.descriptor.label} (no key for ${source.substitutedFor.label})`
        : source.descriptor.label;
      if (source.state === 'needs-key') parts.push(`${name}: key required`);
      else if (source.state === 'error') parts.push(`${name}: ${source.error}`);
      else if (this.streamer.degraded) parts.push(`${name}: unreachable`);
      else parts.push(name);
      // What is on the ground right now, which is not the same question as
      // whether the provider is up: a tile past the provider's deepest zoom is
      // still that provider's photograph, stretched, and saying "unavailable"
      // about it was simply wrong.
      const relief = this.elevation.source;
      const reliefName = relief?.substitutedFor
        ? `${relief.descriptor.label} (no key for ${relief.substitutedFor.label})`
        : null;
      if (!this.elevation.hasRelief) {
        parts.push(reliefName ? `${reliefName}: loading` : 'elevation loading — flat for now');
      } else if (this.elevation.unreachable) {
        parts.push(
          reliefName ? `${reliefName}: unreachable` : 'elevation unreachable — flat ground',
        );
      } else if (reliefName) {
        parts.push(reliefName);
      }
      // Only worth saying when it actually bites. A provider that stops at 19
      // is not a fault, and announcing it every time you land was the "map
      // data not yet available" noise: the ground you are on *is* that
      // provider's photograph, stretched, which is a different thing from
      // having none.
      if (Number.isFinite(this.streamer.depthLimit) && this.streamer.depthLimit < 15) {
        parts.push(`this provider only has z${this.streamer.depthLimit} here`);
      }
      if (this.streamer.degraded) {
        parts.push('no provider answered — ground shaded from the relief');
      }
    }
    if (this.tiles3d) {
      const line = this.tiles3d.status();
      if (line) parts.push(line);
    } else if (this.notice3d) {
      parts.push(this.notice3d);
    }
    if (this.debugVisible) {
      const structures = this.buildings.status();
      if (structures) parts.push(structures);
    }
    // Only say something about street level when it is actually doing
    // something. Announcing "no coverage here" every time you walk about is
    // noise: most of the planet has no street-level photography, and the game
    // does not need it.
    const street = this.panorama.status;
    if (street === 'loading' || street === 'showing ground imagery') {
      parts.push(`street level: ${street === 'loading' ? 'loading' : 'on'}`);
    }
    if (settings.get('showFps')) parts.push(`${Math.round(this.perf.fps)} fps`);
    return parts.join(' · ');
  }

  /**
   * Ask Google what has to be shown for the ground you are over.
   *
   * Their policy is that the attribution comes from the viewport reply, not
   * from a constant in our source, and the string really does change — over
   * most of the world their satellite line names Airbus or Maxar or a national
   * mapping agency alongside Google. Once a minute, or whenever you have moved
   * far enough that the answer could differ, which a teleport always has.
   */
  refreshGoogleAttribution(player) {
    const source = this.imagerySource;
    if (source?.descriptor?.kind !== 'google' || !source.ready) return;
    const now = performance.now();
    const moved =
      Math.abs(player.lat - (this.googleViewAt?.lat ?? 999)) > 0.25 ||
      Math.abs(player.lon - (this.googleViewAt?.lon ?? 999)) > 0.25;
    if (!moved && now - (this.googleViewedAt ?? -Infinity) < 60000) return;
    this.googleViewedAt = now;
    this.googleViewAt = { lat: player.lat, lon: player.lon };
    // A degree either way: wide enough that one reply covers a good long
    // flight, narrow enough that the answer is about where you actually are.
    const half = 0.5;
    source
      .googleViewport(
        {
          north: Math.min(85, player.lat + half),
          south: Math.max(-85, player.lat - half),
          east: player.lon + half,
          west: player.lon - half,
        },
        this.terrain.stats.maxZoom ?? 16,
      )
      .catch(() => {
        /* The tiles still draw; the corner keeps the line it had. */
      });
  }

  /**
   * Where you are, off Earth, for the corner: the named place you are in or
   * nearest, and how far it is back to air — your lander or the base.
   */
  offworldAddress(player) {
    const here = { lat: player.lat, lon: player.lon };
    // The named place: worked out again only once you have moved, because it
    // walks the whole of the body's gazetteer.
    const moved = this.placeAt ? haversine(here, this.placeAt) : Infinity;
    if (moved > 60) {
      this.placeAt = here;
      this.place = describePlace(BODY.id, player.lat, player.lon);
    }
    const units = settings.get('units');
    const place = this.place;
    let named = BODY.name;
    if (place?.inside) named = `${place.label}, ${BODY.name}`;
    else if (place && place.distanceKm < 1) named = `By ${place.label}, ${BODY.name}`;
    else if (place) named = `${formatDistance(place.distanceKm * 1000, units)} from ${place.label}, ${BODY.name}`;
    // And how far it is back to air.
    const base = this.session?.spawn ?? BODY.spawn;
    let air = { name: 'base', d: haversine(here, base) };
    if (this.lander) {
      const d = haversine(here, this.lander);
      if (d < air.d) air = { name: 'lander', d };
    }
    if (air.d < 150) return `${named} · at your ${air.name}`;
    return `${named} · ${air.name} ${formatDistance(air.d, units)}`;
  }

  attributionLine() {
    const parts = [];
    // Google requires the copyright that comes back with the 3D tiles to be
    // shown. It goes first, because when it is on it is what you are looking at.
    if (this.tiles3d?.attribution) parts.push(this.tiles3d.attribution);
    if (this.imagerySource?.attribution) parts.push(this.imagerySource.attribution);
    // When the photograph under you was taken, and what took it. Esri publish
    // it per square and it is worth saying: the ground is a particular day, and
    // a 2011 picture of a city is a different city. Asked once per coarse
    // square, in the background — the line simply does not gain a date if
    // nothing answers. See geo/imageryAge.js.
    if (this.imagerySource?.descriptor?.id === 'esri') {
      const age = describeImagery(imageryAt(this.player.lat, this.player.lon));
      if (age) parts.push(age);
    }
    if (this.elevationSource?.attribution) parts.push(this.elevationSource.attribution);
    if (ON_EARTH && settings.get('buildings')) parts.push('Buildings © OpenStreetMap contributors');
    if (ON_EARTH && settings.get('addressLookup')) {
      // Whoever's addresses you are actually reading gets the credit.
      if (settings.get('appleMapsToken').trim()) parts.push('Geocoding: Apple Maps');
      else if (!settings.get('googleKey')) parts.push('Geocoding: Nominatim');
    }
    return parts.join(' · ');
  }

  debugText() {
    const player = this.player;
    const t = this.terrain.stats;
    return [
      `fps ${this.perf.fps.toFixed(0)}  frame ${this.perf.frameMs.toFixed(1)}ms  scale ${this.perf.scale.toFixed(2)}`,
      `draws ${this.renderer.info.render.calls}  tris ${(this.renderer.info.render.triangles / 1000).toFixed(0)}k`,
      `tiles drawn ${t.drawn}  nodes ${t.nodes}  z ${t.baseZoom}-${t.maxZoom}`,
      `imagery cache ${this.streamer.entries.size}  loading ${this.streamer.stats.pending}  failed ${this.streamer.stats.failed}`,
      `elevation tiles ${this.elevation.tiles.size}  buildings ${this.buildings.stats.buildings}`,
      this.tiles3d ? `3d tiles ${this.tiles3d.stats.drawn} drawn / ${this.tiles3d.stats.loaded} loaded / ${this.tiles3d.stats.failed} failed` : '3d tiles off',
      `pos ${player.position.x.toFixed(1)}, ${player.position.y.toFixed(1)}, ${player.position.z.toFixed(1)}`,
      // units-exempt: the F3 engine readout, metric on purpose for the same reason.
      `geo ${player.lat.toFixed(5)}, ${player.lon.toFixed(5)}  ground ${player.groundHeight.toFixed(1)}m`, // units-exempt
      `mode ${player.mode}  vel ${player.velocity.length().toFixed(1)} m/s  land ${(this.landFraction * 100).toFixed(0)}%`, // units-exempt
    ].join('\n');
  }
}
