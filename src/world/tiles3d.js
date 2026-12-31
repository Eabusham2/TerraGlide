import * as THREE from '../../vendor/three/three.module.js';
import { GLTFLoader } from '../../vendor/three/loaders/GLTFLoader.js';
import { DRACOLoader } from '../../vendor/three/loaders/DRACOLoader.js';
import { DRACO_BASE } from '../core/paths.js';
import { settings } from '../core/settings.js';
import { bendShader, inTheSameAir, receivePlayerShadows } from './shaders.js';
import { wearLook, whenBest } from './bestGraphics.js';
import { WATER_LIGHT_GLSL, waterUniforms } from './waves.js';
import { boundingSphereOf, ecefToLocalMatrix, screenSpaceError } from '../geo/ecef.js';

/**
 * Real 3D map data: OGC 3D Tiles, as served by Google's Photorealistic 3D Tiles.
 *
 * This is the difference between a photograph draped on a hill and the actual
 * place. Those tiles are photogrammetry — built from oblique aerial passes, the
 * way you guessed — so the buildings, the trees and the bridges are *in the
 * mesh*. Nothing here is placed, invented, or filled in: if a tree is in the
 * tile, it is because somebody flew over it.
 *
 * Two ways in, because it is worth not depending on one account:
 *
 *   Google    tile.googleapis.com, on a Google Maps Platform key
 *   Cesium    the same photorealistic dataset through Cesium ion, on an ion
 *             access token — a different account and a different quota
 *
 * Microsoft is the obvious third and is not possible: Flight Simulator gets its
 * Bing imagery and photogrammetry through an internal agreement, Bing Maps has
 * never published a 3D tile API, and the platform is being retired into Azure
 * Maps, which does not serve photogrammetry either. Cesium ion is the nearest
 * real equivalent, and it is carrying the same scanned data.
 *
 * Without either credential the game falls back to what it already does — real
 * imagery, real elevation, real OpenStreetMap footprints and land cover, none
 * of which need an account — and with no network at all, to the generated
 * world. Three tiers, most real first.
 *
 * This module is loaded on demand and only when the option is on and a key is
 * present, so a player who never touches it never downloads the loaders, and
 * the single-file build leaves it out entirely.
 *
 * Attribution: Google requires the copyright string that comes back with the
 * tiles to be displayed. It is collected here and shown in the corner; removing
 * it breaks their terms and this project's licence.
 */

const GOOGLE_ROOT = 'https://tile.googleapis.com/v1/3dtiles/root.json';
/**
 * Cesium ion serves the same Google photorealistic tiles under asset 2275207,
 * on a Cesium token instead of a Google one. Worth having as a second door to
 * the same room: different account, different quota, same scanned world.
 */
const ION_ASSET = 2275207;
/**
 * Cesium ion assets worth flying, by id.
 *
 * All of these are real measurements of the real planet served as OGC 3D
 * Tiles, on the same ion token:
 *
 *   2275207  Google Photorealistic 3D Tiles — aerial photogrammetry, the
 *            buildings and the trees are in the mesh
 *   96188    Cesium OSM Buildings — every OpenStreetMap building on Earth,
 *            extruded from its recorded height. Not photogrammetry, so it is
 *            grey rather than photographed, but it is a real survey and it
 *            covers places the photogrammetry has never flown.
 *
 * Anything else in your own ion account works too; the number is the setting.
 */
export const ION_ASSETS = {
  photoreal: 2275207,
  'osm-buildings': 96188,
};
const ION_ENDPOINT = 'https://api.cesium.com/v1/assets';
/**
 * How hard to push the tile tree, by detail setting.
 *
 * `sse` is the screen-space error to refine down to — the smaller it is, the
 * deeper the tree is walked and the more triangles arrive. `loaded` caps how
 * much content is held at once, which is the memory ceiling. Photogrammetry is
 * heavy, and a machine that can fly the ordinary world happily will crawl
 * through a photorealistic city, so this is worth having a dial for rather
 * than one hard-coded compromise.
 */
const DETAIL = {
  low: { sse: 48, loaded: 90, active: 12, tilesets: 6 },
  medium: { sse: 32, loaded: 160, active: 20, tilesets: 8 },
  high: { sse: 24, loaded: 220, active: 28, tilesets: 10 },
  ultra: { sse: 16, loaded: 340, active: 40, tilesets: 14 },
};
/*
 * Why those numbers went up, and an admission.
 *
 * They were four to eight, and they were never a real limit: the slot was
 * released fifty milliseconds after a request *started*, so the pipe was
 * effectively unbounded and full of duplicate requests for tiles already on
 * their way. Fixing that made the number mean what it says — and turned an
 * unbounded pipe into a strictly-six one, which on a phone is slower than what
 * it replaced. That is my doing and this is the correction.
 *
 * Six is the browser's per-host limit for HTTP/1.1. Both of these servers speak
 * HTTP/2, where requests are multiplexed over one connection and a few dozen in
 * flight is ordinary rather than aggressive. With duplicates actually
 * suppressed there is nothing to gain from holding the queue back.
 */
/**
 * Why descending the tree has its own slots rather than sharing the content
 * ones.
 *
 * The tree is not a tree of tiles, it is a chain of tilesets: each level down
 * is a separate small JSON that has to arrive before the level under it can
 * even be considered. Sharing one pool meant the cheap thing that unlocks
 * depth queued behind the expensive thing that only refines width, so a few
 * hundred kilobytes of photogrammetry could hold up the four kilobytes that
 * says where the next storey of detail lives. That is backwards: you can draw
 * a coarse tile while waiting for a finer one, but you cannot draw a finer one
 * you have not been told about.
 */

/**
 * How long a content request may run before its slot is taken back.
 *
 * This is a safety net for a request that never settles, not a limit on how
 * long a tile may take. It has to be longer than a slow tile on a slow
 * connection or it will start cancelling work that was about to succeed.
 */
const CONTENT_TIMEOUT_MS = 30000;
/**
 * How long a tile that has left the view is kept before it may be evicted.
 *
 * Eviction used to be allowed the moment a tile was not wanted in one single
 * frame, which is the frame you turned your head in. Turning back found the
 * tile destroyed, so the coarse parent was drawn instead and the view went
 * blurry until the re-download landed — then sharp, then blurry again on the
 * next glance. That is the flicker, and it is a scheduling fault rather than
 * anything to do with detail settings.
 */
const KEEP_AFTER_SIGHT_MS = 15000;
/*
 * There was a rule here requiring photogrammetry to be at least as fine as the
 * ground it replaces before the terrain would step aside for it — ten metres of
 * geometric error, reasoned from a zoom-15 texel being about five.
 *
 * It is gone, because it was reasoned and not measured, and measuring it went
 * badly. In downtown San Francisco with the tileset settled it took the terrain
 * from 98 tiles drawn to 319 — three and a third times the ground work in the
 * one place the ground is least needed — and the rendered frame was identical,
 * pixel for pixel, with it and without it. A cost that size buys nothing here.
 *
 * The fault it was aimed at is real: one coarse ancestor's box can blank the
 * terrain over hundreds of cells while drawing them coarsely. But that happens
 * during loading, and the settled frame is all this measured, so the benefit
 * stayed unproven while the cost did not. If "the terrain goes flat" survives
 * the other three fixes, the thing to measure is the loading transient, and the
 * edge wall is the better suspect: it closes the world where the quadtree drew
 * nothing, and photogrammetry coverage is exactly a place the quadtree draws
 * nothing.
 */
/**
 * How many already-loaded tiles have their sampling changed per frame.
 *
 * Changing a texture's anisotropy means re-uploading it, and a city can easily
 * be three hundred textures. Doing all of them in the frame the setting changed
 * is a stall you would feel, so they go a few at a time and the view sharpens
 * over the next second instead of stopping for it.
 */
const RESHARPEN_PER_FRAME = 8;
/**
 * How deep the walk may go before it is treated as runaway.
 *
 * This counts tiles and the hops between the tilesets they are spread across,
 * both. Google's photorealistic tree reaches street level well past twenty-four
 * of those, which is what the cap used to be, so it was being hit in ordinary
 * play and every tile it stopped at was reported to its parent as covered.
 * Sixty-four is still a guard against a cyclic tileset and is far past anything
 * a real tree uses.
 */
const MAX_DEPTH = 64;
/**
 * Putting the photogrammetry on the same vertical datum as the ground.
 *
 * These are two different surfaces measured against two different references
 * and nothing was reconciling them. 3D Tiles are ECEF, which is ellipsoidal by
 * definition. Terrarium, SRTM and Mapbox heights are orthometric — metres above
 * the geoid, which is the lumpy equipotential surface the sea would settle into.
 * The local frame is tangent to the ellipsoid, so the two get placed against
 * different surfaces and end up separated by the geoid height of wherever you
 * are standing.
 *
 * Measured, by raycasting the photogrammetry against the height field on a grid
 * and taking the median per city:
 *
 *   San Francisco   EGM96 -32.3    measured -32.8
 *   Denver          EGM96 -17.4    measured -17.9
 *
 * Two places whose geoid heights differ by fifteen metres, each matching its own
 * value to within half a metre. Worldwide the separation runs from about -107 m
 * to +85 m, so untreated this is tens of metres of error nearly everywhere and a
 * hundred in places.
 *
 * What that looked like: the city's streets sat below the sea-floor sheet, which
 * is drawn twelve metres under sea level, so the sheet covered them and you got
 * a flat pale plane where San Francisco should be. Standing on the height field
 * put you thirty metres above the photogrammetric street, which is inside the
 * ground floor of a building. Both went away when the tiles were lifted.
 *
 * It is measured rather than modelled. A geoid model would be a megabyte of
 * grid to carry and would still be a model; the two datasets the game is
 * actually drawing can be asked directly, and their difference is the truth for
 * this pair of providers — it absorbs anything else systematic between them as
 * well. The estimator has to be careful, because a ray fired down through a city
 * hits roofs, canopies and the occasional hole in a shell as well as the street.
 * So every hit from every ray goes into a histogram of its distance above the
 * height field, and the answer is the lowest dense cluster: the ground is the
 * one surface present in every column at the same offset, and it is below the
 * roofs. Measured in the City of London, every column had between seven and
 * twenty surfaces stacked in it and not one had a single hit — which is why
 * "the lowest hit" on its own is not good enough.
 */
/**
 * Collision against the scanned city. See floorAt and wallAt.
 *
 * The near list is rebuilt when you have moved this far, or when a tile has
 * landed or been dropped — measuring a tile's world box walks its whole
 * subtree, so it is measured once and kept.
 */
const NEAR_REFRESH_M = 8;

/**
 * How far around you the collision list reaches.
 *
 * One radius for both questions, and generous enough for both, because the
 * list is cached: keying the cache on position alone while building it to
 * whatever reach the first caller happened to ask for meant a floor query
 * (four metres) could populate the list a wall query (further, when moving
 * fast) then reused — and walls just outside four metres would not be there.
 * A query that wants more than this gets a fresh list rather than a wrong one.
 */
const NEAR_REACH_M = 24;

/**
 * How far below the step-up ceiling to look for a floor. Deep enough to find
 * the street from a first-floor window ledge, shallow enough that a ray down a
 * light well does not find the basement of the building next door.
 */
const FLOOR_DROP_M = 60;

/**
 * Where to feel for a wall: shin and chest.
 *
 * One ray at waist height walks through a railing and steps over a parapet.
 * Two is what makes a wall a thing you meet rather than a thing you notice
 * from inside it.
 */
const WALL_HEIGHTS_M = [0.4, 1.5];

const DATUM_INTERVAL_MS = 3000;
/** Below this there is not enough loaded to measure anything from. */
const DATUM_MIN_TILES = 12;
/** Rays per measurement, spread over a disc around the camera. */
const DATUM_SAMPLES = 24;
const DATUM_RADIUS_M = 220;
/**
 * How far above and below the height field to look. It has to clear the whole
 * geoid range in both directions plus anything tall standing on the ground.
 */
const DATUM_WINDOW_M = 420;
/** Histogram bin. Fine enough to be worth having, coarse enough to cluster. */
const DATUM_BIN_M = 2;
/**
 * How dense a cluster has to be, against the densest, to be treated as the
 * ground rather than as something under it.
 *
 * It was two fifths, and that let a pile of undersides seen through holes in
 * the shells outvote the street by being lower: measured live, the answer
 * drifted 32.4, 32.8, 38.6 as more of the city arrived, against a known 32.8.
 * At nine tenths only a cluster genuinely as dense as the street can take the
 * tie-break, which is the case the low-preference is actually for: roofs sit
 * above the street and vary in height, so they never form one that dense.
 */
const DATUM_CLUSTER_SHARE = 0.9;
/** Below this many samples in the winning cluster, say nothing. */
const DATUM_MIN_SAMPLES = 8;
/** Beyond this the answer is not a geoid separation and is not believed. */
const DATUM_LIMIT_M = 120;

/**
 * How many measurements in a row have to agree before the ground you stand on
 * is allowed to follow the tiles.
 *
 * The lift is worked out from what has loaded, and a city streams in. Traced
 * live at Stevenson Street, every three seconds, while 238 tiles arrived:
 *
 *   0, 19.7 ×5, 41.9, 19.7, 42, 52, 61.3, 25.7, 25.7, 42.3, 52, 65.7,
 *   52.5, 32, 32, then 32.5 for the remaining three minutes
 *
 * Forty-six metres of swing before it settles, and the settled answer agrees
 * with the +32.9 measured for G23. That was harmless while the datum only
 * moved the *drawing*. It is not harmless now the player stands on these
 * surfaces: 65.7 against a true 32.5 would have put you thirty-three metres
 * above the street, in the air.
 *
 * So the floor waits for the answer to hold still, and this is how long.
 * Counting the run of agreeing measurements rather than eyeballing the trace:
 * across the whole noisy stretch no wrong value ever got past three in a row —
 * 19.7 reached three, 25.9 and 42.3 reached two, the rest one or none — while
 * the settled 32.3 climbed 1, 3, 5, 7, 8, 10, 12, 14, 16 and kept going.
 * Fifteen sits five times clear of the highest wrong run and is reached about
 * forty-five seconds after the city stops moving.
 *
 * A number taken from that trace rather than derived, and conservative on
 * purpose: being wrong here throws the player into the sky, and being slow
 * here only means standing on the height field a little longer, which is
 * exactly what the game did before any of this.
 *
 * Two things it is not. It is not a gate on the *walls* — a wall is vertical,
 * and where it stands in plan does not depend on the datum, which is why you
 * stop walking through buildings immediately. And it is not measured by how
 * much of the city has loaded: that was tried, counting the share of the
 * datum's own sample points that found any surface, and it read 1.00 from the
 * first measurement to the last, because the coarse tiles cover the ground
 * long before the detail that makes the answer right. It does not discriminate
 * and it is not in the code.
 */
const DATUM_STEADY = 15;
const DEFAULT_DETAIL = 'high';
/**
 * How long a piece of content that refused is left alone before asking again.
 *
 * There was no memory of a refusal at all. The wanted list is rebuilt every
 * frame and every entry offered to `requestContent` again, and the only gates
 * were the concurrency budget and a fifty-millisecond in-flight flag — so a
 * tile the server would not serve was asked for sixteen times a second, and a
 * viewful of them ninety-four times a second. Measured, driving the real
 * request path with a loader that refuses. An expired session refuses every
 * tile at once, and both APIs this talks to bill per request, so that is the
 * player's money going out at a hundred requests a second with nothing on
 * screen to show for it.
 *
 * Eight seconds is short enough that a hiccup or a refreshed session comes
 * back almost at once, and long enough to turn a hundred requests a second
 * into rather fewer than one.
 */
const REFUSAL_REST_MS = 8000;
/**
 * How long to wait on the handshake before calling it dead. A request that
 * never answers is worse than one that fails: the status line would sit on
 * "connecting" forever and the player would have no idea anything was wrong.
 */
const CONNECT_TIMEOUT_MS = 15000;

/**
 * The scan's water, as the ground's own sea is shaded. See Tiles3D.wetten.
 *
 * World y is height above sea level here, as it is for the ground (whose
 * water block reads `vHeight = worldPos.y`), and the scan's datum lift lives on
 * the group, so it is in modelMatrix and already applied.
 */
const WATER_GLSL = /* glsl */ `
  varying vec3 vTgWorld;
  uniform vec3 uFogColor;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform float uNight;
  uniform sampler2D uWaterMap;
  uniform vec2 uWaterOrigin;
  uniform float uWaterSpan;
  uniform float uWaterReady;
  vec3 tgWater(vec3 photo) {
    // Where the water is comes from the map, not from the picture. The ground's
    // own elevation knows a river from its banks — survey depths put the East
    // River tens of metres below the datum and Queens above it — and it does
    // not care where Google's tiles happen to join.
    //
    // Everything tried before this drew something. Height alone took in half of
    // Queens, which the scan lays down within a few metres of the datum. A
    // colour gate kept only grey photographs, and Google photographs a river in
    // tiles, some grey and some teal, so every edge between the two kinds was a
    // seam: a patchwork of squares. A flatness test measured from neighbouring
    // pixels failed along every tile edge and left a thin grey grid. The map is
    // smooth across all of that, and height still keeps bridges and piers dry.
    vec2 uv = (vTgWorld.xz - uWaterOrigin) / uWaterSpan;
    float inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
    float edge = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
    float mapped = texture(uWaterMap, clamp(uv, 0.0, 1.0)).r * inside * smoothstep(0.0, 0.06, edge);
    float wet = uWaterReady * mapped * (1.0 - smoothstep(3.0, 6.0, vTgWorld.y));
    #ifdef BEST_WATER
    // Best graphics: the ground's own waves and the light on them, over the same
    // water the old way made of the photograph. See waves.js.
    vec4 stride = seaStride(vTgWorld.xz);
    if (wet < 0.001) return photo;
    vec3 under = mix(photo, vec3(0.010, 0.050, 0.085) * mix(vec3(1.0), vec3(0.46, 0.52, 0.7), uNight), 0.85);
    vec3 river = vec3(vTgWorld.x, max(vTgWorld.y, 0.0), vTgWorld.z);
    return mix(photo, waterLight(under, river, seaSlopes(river.xz, stride), hillSun(river, 0.0) * sunPastCloud(cloudShadow(river))), wet);
    #else
    if (wet < 0.001) return photo;
    vec3 view = normalize(cameraPosition - vTgWorld);
    float facing = clamp(view.y, 0.0, 1.0);
    float fresnel = 0.08 + 0.92 * pow(1.0 - facing, 5.0);
    vec3 halfV = normalize(view + uSunDir);
    float glint = pow(max(halfV.y, 0.0), 90.0);
    // Most of the way to a deep blue-green, so all of the river is one water
    // rather than its tiles, and blue enough to read as water through the
    // distance haze, which greys everything; some of the photograph stays for
    // the wakes and the boats. And less of the
    // haze than the ground's sea takes: from a few hundred metres up the
    // horizon colour reads as fog lying on the water, not sky reflected in it.
    vec3 body = mix(photo, vec3(0.010, 0.050, 0.085), 0.85);
    vec3 surface = mix(body, uFogColor, fresnel * 0.25);
    surface += uSunColor * glint * 0.5 * (1.0 - uNight);
    return mix(photo, surface, wet);
    #endif
  }
`;

/** The water map: texels a side, metres across, and how it is swept. */
const WATER_MAP = 192;
const WATER_SPAN_M = 12000;
const WATER_ROWS_PER_FRAME = 6;
const WATER_RESWEEP_MS = 4000;
/** How high measured ground may be and still be water; see seaFloor's margin. */
const WATER_MARGIN_M = 0.5;

/**
 * One texel of the water map: 255 where the ground's heights say water, 0
 * where they say land or say nothing yet. Unmeasured ground reads as sea
 * level, so it has to be asked about first or every unloaded hill would be a
 * lake — the same guard the sea sheet keeps.
 */
export function waterAt(elevation, nx, ny) {
  if (!elevation.hasDataAt(nx, ny)) return 0;
  return elevation.sampleNorm(nx, ny) <= WATER_MARGIN_M ? 255 : 0;
}

/** A mesh's materials, however many it happens to have. */
function asMaterials(material) {
  if (!material) return [];
  return Array.isArray(material) ? material : [material];
}

/**
 * Make a fetched tileset's content URIs absolute against its own URL.
 *
 * Walks the tile tree once, when it lands, so nothing downstream has to know
 * which tileset a tile came from.
 */
export function rebase(tile, base) {
  if (!tile) return;
  const content = tile.content;
  const uri = content?.uri ?? content?.url;
  if (uri) {
    try {
      const absolute = new URL(uri, base).toString();
      if (content.uri !== undefined) content.uri = absolute;
      else content.url = absolute;
    } catch { /* leave it alone rather than replace it with something worse */ }
  }
  for (const child of tile.children ?? []) rebase(child, base);
}

/**
 * Say what actually went wrong, in the provider's own words where it has any.
 *
 * Both APIs answer failures with a JSON body containing a plain-English reason.
 * Throwing away the reason and reporting the status code turned "the Map Tiles
 * API has not been used in project 12345 before or it is disabled" — which
 * names the project and the fix — into "root 400".
 */
export async function explain(response) {
  let detail = '';
  try {
    const body = await response.clone().json();
    detail = body?.error?.message || body?.message || '';
  } catch {
    try { detail = (await response.text()).slice(0, 300); } catch { detail = ''; }
  }
  if (detail) return detail.replace(/\s+/g, ' ').trim();
  if (response.status === 401 || response.status === 403) return 'that key was refused';
  return `the tileset server answered ${response.status}`;
}

/** fetch that gives up rather than hanging. */
async function fetchWithin(url, options = {}, timeout = CONNECT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new Error('timed out');
    // "failed to fetch" on its own is what this reported, and it is the least
    // useful thing a browser says: no status, no body, no origin. It is thrown
    // when the request never arrives at all, which happens for three quite
    // different reasons — nothing is reaching the network; the service would
    // not answer this page's origin, and a page opened from a file:// URL
    // sends `Origin: null`, which several metered APIs refuse before the
    // request is made; or an extension or proxy blocked it. None of those is
    // the token being wrong, which is what the bare message reads as.
    throw new Error(
      `could not be reached (${error?.message ?? error}) \u2014 the request never `
      + 'arrived rather than being refused, so the token is probably not what is wrong. '
      + 'Check the network, whether an extension is blocking it, and whether this page '
      + 'is on a file:// URL, which sends no origin. The online single file and the '
      + 'hosted page both have a real one.',
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The zoom the photogrammetry's footprint is recorded at.
 *
 * Sixteen is about six hundred metres at the equator — finer than the terrain
 * tiles that matter here, coarse enough that a city's worth of leaf tiles is a
 * few thousand keys rather than a few hundred thousand.
 */
const COVER_ZOOM = 16;

export class Tiles3D {
  constructor({ scene, frame, camera, renderer, shared = null, elevation = null }) {
    this.scene = scene;
    this.frame = frame;
    this.camera = camera;
    this.renderer = renderer;
    /** The sky's live uniforms (shaders.js createSharedUniforms), for the water. */
    this.shared = shared;
    /** The ground's heights, which say where the water is. See updateWaterMap. */
    this.elevation = elevation;
    this.water = {
      texture: new THREE.DataTexture(new Uint8Array(WATER_MAP * WATER_MAP), WATER_MAP, WATER_MAP, THREE.RedFormat),
      pending: new Uint8Array(WATER_MAP * WATER_MAP),
      row: WATER_MAP,
      origin: new THREE.Vector2(),
      span: WATER_SPAN_M,
      sweptAt: -Infinity,
      uniforms: {
        uWaterMap: { value: null },
        uWaterOrigin: { value: new THREE.Vector2() },
        uWaterSpan: { value: WATER_SPAN_M },
        uWaterReady: { value: 0 },
      },
    };
    this.water.texture.magFilter = THREE.LinearFilter;
    this.water.texture.minFilter = THREE.LinearFilter;
    this.water.texture.needsUpdate = true;
    this.water.uniforms.uWaterMap.value = this.water.texture;
    // Which ion asset to fly. Photogrammetry by default; the setting can point
    // at OpenStreetMap's buildings instead, or at anything in your own account.
    this.ionAsset = ION_ASSETS[settings.get('world3dAsset')] ?? ION_ASSET;

    this.group = new THREE.Group();
    this.group.name = 'tiles3d';
    this.group.matrixAutoUpdate = false;
    scene.add(this.group);

    this.loader = new GLTFLoader();
    const draco = new DRACOLoader();
    // Module-relative when served, and the published site when this is the
    // one-file build, which has no vendor folder next to it. See DRACO_BASE.
    draco.setDecoderPath(DRACO_BASE);
    this.loader.setDRACOLoader(draco);
    this.draco = draco;

    /** Loaded content keyed by tile URI. */
    this.loaded = new Map();
    /** Tileset JSON already fetched, keyed by URI. */
    this.tilesets = new Map();
    this.pending = new Set();
    /** What refused, and when — see REFUSAL_REST_MS. */
    this.refused = new Map();
    /** Content requests in flight. */
    this.active = 0;
    /** Tileset requests in flight — see the note on DETAIL.tilesets. */
    this.activeTilesets = 0;
    /** The anisotropy already applied to loaded tiles, so a preset change shows. */
    this._anisotropy = 0;
    /** Tiles still waiting for a changed sampler — see RESHARPEN_PER_FRAME. */
    this._resharpen = [];
    /**
     * Metres the tiles are lifted by to stand on the same ground the height
     * field describes. Zero until it has been measured; see the note above
     * DATUM_INTERVAL_MS.
     */
    this.datum = 0;
    this._datumAt = 0;
    /**
     * How many datum measurements in a row have agreed. See DATUM_STEADY: the
     * floor follows the tiles only once the lift has stopped moving, and an
     * undefined counter here would open that gate on the first frame.
     */
    this.datumSteady = 0;
    this._ray = new THREE.Raycaster();
    this._rayFrom = new THREE.Vector3();
    this._down = new THREE.Vector3(0, -1, 0);
    this._along = new THREE.Vector3();
    this._normal = new THREE.Vector3();
    /** Tiles near enough to collide with, and where that list was worked out. */
    this._near = [];
    this._nearAt = null;
    /**
     * Bumped every time a tile lands or is dropped.
     *
     * The near list holds object references, and a dropped tile's geometry is
     * disposed — so "same number of tiles" is not the same as "same tiles", and
     * one eviction plus one load between refreshes would leave the collision
     * cast pointed at freed geometry.
     */
    this.churn = 0;
    /**
     * How to ask what the ground is here. The game wires this to the terrain,
     * the same way it wires the terrain's `covered3d` back to this object.
     */
    this.groundHeightAt = null;
    this.session = '';
    this.bearer = '';
    this.base = '';
    this.copyrights = new Set();
    this.state = 'idle';
    this.error = '';
    this.stats = { loaded: 0, pending: 0, drawn: 0, failed: 0 };
    /**
     * Which ground the photogrammetry is actually standing on, as mercator
     * tile keys at COVER_ZOOM.
     *
     * The terrain used to be hidden wholesale the moment three of these tiles
     * were drawn anywhere on screen — so flying over a city with coverage
     * removed the entire planet, horizon included, and put it back a second
     * later. Ground that is invisible because something better covers *some
     * other* part of the view is just missing ground. This is the map that
     * lets the quadtree step aside a tile at a time instead.
     */
    this.coverage = new Set();

    this._matrix = new THREE.Matrix4();
    this._forward = new THREE.Vector3();
    this._matrix2 = new THREE.Vector3();
    this._ecefToLocal = new THREE.Matrix4();
    this._waterNorm = { nx: 0, ny: 0 };
    /** Content wanted this frame but not yet loaded, in the order to fetch it. */
    this.wanted = [];
    this._anchorSerial = -1;
    /** Which provider and credential the current connection belongs to. */
    this._connectedAs = '';
  }

  get provider() {
    return settings.get('world3d');
  }

  get key() {
    return this.provider === 'cesium'
      ? settings.get('cesiumToken').trim()
      : settings.get('googleKey').trim();
  }

  /** The active detail tier's budgets. */
  get budget() {
    return DETAIL[settings.get('world3dDetail')] ?? DETAIL[DEFAULT_DETAIL];
  }

  get attribution() {
    const list = [...this.copyrights].slice(0, 3).join('; ');
    return list ? `3D: ${list}` : '';
  }

  /** Fetch the root tileset. Safe to call repeatedly. */
  async start() {
    if (this.state === 'loading' || this.state === 'ready') return;
    if (!this.key) {
      this.state = 'needs-key';
      this.error =
        this.provider === 'cesium'
          ? 'Cesium ion access token required for 3D tiles.'
          : 'Google Maps Platform key required for 3D tiles.';
      return;
    }
    this.state = 'loading';
    this._connectedAs = `${this.provider}:${this.key}`;
    try {
      let rootUrl = `${GOOGLE_ROOT}?key=${encodeURIComponent(this.key)}`;
      // Recorded for both providers: absolute() resolves children against it
      // and carries its query forward, so it cannot be set on one path only.
      this.base = rootUrl;

      if (this.provider === 'cesium') {
        // ion hands out a short-lived token and the real tileset URL; every
        // request after this one carries it as a bearer header.
        const endpoint = await fetchWithin(
          `${ION_ENDPOINT}/${this.ionAsset}/endpoint?access_token=${encodeURIComponent(this.key)}`,
        );
        if (!endpoint.ok) {
          throw new Error(
            endpoint.status === 401 || endpoint.status === 403
              ? 'Cesium ion rejected that token'
              : `Cesium ion: ${await explain(endpoint)}`,
          );
        }
        const grant = await endpoint.json();
        /*
          ion answers in two shapes and only one of them has a `url`.

          An asset ion hosts itself hands back `url` plus a short-lived
          `accessToken`, and every request after this carries that as a bearer.
          An *external* asset — Google's photorealistic tiles, which are the
          reason this route exists at all — hands back `externalType: '3DTILES'`
          and puts the real tileset under `options.url`, already carrying its
          own credential in the query string.

          Reading only `grant.url` there gives undefined, `fetch(undefined)`
          resolves against the page and 404s, and the player is told "root 404"
          with a token that is perfectly good. Every earlier test of this path
          used a stub that answered in the first shape, so the handshake was
          reported as working while the asset anybody would actually point it at
          could not load. It took a real token to see it.

          The bearer is deliberately not set for an external tileset: that
          credential is ion's, the server is Google's, and handing one service's
          token to another is at best ignored and at worst a refusal.
        */
        const external = grant.externalType ? grant.options?.url : null;
        rootUrl = external ?? grant.url;
        if (!rootUrl) throw new Error('ion gave no tileset URL');
        this.bearer = external ? '' : (grant.accessToken ?? '');
        this.base = rootUrl;
        for (const credit of grant.attributions ?? []) {
          if (credit.html) this.copyrights.add(stripTags(credit.html));
        }
        if (this.bearer) this.loader.setRequestHeader({ Authorization: `Bearer ${this.bearer}` });
      }

      const response = await fetchWithin(rootUrl, { headers: this.headers() });
      if (!response.ok) {
        // Google answers a bad key with 400, not 401 or 403, so every real
        // key problem came out as "root 400" — a number that tells you
        // nothing and points nowhere. It also says exactly what is wrong in
        // the body, and the commonest answer by far is that the Map Tiles API
        // has never been enabled on that project, which is a thing you fix in
        // the Cloud console and could not possibly guess from a status code.
        throw new Error(await explain(response));
      }
      const tileset = await response.json();
      this.root = tileset.root;
      if (tileset.asset?.copyright) this.copyrights.add(tileset.asset.copyright);
      this.state = 'ready';
      this.error = '';
    } catch (error) {
      this.state = 'error';
      this.error = error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * Keep a map of where the water is around the camera, for wetten's shader.
   *
   * Read from the ground's own heights a few rows a frame, the way the sea
   * sheet's mask is (seaFloor.js), and published only when a sweep finishes,
   * so the shader never sees half of one. A sweep starts again, centred on
   * the camera, every few seconds — that picks up heights as they arrive —
   * or at once after a teleport.
   *
   * With Realistic water off the map is withdrawn and no sweep runs, so the
   * shader hands every photograph back as it came; turned on again, a fresh
   * sweep starts around wherever you are by then.
   */
  updateWaterMap(camera) {
    const water = this.water;
    const elevation = this.elevation;
    if (!settings.get('waterShading')) {
      water.uniforms.uWaterReady.value = 0;
      water.row = WATER_MAP;
      water.sweptAt = -Infinity;
      return;
    }
    if (!elevation || !camera) return;
    if (water.row >= WATER_MAP) {
      if (performance.now() - water.sweptAt < WATER_RESWEEP_MS) return;
      water.origin.set(camera.position.x - water.span / 2, camera.position.z - water.span / 2);
      water.row = 0;
    }
    const step = water.span / WATER_MAP;
    const end = Math.min(WATER_MAP, water.row + WATER_ROWS_PER_FRAME);
    for (let row = water.row; row < end; row++) {
      const z = water.origin.y + (row + 0.5) * step;
      for (let col = 0; col < WATER_MAP; col++) {
        const x = water.origin.x + (col + 0.5) * step;
        const { nx, ny } = this.frame.worldToNorm(x, z, this._waterNorm);
        water.pending[row * WATER_MAP + col] = waterAt(elevation, nx, ny);
      }
    }
    water.row = end;
    if (water.row >= WATER_MAP) {
      water.texture.image.data.set(water.pending);
      water.texture.needsUpdate = true;
      water.uniforms.uWaterOrigin.value.copy(water.origin);
      water.uniforms.uWaterSpan.value = water.span;
      water.uniforms.uWaterReady.value = 1;
      water.sweptAt = performance.now();
    }
  }

  /** Auth headers, if this provider uses them rather than a query parameter. */
  headers() {
    return this.bearer ? { Authorization: `Bearer ${this.bearer}` } : undefined;
  }

  /**
   * Google hands back a session token inside the child URIs. Every subsequent
   * request has to carry it along with the key, or it is refused. ion instead
   * signs with the bearer header, so its URIs resolve plainly.
   *
   * Which of those applies is decided by where the tiles actually live, not by
   * which provider was chosen in the settings — and that distinction is the
   * whole bug this replaced.
   *
   * Choosing 'cesium' took the ion branch unconditionally, so a Google tileset
   * reached *through* ion — which is what asset 2275207 is, and the thing
   * anybody turning this on actually wants — had its children resolved as bare
   * relative paths with no key and no session. Google refuses those: measured
   * against a real token, the root came back 200 and every one of the
   * twenty-four child requests came back 403, with no query string on any of
   * them. The tileset walk was reported as working because the stub it was
   * tested against did not care what the URL carried.
   *
   * The key for a Google tileset reached through ion is ion's own Google key,
   * which arrives inside the tileset URL rather than in any field, so it is
   * carried forward from the base rather than taken from `this.key` — that one
   * is the ion token and Google has never heard of it.
   */
  absolute(uri) {
    const base = this.base || 'https://assets.ion.cesium.com/';
    const url = new URL(uri, base);
    if (!/(^|\.)googleapis\.com$/.test(url.hostname)) return url.toString();
    if (!url.searchParams.has('key')) {
      const key = new URL(base).searchParams.get('key') || (this.provider === 'google' ? this.key : '');
      if (key) url.searchParams.set('key', key);
    }
    const session = url.searchParams.get('session');
    if (session) this.session = session;
    else if (this.session) url.searchParams.set('session', this.session);
    return url.toString();
  }

  /** Rebuild the ECEF→local matrix when the world re-anchors. */
  syncFrame() {
    if (this._anchorSerial === this.frame.anchorSerial) return;
    this._anchorSerial = this.frame.anchorSerial;
    this._ecefToLocal.fromArray(ecefToLocalMatrix(this.frame.anchorLat, this.frame.anchorLon, 0));
    // Everything already placed is now in the wrong place — including the
    // world-space boxes the coverage map is built from, and the datum, which
    // belonged to where you were: the geoid at the far end of a teleport is a
    // different number.
    this.clear();
    this.coverage.clear();
    // The water map is in the old frame's metres too.
    this.water.row = WATER_MAP;
    this.water.sweptAt = -Infinity;
    this.water.uniforms.uWaterReady.value = 0;
    this.datum = 0;
    this._datumAt = 0;
    this.datumSteady = 0;
    this.group.position.y = 0;
    // The collision list points at objects that are about to go.
    this._near = [];
    this._nearAt = null;
    this.group.updateMatrix();
  }

  update(camera, player) {
    const on = settings.get('world3d') !== 'off';
    this.group.visible = on;
    if (!on) return;
    // Somebody swapped the provider or pasted a new credential. Nothing here
    // belongs to that account, so start over. Checked here rather than only on
    // the settings callback, so it holds however the value was changed.
    if (this._connectedAs && this._connectedAs !== `${this.provider}:${this.key}`) {
      this.reconfigure();
    }
    if (this.state === 'idle' || this.state === 'needs-key') {
      this.start();
      return;
    }
    if (this.state !== 'ready' || !this.root) return;

    this.syncFrame();
    this.updateWaterMap(camera);

    // A quality change has to reach the city you are already standing in, or
    // turning the setting up appears to do nothing until you fly somewhere new.
    const sharpness = this.anisotropy;
    if (sharpness !== this._anisotropy) {
      this._anisotropy = sharpness;
      this._resharpen = [...this.loaded.values()];
    }
    for (let i = 0; i < RESHARPEN_PER_FRAME && this._resharpen.length; i++) {
      const entry = this._resharpen.pop();
      entry.object.traverse((node) => {
        if (node.isMesh) for (const m of asMaterials(node.material)) this.sharpen(m);
      });
    }

    // Where the camera is, in ECEF, so tiles can be measured against it.
    const inverse = this._matrix.copy(this._ecefToLocal).invert();
    const cameraEcef = new THREE.Vector3(camera.position.x, camera.position.y, camera.position.z)
      .applyMatrix4(inverse);

    const screenHeight = this.renderer ? this.renderer.domElement.height : 900;
    const fov = (camera.fov * Math.PI) / 180;

    this.visible = new Set();
    // Where the camera looks, flattened, in the local frame — so content can
    // be fetched in the order you are going to see it rather than in whatever
    // order the tree happens to be written in.
    camera.getWorldDirection(this._forward);
    const flat = Math.hypot(this._forward.x, this._forward.z) || 1;
    this._viewX = this._forward.x / flat;
    this._viewZ = this._forward.z / flat;
    this._camX = camera.position.x;
    this._camZ = camera.position.z;
    this.wanted = [];
    this.traverse(this.root, new THREE.Matrix4(), cameraEcef, screenHeight, fov, 0);

    // Nearest first, and ground you are facing before ground behind you.
    //
    // Content used to be requested as the walk reached it, so the six
    // concurrent slots went to whichever tiles the tree happened to list
    // first. That is why the city assembled in no particular order and why
    // what was in front of you could be the last thing to arrive.
    this.wanted.sort((a, b) => a.order - b.order);
    for (const item of this.wanted) {
      if (this.active >= this.budget.active) break;
      this.requestContent(item.uri, item.transform);
    }

    // Everything drawn this frame is in use now, whatever order it arrived in.
    // `used` was written once when a tile landed and then never read or
    // refreshed, so eviction walked the map in arrival order — and the ground
    // you had been standing on longest was the first thing destroyed.
    const now = performance.now();
    for (const [uri, entry] of this.loaded) {
      const seen = this.visible.has(uri);
      entry.object.visible = seen;
      if (seen) entry.used = now;
    }
    this.evict(now);

    this.measureDatum(now);
    this.buildCoverage();

    this.stats.loaded = this.loaded.size;
    this.stats.pending = this.active;
    this.stats.drawn = this.visible.size;
  }

  /**
   * Work out how far the photogrammetry has to move to stand on the same ground
   * the height field describes, and move it. See the note above
   * DATUM_INTERVAL_MS for why the two disagree at all.
   *
   * Every hit from every ray is counted, not just the lowest — a column in a
   * city has roofs and canopies above the street and sometimes a hole through
   * it, and the street is the surface that turns up in every column at the same
   * height. So: histogram the offsets, find the densest bins, take the lowest
   * one that is dense enough. Ground is below roofs, and roofs do not agree with
   * each other the way the ground does. Measured in the City of London, every
   * column had between seven and twenty surfaces stacked in it and not one had a
   * single hit, which is why "the lowest hit" on its own is not good enough.
   */
  measureDatum(now) {
    if (!this.groundHeightAt) return;
    if (this.loaded.size < DATUM_MIN_TILES) return;
    if (now - this._datumAt < DATUM_INTERVAL_MS) return;
    this._datumAt = now;

    this.group.updateMatrixWorld(true);
    const offsets = [];
    for (let i = 0; i < DATUM_SAMPLES; i++) {
      // A spiral rather than a ring, so the samples are spread over the disc
      // instead of all landing along one row of buildings.
      const angle = i * 2.399963;
      const radius = DATUM_RADIUS_M * Math.sqrt((i + 0.5) / DATUM_SAMPLES);
      const x = this._camX + Math.cos(angle) * radius;
      const z = this._camZ + Math.sin(angle) * radius;
      const field = this.groundHeightAt(x, z);
      if (!Number.isFinite(field)) continue;
      this._ray.set(this._rayFrom.set(x, field + DATUM_WINDOW_M, z), this._down);
      this._ray.far = DATUM_WINDOW_M * 2;
      for (const hit of this._ray.intersectObject(this.group, true)) {
        // Undo the lift already applied, so what is measured is the whole
        // disagreement rather than whatever is left of it.
        offsets.push(hit.point.y - this.group.position.y - field);
      }
    }
    if (offsets.length < DATUM_MIN_SAMPLES) return;

    const bins = new Map();
    for (const offset of offsets) {
      const bin = Math.round(offset / DATUM_BIN_M);
      bins.set(bin, (bins.get(bin) ?? 0) + 1);
    }
    let densest = 0;
    for (const count of bins.values()) if (count > densest) densest = count;
    /*
      Take the densest cluster, not the lowest dense one.

      "Lowest dense" was wrong and it drifted: measured live at Market Street it
      went 32.4, 32.8, 38.6 as the city filled in, against a known 32.8. What
      arrives late is not more street — it is more of the things below it. A ray
      down a column can pass through a hole in a shell and hit an underside, and
      once enough of those pile into one bin they clear a two-fifths share of
      the densest and win the tie-break by being lower.

      The street is the one surface present in every column, so it is the
      densest bin, full stop. Undersides are sparse by nature: they need a hole
      above them. Only among bins genuinely as dense as each other is being
      lower still the better answer, since roofs sit above the street and vary
      in height while the street does not.
    */
    let ground = null;
    for (const [bin, count] of bins) {
      if (count < densest * DATUM_CLUSTER_SHARE) continue;
      if (ground === null || bin < ground) ground = bin;
    }
    if (ground === null) return;

    // The median of that cluster and its neighbours, so the answer is not
    // quantised to the bin width.
    const near = offsets.filter((o) => Math.abs(Math.round(o / DATUM_BIN_M) - ground) <= 1);
    if (near.length < DATUM_MIN_SAMPLES) return;
    near.sort((a, b) => a - b);
    const measured = near[Math.floor(near.length / 2)];
    if (!Number.isFinite(measured) || Math.abs(measured) > DATUM_LIMIT_M) return;

    // The tiles are low by `measured`, so they go up by it.
    const lift = -measured;
    if (Math.abs(lift - this.datum) < 0.5) {
      // Agreeing with itself is the signal the floor waits for.
      this.datumSteady++;
      return;
    }
    this.datumSteady = 0;
    this.datum = lift;
    this.group.position.y = lift;
    this.group.updateMatrix();
    // Cached world-space boxes belong to the height the tiles used to be at.
    for (const entry of this.loaded.values()) entry.bounds = null;
  }

  /**
   * Hold the memory ceiling, giving up what you looked at longest ago.
   *
   * A tile was evictable the moment it was not wanted in one single frame,
   * which is the frame you turned your head in — so a glance to the side
   * destroyed what was behind you, turning back drew the coarse parent while
   * the re-download ran, and the view went blurry, sharp, blurry again. The
   * grace period is what makes a look around free.
   *
   * The ceiling is still a ceiling: if everything spare is inside its grace
   * and we are over the cap, the grace yields — but it yields the tile you
   * last looked at longest ago, which is the one you are least likely to want
   * back.
   *
   * What is never given up is something on screen, so the real bound is the
   * larger of the cap and what the view is asking for — measured at High in a
   * city centre, 285 tiles drawn against a cap of 220, settling at exactly the
   * cap because tiles leave the visible set as their children replace them.
   * The view's own demand is bounded by the error threshold and the render
   * distance rather than by this, and that is the right way round: evicting
   * something you are looking at is how the flicker started.
   */
  evict(now) {
    const cap = this.budget.loaded;
    if (this.loaded.size <= cap) return;
    const spare = [];
    for (const [uri, entry] of this.loaded) {
      if (!this.visible.has(uri)) spare.push([uri, entry]);
    }
    spare.sort((a, b) => a[1].used - b[1].used);
    for (const [uri, entry] of spare) {
      if (this.loaded.size <= cap) return;
      if (now - entry.used < KEEP_AFTER_SIGHT_MS) break;
      this.dispose(uri, entry);
    }
    for (const [uri, entry] of spare) {
      if (this.loaded.size <= cap) return;
      if (this.loaded.has(uri)) this.dispose(uri, entry);
    }
  }

  /**
   * Work out which ground the drawn tiles are sitting on.
   *
   * A tile's world-space box is measured once when it lands and kept — the
   * meshes never move afterwards, and `setFromObject` walks the whole subtree,
   * which is not a per-frame cost worth paying a hundred times over.
   *
   * Only cells whose centre falls inside a box count. A tile's box is an axis
   * aligned hull around a mesh that does not fill it, so claiming every cell it
   * touches would hide terrain along every edge of the coverage and leave a
   * fringe of holes around the city.
   */
  buildCoverage() {
    this.coverage.clear();
    const n = Math.pow(2, COVER_ZOOM);
    for (const [uri, entry] of this.loaded) {
      if (!this.visible.has(uri)) continue;
      if (!entry.bounds) {
        entry.object.updateWorldMatrix(true, true);
        entry.bounds = new THREE.Box3().setFromObject(entry.object);
      }
      const box = entry.bounds;
      const a = this.frame.worldToNorm(box.min.x, box.min.z);
      const lowX = a.nx * n;
      const lowY = a.ny * n;
      const b = this.frame.worldToNorm(box.max.x, box.max.z);
      const x0 = Math.round(Math.min(lowX, b.nx * n) - 0.5);
      const x1 = Math.round(Math.max(lowX, b.nx * n) - 0.5);
      const y0 = Math.round(Math.min(lowY, b.ny * n) - 0.5);
      const y1 = Math.round(Math.max(lowY, b.ny * n) - 0.5);
      // A root tile's box can span a continent, and it tells us nothing about
      // what is actually loaded underneath it.
      if (x1 - x0 > 24 || y1 - y0 > 24) continue;
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) this.coverage.add(`${COVER_ZOOM}/${x}/${y}`);
      }
    }
  }

  /**
   * Make the scanned city solid.
   *
   * The player has always collided with the terrain heightfield and never with
   * the photogrammetry, so the ground you stood on was right and the walls were
   * not there: teleport to Stevenson Street in San Francisco and you are inside
   * a building's shell, looking at a large near featureless surface with no
   * terrain under it. That is G22, and it is also one of the things that reads
   * as "it becomes mega blurry and the terrain goes flat".
   *
   * Two questions answered here, because they are the two a walker asks:
   *
   *   floorAt   what is under my feet — the street, or a roof I am standing on
   *   wallAt    is there something between me and where I am walking
   *
   * Both are raycasts against the loaded tiles, which is sound because these
   * meshes are placed by a matrix and nothing about them is displaced in a
   * shader — unlike the terrain, where the curvature and the edge wall are
   * applied in the vertex stage and a raycast reads geometry that is not where
   * it is drawn. The datum lift lives on `this.group`, so world matrices carry
   * it and a hit comes back at the height it is drawn at.
   *
   * The cost is kept down by casting against a short list of tiles whose cached
   * world box is near you, rather than against the whole city, and by giving
   * the caller a budget: a floor sample per frame and a wall sample per frame
   * is what walking needs, and neither is asked for at all when there is no
   * photogrammetry loaded.
   */
  nearby(x, z, reach = NEAR_REACH_M) {
    const cacheable = reach <= NEAR_REACH_M;
    if (cacheable && this._nearAt
      && Math.abs(this._nearAt.x - x) < NEAR_REFRESH_M
      && Math.abs(this._nearAt.z - z) < NEAR_REFRESH_M
      && this._nearAt.churn === this.churn) {
      return this._near;
    }
    const span = cacheable ? NEAR_REACH_M + NEAR_REFRESH_M : reach;
    const list = [];
    for (const [uri, entry] of this.loaded) {
      if (!this.visible.has(uri)) continue;
      if (!entry.bounds) {
        entry.object.updateWorldMatrix(true, true);
        entry.bounds = new THREE.Box3().setFromObject(entry.object);
      }
      const box = entry.bounds;
      // The refresh distance is added in as well: the list is kept while you
      // move up to NEAR_REFRESH_M from where it was built, so it has to hold
      // what will be in reach from there too.
      if (x < box.min.x - span || x > box.max.x + span) continue;
      if (z < box.min.z - span || z > box.max.z + span) continue;
      list.push(entry.object);
    }
    if (!cacheable) return list;
    this._near = list;
    this._nearAt = { x, z, churn: this.churn };
    return list;
  }

  /**
   * The highest scanned surface at or below `ceiling`, or null.
   *
   * "At or below" is what makes this the floor rather than the roof: standing
   * in the street outside a tower, every surface of the tower is above your
   * head and none of them is what you are standing on. The caller passes its
   * own step-up allowance as the ceiling, so a kerb counts and a storey does
   * not.
   */
  floorAt(x, z, ceiling, drop = FLOOR_DROP_M) {
    // Not until the lift these surfaces sit on has stopped moving: standing on
    // a surface whose height is still being worked out is standing on a moving
    // floor. See DATUM_STEADY.
    if (this.datumSteady < DATUM_STEADY) return null;
    const near = this.nearby(x, z);
    if (!near.length) return null;
    this._ray.set(this._rayFrom.set(x, ceiling, z), this._down);
    this._ray.far = drop;
    let best = null;
    for (const hit of this._ray.intersectObjects(near, true)) {
      if (hit.point.y > ceiling) continue;
      if (best === null || hit.point.y > best) best = hit.point.y;
    }
    return best;
  }

  /**
   * Something solid between a point and a step in a direction.
   *
   * Returns how far along the step it is and which way its face points, or
   * null. The direction must be normalised; `distance` is how far you are
   * about to move plus the width you take up.
   *
   * Cast at two heights rather than one: a single waist-high ray walks through
   * a railing and over a parapet, and the two together are what stops a wall
   * from being a thing you notice only after you are inside it.
   */
  wallAt(x, y, z, dx, dz, distance) {
    const near = this.nearby(x, z, distance);
    if (!near.length) return null;
    let best = null;
    for (const lift of WALL_HEIGHTS_M) {
      this._ray.set(this._rayFrom.set(x, y + lift, z), this._along.set(dx, 0, dz));
      this._ray.far = distance;
      for (const hit of this._ray.intersectObjects(near, true)) {
        if (best !== null && hit.distance >= best.distance) continue;
        // A face pointing the same way we are travelling is the back of
        // something we are already past; only a face turned towards us stops
        // us. Without this, leaving a shell you were spawned inside is
        // impossible.
        const normal = hit.face
          ? this._normal.copy(hit.face.normal)
            .transformDirection(hit.object.matrixWorld)
          : null;
        if (normal && normal.x * dx + normal.z * dz > 0) continue;
        best = { distance: hit.distance, nx: normal?.x ?? -dx, nz: normal?.z ?? -dz };
      }
    }
    return best;
  }

  /** Is this patch of ground already drawn as photogrammetry? */
  covers(x, z) {
    if (!this.coverage.size) return false;
    const n = Math.pow(2, COVER_ZOOM);
    const norm = this.frame.worldToNorm(x, z);
    return this.coverage.has(`${COVER_ZOOM}/${Math.floor(norm.nx * n)}/${Math.floor(norm.ny * n)}`);
  }

  /**
   * Walk the tileset, refining while a tile would show too much error. Standard
   * 3D Tiles traversal: a tile's transform multiplies down the tree, `ADD`
   * refinement draws parent and child, `REPLACE` draws the child instead.
   *
   * Returns whether everything this subtree wants to draw is actually loaded.
   * That answer is the whole of the fix for 3D that vanishes and comes back: a
   * REPLACE parent used to stop being drawn the moment the error test said
   * "refine", which is long before any of its children have arrived. So the
   * ground under a city dropped out, stayed out for as long as the download
   * took, and came back the instant you moved far enough for the test to flip
   * the other way — flying towards a city made it blink. A parent is only let
   * go now once the tiles that replace it are really there.
   */
  traverse(tile, parentTransform, cameraEcef, screenHeight, fov, depth) {
    // The return value means "everything this subtree wants to draw is drawn",
    // and a REPLACE parent stops drawing itself the moment its children all say
    // yes. So every early exit that answers `true` is a parent dropped over
    // ground nobody drew — a hole exactly the shape of one tile.
    //
    // There were four of them: past the depth cap, an unreadable bounding
    // volume, past the render distance, and no content. The first two are
    // "I gave up here", which is the opposite of "I covered this", and they are
    // why whole blocks of the city are missing with a flat plate underneath.
    // They answer `false`, so the coarse parent keeps drawing — which is the
    // rule the rest of this function already follows. Past the render distance
    // is different, and says why below.
    if (!tile) return true;
    // And the cap itself was far too shallow. Depth counts tiles *and* the hops
    // between the tilesets they are spread across, and Google's tree at street
    // level is deeper than twenty-four of those combined, so the cap was being
    // hit in ordinary play rather than as the runaway guard it is meant to be.
    if (depth > MAX_DEPTH) return false;

    const transform = tile.transform
      ? new THREE.Matrix4().fromArray(tile.transform).premultiply(parentTransform)
      : parentTransform.clone();

    const sphere = boundingSphereOf(tile.boundingVolume);
    if (!sphere) return false;

    const centre = new THREE.Vector3(sphere.x, sphere.y, sphere.z).applyMatrix4(transform);
    const distance = Math.max(1, centre.distanceTo(cameraEcef) - sphere.radius);

    // Beyond the render distance there is no point even considering it, and it
    // counts as covered: the ordinary ground is drawn out there instead —
    // `coverage` only marks what this layer actually drew, so the quadtree
    // never steps aside for it.
    //
    // It answered "not covered" for a while, so that a parent straddling the
    // edge would not be dropped over the half nobody drew. But every parent
    // near the top of Google's tree straddles it: one child is the city you
    // are over and another is sixty kilometres off. So the coarsest tiles were
    // never released, and the city drew its blurred top-level mesh over the
    // detailed one — a flat olive plate at about the height of an average
    // roof, with only the tallest towers poking out of it, measured over
    // Manhattan with every wanted tile loaded.
    const reach = settings.get('renderDistanceKm') * 1000;
    if (distance > reach) return true;

    const error = screenSpaceError(tile.geometricError ?? 0, distance, screenHeight, fov);
    const wantsChildren = error > this.budget.sse && Array.isArray(tile.children) && tile.children.length > 0;

    const uri = tile.content?.uri ?? tile.content?.url;
    const isTileset = uri && /\.json(\?|$)/i.test(uri);

    if (uri && isTileset) {
      // A child tileset: fetch it and splice it in where it belongs.
      const child = this.tilesets.get(uri);
      if (child) {
        if (child.asset?.copyright) this.copyrights.add(child.asset.copyright);
        return this.traverse(child.root, transform, cameraEcef, screenHeight, fov, depth + 1);
      }
      this.requestTileset(uri);
      return false;
    }

    if (wantsChildren) {
      let ready = true;
      for (const child of tile.children) {
        if (!this.traverse(child, transform, cameraEcef, screenHeight, fov, depth + 1)) ready = false;
      }
      // The children cover this tile and they are all here, so it can go.
      if (tile.refine !== 'ADD' && ready) return true;
      // Otherwise fall through and keep drawing this one as well — either
      // because ADD refinement says to, or because the replacement has not
      // arrived and coarse ground beats no ground.
    }

    if (!uri) return true;
    this.visible.add(uri);
    if (this.loaded.has(uri)) return true;
    this.want(uri, transform, centre);
    return false;
  }

  /**
   * Note that a piece of content is wanted, and how badly.
   *
   * Ordering is by distance from the camera with the ground you are facing
   * counted nearer than the ground behind you, so the city builds outwards
   * from under your feet in the direction you are going.
   */
  want(uri, transform, centreEcef) {
    if (this.pending.has(uri)) return;
    const local = this._matrix2.copy(centreEcef).applyMatrix4(this._ecefToLocal);
    const dx = local.x - this._camX;
    const dz = local.z - this._camZ;
    const len = Math.hypot(dx, dz);
    const facing = len < 1 ? 1 : (dx * this._viewX + dz * this._viewZ) / len;
    this.wanted.push({ uri, transform, order: len * (1.6 - facing * 0.6) });
  }

  requestTileset(uri) {
    const slots = this.budget.tilesets ?? this.budget.active;
    if (this.pending.has(uri) || this.resting(uri) || this.activeTilesets >= slots) return;
    this.pending.add(uri);
    this.activeTilesets++;
    fetch(this.absolute(uri), { headers: this.headers() })
      .then((response) => {
        if (!response.ok) throw new Error(`tileset ${response.status}`);
        return response.json();
      })
      .then((json) => {
        // A child tileset's contents are relative to *that* tileset, not to the
        // root. Resolving them against the root works for Google, whose URIs are
        // absolute paths, and is wrong for anything that uses relative ones —
        // including ion's own OSM Buildings, which this offers in the settings.
        // Fixing it here means everything downstream sees absolute URIs.
        rebase(json.root, this.absolute(uri));
        this.tilesets.set(uri, json);
        this.refused.delete(uri);
        if (json.asset?.copyright) this.copyrights.add(json.asset.copyright);
      })
      .catch(() => {
        this.stats.failed++;
        this.refused.set(uri, performance.now());
      })
      .finally(() => {
        this.pending.delete(uri);
        this.activeTilesets = Math.max(0, this.activeTilesets - 1);
      });
  }

  requestContent(uri, transform) {
    if (this.pending.has(uri) || this.resting(uri) || this.active >= this.budget.active) return;
    this.pending.add(uri);
    this.active++;

    /**
     * Release the slot when the request settles, and only then.
     *
     * It used to be released fifty milliseconds after the request *started*,
     * on the reasoning that the loader's callbacks are asynchronous and a slot
     * must not leak if one never fires. That does prevent the leak, and it also
     * removes the limit: four slots recycled every fifty milliseconds is eighty
     * requests a second with no ceiling on how many are in flight at once. The
     * `pending` mark went with it, so a tile still downloading no longer
     * counted as asked for and was asked for again on the very next frame, and
     * again on the one after that. The browser's handful of connections to the
     * host then filled with copies of tiles that were already arriving, and the
     * tiles you did not have yet queued behind them. That is the download that
     * takes for ever, and it gets worse the more of the city you can see.
     *
     * GLTFLoader calls exactly one of onLoad or onError, so settling on both is
     * the honest release. The timer stays as what it was meant to be — a net
     * under a request that never answers at all — at a length a real tile on a
     * real connection can finish inside.
     */
    let settled = false;
    const release = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.pending.delete(uri);
      this.active = Math.max(0, this.active - 1);
    };
    const timer = setTimeout(release, CONTENT_TIMEOUT_MS);

    this.loader.load(
      this.absolute(uri),
      (gltf) => {
        const object = gltf.scene;
        // 3D Tiles content is Z-up in the tile's frame; glTF is Y-up. Undo that,
        // apply the tile's own transform, then bring ECEF into the local frame.
        object.matrixAutoUpdate = false;
        object.matrix
          .makeRotationX(Math.PI / 2)
          .premultiply(transform)
          .premultiply(this._ecefToLocal);
        object.matrixWorldNeedsUpdate = true;
        object.traverse((node) => {
          if (node.isMesh) {
            node.frustumCulled = true;
            // A mesh with several primitive groups carries an array here, which
            // dispose() has always known about and this did not: assigning
            // `side` to the array set a property on the array and sharpened
            // nothing at all.
            for (const material of asMaterials(node.material)) {
              material.side = THREE.FrontSide;
              this.sharpen(material);
              this.wetten(material);
            }
          }
        });
        this.group.add(object);
        this.loaded.set(uri, { object, used: performance.now() });
        this.churn++;
        this.refused.delete(uri);
        if (gltf.parser?.json?.asset?.copyright) {
          this.copyrights.add(gltf.parser.json.asset.copyright);
        }
        release();
      },
      undefined,
      () => {
        this.stats.failed++;
        this.refused.set(uri, performance.now());
        release();
      },
    );
  }

  /**
   * Shade the scan's water as water.
   *
   * Photogrammetry cannot reconstruct water: it moves between the photographs
   * and mirrors the sky, so what comes back is a flat sheet at the waterline
   * textured from whichever frames matched worst — dull grey, often darker
   * than the ground either side. Over Manhattan the East River came out as a
   * grey slab beside the photographed Hudson, and with the scan drawn the
   * game's own water, which knows how to look like water, is never seen.
   *
   * So the scan's surfaces at sea level get the same treatment the ground's
   * sea does (shaders.js, the water block): the sky the surface reflects,
   * which grows towards a grazing angle, and the sun's path across it. The
   * photograph stays underneath, taken most of the way to the teal the scan
   * gets right where it gets it right, so a river is one water and not a
   * patchwork of its tiles. Where the water is comes from the ground's own
   * heights (updateWaterMap), not from the picture; land, and anything more
   * than a few metres up — bridges, piers — is untouched.
   */
  wetten(material) {
    const shared = this.shared;
    if (!shared || material.userData.wet) return;
    material.userData.wet = true;
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uFogColor = shared.uFogColor;
      shader.uniforms.uSunDir = shared.uSunDir;
      shader.uniforms.uSunColor = shared.uSunColor;
      shader.uniforms.uNight = shared.uNight;
      Object.assign(shader.uniforms, this.water.uniforms);
      // Curved with the ground under it. See bendShader.
      bendShader(shader, shared);
      // Players' shadows fall on the scanned streets and walls too.
      receivePlayerShadows(shader, shared);
      shader.vertexShader = `varying vec3 vTgWorld;\n${shader.vertexShader}`.replace(
        '#include <project_vertex>',
        '#include <project_vertex>\n  vTgWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;',
      );
      shader.fragmentShader = `${WATER_GLSL}\n${shader.fragmentShader}`.replace(
        '#include <opaque_fragment>',
        'outgoingLight = tgWater(outgoingLight);\n  #include <opaque_fragment>',
      );
      // And with Best graphics on, the ground's own light, haze and waves.
      if (shared.uWaves) {
        Object.assign(shader.uniforms, waterUniforms(shared));
        shader.fragmentShader = `${whenBest(WATER_LIGHT_GLSL, 'water')}${shader.fragmentShader}`;
      }
      inTheSameAir(shader, shared, { photograph: Boolean(material.isMeshBasicMaterial) });
    };
    material.customProgramCacheKey = () => 'tiles3d-wet';
    wearLook(material);
    material.needsUpdate = true;
  }

  /** How sharply textures may be sampled here: the preset, within the hardware. */
  get anisotropy() {
    const wanted = settings.preset().anisotropy ?? 1;
    const most = this.renderer?.capabilities?.getMaxAnisotropy?.() ?? 1;
    return Math.max(1, Math.min(wanted, most));
  }

  /**
   * Sample this material's textures the way the ground textures are sampled.
   *
   * Nothing set anisotropy on photogrammetry, so every one of these textures
   * was sampled at 1 while the flat imagery beside it used 8 or 16 and the
   * hardware offered 16. Measured, on a live tileset: eight textures loaded,
   * eight of them at anisotropy 1.
   *
   * At 1 the GPU picks its mip level from the *larger* of the two on-screen
   * derivatives, so a surface seen at a slant is sampled from a mip chosen for
   * its stretched axis — several levels coarser than the axis you are actually
   * reading. Standing in a street, almost every surface is at a slant: the road
   * underfoot, the pavement, every facade running away from you. That is why
   * the minimap looked sharper than the world it is a map of. The minimap is
   * drawn flat, face-on, at one texel per pixel, and never pays this at all.
   */
  sharpen(material) {
    const level = this.anisotropy;
    for (const slot of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap']) {
      const texture = material[slot];
      if (!texture || texture.anisotropy === level) continue;
      texture.anisotropy = level;
      // Sampler state is set when the texture is uploaded, so a texture that
      // has already been to the GPU needs telling.
      texture.needsUpdate = true;
    }
  }

  /**
   * Is this one still sitting out its rest after a refusal?
   *
   * The wait is dropped as it expires, so the map holds only what has refused
   * recently rather than growing for the length of the session.
   */
  resting(uri) {
    const at = this.refused.get(uri);
    if (at === undefined) return false;
    if (performance.now() - at < REFUSAL_REST_MS) return true;
    this.refused.delete(uri);
    return false;
  }

  dispose(uri, entry) {
    this.group.remove(entry.object);
    entry.object.traverse((node) => {
      if (node.isMesh) {
        node.geometry?.dispose();
        const material = node.material;
        if (Array.isArray(material)) material.forEach((m) => m.dispose());
        else material?.dispose();
      }
    });
    this.loaded.delete(uri);
    this.churn++;
  }

  clear() {
    for (const [uri, entry] of [...this.loaded]) this.dispose(uri, entry);
    this.loaded.clear();
    this.churn++;
  }

  /**
   * The provider or its credential changed under us. Everything cached belongs
   * to the old account — the session token, the bearer, the tiles themselves —
   * so it all goes, and the next frame connects again from scratch. Without
   * this a failed Google attempt would leave the state stuck at `error` and a
   * later Cesium token would never be tried.
   */
  reconfigure() {
    this.clear();
    this.tilesets.clear();
    // A new account may well be allowed what the old one was refused.
    this.refused.clear();
    this.copyrights.clear();
    this.root = null;
    this.session = '';
    this.bearer = '';
    this.base = '';
    this.error = '';
    this.state = 'idle';
    this.stats.failed = 0;
    this._connectedAs = '';
    this.loader.setRequestHeader({});
  }

  /** One line for the status readout. */
  status() {
    if (this.provider === 'off') return '';
    if (this.state === 'needs-key') {
      return this.provider === 'cesium'
        ? 'photorealistic 3D: Cesium token required'
        : 'photorealistic 3D: Google key required';
    }
    if (this.state === 'error') return `photorealistic 3D: ${this.error}`;
    if (this.state === 'loading') return 'photorealistic 3D: connecting';
    return `photorealistic 3D: ${this.stats.drawn} tiles`;
  }
}

/** Cesium's attributions arrive as HTML; the status line wants words. */
function stripTags(html) {
  return String(html).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}
