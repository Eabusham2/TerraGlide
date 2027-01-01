import { Emitter } from './events.js';
import { NO_ZOOM_CEILING } from '../tiles/providers.js';
import { defaultUnits } from './units.js';
import { readJSON, removeKey, writeJSON } from './storage.js';

/**
 * Every persisted option in the game. Defaults are chosen so a fresh browser
 * with no API keys and no network still boots into something playable.
 *
 * imageryProvider:   'esri' | 'sentinel2' | 'usgs' | 'gibs' | 'google' | 'bing'
 *                    | 'azure' | 'maxar' | 'cesium-ion' | 'mapbox'
 * elevationProvider: 'terrarium' | 'mapbox' | 'bing-elevation'
 * panoramaProvider:  'none' | 'google' | 'mapillary'
 * graphics:          'low' | 'medium' | 'high' | 'ultra'
 * mouseMode:         'locked' | 'pan'
 * units:             'metric' | 'imperial'
 * speedPer:          'hour' | 'minute' | 'second'
 * world3d:           'off' | 'google' | 'cesium'
 * world3dDetail:     'low' | 'medium' | 'high' | 'ultra' — triangle budget
 * perspective:       'first' | 'third' | 'second'
 * rtpTarget:         'anywhere' | 'populated'
 * timeMode:          'day' | 'live' | 'golden' | 'night' | 'custom'
 */
export const DEFAULT_SETTINGS = {
  /* providers */
  /*
    Both default to "auto", which asks for the best provider you can actually
    use: one you hold a key for first, then the free ones, deepest first.

    Safe as a default because with no keys at all it resolves to exactly what
    these used to name — esri and terrarium — so nothing changes for anyone who
    has not added one. Add a key and it moves by itself, which is what was asked
    for and what was not happening: elevation in particular stayed on the
    keyless default however many keys were set, so a Mapbox token bought
    sharper photographs and left the shape of the ground alone. That is the half
    you stand on, and Mapbox reaches a zoom deeper than Terrarium does.
  */
  imageryProvider: 'auto',
  elevationProvider: 'auto',
  /*
    Google Street View, so "Blend street-level photos" (on, below) actually
    blends something as soon as there is a Google key. With no key it does
    nothing at all: nothing is asked for and nothing is shown.
  */
  panoramaProvider: 'google',
  /**
   * 'off'    — real imagery, real elevation, real OSM footprints and land cover,
   *            none of which need an account. What you get with no key.
   * 'google' — Google Photorealistic 3D Tiles: the actual scanned world,
   *            buildings and trees included, from oblique aerial photogrammetry.
   *            Needs a Google Maps Platform key.
   * 'cesium' — the same dataset through Cesium ion, on an ion token instead.
   *
   * On by default: with a Google key the scanned world loads by itself, and
   * with none it quietly stays on the keyless world, exactly as 'off' does.
   */
  world3d: 'google',
  /**
   * Which Cesium ion dataset the ion route asks for.
   *
   * 'photoreal' is Google's aerial photogrammetry — the buildings and trees
   * are the mesh somebody flew over and measured. 'osm-buildings' is every
   * OpenStreetMap building on Earth extruded from its recorded height: not
   * photographed, so grey rather than textured, but a real survey and it
   * covers ground the photogrammetry has never been flown over.
   */
  world3dAsset: 'photoreal',
  world3dDetail: 'high',
  cesiumToken: '',
  bingKey: '',
  azureKey: '',
  googleKey: '',
  mapboxKey: '',
  appleMapsToken: '',
  mapillaryToken: '',
  maxarConnectId: '',
  addressLookup: true,
  // Off until you turn it on: they come from Overpass a few kilometres at a
  // time and cost frame rate while they do, and a graphics tier is not a reason
  // to switch them on behind your back.
  buildings: false,
  /**
   * Slight relief over woodland the survey knows about, so a forest reads as a
   * canopy rather than as green paint. Shading only — nothing is built and the
   * ground you walk on does not move — and off wherever OpenStreetMap has no
   * wood mapped, because there is no wood there to shade.
   */
  woodlandRelief: true,
  /**
   * Snow, lying where it is lying today.
   *
   * The one seasonal thing the imagery cannot say for itself: a satellite
   * mosaic is stitched from whatever was cloud-free, which is usually summer,
   * so a January alp photographs green. How deep it lies comes from the weather
   * service, for where you are and for the heights round about, and from the
   * season where that cannot be reached. It is a layer and not a colour: you
   * stand on it, sink into it and leave a trail in it. See world/snow.js.
   *
   * It took the place of 'seasonalSnow', a white tint of up to 45%. Not the same
   * key: somebody who had switched the tint off had not said a word about this.
   *
   * It has a switch because it touches the ground's colour: turn it off and what
   * you see is the photograph and the daylight, and nothing else.
   */
  realSnow: true,
  /**
   * Water shaded as water, wherever the picture gets it wrong.
   *
   * Two things, one switch. Over the scanned world, the rivers and bays the
   * ground's own heights say are water get a surface — sky reflected towards a
   * grazing angle, the sun's path across it — over the grey sheet
   * photogrammetry leaves there, because water moves between the photographs
   * and cannot be reconstructed. And the ground's own sea reflects at most six
   * tenths of the horizon's colour rather than 0.85, which at a distance turned
   * far bays into the sky's own colour: holes in the world, from the air.
   *
   * Off is exactly what was there before: the scan's photograph untouched, and
   * the sea at 0.85.
   */
  waterShading: true,
  streetLevel: true,

  /* graphics */
  /**
   * 'auto' means "you decide, and keep deciding" — see AutoQuality. It is the
   * default because a fixed tier is a guess that has to be right first time,
   * and for every machine that is not a desktop it was not.
   */
  graphics: 'auto',
  /** The tier auto sits on. Seeded from the device, then measured. */
  autoTier: 'high',
  /**
   * The most realistic picture the game can draw of Earth: the sky and the haze
   * worked out from the air itself, mountains' shadows and the colour of a low
   * sun, clouds with a shape to them, water that moves.
   *
   * It goes with the level. High and Ultra switch it on and Low and Medium
   * switch it off, each as it is chosen or as Auto arrives at it, and after that
   * it is yours to change at any of them. On Auto it is also the first thing to
   * go on a machine that cannot keep up, before any of the level does. Off is
   * the picture as it was before any of it, at what that cost. See
   * world/bestGraphics.js.
   */
  bestGraphics: true,
  /**
   * 'on' or 'off' once you have switched it yourself, and nothing again when you
   * choose a level. While it says something Auto leaves Best graphics alone.
   */
  bestByHand: '',
  renderDistanceKm: 24,
  /**
   * How far to keep drawing ground you have already flown over, in km.
   *
   * Two different numbers on purpose. The first is how far the world is drawn
   * in full anywhere, and it stops at 64 km because that is a real horizon and
   * everything past it costs streaming for country you may never look at. This
   * one only applies where the explored map says you have been, so the tiles
   * are already cached and the cost is drawing rather than fetching — which is
   * why it can run all the way to 1024.
   */
  distantDistanceKm: 256,
  distantMode: true,
  fov: 78,
  freecamFov: 85,
  speedFovKick: true,
  resolutionScale: 1,
  adaptiveResolution: false,
  fpsTarget: 60,
  fog: true,
  weather: true,
  maxTileZoom: NO_ZOOM_CEILING,
  /**
   * Detail ceiling, as a percentage of the preset's own budgets.
   *
   * One dial that scales tile detail, mesh detail and how deep the ground
   * zooms, all together — so there is a single thing to pull when the frame
   * rate is short rather than five. A hundred is the preset as designed.
   */
  detailLimit: 100,
  /**
   * Which Cesium ion asset the ion imagery provider asks for. 2 is Bing
   * Aerial, which is what most accounts have; any raster asset you own works.
   */
  cesiumImageryAsset: 2,
  meshDetail: 1.2,
  showFps: false,

  /* controls */
  mouseMode: 'locked',
  swapMouseButtons: false,
  sensitivity: 1,
  invertY: false,
  /**
   * Do a Barrel Roll flight: while the wings are open the mouse rolls and
   * pitches you about your own axes, the strafe keys yaw, and nothing stops a
   * loop at the top. Off is plain Minecraft elytra flight with a level
   * horizon. Off by default, and a save from before it existed reads as off.
   * See camera/cameraRig.js, steerBarrel.
   */
  barrelRoll: false,
  /** How fast a controller's right stick turns the view (camera/gamepad.js). */
  controllerLookSpeed: 1,
  /** Whether a controller shakes in the hand for a hit taken or a rocket lit. */
  controllerVibration: true,
  /** 'first' | 'third' — F5 cycles it, the same key Minecraft uses. */
  perspective: 'first',
  showBody: true,
  /**
   * The detailed models, all together: the generated character, and the
   * scanned firework and sword in its hand. They were two switches, and the
   * scanned body always held the scanned kit anyway, so one switch is what
   * they were. On by default. The single-file build has no scanned assets and
   * draws the built ones whatever this says.
   */
  detailedPlayerModel: true,

  /* player */
  /**
   * Standing height, metres. Six feet exactly.
   *
   * It was 1.98 — six foot six — which is a tall man, and everything scaled off
   * it inherited the extra: stride, eye height, reach, the collision capsule.
   * Part of "why do I feel so big".
   */
  playerHeightM: 1.8288, // 6 ft 0 in

  /* world / exploration */
  units: defaultUnits(),
  /**
   * Which unit of time speed is read in.
   *
   * Per hour is the car speedometer everybody knows and stays the default, but
   * it is a poor unit for flying: a glide is felt per second, and "how far did
   * that dive take me" is a question per minute answers.
   */
  speedPer: 'hour',
  /**
   * Draw the flat maps as a street map only, with no photography anywhere.
   *
   * Off by default, because the photograph is the point of flying. On, the
   * world map is the drawn map at every zoom — roads, coastlines and names —
   * which is what you want when you are reading it rather than looking at it.
   */
  mapDrawnOnly: false,
  exploreSeas: false,
  /** How far out to sea a random teleport may drop you, in km. Default: no limit. */
  seaDistanceKm: 501,
  /** Random teleport arrives high with the wings out. */
  rtpSkySpawn: true,
  /** 'anywhere' | 'populated' — where random teleport is allowed to drop you. */
  rtpTarget: 'anywhere',
  timeMode: 'day',
  customHour: 12,

  /* minimap */
  minimapVisible: true,
  minimapCorner: 'top-right',
  /**
   * 'rounded' | 'circle' | 'square' | 'squircle' — the shape of the minimap.
   *
   * Rounded is what it always was. A circle is what a compass rose wants and
   * what most games use; a square wastes no pixels and lines up with the rest
   * of the interface; a squircle is the shape between them.
   */
  minimapShape: 'rounded',
  minimapSize: 220,
  minimapZoom: 14,
  /**
   * What zoom the world map opens at, remembered between openings.
   *
   * It opened at six every time, which is most of a continent — you could see
   * which country you were in and nothing else, and the first thing anybody did
   * was zoom in. Eleven shows a city and the country around it, which is the
   * scale the map is actually useful at, and after that it opens wherever you
   * left it.
   */
  worldMapZoom: 11,
  minimapRotates: false,
  showTrail: true,
  minimapShowWaypoints: true,
  minimapFog: true,

  /* hud */
  hudVisible: true,
  showTemperature: true,
  showCompass: true,
  showCrosshair: true,
  /** Minecraft's locator bar: everyone else as a dot in their colour. Online. */
  showLocatorBar: true,
  /** Names over other players' heads. Online. */
  showNametags: true,
  /**
   * Everybody else's discovered ground on your maps, online. On from the
   * start: seeing what everyone has found is half the point of a server.
   */
  othersDiscoveries: true,
  /** Everybody else's paths, in their colours, online. Off until you want them. */
  othersTrails: false,
  /** A note when a friend comes online or goes, or asks to be friends. */
  friendNotices: true,
  // Other players' chat, on screen and the box to write in it.
  showChat: true,
  /** Teleport requests from friends are accepted without asking. Kept by the server. */
  friendsAutoTpa: false,
  /** Party invites from friends are accepted without asking. Kept by the server. */
  friendsAutoParty: false,
  /** Friend requests from anyone are accepted without asking. Kept by the server. */
  friendsAutoAccept: false,
  /** Your party on voice wherever its members are, as a radio when they are far off. */
  partyVoice: true,

  /* online */
  /**
   * Proximity voice: 'off', 'push' (hold the key to talk) or 'open' (your
   * microphone is live while you are near anyone). Off until you choose,
   * because a browser asks for the microphone the moment this is on.
   */
  voiceMode: 'off',
  /** How loud other people are, 0 to 1. */
  voiceVolume: 0.9,

  /* bookkeeping */
  /**
   * Which set of defaults this save was last brought up to. Not shown in the
   * panel. See DEFAULTS_UPGRADES.
   */
  defaultsVersion: 3,
};

/**
 * Defaults that changed after people already had a save.
 *
 * A save holds every setting, chosen or not, so a new default never reached
 * anybody who had played before: their old default was written down and read
 * back as if they had picked it. Each step here is applied once, to a save
 * older than it, and only moves a value that is still the old default.
 * After that the setting is yours again.
 */
const DEFAULTS_UPGRADES = [
  {
    version: 2,
    // Street level, 3D and the detailed models on by default; the scanned
    // firework and sword folded into the detailed player model.
    apply(values) {
      values.streetLevel = true;
      if (values.panoramaProvider === 'none') values.panoramaProvider = 'google';
      if (values.world3d === 'off') values.world3d = 'google';
      values.detailedPlayerModel = true;
    },
  },
  {
    version: 3,
    // Best graphics came in, and goes with the level: a save from before it has
    // it on or off as the level that save is on would have it. Not a save that
    // already says which.
    apply(values, saved) {
      if (!('bestGraphics' in saved)) values.bestGraphics = levelIsBest(values);
    },
  },
];

/** The level some settings come to: the one chosen, or the one auto has settled on. */
const levelOf = (values) => (values.graphics === 'auto' ? values.autoTier : values.graphics);

/** Whether that level switches Best graphics on. */
const levelIsBest = (values) => (GRAPHICS_PRESETS[levelOf(values)] ?? GRAPHICS_PRESETS.high).applies.bestGraphics;

/**
 * Per-quality tuning.
 *
 * A preset buys frame rate by drawing *less of the world*, not by drawing it
 * badly. Those are not the same thing, and mixing them up is how "Low" came to
 * mean a twelve-by-twelve mesh per tile, ground texture capped two zooms above
 * what the provider serves, and a third of the pixels a phone screen actually
 * has. That is not a cheaper picture of the Alps, it is a picture of something
 * else — smooth blobs under a soft wash.
 *
 * What genuinely costs, in order:
 *  - pixels shaded, which goes with the square of the pixel ratio;
 *  - tiles drawn, which is render distance and how eagerly the quadtree splits.
 *
 * What costs almost nothing on any GPU made this century: vertices per tile,
 * anisotropic filtering, and how deep the texture zoom goes — a tile drawn
 * from a zoom-20 photograph costs exactly what one drawn from zoom 18 costs.
 * So those stay near maximum everywhere, and the two knobs above do the work.
 *
 * `maxConcurrentRequests` was the quiet one, and it was set far too low. A low
 * number here is not politeness — it is the ground staying blurred while the
 * queue drains. Flying
 * the Strait of Gibraltar and counting how much of the drawn ground wears its
 * own photograph rather than a stretched ancestor:
 *
 *              at 4 s   at 12 s   at 24 s
 *   14 wide     41%       42%       49%
 *   32 wide     70%       83%       88%
 *
 * That is the "blurry for a while" — half the world drawn from a coarse tile
 * for the first half minute. These are roughly doubled.
 *
 * The reason once given for that being safe was wrong, and worth writing down
 * so nobody reasons from it again: it said tiles come "over HTTP/2, where the
 * browser multiplexes and the old six-connections-per-host rule does not
 * apply". Measured, server.arcgisonline.com and s3.amazonaws.com — the default
 * imagery and the default elevation — both negotiate HTTP/1.1. The rule
 * applies, and every harness run had hidden it, because a relayed response
 * never touches the browser's connection pool.
 *
 * So the numbers were re-measured with a six-per-origin gate in front of the
 * relay, which is what a browser actually enforces. Arriving cold over
 * Gibraltar, share of drawn ground wearing its own photograph:
 *
 *                            at 4 s   at 12 s   peak connections
 *   no gate, limit 34         45.4%     94.1%         43
 *   gate of six, limit 34     45.5%     94.1%          6
 *   gate of six, limit 6      37.3%     94.6%          6
 *
 * The gate costs nothing measurable, and lowering the limit to match it is
 * worse — 178 tiles deep in the queue instead of 11, and a slower fill. Over-
 * asking is not wasted: the browser holds the surplus and spends it the moment
 * a connection frees, while the streamer keeps a short queue it can still
 * re-order. So the numbers stand; only the reason for them was false.
 */
export const GRAPHICS_PRESETS = {
  low: {
    sseThreshold: 2.1,
    tileGridSize: 25,
    /**
     * How many squares of ground may be drawn in one frame.
     *
     * It lives here, with the rest of the tier, because it used to live in a
     * table of its own in terrain.js keyed on settings.get('graphics') — and
     * that setting reads 'auto' for everybody who has not picked a tier by
     * hand, which is everybody by default. 'auto' was not a key in the table,
     * so the lookup missed and fell through to the high figure: a Chromebook
     * on Low drew up to 1100 squares instead of 520, and a machine on Ultra
     * drew 1100 instead of 1500. Two tables, two ways of resolving the tier,
     * and they could not agree. There is one now, and it resolves like
     * everything else here.
     *
     * When the walk runs out of this, what goes undrawn is whatever the walk
     * had not reached yet — which is the far half of the view, not the near
     * one. So this being too high on a slow machine does not merely cost frame
     * rate; it is ground disappearing.
     */
    maxDrawnTiles: 520,
    maxConcurrentRequests: 12,
    textureCacheSize: 320,
    /**
     * How thick the distance haze is, against the render distance.
     *
     * The haze was set by how far you can see and nothing else: its density is
     * one over the render distance, so it always swallows the edge and never
     * much more. That is right for Low and Medium, where the edge is close and
     * the haze has work to do hiding it. On High and Ultra the edge is 24 and
     * 64 km out, and the same rule left the air almost perfectly clear for
     * most of that — at Ultra, a ridge thirty kilometres away was barely a
     * fifth faded. Clear air is one of the things that makes a real place
     * read as a model: distance is judged by how much air is in front of a
     * thing, and with none the eye takes the far hills to be small and near.
     *
     * So the higher tiers get more air than the edge alone asks for. It is a
     * multiplier on the density, so it still thins with height, still turns
     * warm towards the sun, and still costs nothing.
     */
    haze: 1,
    /**
     * How many players throw a shadow at once: you first, then the nearest.
     * One is you, and it is never fewer. See world/playerShadows.js.
     */
    playerShadows: 1,
    /*
      Low gives up world, not picture.

      These two lines were the only place in the table where a tier bought
      frame rate by making the image worse rather than the scene smaller, and
      they are the two that decide whether ground seen at a grazing angle — the
      ground under your feet, which is most of the screen when you are standing
      on it — is a photograph or a smear. Anisotropy was 8 against 16
      everywhere else, which is half the samples along exactly the direction
      the ground is most compressed in. The pixel cap was 1.5 against 2, so on
      a display reporting two device pixels per CSS pixel — every Mac the game
      has been tried on — the world was drawn at 56% of the pixels the screen
      has and stretched back up.

      The tier below is not where that trade belongs, and the table says so
      twice already: "capping this below the display's device pixel ratio
      renders the world smaller than the screen and lets the browser stretch it
      back up, which is exactly the soft, stepped picture a sharp display makes
      so obvious", and, in the render-scale governor, "a smaller world drawn
      sharply looks far better than the whole world drawn softly".

      Nor is the cost the reason: Medium, one step up, already pays both, so
      neither can be what separates a machine that can run this from one that
      cannot. What separates them is still here and untouched — eight
      kilometres of ground against sixteen, 520 squares against 760, and no
      buildings, weather or 3D. Those are what cost a frame.

      Someone who really does need pixels back has the lever for it:
      Settings -> Graphics -> Adaptive resolution, which trades them
      deliberately and says so.
    */
    anisotropy: 16,
    pixelRatioCap: 2,
    // What picking this preset also sets. A preset that only moved three
    // hidden numbers was not a preset, it was a hint — you could sit on "Low"
    // with a 64 km horizon and wonder why it was slow.
    applies: {
      renderDistanceKm: 8,
      distantMode: false,
      distantDistanceKm: 64,
      meshDetail: 1,
      maxTileZoom: NO_ZOOM_CEILING,
      fog: true,
      weather: false,
      streetLevel: true,
      world3dDetail: 'low',
      bestGraphics: false,
    },
  },
  medium: {
    sseThreshold: 1.55,
    tileGridSize: 29,
    maxDrawnTiles: 760,
    maxConcurrentRequests: 18,
    textureCacheSize: 560,
    haze: 1,
    playerShadows: 4,
    anisotropy: 16,
    pixelRatioCap: 2,
    applies: {
      renderDistanceKm: 16,
      distantMode: false,
      distantDistanceKm: 128,
      meshDetail: 1.2,
      maxTileZoom: NO_ZOOM_CEILING,
      fog: true,
      weather: true,
      streetLevel: true,
      world3dDetail: 'medium',
      bestGraphics: false,
    },
  },
  high: {
    sseThreshold: 1.25,
    tileGridSize: 33,
    // Above what the walk asks for here, so it never decides what is drawn;
    // only a runaway reaches it. See Ultra.
    maxDrawnTiles: 1800,
    maxConcurrentRequests: 26,
    textureCacheSize: 900,
    haze: 1.35,
    playerShadows: 8,
    anisotropy: 16,
    applies: {
      renderDistanceKm: 24,
      distantMode: true,
      distantDistanceKm: 256,
      meshDetail: 1.4,
      maxTileZoom: NO_ZOOM_CEILING,
      fog: true,
      weather: true,
      streetLevel: true,
      world3dDetail: 'high',
      bestGraphics: true,
    },
    // Draw at the screen's own resolution. Capping this below the display's
    // device pixel ratio renders the world smaller than the screen and lets
    // the browser stretch it back up, which is exactly the soft, stepped
    // picture a sharp display makes so obvious.
    pixelRatioCap: 2,
  },
  ultra: {
    sseThreshold: 0.85,
    tileGridSize: 41,
    /*
      Ultra is not capped by this. It was 1,500, and measured on a MacBook
      flying at sixty-four kilometres of view the walk wanted more than that —
      the count sat at 1,402 to 1,514 — so the cap, not the detail setting, was
      deciding what the far half of the view looked like: past it nothing
      split, and that ground stayed as the big coarse squares the walk had
      reached it with. 3,000 is twice what was measured, so it is a backstop
      against a runaway rather than a quality setting.
    */
    maxDrawnTiles: 3000,
    maxConcurrentRequests: 34,
    textureCacheSize: 1400,
    haze: 1.7,
    playerShadows: 8,
    anisotropy: 16,
    pixelRatioCap: 3,
    applies: {
      renderDistanceKm: 64,
      distantMode: true,
      distantDistanceKm: 1024,
      meshDetail: 1.6,
      maxTileZoom: NO_ZOOM_CEILING,
      fog: true,
      weather: true,
      streetLevel: true,
      world3dDetail: 'ultra',
      bestGraphics: true,
    },
  },
};

const STORAGE_KEY = 'settings';

/**
 * The store itself, exported so a reload can be exercised: constructing a
 * second one reads the same storage back, which is the only way to check that
 * a pasted key actually survives closing the tab.
 */
/**
 * The settings that change how you play rather than how it looks, held to
 * the range the panel offers. A save file, or a hand-edited store, is not
 * the panel: imported with a forty-metre standing height you walked up the
 * walls of buildings and never drowned.
 */
const RANGES = {
  playerHeightM: [1.2, 2.4],
};

/** A value fit for a setting, or undefined: a known key, the right type, in range. */
export function settingValue(key, value) {
  if (!Object.hasOwn(DEFAULT_SETTINGS, key) || value === undefined) return undefined;
  if (typeof value !== typeof DEFAULT_SETTINGS[key]) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    const range = RANGES[key];
    if (range) return Math.min(range[1], Math.max(range[0], value));
  }
  return value;
}

export class SettingsStore extends Emitter {
  constructor() {
    super();
    const saved = readJSON(STORAGE_KEY, {});
    this.values = { ...DEFAULT_SETTINGS };
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      const v = settingValue(key, saved?.[key]);
      if (v !== undefined) this.values[key] = v;
    }
    /** Which keys came from storage rather than from the defaults above. */
    this.stored = new Set(Object.keys(saved ?? {}));
    this.upgradeDefaults(saved);
  }

  /** Bring an older save up to today's defaults, once. See DEFAULTS_UPGRADES. */
  upgradeDefaults(saved) {
    if (!saved || typeof saved !== 'object' || Object.keys(saved).length === 0) return;
    const from = Number.isFinite(saved.defaultsVersion) ? saved.defaultsVersion : 1;
    if (from >= DEFAULT_SETTINGS.defaultsVersion) return;
    for (const step of DEFAULTS_UPGRADES) {
      if (step.version > from) step.apply(this.values, saved);
    }
    this.values.defaultsVersion = DEFAULT_SETTINGS.defaultsVersion;
    this.persist();
  }

  /** Has this key ever been chosen — by the player, or by anything else? */
  wasChosen(key) {
    return this.stored.has(key);
  }

  get(key) {
    return this.values[key];
  }

  set(key, value) {
    if (RANGES[key] && typeof value === 'number') value = settingValue(key, value) ?? this.values[key];
    this.stored.add(key);
    if (this.values[key] === value) return;
    this.values[key] = value;
    if (key === 'bestGraphics') this.values.bestByHand = value ? 'on' : 'off';
    else if (key === 'graphics') this.values.bestByHand = '';
    this.persist();
    this.emit('change', { key, value });
    // Choosing a preset chooses everything the preset covers. Otherwise "Low"
    // is a label on three hidden numbers and you can sit on it with a 64 km
    // horizon wondering why the machine is on its knees. Applied after the
    // change is announced so listeners see the preset first and the details
    // after, in the order they happened.
    // Choosing 'auto' hands the choice over rather than naming a tier, so the
    // preset to apply is whichever one auto is currently sitting on.
    if (key === 'graphics') this.applyPreset(this.tier);
    else if (key === 'autoTier' && this.values.graphics === 'auto') this.applyPreset(value);
  }

  /**
   * Push a preset's own settings into the store.
   *
   * Only the ones a preset is entitled to: how far you can see, how fine the
   * mesh is, how deep the ground zooms, and which of the heavy extras are on.
   * Never keys, never controls, never units — those are yours, and a preset
   * that reset them would be a preset nobody dared touch.
   */
  applyPreset(name) {
    const preset = GRAPHICS_PRESETS[name];
    if (!preset || !preset.applies) return;
    for (const [key, value] of Object.entries(preset.applies)) {
      if (!(key in DEFAULT_SETTINGS) || this.values[key] === value) continue;
      // Auto arriving at a level does not undo what you switched yourself.
      if (key === 'bestGraphics' && this.values.bestByHand) continue;
      this.values[key] = value;
      this.emit('change', { key, value });
    }
    this.persist();
  }

  /** Auto switching Best graphics off or back on, which is not you doing it. */
  autoBest(on) {
    if (this.values.bestByHand || this.values.bestGraphics === on) return;
    this.values.bestGraphics = on;
    this.persist();
    this.emit('change', { key: 'bestGraphics', value: on });
  }

  patch(partial) {
    let changed = false;
    // A save from before Best graphics names a level and not that: it comes in
    // as the level has it.
    if (partial && ('graphics' in partial || 'autoTier' in partial) && !('bestGraphics' in partial)) {
      partial = { ...partial, bestGraphics: levelIsBest({ ...this.values, ...partial }) };
    }
    for (const key of Object.keys(partial ?? {})) {
      // Only what the panel itself could have set: see settingValue.
      const value = settingValue(key, partial[key]);
      if (value === undefined || this.values[key] === value) continue;
      this.values[key] = value;
      changed = true;
      this.emit('change', { key, value });
    }
    if (changed) {
      this.persist();
      this.emit('bulk', this.values);
    }
  }

  reset() {
    Object.assign(this.values, DEFAULT_SETTINGS);
    removeKey(STORAGE_KEY);
    this.emit('bulk', this.values);
  }

  /** Tuning block for the current graphics level. */
  /** The tier in force: your choice, or the one auto has settled on. */
  get tier() {
    return levelOf(this.values);
  }

  preset() {
    return GRAPHICS_PRESETS[this.tier] ?? GRAPHICS_PRESETS.high;
  }

  persist() {
    writeJSON(STORAGE_KEY, this.values);
  }
}

export const settings = new SettingsStore();
