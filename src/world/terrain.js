import * as THREE from '../../vendor/three/three.module.js';
import { clamp } from '../core/math.js';
import { EDGE_SECTORS } from './edgeWall.js';
import { settings } from '../core/settings.js';
import { cacheRoom } from '../core/deviceTier.js';
import { BODY } from '../geo/bodies.js';
import { WORLD_RADIUS, wrapTileX } from '../geo/mercator.js';
import { Square, nameOf, parentOf } from '../geo/square.js';
import { ROUGH_M, heightPrice } from '../tiles/elevation.js';
import { GroundPass } from './groundPass.js';
import { squareUniforms } from './shaders.js';
import { outfit, shape, stand, strip, surfaceAt, walkOf, work } from './squareMesh.js';
import { zoomCeiling } from '../tiles/providers.js';

/**
 * Terrain: a mercator quadtree streamed around the camera.
 *
 * Each frame we walk down from a handful of coarse root tiles, subdividing while
 * a tile is closer than `lodFactor` times its own width, and draw the leaves.
 * Leaves carry a grid mesh with a dropped skirt around the edge, which hides the
 * one-pixel cracks where two different LODs meet without needing stitched index
 * buffers.
 *
 * Everything that could stutter is budgeted: mesh building has a millisecond
 * allowance per frame, texture loads are prioritised by distance and cancelled
 * when they stop being wanted, and a tile with no texture yet borrows its
 * parent's rather than popping in as a hole.
 */

/**
 * Ceiling on how many tiles one frame may draw, per graphics preset.
 *
 * It is a safety rail rather than a budget: the walk is ordered by distance, so
 * hitting it drops the farthest ground, and dropping ground leaves a hole. The
 * numbers are high enough that a normal view never reaches them and low enough
 * that a pathological one cannot lock the machine up.
 */
/**
 * The sea's surface. Only Earth has one: everywhere else nought is just the
 * datum the body's maps are measured from, and the ground below it — most of
 * Mars's northern plains, the floor of every lunar basin — is dry ground at
 * its real height, so nothing is clamped.
 */
const SEA_LEVEL = BODY.water ? 0 : -Infinity;
/**
 * The world's radius, for the geometric horizon. Earth's mean radius on Earth
 * — the horizon is a sphere question, and the mean is the sphere — and the
 * body's own everywhere else, where a small world's horizon is close.
 */
const EARTH_RADIUS_M = WORLD_RADIUS === 6378137 ? 6371000 : WORLD_RADIUS;
/**
 * How much further than the render distance a built tile is kept before it may
 * be thrown away. Turning round used to mean rebuilding everything behind you
 * from nothing; a half again of margin means the ground you just flew over is
 * still there when you come back to it.
 */
const KEEP_FACTOR = 1.5;
/**
 * How much further than the level-of-detail line a square splits, everywhere.
 * See splitScale: this is what the ground straight ahead always had.
 */
const SPLIT_REACH = 1.25;
/** How much further distant mode reaches than the render distance proper. */
/**
 * The most tiles one frame will rebuild for being plainly wrong rather than
 * merely out of date. High enough that arriving somewhere new sorts itself out
 * within a second or two, low enough that it cannot stall a frame outright.
 */
const REBUILD_CEILING = 48;
/**
 * And for how long, in milliseconds. That many took a slow machine a sixth of a second, in
 * which nothing moved and the last of them was no sooner right than it is this way, a few
 * to a frame with the nearest first. A fast one is through all of them before this is up.
 */
const REPAIR_MS = 20;
/**
 * The two sides of the split threshold, as fractions of it.
 *
 * Twelve per cent apart, which at any zoom is a comfortable few metres of
 * camera movement — far more than a frame's worth of jitter and far less than
 * a deliberate approach.
 */
/**
 * How many coarse stand-ins may be rebuilt in one frame.
 *
 * Refreshing a stale stand-in is the cheapest rebuild there is *per pixel
 * covered*, and that is exactly why it has to be rationed. A stand-in four
 * levels up is a ten-kilometre mesh; while the elevation under it is still
 * arriving it is marked stale again every frame, and every leaf that falls
 * back to it asks for it to be rebuilt. Left alone, a handful of those ate
 * the entire frame's build allowance, every frame, and the leaves that would
 * have replaced them never got built at all — so a zoom-12 stand-in stayed on
 * screen beside zoom-18 leaves that had managed to squeeze through. Six levels
 * of texel density side by side is the patchwork.
 */
const STANDIN_REFRESHES = 2;
/**
 * How small the square under your feet may get before the walk stops refining
 * it for its own sake rather than for its photograph.
 *
 * The mesh you stand on has to be right even where no imagery has arrived, so
 * a square the camera is inside is allowed to split whatever its photograph is
 * doing. Unbounded that is not an exemption, it is the runaway: you are inside
 * a square at every level of the tree, so "near" is true all the way down.
 * Sixty-four metres across is a metre and a half between vertices at the grids
 * used here — finer than standing on it can tell.
 */
const NEAR_GEOMETRY_M = 64;

/** How far the ground has to move under a square before it is rebuilt. */
const MOVED_MIN_M = 0.25;
/**
 * How far the ground has to move on *screen* before redrawing it is worth a
 * visible move, in radians.
 *
 * Half a metre was the whole rule, and half a metre is fifty pixels under your
 * feet and a twentieth of one on the horizon. So every rung of the elevation
 * pyramid landing anywhere in view redrew ground five kilometres away that
 * nobody could have told had changed — and each redraw is a walk, and a walk
 * you can see is the ground moving.
 *
 * Two thousandths of a radian is about two pixels on an ordinary screen and
 * four on a very tall one. Floored at a quarter of a metre, which is under
 * what the elevation sources themselves resolve.
 */
const MOVED_MIN_RAD = 0.002;
/**
 * How often a square is asked whether its ground has moved, in milliseconds.
 *
 * Any elevation tile landing anywhere bumps the version, and while you are
 * flying that is several a second, so the question was being asked of every
 * square every frame. The answer is written down now and only looked up again
 * where heights have come or gone (see lookUnder), but how far is far enough to
 * matter is measured from where you are, and that is always changing.
 *
 * A quarter of a second late is not late. A square that has gone stale is
 * rebuilt and then walks to its new height over a third of a second anyway, so
 * the delay is inside the animation that was always going to happen.
 */
const MOVED_CHECK_MS = 250;

/**
 * How far over the tile cap the walk may go before it gives up and leaves a
 * hole after all.
 *
 * Past the cap the walk stops splitting, so each square it still has to reach
 * costs one draw rather than a whole subtree — see visit. That overshoot is
 * bounded by the shape of the walk at about two fifths of the cap, so twice it
 * is a ceiling nothing normal reaches. It exists only so that a pathological
 * frame cannot run away, and at that point one frame over budget really is
 * better than a grey wall through the middle of the world.
 */
const HOLE_RATHER_THAN_STALL = 2;
/**
 * How far around you the ground is built regardless of where you are looking.
 *
 * Terminal velocity is 78 m/s and a mesh takes a moment to arrive, so a couple
 * of hundred metres covers anywhere you can reach before it does. It costs one
 * chain of tiles down to the leaf plus its neighbours — a handful — because
 * every level of the quadtree has only a few tiles this close.
 */
/**
 * How long a tile takes to walk to its new height, in seconds, and how far it
 * has to move to be worth walking at all.
 *
 * A third of a second is long enough that nothing snaps and short enough that
 * the ground is never visibly wrong — you are looking at land that is a metre
 * out for a fifth of a second, which is under the threshold at which anyone
 * notices a hill is the wrong height, and well over the one at which they
 * notice it jumped.
 *
 * The floor is there because most rebuilds are for a fresh photograph rather
 * than fresh relief: without it every one of those would start a morph with
 * nothing to morph.
 */
const MORPH_SECONDS = 0.33;
const MORPH_MIN_M = 0.05;

const FLOOR_REACH = 250;
const LOD_HYSTERESIS_IN = 0.88;
const LOD_HYSTERESIS_OUT = 1.12;

/**
 * The lowest and highest ground there is, for a square whose own nobody knows.
 * As far as that goes, any square in the direction you are looking could be in
 * view, however far above it or below it you are.
 */
const LOWEST_M = -200;
const HIGHEST_M = 6000;

/**
 * How much later a square's photograph is fetched for being out of view, above
 * you or below. It is kept ready for when you look up or down, and what you are
 * looking at now comes first.
 */
const OUT_OF_VIEW = 4;

/** How many squares over its limit the cache may be before any are thrown out: a few at once is one sort, not one each. */
const IN_LOTS_OF = 24;
/** How often what nobody has gone near for a while is let go of, in frames. */
const FORGET_EVERY = 600;

function squircle(dx, dz) {
  const ax = Math.abs(dx);
  const az = Math.abs(dz);
  const r = Math.hypot(ax, az);
  if (r < 1e-6) return 1;
  const c = ax / r;
  const s = az / r;
  return 1 / Math.pow(c * c * c * c + s * s * s * s, 0.25);
}

/** That, for the middle of each sector of the wall that closes the world off. */
const SECTOR_REACH = Float64Array.from({ length: EDGE_SECTORS }, (_, i) => {
  const theta = ((i + 0.5) / EDGE_SECTORS) * Math.PI * 2;
  return squircle(Math.sin(theta), -Math.cos(theta));
});

export class Terrain {
  constructor({ scene, frame, streamer, elevation, shared }) {
    this.scene = scene;
    this.frame = frame;
    this.streamer = streamer;
    this.elevation = elevation;
    // Heights that only make good ground better wait for the photographs.
    this.elevation.photos = streamer;
    this.shared = shared;

    this.group = new THREE.Group();
    this.group.name = 'terrain';
    this.group.matrixAutoUpdate = false;
    scene.add(this.group);

    this.nodes = new Map();
    /** The square that is the whole world, and through it every one there is. See geo/square.js. */
    this.globe = null;
    /** Tile keys currently drawn as four children rather than as themselves. */
    this.split = new Set();
    this.drawn = [];
    /** Squares in the direction you are looking and out of view above you or below. See keepWarm. */
    this.unseen = [];
    /** What draws them. Made with the first square. */
    this.pass = null;
    /** Where the surveyed woods are, if anything here knows: a Woodland. */
    this.woods = null;
    this.serial = 0;
    /** Those on their way to a new height. See settleHeights. */
    this.walking = new Set();
    this.frustum = new THREE.Frustum();
    this.projScreenMatrix = new THREE.Matrix4();
    this.stats = { drawn: 0, built: 0, nodes: 0, baseZoom: 0, maxZoom: 0 };
    // Scratch for drawnY, so reading the floor allocates nothing per frame.
    this._triA = new THREE.Vector3();
    this._triB = new THREE.Vector3();
    this._triC = new THREE.Vector3();
    this._bary = new THREE.Vector3();
    this._hitLocal = new THREE.Vector3();
    this.wantedElevationZoom = 6;
    this.coverZoom = 0;

    this._box = new THREE.Box3();
    this._vecA = new THREE.Vector3();
    this._range = { lo: 0, hi: 0 };
    this._span = { lo: 0, hi: 0 };
    this._photo = {};
    this._walk = { moved: 0, lo: 0, hi: 0 };
    this._norm = { nx: 0, ny: 0 };
    this._world = { x: 0, z: 0 };
    this._cover = null;
    this._roots = null;
    this._geo = { lat: 0, lon: 0 };
    /**
     * Optional test for "have I been here before", used by distant mode. Set by
     * the game; left null the quadtree simply stops at the render distance.
     */
    this.explored = null;
    /**
     * How far ground actually reaches, by compass sector, in metres. Measured
     * during the walk so the wall that closes the world off can sit on the
     * real edge rather than on the setting. See `EdgeWall`.
     */
    this.edgeProfile = new Float32Array(EDGE_SECTORS);
    /**
     * Optional test for "is this ground already drawn as photogrammetry".
     * Set by the game when the 3D tileset is connected; left null the quadtree
     * draws everything, which is what it should do when there is no 3D at all.
     */
    this.covered3d = null;
  }

  get gridSize() {
    const preset = settings.preset();
    // The detail dial scales the mesh with everything else, so one control
    // does the whole job rather than three that have to be kept in step.
    const detail = clamp(settings.get('detailLimit') / 100, 0.25, 1);
    return clamp(Math.round(preset.tileGridSize * settings.get('meshDetail') * detail), 5, 65);
  }

  /**
   * The mesh grid for one tile, which cannot usefully be finer than the
   * elevation under it.
   *
   * Every tile used to get the same grid whatever its size. A zoom-22 tile is
   * about six and a half metres across and the finest elevation anyone serves
   * is zoom 14, whose samples are about six and a half metres apart — so that
   * tile spans *one* sample, and a 33 by 33 grid on it is 1,089 vertices all
   * interpolating between the same two numbers. It cannot be anything but flat,
   * and it costs a thousand vertices to say so. Standing in Grindelwald the
   * ground within thirty metres is drawn at zooms 20 to 22, which is the ground
   * you are looking at hardest.
   *
   * So the grid follows the data: 256 samples per elevation tile, halving with
   * every zoom past the elevation's own. Taken from the provider's maximum
   * rather than from what happens to be loaded here, so every tile at a given
   * zoom gets the same grid and neighbours cannot crack against each other.
   *
   * This does not make the ground less flat — there is no data at that spacing
   * to be had, and inventing some is the one thing this project will not do.
   * It stops paying a thousand vertices for the flatness.
   */
  gridFor(tile) {
    const grid = this.gridSize;
    const elevMax = this.elevation?.maxZoom;
    if (!Number.isFinite(elevMax)) return grid;
    const across = 256 * Math.pow(2, elevMax - tile.z);
    if (!(across < grid - 1)) return grid;
    return clamp(Math.round(across) + 1, 5, grid);
  }

  /** How aggressively tiles subdivide; derived from the graphics preset. */
  get lodFactor() {
    return 4.6 / settings.preset().sseThreshold;
  }

  /**
   * Ground height (metres, sea clamped) at a normalised mercator point.
   *
   * The clamp is why the Dead Sea shore reads 0 m here and is -430 m in life,
   * and it is a decision rather than an oversight. AWS Terrain Tiles carry
   * bathymetry: without the clamp the ocean stops being a surface and becomes
   * a canyon, kilometres deep, with the sea shading — which keys off ground at
   * or under sea level — draped down the inside of it. Checked against known
   * heights, everything above the waterline is right: Mont Blanc 4,778 against
   * 4,808, Aranjuez 499 against 494, Amsterdam 5 against 2. Only ground below
   * it is flattened.
   *
   * Undoing it properly needs to tell land below sea level from sea, at the
   * resolution the ground is built at. There is no such source here. The water
   * probe classifies imagery on a 32x32 mask per zoom-6 tile — kilometres to a
   * cell, loaded only where something has asked — so a misread over open water
   * would drop that square to its bathymetric depth and put a hole in the sea.
   * A wrong hole in every ocean is a worse trade than a flat floor in the half
   * dozen basins this affects: the Jordan Rift, Death Valley, Turfan, Qattara,
   * the Caspian depression, the Salton Sea.
   */
  heightAtNorm(nx, ny) {
    return Math.max(SEA_LEVEL, this.elevation.sampleNorm(nx, ny));
  }

  /** Ground height at a world-space XZ position. */
  heightAt(x, z) {
    this.frame.worldToNorm(x, z, this._norm);
    return this.heightAtNorm(this._norm.nx, this._norm.ny);
  }

  /**
   * Raw ground height including bathymetry, so water depth can be measured.
   * Where there is no sea there is no bed under one: infinitely far up, so
   * nothing is ever deep enough to swim in.
   */
  bedAt(x, z) {
    if (!BODY.water) return Infinity;
    this.frame.worldToNorm(x, z, this._norm);
    return this.elevation.sampleNorm(this._norm.nx, this._norm.ny);
  }

  /** True when real elevation has arrived for this spot. */
  /**
   * Bumped every time a new elevation tile lands.
   *
   * Anything that stands things *on* the ground watches this. Before the relief
   * for a square has arrived, every height there reads back as exactly sea
   * level and `hasElevationAt` is false — so a wood that OpenStreetMap has
   * mapped is dropped rather than planted, and a building is founded at zero.
   * Neither is retried on its own, because nothing about the wood or the
   * building changed; what changed was the ground under them.
   */
  get elevationVersion() {
    return this.elevation?.version ?? 0;
  }

  hasElevationAt(x, z) {
    this.frame.worldToNorm(x, z, this._norm);
    return this.elevation.hasDataAt(this._norm.nx, this._norm.ny);
  }

  /** Finest elevation zoom with real data at a world position, or -1. */
  elevationZoomAt(x, z) {
    this.frame.worldToNorm(x, z, this._norm);
    return this.elevation.zoomAt(this._norm.nx, this._norm.ny);
  }

  /** True when this spot is open water (DEM at or below sea level). */
  isWaterAt(x, z) {
    this.frame.worldToNorm(x, z, this._norm);
    // Ground nobody has measured yet reads back as exactly sea level, and
    // exactly sea level is not the same as being *at* sea. Without this guard
    // every arrival is at sea for as long as the DEM takes to land — and
    // since the probe rings around you read zero too, it is not merely at sea
    // but "open ocean", in the middle of Australia, seven hundred metres up.
    if (!this.elevation.hasDataAt(this._norm.nx, this._norm.ny)) return false;
    return this.elevation.sampleNorm(this._norm.nx, this._norm.ny) <= SEA_LEVEL;
  }

  /** Surface normal at a world position, from finite differences. */
  normalAt(x, z, out = new THREE.Vector3()) {
    const d = 2;
    const hl = this.heightAt(x - d, z);
    const hr = this.heightAt(x + d, z);
    const hu = this.heightAt(x, z - d);
    const hd = this.heightAt(x, z + d);
    return out.set(hl - hr, 2 * d, hu - hd).normalize();
  }

  /** Throw everything away — used when the local frame re-anchors. */
  rebase() {
    for (const node of this.nodes.values()) this.disposeNode(node);
    this.nodes.clear();
    this.split.clear();
    this.drawn.length = 0;
  }

  /**
   * Every square is built from the wrong numbers now, but every square is still
   * in the right place.
   *
   * Changing the mesh detail, the graphics tier or the elevation provider used
   * to call `rebase`, which throws the whole world away — and throwing it away
   * is what makes changing a setting cost a second of your life. Nothing is
   * left for `draw` to fall back on: no mesh to keep showing, no ancestor to
   * stand in, no cover tile to grow. So it takes the last branch and builds
   * anyway, over budget, for as many squares as are on screen. Measured over
   * the Black Forest, one step of the graphics setting rebuilt 497 meshes
   * inside one second, which is the hang.
   *
   * A mesh built from the wrong grid is still a mesh: it is at the right
   * height, in the right place, wearing the right photograph, and only its
   * resolution is stale. So they are marked instead of destroyed. `draw`
   * already knows what to do with a square marked dirty — rebuild it when the
   * frame can afford one, and keep drawing the old one until then — so the
   * world stays whole on screen and sharpens over the next few seconds
   * instead of vanishing and coming back.
   *
   * `rebase` proper still destroys, and has to: an origin move changes what
   * the coordinates mean, and a lost WebGL context has already destroyed them.
   */
  resettle() {
    for (const node of this.nodes.values()) node.dirty = true;
  }

  /**
   * @param {THREE.Camera} camera  what the ground is built *for*: distance,
   *   level of detail, which square is asked for first.
   * @param {number} budgetMs
   * @param {THREE.Camera} [viewCamera]  what the ground is *seen* through, if
   *   that is something else. Only the frustum comes from this one.
   */
  update(camera, budgetMs, viewCamera = camera) {
    this.settleHeights();
    const preset = settings.preset();
    // The ground always sharpens as far as the provider will actually serve
    // here. The setting is a ceiling you may lower, not a target — there is no
    // tick to forget to turn on any more — and the detail dial scales it down
    // with everything else when the frame rate is short.
    const detail = clamp(settings.get('detailLimit') / 100, 0.25, 1);
    // The setting's last notch means no ceiling at all, which is where it sits
    // by default: every fixed number here has been wrong in turn — nineteen,
    // then twenty, then the deepest a provider declared — and the two things
    // that can actually answer are the provider refusing and the photographs
    // themselves stopping getting sharper. Both are measured; neither needs
    // updating when somebody flies a city better.
    const ceiling = zoomCeiling(settings.get('maxTileZoom')) - Math.round((1 - detail) * 4);
    const maxZoom = Math.min(ceiling, this.streamer.maxUsefulZoom);
    // Uses eyeAboveGround, which is set from the camera below; on the very
    // first frame it is undefined and the setting stands, which is right.
    this.eyeAboveGround = Math.max(0, camera.position.y - this.heightAt(camera.position.x, camera.position.z));
    const renderDistance = this.renderDistance;
    // Distant mode: keep drawing past the render distance, but only over
    // country you have already flown across. Ground you have never seen stops
    // at the edge as it always did, so the setting cannot quietly double what
    // an unexplored world costs to stream.
    // Two distances, because they cost completely different things. The near
    // one is ground drawn anywhere and every kilometre of it has to be
    // fetched; the far one only applies where the explored map says you have
    // already been, so those tiles are cached and the cost is drawing. That is
    // why one stops at 64 km and the other can run to 1024.
    this.farDistance =
      this.explored && settings.get('distantMode')
        ? Math.max(renderDistance, settings.get('distantDistanceKm') * 1000)
        : renderDistance;
    this.keepDistance = this.farDistance * KEEP_FACTOR;
    // From the preset, which resolves 'auto' to the tier actually chosen. It
    // used to be a table here keyed on the raw setting, and 'auto' — which is
    // what everybody who has not picked by hand reads — was not one of its
    // keys, so every machine silently took the high figure. See
    // GRAPHICS_PRESETS.maxDrawnTiles.
    this.maxDrawn = settings.preset().maxDrawnTiles;
    // Which way you are facing, flattened. Ground in front of you is what you
    // are about to look at, so it is what gets built and fetched first.
    //
    // As you face now. This was smoothed over two thirds of a second when the
    // heading also decided how finely ground subdivided, so that a flick would
    // not re-cut the tree; it no longer does (see splitScale), and the lag was
    // only ever a cost here — for a second after a turn the ground you had
    // turned to was built and fetched last, as if it were behind you.
    camera.getWorldDirection(this._vecA);
    const flatLen = Math.hypot(this._vecA.x, this._vecA.z);
    if (flatLen > 1e-6 || this._viewX === undefined) {
      this._viewX = flatLen > 1e-6 ? this._vecA.x / flatLen : 0;
      this._viewZ = flatLen > 1e-6 ? this._vecA.z / flatLen : -1;
    }

    // Where the camera is, so the streamer can tell a depth learned here from
    // one learned forty kilometres away. See probeDeeper.
    this.frame.worldToNorm(camera.position.x, camera.position.z, this._norm);
    this.streamer.beginFrame(this._norm.nx, this._norm.ny);
    this.elevation.beginFrame();

    // Culled against the camera the frame is actually drawn through, which is
    // not always the one the ground is built for.
    //
    // In freecam they are different on purpose: streaming stays anchored to the
    // player so flying the camera across a country does not re-cut the whole
    // quadtree. But the frustum came from the same camera, so anything outside
    // the *player's* view was never drawn — and the freecam is usually pointed
    // at exactly that. Ground behind the player was simply not there: no mesh,
    // no hole to see it through, just the sky. Which is "in freecam the ground
    // behind me is invisible", and most of what "the ground is not holding, as
    // seen by freecam" was actually showing.
    //
    // And as it is pointed *this* frame. The camera's matrices are only brought
    // up to date when the frame is rendered, which is after this; read here
    // without refreshing them they are the last frame's. Turning, that is a
    // view cone one frame behind the one drawn through, and every square
    // swinging in on the leading side was culled for the frame it first
    // appeared in — a hole through to the haze-coloured edge of the world. A
    // fast turn at sixty frames a second is fifteen degrees a frame, a fifth
    // of the view; at the lower frame rates of High and Ultra, more. That was
    // the ground flickering into flat tan and grey slabs while turning.
    viewCamera.updateMatrixWorld();
    if (camera !== viewCamera) camera.updateMatrixWorld();
    this.projScreenMatrix.multiplyMatrices(
      viewCamera.projectionMatrix,
      viewCamera.matrixWorldInverse,
    );
    this.frustum.setFromProjectionMatrix(this.projScreenMatrix);

    const camX = camera.position.x;
    const camZ = camera.position.z;
    // Kept for draw(), which is reached through visit() and does not carry it.
    this._camX = camX;
    this._camZ = camZ;
    this._camY = camera.position.y;

    // Root zoom: the coarsest level whose tiles still comfortably cover the
    // view distance, so the recursion starts with only a few tiles.
    const worldSpan = 2 * Math.PI * this.frame.scale;
    let baseZoom = Math.floor(Math.log2(worldSpan / Math.max(this.farDistance * 2, 1000)));
    baseZoom = clamp(baseZoom, 1, Math.max(1, maxZoom - 1));
    this.stats.baseZoom = baseZoom;
    // The level a few squares of are all you can see, distant ground you have been to aside.
    this.coverZoom = Math.floor(Math.log2(worldSpan / Math.max(renderDistance * 2, 1000)));

    for (const node of this.drawn) node.mesh.visible = false;
    this.drawn.length = 0;
    this.unseen.length = 0;
    if (this.pass) this.pass.squares = this.drawn;
    // The near circle is drawn everywhere, so it is the floor. Sectors where
    // distant mode reaches further raise it as the walk finds them.
    // The floor for every sector is the squircle, not the circle, so the wall
    // that closes the edge lands on the ground's real boundary rather than
    // inside it on the diagonals.
    for (let i = 0; i < EDGE_SECTORS; i++) this.edgeProfile[i] = renderDistance * SECTOR_REACH[i];

    this.budget = { ms: budgetMs, start: performance.now(), built: 0, refreshed: 0 };

    const n = Math.pow(2, baseZoom);
    this.frame.worldToNorm(camX, camZ, this._norm);
    const rootX = Math.floor(this._norm.nx * n);
    const rootY = Math.floor(clamp(this._norm.ny, 0, 0.999999) * n);
    // Enough root tiles to cover the view circle, however big the distance is.
    const rootSize = this.frame.worldTileSize(baseZoom);
    const span = clamp(Math.ceil(this.farDistance / rootSize) + 1, 1, 6);

    // Visit nearest first so the closest ground always gets the frame's build
    // budget. Doing it in fixed quadrant order let distant tiles eat the budget,
    // which is why the ground under your feet could stay coarse while the
    // horizon looked fine.
    const roots = this.rootsRound(baseZoom, rootX, rootY, span);
    for (const root of roots) {
      root.order = this.viewDistance(
        camX + (root.dx + 0.5) * rootSize, camZ + (root.dy + 0.5) * rootSize,
        camX, camZ, Math.hypot(root.dx, root.dy) * rootSize,
      );
    }
    roots.sort((a, b) => a.order - b.order);
    for (const root of roots) {
      this.visit(root.square, camera, camX, camZ, renderDistance, maxZoom);
    }
    // And with what is left of the frame, the ones only just out of view.
    for (const square of this.unseen) this.keepWarm(square);

    // Elevation follows the camera: coarse when high up, sharpest on foot.
    const altitude = Math.max(1, camera.position.y - this.heightAt(camX, camZ));
    const elevZoom = clamp(Math.round(19 - Math.log2(altitude + 1) * 1.35), 6, this.elevation.maxZoom);
    /**
     * The elevation zoom being asked for right now.
     *
     * Published because "is the ground under me real" cannot be answered
     * against the finest zoom the field could ever hold — high up, nothing
     * finer than this is ever fetched, so waiting for it waits for ever. What
     * can be asked is whether the data here is as fine as what is currently
     * being requested for this altitude. See Game.groundIsReal.
     */
    this.wantedElevationZoom = elevZoom;
    this.elevation.ensureAround(this._norm.nx, this._norm.ny, elevZoom, this.sight());
    this.holdCoverAround(this._norm.nx, this._norm.ny, maxZoom);
    this.streamer.pump();
    // Going through everything held to see what can go is worth doing now and
    // then, not sixty times a second.
    if (this.streamer.frame % 8 === 0) this.streamer.evict();
    if (this.nodes.size > preset.textureCacheSize * cacheRoom() + IN_LOTS_OF) {
      this.evict(preset.textureCacheSize * cacheRoom(), camX, camZ);
    }
    if (this.streamer.frame % FORGET_EVERY === 0) {
      for (const { square } of roots) {
        for (let above = square.parent; above; above = above.parent) above.openedAt = this.streamer.frame;
      }
      this.globe.forget(this.streamer.frame - FORGET_EVERY);
    }

    this.stats.drawn = this.drawn.length;
    this.stats.nodes = this.nodes.size;
    this.stats.maxZoom = maxZoom;
  }

  /** How much of the world can be seen from here, and which way. See ElevationField.ensureAround. */
  sight() {
    return {
      metres: 2 * Math.PI * this.frame.scale,
      // Into the corners as well. See squircle.
      reach: this.renderDistance * 1.19,
      x: this._viewX ?? 0,
      z: this._viewZ ?? 0,
    };
  }

  /**
   * Keep a photograph of every level round you, whichever way you face.
   *
   * The cover pool holds zoom nine and coarser, and nothing else was kept for
   * ground out of view, so on a turn the ground swinging in had either its own
   * photograph or — once the cache had let the levels between go — zoom nine,
   * stretched over a square a hundred times smaller than itself until it was
   * one flat colour. That is the grey, tan and green slabs, for as long as the
   * levels between took to fetch again.
   *
   * So the three-by-three block of squares round you is asked for at every
   * level from just under the cover pool to two above the finest drawn: about
   * sixty photographs, twenty megabytes, each one asked for every frame and so
   * never evicted. Any ground within a square and a half of you at some level
   * then always has that level to stretch, which is at most two levels — four
   * times — coarser than it wants: soft for a moment rather than one colour.
   * Asked at the same price as a drawn square at the same distance, so they
   * neither jump the queue nor wait behind all of it. The ones behind you do
   * wait behind it, as everything does that is not in view.
   */
  holdCoverAround(nx, ny, maxZoom) {
    const top = Math.min(maxZoom - 2, 16);
    // The same squares for as long as you are over the same one of the smallest.
    const over = `${top} ${Math.floor(nx * 2 ** top)} ${Math.floor(ny * 2 ** top)} ${this.frame.anchorSerial}`;
    if (this._cover?.over !== over) {
      this._cover = { over, squares: [], prices: [], east: [], south: [] };
      for (let z = 10; z <= top; z++) {
        const n = 2 ** z;
        const cx = Math.floor(nx * n);
        const cy = Math.floor(clamp(ny, 0, 0.999999) * n);
        const size = this.frame.worldTileSize(z);
        for (let dy = -1; dy <= 1; dy++) {
          const y = cy + dy;
          if (y < 0 || y >= n) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const away = size * Math.max(0.5, Math.hypot(dx, dy));
            this._cover.squares.push(this.squareAt(z, wrapTileX(cx + dx, z), y));
            this._cover.prices.push((away * 1.6) / 2 ** (20 - z));
            this._cover.east.push(dx);
            this._cover.south.push(dy);
          }
        }
      }
    }
    const { squares, prices, east, south } = this._cover;
    for (let i = 0; i < squares.length; i++) {
      const behind = east[i] * this._viewX + south[i] * this._viewZ < 0;
      this.streamer.request(squares[i], behind ? prices[i] * OUT_OF_VIEW : prices[i]);
    }
  }

  /** The square that stays, for a tile that may be only its numbers. */
  squareAt(z, x, y) {
    this.globe ??= new Square(0, 0, 0);
    return this.globe.find(z, x, y);
  }

  /** The same, and where it lies in the world as that is laid out now. */
  lay(tile) {
    const square = tile instanceof Square ? tile : this.squareAt(tile.z, tile.x, tile.y);
    const { frame } = this;
    if (square.laidFor === frame.anchorSerial) return square;
    const n = 2 ** square.z;
    const at = frame.normToWorld(square.x / n, square.y / n, this._world) ?? this._world;
    square.size = frame.worldTileSize(square.z);
    square.x0 = at.x;
    square.z0 = at.z;
    square.cx = at.x + square.size / 2;
    square.cz = at.z + square.size / 2;
    square.laidFor = frame.anchorSerial;
    return square;
  }

  /** The squares the walk starts from, and how many each is from the one you are in. */
  rootsRound(z, x, y, span) {
    const round = `${z} ${x} ${y} ${span}`;
    if (this._roots?.round === round) return this._roots.list;
    const list = [];
    for (let dy = -span; dy <= span; dy++) {
      if (y + dy < 0 || y + dy >= 2 ** z) continue;
      for (let dx = -span; dx <= span; dx++) {
        list.push({ square: this.squareAt(z, wrapTileX(x + dx, z), y + dy), dx, dy, order: 0 });
      }
    }
    this._roots = { round, list };
    return list;
  }

  /**
   * Metres of ground drawn around the camera.
   *
   * However far you can actually see, within reason. Standing on the ground
   * the horizon is five kilometres off and the setting governs; two thousand
   * metres up it is a hundred and fifty, and drawing to the setting anyway
   * stops the world at twenty-four — which puts a flat pale band of haze
   * across the view where mountains should be, with clear sky above it. That
   * band is the wall at the edge of the loaded world, standing a sixth of the
   * way to the horizon.
   *
   * Reaching further is much cheaper than it sounds: a quadtree spends about
   * the same on each ring however far out it is, because the rings coarsen
   * with distance. Six times the setting is the ceiling, so the setting still
   * means something.
   */
  get renderDistance() {
    const setting = settings.get('renderDistanceKm') * 1000;
    const horizon = Math.sqrt(2 * EARTH_RADIUS_M * Math.max(1, this.eyeAboveGround ?? 0));
    // With the haze switched off, the ceiling comes off with it.
    //
    // The six-times cap is there because the haze hides the edge of the drawn
    // world: past it the ground is thick enough with air that stopping is not
    // visible, so drawing further is cost for nothing. Turn the haze off and
    // that reasoning goes with it — there is now nothing between you and the
    // edge, and the world simply ends in a line, which is most of "the ground
    // is a different colour far away". So with the tick off it reaches the
    // real horizon instead, which from four hundred metres up is seventy
    // kilometres and from four thousand is two hundred and twenty.
    if (!settings.get('fog')) return Math.max(setting, horizon);
    return clamp(horizon, setting, setting * 6);
  }

  /**
   * How far away a tile *effectively* is for ordering purposes.
   *
   * Straight-line distance alone builds the ground behind you at the same
   * priority as the ground you are looking at, and on a frame where the budget
   * runs out the difference is a hole in the view rather than a hole behind
   * your head. Ground within the view cone keeps its real distance; ground
   * behind you is treated as further off than it is.
   */
  /**
   * How much further the world reaches in this direction than it does along an
   * axis, for a squircle of exponent four.
   *
   * One straight ahead and to the side, 1.19 on the diagonals. `dx` and `dz`
   * are an offset, not a direction, so a tile the camera is standing inside
   * gets one rather than a division by zero.
   */
  squircle(dx, dz) {
    return squircle(dx, dz);
  }

  viewDistance(cx, cz, camX, camZ, flat) {
    const dx = cx - camX;
    const dz = cz - camZ;
    const len = Math.hypot(dx, dz);
    if (len < 1) return flat;
    const facing = (dx * this._viewX + dz * this._viewZ) / len;
    // +1 dead ahead, -1 directly behind: a tile behind you sorts as up to
    // three times its distance, which puts it after everything in front.
    return flat * (1.6 - facing * 0.6);
  }

  /**
   * Record how far the world reaches past a tile, by compass sector.
   *
   * The tile is far away by the time this is called, so it covers only a
   * narrow wedge; its half-angle is taken from its own half-diagonal rather
   * than from its corners, which avoids the wrap-around arithmetic entirely
   * and is accurate to well under a sector at these distances.
   */
  noteEdge(x0, z0, x1, z1, camX, camZ) {
    const cx = (x0 + x1) / 2;
    const cz = (z0 + z1) / 2;
    const dx = cx - camX;
    const dz = cz - camZ;
    const centre = Math.hypot(dx, dz);
    if (centre < 1) return;
    const half = Math.hypot(x1 - x0, z1 - z0) / 2;
    // The far corner, which is where the ground genuinely ends.
    const reach = centre + half;
    const spread = Math.asin(Math.min(1, half / centre));
    const step = (Math.PI * 2) / EDGE_SECTORS;
    // Bearing, clockwise from north — the same convention the wall's ring is
    // built in, so sector 0 is north on both sides of the handover.
    const middle = Math.atan2(dx, -dz);
    const from = Math.floor((middle - spread) / step);
    const to = Math.ceil((middle + spread) / step);
    for (let i = from; i <= to; i++) {
      const sector = ((i % EDGE_SECTORS) + EDGE_SECTORS) % EDGE_SECTORS;
      if (reach > this.edgeProfile[sector]) this.edgeProfile[sector] = reach;
    }
  }

  /*
    How much further a tile may be and still subdivide.

    Now the same everywhere: the reach that only dead ahead used to get.

    Weighting by heading took detail away from whatever you were not facing,
    and what you were facing was read through a heading smoothed over two
    thirds of a second so that a flick would not re-cut the tree. Both halves
    were the flat ground on a turn. For a second after turning, the ground now
    in front of you still counted as behind you — three quarters of the reach,
    most of a level coarser — so it merged, was drawn from whatever coarse
    stand-in and stretched photograph were to hand, and then split again as
    the smoothed heading caught up. Detail dropping out of the view you had
    just turned to, and coming back.

    Nothing behind you is drawn in any case: the frustum rejects it before this
    is asked, so the weighting saved squares only at the sides of the view and
    underfoot, and spent them as flicker. The arguments stay so the call reads
    the same; the answer no longer depends on them.
  */
  splitScale() {
    return SPLIT_REACH;
  }

  /** @param {boolean} [opened] it is one of the four that the square over it was just split into */
  visit(tile, camera, camX, camZ, renderDistance, maxZoom, opened = false) {
    /*
      Running out of budget used to `return` here, and that is where the holes
      came from.

      The walk is depth first: a square splits into four, the four are sorted
      nearest first, and each is followed all the way down to its leaves before
      the next one is looked at. So the budget is spent entirely on the first
      branch, and when it runs out every square the walk had not reached yet is
      simply never drawn — not coarsely, not at all. Nothing stands in for it.
      What shows through is the edge wall, which is the "not loaded" grey most
      of the way into the fog colour.

      This is not what produced the missing ground measured over the Black
      Forest at twenty-five metres — that frame drew 388 squares against a cap
      of 520, so the cap was never reached, and it is still being chased. But
      every other path through `draw` goes to some length to make sure a square
      always has *something* to show, down to going over the build budget
      rather than leaving a gap, and this one line quietly undid all of it the
      moment the tile count did run out.

      A quadtree that cannot afford more detail should draw *coarser* ground,
      never *no* ground. So the cap now stops the splitting rather than the
      drawing: past it, every square the walk reaches is drawn as it is and its
      children are never asked for. The overshoot is bounded and small — once
      splitting stops, each unvisited branch costs exactly one square, so it is
      three siblings per level of the stack plus the roots not yet reached,
      about two hundred over a cap of five hundred and twenty, and every one of
      them covers a large piece of ground. A hard ceiling well above that is
      kept below as a last resort, where being over budget for one frame is
      worse than a hole.
    */
    const outOfBudget = this.drawn.length >= this.maxDrawn;
    if (this.drawn.length >= this.maxDrawn * HOLE_RATHER_THAN_STALL) return;

    const square = this.lay(tile);
    const { size, x0, z0 } = square;
    const x1 = x0 + size;
    const z1 = z0 + size;

    const dx = Math.max(x0 - camX, 0, camX - x1);
    const dz = Math.max(z0 - camZ, 0, camZ - z1);
    // Distance to the nearest point of the tile, not to its centre and not per
    // axis, so the edge of the world is a smooth curve rather than a square
    // with corners poking a factor of root two further out.
    const flatDist = Math.sqrt(dx * dx + dz * dz);
    // And that curve is a squircle: the setting's distance along the axes, a
    // fifth further into the corners. A circle is the honest shape for "how far
    // can I see", but a screen is not round — the corners of the view are the
    // first place a circular edge shows itself, and stretching the boundary
    // there costs a few per cent of the tiles for a horizon that stays put as
    // you turn. Exponent four: |x|^4 + |z|^4 = r^4, which is 1.19 times the
    // radius on the diagonal and exactly the radius on the axes.
    // It is nowhere less than one, so nearer than that there is nothing to ask.
    if (flatDist > renderDistance) {
      const corner = this.squircle(dx, dz);
      if (flatDist > renderDistance * corner) {
        if (flatDist > this.farDistance * corner) return;
        if (!this.explored || !this.explored(tile)) return;
      }
    }

    // Which way it is, and whether it is in view: two questions.
    //
    // A square in the direction you are looking is on the way to being in view:
    // look up or down a little and there it is. So it is walked, and kept ready,
    // however far above you or below its ground is. Whether you can see it now
    // depends on that, and only what you can see is drawn. It used to be one
    // question, asked with a box from under the sea to over the clouds for every
    // square whose own height was not certain, which in flight is all of them: in
    // the air a third of what was drawn was under the edge of the screen.
    //
    // For the second, a square's own bounds are only good if they were measured
    // against the ground as it is now. A tile built before its relief arrived is
    // flat at sea level and says so, and over ground that turns out to be four
    // hundred metres up that box is nowhere near the mesh — so the frustum rejects
    // it, and what is never drawn was never rebuilt. The tile stayed a hole in the
    // world for as long as you stood there, with every tile around it loaded and
    // nothing failing. That is where the missing chunks came from. So it is where
    // it stands and where the heights say it should: see spanOf.
    const cached = this.nodes.get(square.key);
    const span = this.spanOf(square, cached);
    /*
      Padded by everything that moves the geometry after this box was measured.

      The box is built from the heights the mesh was made with, and then the
      vertex shader moves all of it: down by the curvature bend, which is
      d²/2R and reaches tens of metres by the time ground is kilometres away;
      down again by a stand-in's sink; down as far as the skirt hangs, which is
      the edge's relief and now also however far a rebuild is walking; and up by
      the canopy lift over a wood. None of that is in `cached.minY/maxY`, so a
      square near the edge of the view can be rejected on bounds it has already
      left — and a rejected square is never drawn, never in `drawn` and never
      rebuilt, which is a tile-shaped hole with the quadtree's own staircase
      along its edge, exactly where the frustum's edge falls.

      Padding can only ever draw more, never less, and it costs a handful of
      squares at the rim of the view.
    */
    const shaderReach = 60 + (flatDist * flatDist) / (2 * EARTH_RADIUS_M);
    this._box.min.set(x0, span.lo - shaderReach, z0);
    this._box.max.set(x1, span.hi + shaderReach, z1);
    const inView = this.frustum.intersectsBox(this._box);
    // The ground you are standing on is not a view. It is the floor, and it
    // has to be right whichever way you happen to be facing.
    //
    // This walk returns outright for anything outside the view cone — never
    // visited, never split, never asked for. Looking at the horizon puts the
    // ground directly beneath you outside that cone, so it stayed coarse; then
    // looking down brought it in, the real relief arrived, and the height under
    // your feet moved by however much the mountain was worth. That is
    // "teleporting again when I look down after a teleport", and it is the
    // same bug as "teleporting when I look down after an RTP".
    //
    // Worse than the jump: a culled tile is never in `drawn`, and meshHeightAt
    // walks `drawn`. So while you were not looking at it, the game did not know
    // where the floor was at all and fell back to carrying the last one it did
    // know. Turning your head lost the ground.
    //
    // The frustum stays for everything else — it is most of what makes this
    // affordable. It just does not get a say about the square you are on.
    if (flatDist > FLOOR_REACH && !inView) {
      this._box.min.y = LOWEST_M - shaderReach;
      this._box.max.y = HIGHEST_M + shaderReach;
      if (!this.frustum.intersectsBox(this._box)) return;
    }

    // Splitting, with hysteresis.
    //
    // A tile sitting exactly on the threshold used to flip between itself and
    // its four children every frame the camera twitched — and each flip is a
    // build, a texture swap and a visible pop. Flying along a boundary made
    // whole bands of ground appear and vanish and appear again, which is
    // "things keep going away and coming back" and most of "gaps coming and
    // going" too.
    //
    // So the two thresholds differ: a tile has to come 12% closer than the
    // line to split, and go 12% past it to merge again. Anything in between
    // keeps doing whatever it was already doing.
    // Do not outrun the photographs.
    //
    // Splitting is decided by distance alone, and imagery arrives when it
    // arrives, so a tile could be drawn at zoom 18 while the only photograph
    // it can find is eight levels up — stretched over its whole width — with
    // a neighbour beside it that did get its own. That is the patchwork: sharp
    // forest canopy in irregular patches inside a smeared background, with
    // hard tile-shaped edges between them. It is a pattern on the ground and
    // it is nothing to do with what is growing there.
    //
    // A tile may only split once it has a photograph of its own, or its
    // parent's at worst. Then every tile on screen is within one level of
    // every other, the whole view sharpens together as the imagery lands, and
    // the edges have nothing to mark. Ground close enough to stand on is
    // exempt: geometry there matters more than the texture on it.
    const { key } = square;
    const photo = this.streamer.resolve(square, 24, this._photo);
    // How far the square actually is, not how far it is across the ground.
    //
    // The split test used the horizontal distance, which is nought for the
    // ground directly beneath you however high you are. So at nine thousand
    // metres the quadtree descended to zoom 23 straight down — maximum depth,
    // for a patch you are seeing from nine kilometres — and spent the whole
    // frame's tile budget there. The budget is what runs out, `maxDrawn` cuts
    // the walk short, and what goes missing is the view you were looking at.
    // That is "flying up should not decrease quality": the quality did not
    // decrease, it went somewhere useless.
    //
    //   altitude   deepest split below, horizontal   by true distance
    //      50 m                z23                         z20
    //     300 m                z23                         z17
    //    3000 m                z23                         z14
    //    9000 m                z23                         z12
    //
    // The vertical part is the distance to the highest ground there is, not to
    // the square's own. It was meant to be its own, and was for as long as no
    // height tile had landed anywhere since the square was built: so standing
    // still the ground under you was as coarse as its distance asks, and in
    // flight, with heights landing all the time, it was as sharp as it goes. Now
    // it is the second, always, and does not go from one to the other. Culling
    // and reach stay horizontal: those are questions about how much ground is
    // covered, not how big it looks. Ground that is known to be higher than that,
    // or lower, counts for what it is: Everest, and most of Mars.
    const eyeY = camera.position.y;
    const vertical = Math.max(Math.min(LOWEST_M, span.lo) - eyeY, 0, eyeY - Math.max(HIGHEST_M, span.hi));
    const eyeDist = vertical > 0 ? Math.hypot(flatDist, vertical) : flatDist;
    /*
      A square with no photograph at all must not split.

      This read `!photo || photo.scale >= 0.5 || eyeDist < size`, and the first
      term is the opposite of what the comment above it promises. `photo` is
      null only when nothing is loaded for this square *or any ancestor of it* —
      so on arriving somewhere new, where nothing is loaded by definition, every
      square counted as sharp enough and the walk ran straight to the deepest
      zoom it was allowed. It then asked for every tile it found there.

      Measured over the Black Forest at a hundred and fifty metres, on a clean
      network with nothing dropped: the request queue opened at 3,951 tiles and
      was still 258 deep a hundred seconds later, twelve requests in flight the
      whole time against a cap of twelve, and after all that 1% of the squares
      being drawn had their own photograph. 193 of them were drawn at a quarter
      of their resolution and 13 at a half. That is the blur, and it is why the
      minimap — which asks for the handful of tiles it actually shows — is sharp
      while the ground is not.

      So: no photograph, no split. The walk stops at the level it can actually
      dress, asks for that level, and descends only as the pictures land. The
      world comes in coarse and sharpens, which is what was asked for, and the
      queue is bounded by the number of squares at one level instead of by the
      number at the deepest level in the tree.

      The exemption for ground you are standing on stays, because the mesh under
      your feet has to be right whatever the imagery is doing — but it is
      bounded now too. Unbounded, it was most of the runaway on its own: at a
      hundred and fifty metres up, every square you are inside is "near", and
      you are inside one at every level, so it descended to the bottom anyway.
      Sixty-four metres is about a metre and a half between vertices, which is
      finer than anything you can stand on needs.
    */
    const mayOpen = photo ? photo.scale >= 0.5 : false;
    const nearFloor = eyeDist < size && size > NEAR_GEOMETRY_M;
    const sharpEnough = mayOpen || nearFloor;
    const line = size * this.lodFactor * this.splitScale(
      (x0 + x1) / 2, (z0 + z1) / 2, camX, camZ, eyeDist, size,
    );
    const wasSplit = this.split.has(key);
    // And not past the point where the provider stops having anything finer
    // for *this* square. That is measured from the photographs themselves
    // rather than read off a published maximum zoom, because coverage is
    // patchy: the level that is real over a city is the same level resampled
    // a valley away. See streamer.atFinest.
    // Past the cap, nothing new splits — but nothing already split merges
    // either. Merging there made the cap a switch: one frame over it a band of
    // ground merged, the next frame under it split again, and on Ultra it sat
    // on the line (1,402 to 1,514 against 1,500, measured), so that band went
    // sharp, flat, sharp, every frame, wherever the count happened to run out.
    // Held as it was, the count stays where it was too; the hard ceiling below
    // still bounds it.
    const withinLine = wasSplit
      ? eyeDist < line * LOD_HYSTERESIS_OUT
      : eyeDist < line * LOD_HYSTERESIS_IN;
    const shouldSplit =
      (wasSplit || !outOfBudget) && tile.z < maxZoom && sharpEnough &&
      withinLine && !this.streamer.atFinest(square, opened);
    if (shouldSplit !== wasSplit) {
      if (shouldSplit) this.split.add(key);
      else this.split.delete(key);
    }
    if (shouldSplit) {
      square.openedAt = this.streamer.frame;
      // Nearest first, which of four is four comparisons and no list.
      let [a, b, c, d] = square.split();
      for (const one of square.four) {
        this.lay(one);
        one.order = this.viewDistance(
          one.cx, one.cz, camX, camZ,
          Math.hypot(one.cx - camX, one.cz - camZ),
        );
      }
      if (b.order < a.order) [a, b] = [b, a];
      if (d.order < c.order) [c, d] = [d, c];
      if (c.order < a.order) [a, b, c, d] = [c, d, a, b];
      if (c.order < b.order) [b, c] = [c, b];
      if (d.order < c.order) [c, d] = [d, c];
      this.visit(a, camera, camX, camZ, renderDistance, maxZoom, true);
      this.visit(b, camera, camX, camZ, renderDistance, maxZoom, true);
      this.visit(c, camera, camX, camZ, renderDistance, maxZoom, true);
      this.visit(d, camera, camX, camZ, renderDistance, maxZoom, true);
      return;
    }

    // Ground beyond the near circle only exists where you have been, so it is
    // this ground — and only this ground — that decides how far the world
    // reaches in a given direction.
    if (flatDist > renderDistance) this.noteEdge(x0, z0, x1, z1, camX, camZ);

    // Real photogrammetry of this exact square is already drawn, so ours would
    // only fight it for the same depth. Coarse tiles are exempt: a tile a
    // kilometre across is far enough away that no photogrammetry reaches it,
    // and testing its centre would throw away the ground either side of the
    // one point that happened to be covered.
    if (tile.z >= 15 && this.covered3d && this.covered3d((x0 + x1) / 2, (z0 + z1) / 2)) return;

    // The floor is here whether you can see it or not. The rest can wait.
    if (!inView && flatDist > FLOOR_REACH) {
      square.order = this.viewDistance(square.cx, square.cz, camX, camZ, flatDist);
      square.dressed = photo !== null && photo.scale >= 0.25;
      this.unseen.push(square);
      return;
    }
    this._inView = inView;

    // Pass the view-weighted distance, not the flat one: it decides both which
    // tiles get the frame's build budget and which textures are asked for
    // first, and both should favour the ground you are looking at.
    this.draw(tile, x0, z0, size, this.viewDistance(
      (x0 + x1) / 2, (z0 + z1) / 2, camX, camZ, flatDist,
    ));
  }

  /**
   * The lowest and the highest a square of ground can be seen: where its mesh
   * stands, if it has one, and where the heights that are loaded say it should.
   *
   * The second is asked of the heights again only when some of them have changed
   * there. Where they say nothing yet it could be anywhere there is ground.
   */
  spanOf(square, node) {
    const { elevation, _span: span } = this;
    const { changes } = elevation;
    if (square.spanAt !== changes) {
      const n = 2 ** square.z;
      const same = square.spanAt <= changes && !elevation.changedSince(square.spanAt,
        square.x / n, square.y / n, (square.x + 1) / n, (square.y + 1) / n);
      if (!same) {
        const range = elevation.rangeOf(square.z, square.x, square.y, this._range);
        square.known = range !== null;
        square.lo = range ? Math.max(SEA_LEVEL, range.lo) : 0;
        square.hi = range ? Math.max(SEA_LEVEL, range.hi) : 0;
      }
      square.spanAt = changes;
    }
    span.lo = square.known ? square.lo : LOWEST_M;
    span.hi = square.known ? square.hi : HIGHEST_M;
    if (node?.mesh) {
      if (node.lowest < span.lo) span.lo = node.lowest;
      if (node.highest > span.hi) span.hi = node.highest;
    }
    return span;
  }

  draw(tile, x0, z0, size, distance) {
    // `distance` here is the view-weighted one from visit(): how far away the
    // tile is *for the purpose of caring about it*, not how far away it is.
    let node = this.nodes.get(nameOf(tile));

    // A mesh made from coarser elevation than is now available is not merely
    // coarse — it is a plateau. Zoom 6 gives one height per square kilometre,
    // so a tile built from it is a flat plate, and once the finer relief lands
    // that plate stands there cutting through the hillside around it: the pale
    // and black wedges across the mountain, at the wrong height, wearing a
    // stretched texture.
    //
    // The round-robin refresh could not clear them. It marks a few nodes a
    // frame, and on arriving somewhere new every one of four hundred wants
    // rebuilding at once. So the check happens here, on tiles that are
    // actually being drawn, and it compares the zoom the mesh was built from
    // against the zoom the field can offer now — which is a real improvement,
    // unlike "some tile somewhere has landed".
    if (node) this.lookUnder(node);
    const bestZoom = node?.bestZoom ?? -1;
    const builtFrom = node?.builtElevZoom ?? -1;
    // Same question as invalidateStale asks, and it has to be the same answer:
    // marking here on "a deeper zoom exists" while the round-robin refuses on
    // "the ground has not visibly moved" means every rung of the pyramid still
    // redraws the mesh, and the careful test upstairs decides nothing.
    if (node && !node.dirty && bestZoom > builtFrom
      && this.groundMoved(node, this.seeableMove(node, size, this._camX ?? x0, this._camZ ?? z0))) {
      node.dirty = true;
    }
    // And the one case where nothing has to move for the answer to change. The
    // sea stands at nought, and so does ground nobody has measured yet: a square
    // of sea made before its heights arrived is already the right shape, so
    // nothing above ever marked it, and it went on being drawn as unmeasured
    // ground — a dark square in the water, for as long as you looked at it.
    // Heights that say sea are written down as they are; heights that say land,
    // however low, build the square again.
    if (node && !node.dirty && builtFrom < 0 && bestZoom >= 0) {
      if (this.isSea(node)) {
        node.builtElevZoom = bestZoom;
        node.material.uniforms.uMeasured.value = 1;
      } else node.dirty = true;
    }
    // Nor does this one show at the few points the ground is asked about. Seen
    // from far out a cliff is smeared over the water beside it, so a square of
    // sea made from those heights can have a corner of land in it, a few metres
    // high and a hundred across, that was never there. Better heights say it is
    // all sea, and every point asked was sea already.
    if (node && !node.dirty && bestZoom > builtFrom && node.maxY > 6 && this.isSea(node)) node.dirty = true;
    // Two levels coarser is a mesh that is merely soft. Three or more is a
    // plateau standing in for a hillside, and no budget is worth leaving one
    // of those in front of you: it is the wrong shape, at the wrong height,
    // and it cuts through the ground either side of it.
    const wrong = node && node.dirty && bestZoom - builtFrom >= 3;

    if (!node || node.dirty) {
      const spent = performance.now() - this.budget.start;
      // Always afford the first few tiles of a frame: those are the nearest
      // ones now that the walk is ordered by distance.
      const affordable = wrong
        ? this.budget.built < REBUILD_CEILING && (spent < REPAIR_MS || this.budget.built < 8)
        : spent < this.budget.ms || this.budget.built < 8;
      if (!affordable) {
        // Out of build time this frame. A tile that already has a mesh keeps
        // showing it — an out-of-date surface is far better than swapping the
        // ground under your feet for its grandparent every time the budget
        // runs out, which is a pop you can see.
        if (node && node.mesh) {
          this.show(node, tile, distance);
          return;
        }
        // Nothing built here yet. Show the nearest built ancestor — but if the
        // nearest thing we have is far coarser than this tile, spend a build
        // on the level *below* it first.
        //
        // That one rule is what keeps the ground uniform. Without it the only
        // stand-in on offer could be four or six levels up, and a zoom-12
        // mesh ten kilometres across drawn beside zoom-18 leaves that happened
        // to squeeze through the budget is a texel density sixty-four times
        // coarser on one side of an edge than the other. Sampling the drawn
        // zoom across the screen over the Black Forest found exactly that: 12
        // and 18 alternating from one sample to the next. Sharp canopy in
        // islands inside a smear, with hard tile-shaped edges — the pattern on
        // the ground, and nothing to do with what is growing there.
        //
        // Filling in from the top instead means every stand-in on screen sits
        // at about the same depth and the whole view sharpens together.
        let ancestor = this.findBuiltAncestor(tile);
        if (!ancestor || tile.z - ancestor.tile.z > 2) {
          const grown = this.buildCover(tile, ancestor);
          if (grown) ancestor = grown;
        }
        if (ancestor) {
          // And refresh it if it is stale, which nothing else will ever do.
          //
          // `draw` only ever runs for leaves, and a stand-in is by definition
          // not one — so a coarse tile that everything in an area is looking
          // at could be marked dirty for ever and never rebuilt. Over Uluru
          // that was measurable: the two nodes within a kilometre of the
          // camera were flat plates at sea level, built a hundred and sixty
          // elevation tiles ago, still flagged dirty, still on screen. The
          // real ground there is seven hundred metres up, so they hung far
          // below it and you looked straight through the gap between.
          //
          // One mesh, serving hundreds of leaves. It is the cheapest rebuild
          // on the frame and the one that shows the most.
          if (ancestor.dirty && this.budget.refreshed < STANDIN_REFRESHES) {
            this.budget.refreshed++;
            this.refresh(ancestor);
          }
          this.show(ancestor, tile, distance);
          return;
        }
        // Nothing built above it either. Building this leaf anyway is what
        // used to happen, and on the frame after a teleport that is *every*
        // leaf — four or five hundred meshes in one frame, which is the
        // second-long freeze on arriving somewhere. Build one coarse tile
        // instead: it covers this leaf and a couple of hundred of its
        // neighbours, so all of them have something to show on this same
        // frame and the detail arrives underneath it over the next few.
        const cover = this.buildCover(tile);
        if (cover) {
          this.show(cover, tile, distance);
          return;
        }
        // Not even that was possible, so the choice is between going over
        // budget and leaving a gap. A gap in the ground is a window straight
        // through the planet — that is where the random holes came from — and
        // one frame that runs long is cheaper than that.
      }
      node = this.build(tile, x0, z0, size, node);
      this.budget.built++;
      this.stats.built++;
    }

    this.show(node, tile, distance);
  }

  /**
   * Grow the tree one level towards a leaf that has nothing built above it.
   *
   * With nothing at all built — the frame after a teleport — this builds a
   * single root tile, which every one of the four or five hundred leaves in
   * the view then shares. That is the difference between an arrival that takes
   * a frame and one that takes a second: it used to build every leaf.
   *
   * With something built already, it builds one level below it. So each frame
   * the tree deepens by a level and every stand-in on screen sits at the same
   * depth, instead of a few very coarse ones standing next to fully detailed
   * leaves. Coarse ground reads as ground; coarse ground beside sharp ground
   * reads as a fault.
   */
  buildCover(tile, ancestor) {
    if (this.budget.built >= REBUILD_CEILING) return null;
    const z = Math.min(ancestor ? ancestor.tile.z + 1 : this.stats.baseZoom, tile.z - 1);
    if (z < 0 || z >= tile.z) return null;
    const shift = tile.z - z;
    const x = tile.x >> shift;
    const y = tile.y >> shift;
    const cover = this.lay({ z, x, y });
    const existing = this.nodes.get(cover.key);
    if (existing && existing.mesh && !existing.dirty) return existing;
    const node = this.build(cover, cover.x0, cover.z0, cover.size, existing);
    this.budget.built++;
    this.stats.built++;
    return node;
  }

  /** Rebuild a node in place from the elevation as it stands now. */
  refresh(node) {
    if (this.budget.built >= REBUILD_CEILING) return node;
    const size = node.size ?? this.frame.worldTileSize(node.tile.z);
    const built = this.build(node.tile, node.mesh.position.x, node.mesh.position.z, size, node);
    this.budget.built++;
    this.stats.built++;
    return built;
  }

  /**
   * How many times further off a stand-in counts for the depth test. See show.
   *
   * Its relief, with half again and ten metres to spare since a coarse mesh is
   * smoother than what it stands for, over the camera's height above it. No
   * floor: over open sea the relief is nought and the push stays smaller than
   * the twelve metres down to the sea sheet (seaFloor.js), so a stand-in there
   * still beats the sheet beneath it. Capped at four, past which it would let
   * ground far behind it through.
   */
  standInPush(node) {
    // Less the five metres build() pads each bound by.
    const relief = Math.max(0, (node.maxY ?? 0) - (node.minY ?? 0) - 10);
    const above = Math.max(5, (this._camY ?? 0) - (node.maxY ?? 0));
    return clamp(1 + (relief * 1.5 + 10) / above, 1, 4);
  }

  findBuiltAncestor(tile) {
    for (let above = parentOf(tile); above.z >= 0; above = parentOf(above)) {
      const node = this.nodes.get(nameOf(above));
      if (node && node.mesh) return node;
    }
    return null;
  }

  /**
   * A square in the direction you are looking, but out of view above you or below.
   *
   * Look down and there it is, so it is got ready with whatever the frame has
   * left once everything you can see has had its turn: its mesh, its photograph
   * and its heights. Nothing of it is drawn.
   */
  keepWarm(square) {
    let node = this.nodes.get(square.key);
    if ((!node || node.dirty) && performance.now() - this.budget.start < this.budget.ms) {
      node = this.build(square, square.x0, square.z0, square.size, node);
      this.budget.built++;
      this.stats.built++;
    }
    // Used, so that it is not what goes to make room for the next.
    if (node) node.used = this.streamer.frame;
    const distance = square.order * OUT_OF_VIEW;
    const priority = distance / 2 ** (20 - square.z);
    this.streamer.request(square, priority);
    if (!square.dressed) this.askOver(square, priority);
    this.askHeights(square, distance, node?.bestZoom ?? -1, false);
  }

  /**
   * Ask for the photographs over a square, for it to wear until its own comes.
   *
   * Up to the level a few squares of are all you can see, and no further. They go
   * out coarsest first, and there is next to nothing to see in the ones over that:
   * with distant ground on they went up to a quarter of a continent, and on
   * arriving the whole view was one blur for as long as it took to fetch a dozen
   * of them one after the other.
   */
  askOver(square, priority) {
    this.streamer.requestAncestors(square, priority, Math.min(this.coverZoom, square.z - 1));
  }

  /**
   * Ask for the heights a square is made from.
   *
   * Two levels over it is one tile for sixteen like it, and with that a hillside
   * is soft rather than wrong. So where there is nothing as good as that yet, it
   * goes first, and the square's own can wait for the photographs like any other
   * that only makes better what is good enough to look at.
   *
   * @param {number} distance as in `draw`
   * @param {number} have the finest zoom there are heights of under it, -1 for none
   * @param {boolean} seen whether it is in view
   */
  askHeights(square, distance, have, seen) {
    const own = this.heightsOf(square);
    let from = Math.max(have, this.elevation.blanket ?? -1);
    if (own.z - from > 2) {
      const price = heightPrice(distance, from);
      this.elevation.request(parentOf(parentOf(own)), price, !seen || price > ROUGH_M);
      from = own.z - 2;
    }
    const price = heightPrice(distance, from);
    this.elevation.request(own, price, !seen || price > ROUGH_M);
  }

  /** The square whose heights a square is made from: itself, or the one over it at the finest zoom there is. */
  heightsOf(square) {
    const finest = this.elevation.maxZoom;
    if (square.z <= finest) return square;
    if (square.heights?.z !== finest) {
      let above = square;
      while (above.z > finest) above = parentOf(above);
      square.heights = above;
    }
    return square.heights;
  }

  show(node, requestedTile, distance) {
    node.used = this.streamer.frame;
    const inView = this._inView !== false;
    // Stamp rather than reading mesh.visible: a mesh is born visible, and
    // relying on that flag meant a freshly built tile never entered the drawn
    // list and so could never be hidden again.
    if (node.shownFrame !== this.streamer.frame) {
      node.shownFrame = this.streamer.frame;
      node.mesh.visible = true;
      node.inView = inView;
      // Draw the ground under your feet before the ground on the horizon: the
      // near tiles fill the depth buffer first and everything behind them is
      // rejected cheaply, and a stutter shows up as a far tile arriving late
      // rather than the one you are standing on.
      node.mesh.renderOrder = Math.round(distance * 0.01);
      this.drawn.push(node);
    } else node.inView ||= inView;

    // A stand-in covers ground that some of its own descendants may be drawing
    // for themselves, and over flat ground the two are exactly coplanar — so
    // the depth test cannot separate them and they interleave pixel by pixel.
    // On land the relief hides it; over the sea, where every vertex sits at
    // exactly zero, it is a stipple of dotted lines across the water in the
    // shape of the tile grid. Measured over Gibraltar: twenty coarse tiles
    // overlapping finer ones in a single frame.
    //
    // So a stand-in is sunk a little, by a hand's breadth per level of
    // coarseness. Polygon offset would have been the tidy way to do it and
    // does nothing here: the logarithmic depth buffer writes depth from the
    // fragment shader, and offsetting the rasteriser's interpolated depth
    // cannot bias a value the shader computes itself. Moving the geometry
    // works whatever writes the depth.
    const levels = node.tile.z < requestedTile.z ? requestedTile.z - node.tile.z : 0;
    node.material.uniforms.uSink.value = 0.25 * levels;
    /*
      And a stand-in loses every depth test against real ground.

      A stand-in is a whole coarse square drawn for the leaves under it that
      have no mesh yet — but it is drawn over its whole width, including over
      the leaves that do. Its mesh is the coarse version of the same hills, so
      across a valley it runs above the real floor and over a ridge below it:
      the hand's breadth of sink above does nothing about tens of metres. That
      was the tan block on a turn, covering everything round you with only the
      tops of the tall things showing through it — the leaves that had been
      built were there all along, underneath.

      Sinking it by its relief would put it below the real ground everywhere,
      and then the holes it is there to fill would be pits. So it keeps its
      shape and is pushed back for the depth test instead: k times as far off,
      where k is enough to cover how far above the true surface a coarse mesh
      can sit, seen from this height — its relief over the camera's height
      above it, which is how much further along a view ray the real ground
      lies. Real ground then wins wherever it is drawn, and the stand-in is
      only what you see where nothing else is.
    */
    node.material.uniforms.uDepthPush.value = levels > 0 ? Math.log2(this.standInPush(node)) : 0;
    /*
      Better still, a stand-in is not drawn over built ground at all.

      Pushing it back loses it the depth test only as far as the push reaches,
      and from low over a basin ringed by mountains — Athens, measured — the
      coarse mesh runs hundreds of metres above the floor and no sensible push
      reaches. So it is cut to the ground it is actually standing in for: an
      eight-by-eight grid over the square, and only the cells that some leaf
      asked it to cover this frame are drawn. Everything else is discarded, and
      the built leaves there show as they are. The push stays for the cells a
      stand-in shares with leaves that did get built.
    */
    const uniforms0 = node.material.uniforms;
    if (levels === 0) {
      uniforms0.uCellsLo.value = 0xffffffff;
      uniforms0.uCellsHi.value = 0xffffffff;
    } else {
      if (node.cellsFrame !== this.streamer.frame) {
        node.cellsFrame = this.streamer.frame;
        node.cellsLo = 0;
        node.cellsHi = 0;
      }
      standInCells(node.tile, requestedTile, node);
      uniforms0.uCellsLo.value = node.cellsLo >>> 0;
      uniforms0.uCellsHi.value = node.cellsHi >>> 0;
    }

    // Texture: exact tile if we have it, otherwise the closest ancestor.
    const priority = distance / Math.pow(2, 20 - requestedTile.z);
    this.streamer.request(requestedTile, priority, inView);
    const resolved = this.streamer.resolve(node.tile, 24, this._photo);
    const uniforms = node.material.uniforms;
    if (resolved) {
      uniforms.uMap.value = resolved.texture;
      uniforms.uUvOffset.value.set(resolved.offsetX, resolved.offsetY);
      uniforms.uUvScale.value = resolved.scale;
      uniforms.uHasTexture.value = 1;
      // Resolving *something* was being treated as being fine, and it is not.
      //
      // A tile can resolve four, sixteen or sixty-four levels of stretch off a
      // distant ancestor, and once it does, nothing ever asked for the levels
      // in between — the ancestor request only ran when there was nothing at
      // all. So a tile could sit at sixty-four times magnification for as long
      // as its own photograph took to arrive, while the tile beside it, whose
      // own photograph did arrive, was sharp. Two textures from two different
      // zooms meeting along a tile edge is a hard straight line across the
      // sea, brighter on one side, and no amount of geometry work would ever
      // have removed it because it was never geometry.
      //
      // Four times over is the point where the smear starts to read. Past it,
      // ask for the intermediate zooms as well, so neighbours converge on the
      // same level and the seam closes from both sides.
      if (resolved.scale < 0.25) this.askOver(node.tile, priority);
    } else {
      uniforms.uHasTexture.value = 0;
      this.streamer.request(node.tile, priority);
      // Nothing loaded anywhere above this tile either, so there is no
      // photograph to stretch and the ground is drawn from the relief alone.
      // Ask for the coarse ancestors as well: one tile six levels up covers
      // this one and four thousand of its neighbours, so it is by far the
      // cheapest way to stop a whole hillside being blank while the sharp
      // tiles trickle in one at a time.
      this.askOver(node.tile, priority);
    }

    // Keep a matching elevation tile alive for this area, and until it is here
    // the one that stands in for it.
    this.askHeights(node.tile, distance, node.bestZoom ?? -1, inView);
    if (node.heights) node.heights.used = this.elevation.frame;
  }

  build(tile, x0, z0, size, existing) {
    const grid = this.gridFor(tile);
    const n = Math.pow(2, tile.z);
    const nx0 = tile.x / n;
    const ny0 = tile.y / n;
    const step = 1 / n / (grid - 1);

    this.pass ??= this.makePass();
    const node = existing ?? {
      key: nameOf(tile),
      tile,
      serial: this.serial++,
      mesh: null,
      geometry: null,
      material: null,
      minY: 0,
      maxY: 0,
      /** How far down its curtain hangs. See squareMesh.js. */
      hem: 0,
      used: 0,
      grid: 0,
      shownFrame: -1,
      inView: false,
      edition: 0,
      card: null,
      /** Which of it has been walked on in the snow. See printedGround.js. */
      parts: null,
    };
    // Nothing stood here with as many points as this, so there are no heights to walk from.
    const fresh = !node.geometry || node.grid !== grid;
    if (fresh) {
      this.pass.release(node);
      strip(node);
      outfit(node, grid);
    }

    const { raw, heights } = work;
    let minY = Infinity;
    let maxY = -Infinity;

    /*
      Ground nobody has measured yet is not at sea level.

      `sampleNorm` answers nought where no elevation tile covers the point, and
      nought is a height — so a square with no data under it was built as a flat
      plate at sea level and drawn there. Next to a square that *did* have data
      it is a cliff; when its own tile lands it jumps up to meet the rest. Both
      of those are chunks moving up and down, and the quadtree makes it worse
      every time it splits: a fresh child has no data of its own for a moment,
      so it appears at nought under a parent that was at seventy metres.

      Traced at one fixed point: 0, then 74.7 the moment the tile landed; then
      the tree re-cut and a different square with no data drew it at 0 again;
      then 59.6. Seventy-five metres each way, twice, with the terrain never
      having changed.

      `isWaterAt` already refuses to read nought as a height for exactly this
      reason and says so. So does this now: where there is no measurement, the
      square is built from the surface already being drawn there — its parent,
      which is on screen and is the only honest answer available — and only
      falls back to sea level when nothing is drawn there at all, which is the
      first moment after arriving somewhere, when everything is at nought
      together and nothing moves relative to anything else.
    */
    const measured = this.elevation.hasDataAt(nx0 + 0.5 / n, ny0 + 0.5 / n);
    const points = grid * grid;
    if (measured) this.elevation.sampleSquare(tile, grid, raw);
    else raw.fill(this.ancestorHeightAt(tile, x0 + size / 2, z0 + size / 2), 0, points);
    // The surface is clamped to sea level so the ocean is flat; the shader needs
    // the real depth beneath it, which stays as it was read, to tell a bay from
    // a beach when there is no photograph to go on.
    for (let i = 0; i < points; i++) {
      const h = Math.max(SEA_LEVEL, raw[i]);
      heights[i] = h;
      if (h < minY) minY = h;
      if (h > maxY) maxY = h;
    }

    /*
      The row of ground just past each edge, for the slope along it.

      The slope at a point is the height either side of it, and along an edge one
      of those is in the next square. It used to be read as this square's own
      edge again, which is half the slope there really is: a crease down every
      join, on both sides of it. Under a high sun that was too faint to notice.
      Under a low one the light is all slope, and it drew the squares.

      Where nothing past the edge has been measured, the ground is taken to carry
      on the way it was going.
    */
    const past = (row, from, by, inward, nx, ny, alongX) => {
      const known = measured && this.elevation.hasDataAt(
        nx + (alongX ? step * (grid - 1) * 0.5 : 0), ny + (alongX ? 0 : step * (grid - 1) * 0.5));
      if (known) {
        this.elevation.sampleLine(tile.z, nx, ny, step, alongX, grid, row);
        for (let i = 0; i < grid; i++) if (row[i] < SEA_LEVEL) row[i] = SEA_LEVEL;
      } else {
        for (let i = 0, at = from; i < grid; i++, at += by) row[i] = 2 * heights[at] - heights[at + inward];
      }
    };
    past(work.above, 0, 1, grid, nx0, ny0 - step, true);
    past(work.below, (grid - 1) * grid, 1, -grid, nx0, ny0 + 1 / n + step, true);
    past(work.before, 0, grid, 1, nx0 - step, ny0, false);
    past(work.after, grid - 1, grid, -1, nx0 + 1 / n + step, ny0, false);

    // The furthest any edge of this square is about to move. Handed to the
    // shader, which hangs the curtain for the third of a second it is needed.
    const walked = shape(node, size, fresh);
    // Whether this rebuild moved the ground enough to be worth walking.
    let startMorph = false;
    node.lowest = minY;
    node.highest = maxY;
    if (!fresh) {
      // Only worth animating if the ground actually moved. Most rebuilds are
      // for a new photograph rather than new relief, and starting a morph that
      // has nothing to morph would put every tile through a needless frame of
      // shader work.
      /*
        A walk only makes sense from a height that was on screen.

        The morph exists to hide a correction: the square is drawn where it was
        and slides to where it now is, so a few metres of new relief arrive as
        a settle rather than a jump. It was being run for squares that had not
        been drawn for a minute — a merged parent, a tile that came back into
        view — and those hold whatever heights they were last built with, which
        for a square built before any elevation arrived is nought.

        Traced at one fixed point: the ground was at 107.3 m on a zoom-18
        square, the tree merged back to its zoom-17 parent, and the parent was
        rebuilt from heights of nought. The point fell 107 metres to sea level
        and climbed back over the next third of a second. Nothing about the
        terrain had changed; only which square was drawing it. That is the
        single biggest move in a two-minute trace and it is pure artefact.

        So: on screen last frame, or there is nothing to walk from and the
        square simply starts where it is.
      */
      const seen = node.shownFrame >= (this.streamer.frame ?? 0) - 2;
      if (!seen) stand(node);
      else {
        const walk = walkOf(node, this._walk);
        startMorph = walk.moved > MORPH_MIN_M;
        // Until it is there it can be seen anywhere between the two.
        if (startMorph) {
          node.lowest = Math.min(minY, walk.lo);
          node.highest = Math.max(maxY, walk.hi);
        }
      }
    }
    const { geometry } = node;
    geometry.boundingSphere.center.set(size / 2, (minY + maxY) / 2, size / 2);
    geometry.boundingSphere.radius = Math.hypot(size, maxY - minY) * 0.75;
    node.edition += 1;

    // Its own numbers, and no material: the shader is one for all of them, and
    // so is what draws them. See groundPass.js.
    node.material ??= { uniforms: squareUniforms() };
    if (!node.mesh) {
      node.mesh = new THREE.Mesh(geometry, node.material);
      node.mesh.frustumCulled = false;
      node.mesh.matrixAutoUpdate = false;
      node.mesh.visible = false;
    } else {
      node.mesh.geometry = geometry;
    }

    node.mesh.position.set(x0, 0, z0);
    node.mesh.updateMatrix();
    node.mesh.updateMatrixWorld(true);
    node.size = size;
    node.material.uniforms.uTileSpan.value = size;
    // The points invalidateStale re-samples, as they were when this mesh was
    // made. See movedProbes and groundMoved.
    {
      const probes = this.movedProbes(x0, z0, size, this._probeScratch ??= []);
      const built = node.builtHeights?.length === probes.length / 2
        ? node.builtHeights : new Float64Array(probes.length / 2);
      for (let i = 0; i < built.length; i++) {
        built[i] = this.heightAt(probes[i * 2], probes[i * 2 + 1]);
      }
      node.builtHeights = built;
    }
    node.tile = tile;
    // When this mesh was made, for seeableMove's patience test.
    node.builtAt = typeof performance === 'undefined' ? Date.now() : performance.now();
    node.minY = minY - 5;
    node.maxY = maxY + 5;
    // The finest elevation this mesh could have been made from. See draw().
    // Measured over the whole footprint, the same way the check that compares
    // against it is, or the two would never agree.
    node.lookedAt = NaN;
    this.lookUnder(node);
    node.moved = 0;
    node.builtElevZoom = node.bestZoom;
    // Ground at sea level is only water if somebody measured it. Unmeasured
    // ground reads as sea level too, and shading that as ocean turns a
    // continent into a sea for as long as its relief takes to arrive.
    node.material.uniforms.uMeasured.value = node.builtElevZoom >= 0 ? 1 : 0;
    // How far this rebuild is about to walk, for the curtain that covers the
    // walk. A little over, because the neighbour may be walking the other way.
    node.material.uniforms.uWalk.value = startMorph ? walked * 1.1 : 0;
    // A tile with no history has nowhere to walk from and starts settled; one
    // that just gained relief walks. See settleHeights.
    node.material.uniforms.uMorph.value = startMorph ? 0 : 1;
    if (startMorph) this.walking.add(node);
    else this.walking.delete(node);
    // What the photograph of this square says about its own green. See
    // canopy.js: a field is smooth green, a wood is green broken at crown
    // scale, and only the second gets bumps.
    if (node.material.uniforms.uCanopy) {
      node.material.uniforms.uCanopy.value = this.streamer.canopyAt?.(tile) ?? 0;
    }
    node.dirty = false;
    node.builtVersion = this.elevation.version ?? 0;
    node.used = this.streamer.frame;

    this.nodes.set(node.key, node);
    return node;
  }

  makePass() {
    const pass = new GroundPass(this.shared, this.woods);
    pass.squares = this.drawn;
    this.group.add(pass.mesh);
    return pass;
  }

  /**
   * Walk every tile that has just gained finer relief from where it was to
   * where it now is.
   *
   * The ground moves under you as elevation streams in, because it has to: a
   * tile is drawn from the finest data that has arrived, and when finer data
   * arrives the answer changes. What it does not have to do is arrive in one
   * frame. A whole tile stepping several metres between two frames is "the
   * ground moves up and down in sections" — the sections are elevation tiles
   * and the moment is the moment their data landed.
   *
   * Real time rather than frame count, so it takes the same third of a second
   * on a slideshow as on a fast machine, and clamped so a long stall does not
   * finish every morph in the frame that follows it.
   */
  settleHeights() {
    const now = performance.now();
    const dt = Math.min(0.25, (now - (this._settledAt ?? now)) / 1000);
    this._settledAt = now;
    if (dt <= 0) return;
    const stepPerFrame = dt / MORPH_SECONDS;
    for (const node of this.walking) {
      const morph = node.material?.uniforms.uMorph;
      if (morph && morph.value < 1) morph.value = Math.min(1, morph.value + stepPerFrame);
      if (morph && morph.value < 1) continue;
      this.walking.delete(node);
      node.lowest = node.minY + 5;
      node.highest = node.maxY - 5;
    }
  }

  /**
   * Height of the *drawn* surface under a point, or null if nothing is drawn
   * there yet.
   *
   * `heightAt` samples the elevation field, but a tile's mesh only carries a
   * grid of those samples and interpolates between them — so on broken ground
   * the surface you can see sits a little above the field, and standing at the
   * field's height leaves you shin-deep in it. Asking the mesh directly is what
   * keeps your feet on the ground you are actually looking at.
   */
  /** The most detailed drawn tile covering a point, or null. */
  nodeAt(x, z) {
    let best = null;
    let bestSize = Infinity;
    for (const node of this.drawn) {
      // A tile's mesh sits with its corner at the origin, spanning `size`.
      const { size } = node;
      // The smallest tile covering the point is the most detailed one.
      if (size >= bestSize) continue;
      const dx = x - node.mesh.position.x;
      const dz = z - node.mesh.position.z;
      if (dx >= 0 && dz >= 0 && dx <= size && dz <= size) {
        bestSize = node.size;
        best = node;
      }
    }
    return best;
  }

  /**
   * The height a square's parent is standing at, for ground with no data.
   *
   * Through the node tree rather than through `drawn`, which is the list the
   * walk is in the middle of rebuilding when this is called: the parent has
   * already been taken out of it and the child is not in it yet, so asking
   * `drawn` gets nothing and the square falls back to sea level — which is the
   * fault this is here to avoid.
   *
   * Walks up from the square's own tile. The first ancestor with a mesh is the
   * ground that is on screen over this spot, and its own surface is read the
   * way the shader draws it, morph and all.
   */
  ancestorHeightAt(tile, x, z) {
    for (let above = parentOf(tile); above.z >= 0; above = parentOf(above)) {
      const parent = this.nodes.get(nameOf(above));
      if (!parent || !parent.mesh || !parent.geometry || !parent.size) continue;
      const dx = x - parent.mesh.position.x;
      const dz = z - parent.mesh.position.z;
      if (dx < 0 || dz < 0 || dx > parent.size || dz > parent.size) continue;
      const pos = parent.geometry.getAttribute('position');
      const prev = parent.geometry.getAttribute('prevY');
      const morph = parent.material?.uniforms?.uMorph?.value ?? 1;
      const verts = Math.round(Math.sqrt(pos.count));
      const inner = verts - 2;
      if (inner < 2) continue;
      const cell = parent.size / (inner - 1);
      const i = 1 + clamp(Math.round(dx / cell), 0, inner - 1);
      const j = 1 + clamp(Math.round(dz / cell), 0, inner - 1);
      const k = j * verts + i;
      const now = pos.getY(k);
      const was = prev ? prev.getX(k) : now;
      const h = was + (now - was) * morph;
      return Number.isFinite(h) ? h : 0;
    }
    return 0;
  }

  meshHeightAt(x, z) {
    const best = this.nodeAt(x, z);
    if (!best) return null;
    // Straight down onto a grid seen from above is which cell and which half of
    // it. It was a ray against every triangle of the square, several times a frame.
    const morph = best.material.uniforms.uMorph.value;
    const { position } = best.mesh;
    return surfaceAt(best, (x - position.x) / best.size, (z - position.z) / best.size, morph);
  }

  /**
   * Where the surface is being *drawn*, not where it is heading.
   *
   * When fresh elevation lands, a tile does not step to the new heights, it
   * walks to them over MORPH_SECONDS — but the walk happens in the vertex
   * shader, `mix(prevY, position.y, uMorph)`, and the geometry on this side
   * holds only the destination. So a raycast lands on ground that is not there
   * yet, and for a third of a second after every correction the floor the
   * player stands on and the floor they can see are different surfaces.
   *
   * Measured over two and a half minutes of flight: the height under a fixed
   * point took 55 steps of more than a metre, 45 of more than five, the biggest
   * 82.8 m — every one of them instant on this side and a third of a second
   * long on the other. That is "a patch below appears, then the player glitches
   * down" and "floating on invisible ground above the imagery", which are the
   * same disagreement in its two signs.
   *
   * So blend the same way the shader does, from the same attribute, at the
   * point the ray actually hit. The delta is identical in local and world
   * space — the tile is axis-aligned and unscaled — so it can be applied
   * straight to the world hit.
   */
  drawnY(node, hit) {
    const y = hit.point.y;
    const morph = node.material?.uniforms?.uMorph?.value ?? 1;
    if (morph >= 1 || !hit.face) return y;
    const geometry = node.mesh.geometry;
    const prev = geometry.getAttribute('prevY');
    const position = geometry.getAttribute('position');
    if (!prev || !position) return y;
    this._triA.fromBufferAttribute(position, hit.face.a);
    this._triB.fromBufferAttribute(position, hit.face.b);
    this._triC.fromBufferAttribute(position, hit.face.c);
    node.mesh.worldToLocal(this._hitLocal.copy(hit.point));
    if (!THREE.Triangle.getBarycoord(this._hitLocal, this._triA, this._triB, this._triC, this._bary)) {
      return y;
    }
    const destY =
      this._triA.y * this._bary.x + this._triB.y * this._bary.y + this._triC.y * this._bary.z;
    const prevAt =
      prev.getX(hit.face.a) * this._bary.x
      + prev.getX(hit.face.b) * this._bary.y
      + prev.getX(hit.face.c) * this._bary.z;
    // Same blend, same direction: where the shader has got to, not where it is
    // going.
    return y + (prevAt - destY) * (1 - morph);
  }

  /**
   * Mark nearby tiles for a rebuild when fresh elevation data lands.
   *
   * Every node, not only the ones being drawn. Walking `drawn` alone meant a
   * tile that had been culled could never be refreshed, which mattered because
   * the commonest reason to be culled was having been built flat before the
   * relief arrived — so the nodes most in need of a rebuild were exactly the
   * ones the loop could not see.
   */
  invalidateStale(camX, camZ, maxPerFrame = 400) {
    const version = this.elevation.version ?? 0;
    const moment = typeof performance === 'undefined' ? Date.now() : performance.now();
    const reach = this.keepDistance ?? this.renderDistance;
    let marked = 0;
    for (const node of this.nodes.values()) {
      if (marked >= maxPerFrame) break;
      if (node.builtVersion === version || !node.mesh || node.dirty) continue;
      // Asked of each square four times a second rather than sixty. See
      // MOVED_CHECK_MS.
      if (moment - (node.movedCheckedAt ?? -Infinity) < MOVED_CHECK_MS) continue;
      const size = node.size ?? 0;
      const dx = node.mesh.position.x + size / 2 - camX;
      const dz = node.mesh.position.z + size / 2 - camZ;
      // Out of reach entirely: leave it alone and leave its version alone too.
      //
      // It used to be *stamped* with the current version instead — "too far
      // away to be worth a rebuild" — which does not mean "skip it", it means
      // "declare it up to date". Six kilometres out, that was most of the
      // world: ground is drawn to twenty-four and further, so every tile past
      // six was permanently certified fresh and could never be rebuilt again,
      // however much better the elevation under it got. Those are the terraces
      // — meshes made before the relief landed, marked as finished, standing
      // at the wrong height beside neighbours that were built later.
      if (Math.hypot(dx, dz) > reach) continue;
      // Only if there is actually something better to build it from. Any tile
      // landing anywhere bumps the version, and marking every node on every
      // bump would have the quadtree rebuilding the same mesh from the same
      // numbers for as long as anything at all was streaming.
      //
      // "Something better" was read as "a deeper elevation zoom is available
      // here", and that misses the case that actually shows. The height field
      // is not a pure function of position: `sampleFrom` fades a fine value
      // back into the coarse one along any edge where the finer tile has no
      // neighbour yet, so what a point reads depends on *which* elevation
      // tiles happen to be loaded, not only on how deep they go. A square built
      // before that neighbour arrived and the square beside it built after both
      // report the same deepest zoom, are both clean by this test, and stand at
      // different heights.
      //
      // Measured over the Black Forest: two zoom-16 squares sharing an edge,
      // both built from elevation zoom 7, both wanting zoom 7, neither marked
      // dirty, both fully settled — 135 metres apart, for forty-five seconds,
      // until the whole area advanced to zoom 8 together and they agreed again.
      // That is the ground dropping and snapping back.
      //
      // So the question is asked of the ground rather than of the bookkeeping:
      // re-sample the five points the mesh was built through and see whether
      // any of them has moved. Five samples against a rebuild is cheap, and it
      // marks only squares whose surface really has changed, which is what the
      // zoom test was trying to approximate.
      node.movedCheckedAt = moment;
      // A deeper elevation zoom being available used to force the rebuild on
      // its own. It is the wrong question: what matters is whether the surface
      // this square would draw differs from the one on screen by enough to be
      // worth a visible move, and that is measured rather than inferred.
      if (!this.groundMoved(node, this.seeableMove(node, size, camX, camZ))) continue;
      node.dirty = true;
      marked++;
    }
  }

  /**
   * Where to ask whether a square's ground has moved: x, z, x, z, flat.
   *
   * The corners and the middle were the whole set, and they miss the case this
   * check exists for. Two squares disagree *along the edge they share*, because
   * that is where `sampleFrom` fades a fine elevation value into the coarse one
   * while the finer neighbour is missing — and a corner is shared with three
   * other squares, so it is the least likely point on the square to be the one
   * that moved. Measured over the Tibetan plateau with the corners-and-middle
   * set: two zoom-14 squares standing 103.5 metres apart with neither marked
   * dirty, because two kilometres of edge had moved between five samples that
   * had not.
   *
   * So the edges are walked as well, at a spacing that follows the square: one
   * inner point per edge on anything under half a kilometre, four on the
   * biggest, which is a sample every four hundred metres at worst.
   */
  movedProbes(x, z, size, out = []) {
    out.length = 0;
    const perEdge = clamp(Math.round(size / 256), 1, 4);
    out.push(x, z, x + size, z, x, z + size, x + size, z + size,
      x + size / 2, z + size / 2);
    for (let i = 1; i <= perEdge; i++) {
      const t = i / (perEdge + 1);
      const a = x + size * t;
      const b = z + size * t;
      out.push(a, z, a, z + size, x, b, x + size, b);
    }
    return out;
  }

  /**
   * How far this square's ground may move before redrawing it is worth doing.
   *
   * Two questions in one number. How far away is it — a metre on the horizon
   * is not a metre under your feet, and the thing being avoided is a *visible*
   * move. And is a better elevation tile still coming for it — because if one
   * is, the answer on screen is provisional and the next one will not be
   * closer to the truth in any way you could see, just different.
   */
  seeableMove(node, size, camX, camZ) {
    const cx = node.mesh.position.x + size / 2;
    const cz = node.mesh.position.z + size / 2;
    const seeable = Math.max(MOVED_MIN_M,
      Math.hypot(cx - camX, cz - camZ) * MOVED_MIN_RAD);
    /*
      And distance is all of it, because distance cannot desynchronise
      neighbours: two squares beside each other are the same distance away and
      so get the same answer.

      Holding a square back until it gets the elevation zoom it asked for was
      tried, and it does what it aims at — one point's rebuilds fell from eight
      to three and its direction changes from four to two. It is still wrong. A
      square that holds is a snapshot of the height field from a different
      moment than its neighbour's, and the field being continuous does not make
      two meshes built from two versions of it meet. Measured flying the Alps
      with the hold in: neighbours three elevation zooms apart, steps of 488
      metres between them, and up to 218 metres of daylight under the curtain,
      where without it the worst was three. Cracks are worse than settling.

      Sharing the timing instead of the data — one step for the whole view,
      every square rebuilding on it together — was tried too, and measured
      worse still: between steps the squares drift apart for the same reason,
      and the steps are rare enough that they drift a long way.

      What is left of the ground moving as it loads is the elevation source
      disagreeing with itself. Measured at one fixed point in the Bernese Alps,
      with the cache evicting nothing and deleting nothing, the DEM read 1614,
      1566, 1352, 1756, 1760 and 1888 metres as zooms 6 through 11 landed. A
      zoom-8 pixel is six hundred metres across and averages a whole ridge:
      those are honest answers to different questions, and there is no
      bookkeeping that turns them into one answer.
    */
    return seeable;
  }

  /**
   * What the heights say now of the ground under a square: the finest there are
   * of it, how far the furthest of the points `movedProbes` names has moved since
   * the square was built, and whether all of them are sea.
   *
   * Written on the square, and asked again only when heights have come or gone
   * there. Any tile landing anywhere used to have it asked again of every square,
   * and in flight that is all the time.
   */
  lookUnder(node) {
    const { elevation } = this;
    const { changes } = elevation;
    if (node.lookedAt === changes) return;
    const { z, x, y } = node.tile;
    const n = 2 ** z;
    const same = node.lookedAt <= changes
      && !elevation.changedSince(node.lookedAt, x / n, y / n, (x + 1) / n, (y + 1) / n);
    node.lookedAt = changes;
    if (same) return;
    node.bestZoom = elevation.zoomIn(node.tile);
    node.heights = elevation.coverOf(z, x, y);
    const points = this.movedProbes(node.mesh.position.x, node.mesh.position.z,
      node.size, this._probeScratch ??= []);
    node.moved = 0;
    node.allSea = true;
    for (let i = 0; i < points.length; i += 2) {
      const now = this.heightAt(points[i], points[i + 1]);
      if (!(now <= 0.5)) node.allSea = false;
      const far = Math.abs(now - node.builtHeights[i / 2]);
      if (far > node.moved) node.moved = far;
    }
  }

  /** Whether the heights loaded now say this whole square is sea. */
  isSea(node) {
    this.lookUnder(node);
    return node.allSea;
  }

  /**
   * Has the ground under this square actually moved since it was built?
   *
   * The points `movedProbes` names, re-sampled from the height field and
   * compared with what the mesh was made from: see lookUnder.
   */
  groundMoved(node, enough = MOVED_MIN_M) {
    this.lookUnder(node);
    return node.moved > enough;
  }

  /**
   * Throw away built squares when there are too many, furthest first, and
   * never one the next frame is likely to need.
   *
   * Ground you flew over thirty seconds ago used to be evicted the moment the
   * cache filled, so turning round rebuilt it from nothing — a wall of empty
   * ground where you had just been. Anything inside the keep radius survives
   * the cull; only when *that* alone overflows does distance decide.
   *
   * Two more things are kept. The parent and grandparent of every square on
   * screen: they are what the ground merges back into as you move, and one
   * that had been thrown away came back as a coarse stand-in first and then
   * settled into place — ground rising and sliding back down, over and over,
   * as you fly. And among what may go, the furthest goes first rather than
   * the least recently drawn: everything behind you is equally "not drawn",
   * and the ground just behind you is what you see when you turn round.
   */
  evict(limit, camX = 0, camZ = 0) {
    if (this.nodes.size <= limit) return;
    const keep = (this.keepDistance ?? Infinity) ** 2;
    const needed = new Set();
    for (const node of this.drawn) {
      let above = node.tile;
      for (let up = 0; up < 2 && above.z > 0; up++) {
        above = parentOf(above);
        needed.add(nameOf(above));
      }
    }
    // And never one this frame had a use for, drawn or not. The limit is what is
    // kept to spare: thrown out while it was wanted, a square was built again the
    // next frame, which put another over the limit, and so on for ever.
    const { frame } = this.streamer;
    const near = [];
    const far = [];
    for (const node of this.nodes.values()) {
      if (!node.mesh || needed.has(node.key)) continue;
      if (frame !== undefined && node.used === frame) continue;
      const dx = node.mesh.position.x + (node.size ?? 0) / 2 - camX;
      const dz = node.mesh.position.z + (node.size ?? 0) / 2 - camZ;
      node._away = dx * dx + dz * dz;
      (node._away <= keep ? near : far).push(node);
    }
    far.sort((a, b) => b._away - a._away);
    near.sort((a, b) => b._away - a._away);

    let excess = this.nodes.size - limit;
    for (const node of [...far, ...near]) {
      if (excess <= 0) break;
      if (node.mesh && node.mesh.visible) continue;
      this.disposeNode(node);
      this.nodes.delete(node.key);
      excess--;
    }
  }

  disposeNode(node) {
    if (node.mesh) node.mesh.visible = false;
    this.walking.delete(node);
    this.pass?.release(node);
    strip(node);
    node.mesh = null;
    node.material = null;
  }
}

/**
 * Mark the cells of a stand-in that `tile` needs it to cover. See Terrain.show.
 *
 * The stand-in is split eight by eight, which is three levels below it. A leaf
 * three or more levels down falls in one cell; one or two levels down it
 * covers a block of four by four or two by two. Cells are numbered row-major
 * from the north-west corner — the same way round as the square's texture
 * coordinates, which run with tile x and tile y — and kept as two 32-bit words.
 */
export function standInCells(standIn, tile, into) {
  const d = tile.z - standIn.z;
  if (d < 1) return into;
  let x0;
  let y0;
  let span;
  if (d >= 3) {
    const s = d - 3;
    x0 = (tile.x >> s) - standIn.x * 8;
    y0 = (tile.y >> s) - standIn.y * 8;
    span = 1;
  } else {
    span = 8 >> d;
    x0 = (tile.x - standIn.x * (1 << d)) * span;
    y0 = (tile.y - standIn.y * (1 << d)) * span;
  }
  for (let y = y0; y < y0 + span; y++) {
    if (y < 0 || y > 7) continue;
    for (let x = x0; x < x0 + span; x++) {
      if (x < 0 || x > 7) continue;
      const bit = y * 8 + x;
      if (bit < 32) into.cellsLo |= 1 << bit;
      else into.cellsHi |= 1 << (bit - 32);
    }
  }
  return into;
}
