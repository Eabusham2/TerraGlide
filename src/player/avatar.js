import * as THREE from '../../vendor/three/three.module.js';
import { clamp, damp, dampAngle, smoothstep, wrapAngle } from '../core/math.js';
import { ASSET_BASE } from '../core/paths.js';
import { SWORD_SLOT } from '../net/protocol.js';
import { loadBakedBody, wearBakedBody } from './bakedBody.js';

/**
 * The built firework's tube and cone together, in metres, and how far up it the
 * fist closes.
 *
 * Named because the scanned mesh has to match them: it is dropped into the same
 * pivot and has to stand the same height above the same grip, or the aim swings
 * it round a point in mid-air. Taken from makeRocket, which builds a 0.14 tube
 * at y = 0.04 with a 0.05 cone on top of it.
 */
const ARM_LENGTH = 0.3;
const ROCKET_LEN = 0.19;
const ROCKET_GRIP = 0.03;
/**
 * How wide the built figure's fist is, and so how wide the built firework is:
 * the tube is 52 mm across and so is the hand, which is why it reads as held.
 * The scanned figure's hand is another size, and the rocket is scaled to it.
 */
const BUILT_FIST = 0.052;
/**
 * How far the scanned firework's foot hangs below the grip.
 *
 * It is not ROCKET_GRIP, which is the built one's: that rocket is a plain tube
 * and a stick, and three centimetres of it below the fist is tail. The scanned
 * one has *fins* at its base, and with the base three centimetres down those
 * fins sat exactly at finger height and stuck out through the fingers. Far
 * enough down that the fins clear the hand entirely and the part inside the
 * fist is plain tube.
 */
const SCAN_ROCKET_FOOT = 0.105;
/**
 * How far up the fist the grip sits, as a share of the fist's own height from
 * fingertips to wrist. A closed hand holds a stick through the ring its curled
 * fingers make, which is above the middle of the fist.
 */
const GRIP_RISE = 0.13;
/**
 * And how much wider than the fist the tube is drawn, so the fingers close
 * round something rather than beside it.
 */
const GRIP_FILL = 1.0;
/**
 * Whether to press a groove into the fist for the firework to lie in.
 *
 * Off, and it should stay off until the firework is thinner. The groove works
 * - it is the only thing that can stop a rigid tube clipping through a fist
 * with no hole in it - but it works by pushing every vertex inside the tube
 * out to the tube's surface, and this tube is 94 mm across against a fist 94
 * mm across. Grooving half a hand away does not leave a hand. At a third of
 * that width it would be a groove; at this width it is a demolition.
 */
const GRIP_GROOVE = false;
/**
 * A final nudge on where the firework sits, in metres: up, and to the right as
 * seen by someone facing the player.
 *
 * The sign was backwards here until a pair of shots taken from a camera fixed
 * on the fist - rather than on the firework, which drags the camera with it
 * and makes any nudge look like nothing moved - showed the tube going the
 * other way. The figure faces -Z, so a viewer stands on -Z looking towards +Z
 * with up +Y, and their right hand points along -X, not +X: +X is the body's
 * own right, which is the viewer's left because he is facing them.
 *
 * In metres rather than as a share of the fist, because the asks are in
 * eighths and sixteenths of an inch and a fraction of a hand is not.
 *
 * The upward figure carries twelve millimetres that are not an ask. The grip
 * is the mean of the fist's vertices, so which vertices count as fist is part
 * of it, and clearing the long-range weight dribble (see SKIN_MINOR) let
 * twelve more millimetres of wrist in and dropped that mean; stopping the arm
 * at the wing moved it again. Nineteen and a half back up puts the firework
 * exactly where it was signed off, measured rather than eyeballed: -353.8 mm
 * in the hand's own frame, through every change to the weights.
 */
const GRIP_NUDGE = [0.035375, -0.011112];
/** How far out of the fist it sits, as a share of the fist's width. */
const GRIP_OUT = 0.0;
/** How far behind the fist's axis it sits, as a share of the fist's width. */
const GRIP_BACK = 0.0;
/*
  The grip, frozen to where it was signed off.

  handOfTheScan() measures the fist off the skinned mesh, so the shoulder
  cut — which re-weights the arm — drags the hold every time the cut is
  tuned: the same GRIP_NUDGE that reads as -353.8 mm before the cut reads as
  -334.3 mm after it, the firework creeping up and out of the hand. The cure
  is to stop measuring. These are the exact numbers handOfTheScan() produced
  at the commit where the standing grip was approved (b81120e) — the grip
  vector in the shoulder's frame, the fist's width, and the lay angle —
  captured once and pinned here so the firework sits in the hand the same way
  no matter what the arm cut does afterwards. Nose out the front, fins out
  the back, level. Re-derive by rendering that commit and reading
  window.__scanGrip(); do not hand-edit.
*/
const SCAN_GRIP_LOCK = {
  grip: [0.05019238208580014, -0.3537787383715969, -0.02659918510831961],
  fist: 0.0901755653321743,
  turn: 1.4403373228047305,
};
/**
 * Whether the scanned firework (and sword) is wanted. One switch with the
 * scanned body now: the detailed models come together or not at all.
 */
function scannedRocketWanted() {
  return !!settings.get('detailedPlayerModel');
}
/** White, for lightening the slot colour before it tints a photograph. */
const WHITE_TINT = new THREE.Color(0xffffff);
/** Scratch, so measuring the scan's fist allocates nothing. */
const _grip = new THREE.Vector3();
import { litLikeTheWorld } from './effects.js';
import { settings } from '../core/settings.js';
import { ROCKET_COLOURS, WALK_MPS } from './player.js';

/**
 * The character.
 *
 * You see it in third person and in freecam, and — with the head hidden — you
 * see your own body in first person too: legs below you, arms out in front when
 * the wings are open, which is what makes strafing and flying read as yours.
 *
 * The model faces -Z, the direction three.js treats as forward, so the root
 * yaw is simply the negative of the compass bearing. Getting that wrong is what
 * used to lay the character out backwards in a glide and look upside down.
 *
 * Built at 1 metre tall and scaled to the player's height, so growing works for
 * free.
 */

const SKIN = 0xb9906f;
const JACKET = 0x53627a;
/**
 * The sleeves, a shade off the chest.
 *
 * An arm hangs flush against the side of the chest — that is where an arm is,
 * and moving it out to make a gap detaches the shoulder. So what separates
 * them has to be tone rather than daylight, which is also what separates them
 * on a real jacket: a sleeve is a different panel of cloth, cut on a different
 * grain, and it never quite matches the front. Without this the standing
 * figure is one slab of jacket from shoulder to hip with no arms in it at all.
 */
const SLEEVE = 0x46556c;
// Lightened from 0x3a4149. Measured against the rest of the body under the
// game's own lights, the trousers came back at 87 while the wings above them
// read 130 — and a gliding figure is mostly trailing legs, so the character
// read as a dark slab hung under two pale sails. Cloth this dark is a colour a
// person would wear; it is not a colour a character can be lit in.
const TROUSERS = 0x4d5665;
const BOOTS = 0x23262b;
// Darker than it was: from above, the top of a wing is the one surface facing
// both the sun and the camera, and at 0x8d9a86 it came back at 142 against a
// body at 87 — a pale board with a dark blob under it. See tools/model.mjs.
const WING = 0x67725e;
/** What a wing gets, against SELF_FILL. See the material factory. */
const WING_FILL = 0.12;
// Dark enough to be seen. It was 0x5f6a5b against a membrane of 0x67725e —
// luma 100 against 108, a difference of eight, which is no difference at all
// at the size a gliding figure occupies. The leading edge is the one mark on
// the wing that says which way it is pointing, so it has to read.
const WING_EDGE = 0x3f4739;
const ROCKET = 0xc9a97c;

/**
 * The character carries its own fill light.
 *
 * The scene has a sun and a hemisphere, which is the right lighting for a
 * landscape and the wrong lighting for the one object that has to stay
 * readable in it. Glide with the sun ahead of you and every surface pointing
 * at the chase camera is a back face: it gets the hemisphere's ground colour,
 * 0x4a4a44, and nothing else. A jacket at 0x53627a lit by that alone is a
 * black slab with a silhouette — which is exactly what the body looked like
 * from behind, a grey wardrobe hanging under the wings.
 *
 * A film crew fixes it with a fill light off the key. Doing that literally
 * would mean a light following the camera, and a light is a light: every
 * shader in the world pays for it, for the sake of one object a couple of
 * hundred triangles big. Self-emissive is the same fill with none of that
 * cost, and it lands on the character and on nothing else in the world.
 *
 * A fraction of each garment's own colour, so the fill is the colour the
 * garment is rather than a grey wash over it — and a floor under it, because
 * a quarter of nearly nothing is still nothing and the trousers and the boots
 * are dark enough that the fraction alone left them black.
 */
const SELF_FILL = 0.28;
const FILL_FLOOR = 0.085;

/**
 * How far the head may twist before the body gives up and turns to follow.
 * Minecraft uses fifty degrees and it is the single detail that makes a
 * first-person body read as a body rather than a pair of floating arms: you
 * glance sideways and your shoulders stay put, you keep turning and they come
 * round after you.
 */
const BODY_LIMIT = 0.87;
/** How briskly the body catches up, in damp-per-second. */
const BODY_TURN = 8;
/**
 * How far back the model sits in first person, as a fraction of height.
 *
 * The eye is at 0.94 and the chest tops out at 0.81, so without this you are
 * looking straight into your own jacket the moment you glance down — it fills
 * the screen at the near plane. Real proportions have the same gap; what they
 * also have is eyes set forward of the spine, which is what this restores.
 * Roughly ten centimetres on a person, so a fifteenth of standing height.
 *
 * Enough to look *over* your chest, and no more: push it further and glancing
 * down shows the ground where your legs ought to be.
 */
/**
 * Zero, now that the camera moves forward instead.
 *
 * Walking the whole body backwards cleared the chest and put the feet behind
 * you, which is the wrong trade: you look down far more often than you look at
 * your own back. The rig leans the camera out to where a face is instead —
 * see EYE_FORWARD — and the body stays where the body is.
 */
const BODY_BACK = 0;
/**
 * Where the glide pose turns, as a fraction of height.
 *
 * It used to turn about the feet, which is where a model's origin happens to
 * be and nowhere a body bends. Laying out a 1.9 m figure about its ankles
 * threw the whole thing a metre and a half forward and down, so in first
 * person you flew along looking at your own back from behind — a paper
 * aeroplane two metres ahead of your face rather than a body you were inside.
 * Turning about the base of the neck instead keeps the head where the eyes
 * are and trails the spine, hips and legs out behind you, which is what lying
 * face down actually looks like from inside.
 *
 * The number is the eye height exactly, so in first person the pose turns
 * about the camera itself: every part of you keeps its own distance from your
 * eye whatever attitude you are in, and nothing can swing through your head.
 */
const POSE_PIVOT = 0.94;

/**
 * The held view model: how far in front of the eye it sits, and where in the
 * frame it hangs as a fraction of the half-frustum at that distance.
 *
 * Anchored to the frustum rather than to fixed metres because the frame is not
 * a fixed shape: a phone held upright is narrower than it is tall, and a hand
 * parked at a fixed x sails off the side of it. Proportions of the frustum
 * keep it in the bottom-right corner at every aspect from 9:21 to 32:9.
 */
/**
 * The two poses, as [across, down, forward, pitch, yaw, roll].
 *
 * `across` and `down` are fractions of the half-frustum at the pose's own
 * depth, so they mean "this far toward the corner" rather than "this many
 * metres" and survive being handed a phone stood on its end. `forward` is
 * metres from the eye and the last three are radians.
 *
 * HELD is a firework carried at your side, the way Minecraft holds an item.
 * GLIDE is the superman pose from inside it: both arms out along the flight
 * path, converging ahead of you, entering frame from the bottom corners.
 */
const HAND_HELD = [0.62, 0.82, 0.52, -0.35, 0, 0.34];
const HAND_GLIDE = [0.62, 0.62, 0.85, -1.3, 0.42, 0.1];
/** DIVE is both arms out, from inside: the forearms run outward from the
 *  bottom of the frame toward its edges instead of converging ahead. */
const HAND_DIVE = [0.55, 0.6, 0.8, -1.2, 0, -1.3];

/**
 * Your kit — jacket, trousers, wings — can carry a generated texture in every
 * mode, unlike the scenery. The rule about generated art has always been about
 * the *world*: nothing invented may stand in where real map data belongs. The
 * character has no real-world counterpart to fetch, in any provider, so there
 * is nothing here for a texture to displace. Absent the files it stays flat
 * colour, which is what the single-file build gets.
 *
 * What they carry is the *weave*, not the colour.
 *
 * They used to carry both: the material's colour was set to white when a
 * texture arrived, so the photograph decided what the garment looked like and
 * every colour chosen in this file was dead code in the served build. Which
 * would be fine if the four photographs had been balanced against each other,
 * and they were not — mean luminance 183 for the wing, 41 for the trousers, a
 * four-and-a-half to one range across one character. That is the whole of
 * "pale sails over a dark body": the wings were near-white cloth and the legs
 * were near-black, and no amount of adjusting constants that the loader threw
 * away was ever going to change it.
 *
 * So each one is reduced to luminance and normalised to this mean before it is
 * used, which turns a photograph of a material into a detail map: it modulates
 * around one rather than replacing what it multiplies. The colour then comes
 * from the constants above, the weave comes from the photograph, and the
 * served build and the single file finally look the same.
 */
const WEAVE_MEAN = 232;

/** The firework mesh runs along its own +Y; these are what it gets aimed at. */
/**
 * Closer than this to the eye and a part of your own body is not visible, it
 * is something you are inside.
 *
 * It was 0.34 of height, which on a 1.83 m player is a bubble 62 cm across —
 * and a thing held in your hand sits 30 to 45 cm from your eye, so the
 * backstop was deleting the firework at every distance a hand actually holds
 * one at. It is meant to catch the case where an attitude nobody predicted
 * puts a limb through the lens, so it belongs just past the near plane and not
 * out at arm's length: 0.12 of height is 22 cm, against a near plane of 15.
 */
const TOO_CLOSE_M = 0.12;
const ROCKET_AXIS = new THREE.Vector3(0, 1, 0);
/**
 * How a firework is carried when it is not pushing you: down and out from the
 * fist, as [pitch, yaw out from the body] in radians.
 *
 * Aiming it along your look is right the moment it fires - thrust runs that
 * way, and a rocket about to throw you at the sky pointing off to one side is
 * the fault that put this rule in - but it is wrong for a thing merely being
 * held. Standing still and facing a camera, "along your look" is *at the
 * camera*, so the whole firework foreshortens into a blob: end-on from the
 * front, end-on from a chase camera behind, and only ever broadside from a
 * three-quarter angle nobody plays at. Carried across the hand it reads from
 * everywhere, and it snaps to the aim as soon as one is lit.
 */
const HELD_REST = [0.049, 0.234];
/**
 * How far a lit firework is lifted off the thrust line, toward the sky, in
 * flight (radians). Aimed exactly along the thrust it points straight away
 * from the chase camera behind and straight at anyone in front - end-on from
 * both, a red dot in the fist. Lifted, it reads as a firework from either.
 * Only in the air: scaled by the glide, so a rocket held or fired on the
 * ground is aimed as it was.
 */
const ROCKET_FLIGHT_LIFT = 0.6;
const _liftUp = new THREE.Vector3();
/** Scratch for that attitude and for the blend into the aimed one. */
const _carry = new THREE.Vector3();
const _carryQuat = new THREE.Quaternion();
// The two ends of the firework's turn, each already in the frame of whatever
// the firework hangs from, so the blend between them is a blend of one thing.
const _carryLocal = new THREE.Quaternion();
const _aimLocal = new THREE.Quaternion();
// And the tube's own line in each, for swinging one onto the other.
const _gripAxis = new THREE.Vector3();
const _thrustAxis = new THREE.Vector3();
// And the joint's rotation with the walk taken out of it. See aimRocket.
const _restHold = new THREE.Quaternion();
/**
 * Where the held one points, in view space.
 *
 * Not straight down the view axis, even though that is exactly where the
 * thrust goes: aim it there and you are looking down the barrel, so the whole
 * rocket hides behind the fist and only the guide stick shows. Up and inward
 * from the corner keeps its length on screen and still reads as pointing the
 * way you are about to go. The world model has no such problem and is aimed at
 * the look vector itself, which is what you see from the chase camera.
 */
const VIEW_AIM = new THREE.Vector3(-0.3, 0.55, -0.78).normalize();

/**
 * Where the legs hang from, how long they are, and how tall a boot is — all as
 * fractions of standing height, and all three used to place the boots too.
 *
 * They have to add up: HIP_Y - LEG_LENGTH - BOOT_HEIGHT is where the sole
 * lands, and it must be zero, because the model is built one unit tall with
 * the origin at the feet and scaled to the player's height. It did not add up
 * — 0.51 - 0.36 - 0.05 = 0.10 — and the boots were placed by a hand-written
 * offset that missed in the other direction, so the legs floated and the boots
 * sank.
 */
/**
 * How many tiles of a cloth photograph fit across one body height.
 *
 * A weave photograph stands for about twelve centimetres of real fabric, and a
 * body is a shade under two metres, so about sixteen of them head to foot.
 */
const CLOTH_TILES_PER_HEIGHT = 16.5;

const HIP_Y = 0.51;
/**
 * A jump, as the legs and arms do it: how fast it is going up at the start,
 * metres a second for a grown person, and how long somebody has to be falling
 * before it is a fall and not a step down off something.
 */
const LEAP_MPS = 8.4;
const FALL_AFTER_S = 0.2;
/** How far the hips drop as the legs take a landing, as a share of your height. */
const LANDING_DIP = 0.03;
const LEG_LENGTH = 0.46;
const BOOT_HEIGHT = 0.05;

/**
 * The joints to give the scanned body.
 *
 * A generated mesh arrives as one fused surface with no skeleton, which is why
 * it stood there rigid while the built figure walked, and why the firework hung
 * in mid-air beside it: the hand the rocket is held in belongs to the built
 * arm, and the scan's own hand was wherever the scan happened to have left it.
 *
 * These are the joints the built figure has and therefore the only ones worth
 * giving it — a shoulder each side, a hip each side, and a neck. No elbow, no
 * knee, no spine, because the built model has none either and the two have to
 * move alike. `at` is where the joint turns, in the same body-space numbers the
 * built rig is laid out in above, so the two skeletons are the same skeleton.
 * `spans` are the lengths of body that joint owns, used only to work out which
 * vertices follow it — a list, because a shoulder needs a collarbone as well
 * as a spine to hang off.
 *
 * The arm segment starts below the shoulder rather than at it, so the cap of
 * the shoulder stays with the chest instead of swinging away from it.
 *
 * The neck joint sits at the middle of the head rather than at the throat, for
 * the same reason the built head is a box that turns about its own centre: a
 * head hung off the throat *swings* when it pitches, and the glide pitches it
 * seventy degrees, which left the scan flying along with its face dangling
 * under its chest. Turning about the middle changes where it looks without
 * moving where it is.
 */
/**
 * How far the arm joints are set back from the skin they claim, in metres of
 * walking over the mesh.
 *
 * A vertex goes to whichever joint's seed patch is nearest across the surface,
 * and from the shoulder seam the walk out along the sleeve and the walk in
 * across the chest are about the same length - so the shoulder joint took a
 * wedge of the jacket front with it, halfway to the sternum. Standing that is
 * invisible. Putting the arm up to fly is a ninety-degree turn on that joint,
 * and it dragged the chest and the collar up into the armpit with the sleeve.
 *
 * Adding a setback to the arms' distances alone moves the boundary out along
 * the arm without moving any other boundary: the arm still owns the arm,
 * because nothing else is anywhere near it, and the collarbone and the chest
 * get the shoulder back. A bend at the shoulder then bends the shoulder.
 */
const SCAN_ARM_SETBACK = -0.13;
/**
 * How much further up the arm reaches at the back of the shoulder than at the
 * front, in the same units as the setback, so the hand-over line climbs
 * towards the spine instead of running round level.
 *
 * A distance and not a multiple of the setback. As a multiple it could not be
 * asked the two questions separately: raising the whole ring means shrinking
 * the setback, and shrinking the setback took the tilt with it, so the line
 * came up flat.
 */
const SCAN_ARM_RAKE = 0.0;
/** The depth over which it rakes: about half a shoulder, front to back. */
const SCAN_ARM_REACH = 0.09;
/** Sideways tilt (unused; the slicing plane places the seam). */
const SCAN_ARM_SWAY = 0.0;
/** The across distance the sway pivots about. */
const SCAN_ARM_HIP = 0.17;
/**
 * The knife that cuts the arm off the body: a point on the plane and its
 * normal, pointing down the arm toward the hand, on the figure's right.
 */
export const SCAN_ARM_WALL = {
  at: [0.102, 0.720, 0.0],
  to: [1.0, -0.07, 0.0],
  up: [1.0, -0.10, 0.0],   // over the armpit: the same line, its top leaning a touch further out
  soft: 0.004,
  band: 0.075,
  only: 0.35,
};
/** The armpit height: the cut is an armhole loop from here up, not a seam that
 *  runs on down the length of the sleeve. */
const SCAN_ARM_PIT = 0.72;
/** How far back the cut reaches. The elytra is welded to the back of the
 *  shoulder, so the arm stops short of it: only the front of the shoulder,
 *  ahead of this depth, swings with the arm; the rest stays with the body. */
const SCAN_ARM_BACK = 0.01;
/** Except the jacket. The back wall of the shoulder sits a finger's width
 *  behind that depth, with the wing's feather roots welded on just behind it:
 *  in place they interleave, but in colour they do not - the jacket is green
 *  and the feathers grey. So back to this depth the green goes with the arm,
 *  and left on the body it was the back of the shoulder floating in mid-air
 *  where the arm had been. */
const SCAN_ARM_COAT = 0.05;
/** The foot of the weld: the scan has the sleeve fused to the jacket from the
 *  armpit down to here, and below it the two are apart - so the cut has to go
 *  through the weld, and below it the sleeve comes away whole. */
const SCAN_ARM_WELD = 0.62;
/** A sliver of the jacket's side at the foot of the weld, hugging the chest,
 *  that the sleeve took with it and that hung under the raised arm as a flap:
 *  between these heights and this close in, it stays on the body. Mirrored. */
const SCAN_ARM_SLIVER = { from: 0.58, to: 0.635, inside: 0.12 };
/** Below this height, under the armpit, the chest's side is erased where it
 *  meets the cut: the chest's lid is cut off level here, and the thin slivers
 *  of jacket beside it go. They hung off the chest in jagged teeth with the
 *  arm out, and with it down they are inside the crease. See eraseTheTail. */
const SCAN_ARM_TAIL = { below: 0.645, from: 0.56, back: 0.02, near: 0.001 };
/** How the arm's cut is closed: by a strip from the cut's own edge onto the
 *  fill, in `rings` steps, on a cut edge at least `rim` long; the small holes
 *  elsewhere keep a flat lid. See capTheCut. */
const SCAN_ARM_SEAM = { rings: 3, rim: 30 };
/** The arm continued past its cut, round, as a Lego arm is. Raised, the
 *  side of the arm that faced the chest is its underside, and the cut left it
 *  a slanted face from the shoulder partway down the arm, with air under it.
 *  This is the sleeve carried on through the cut: a rounded solid on the arm,
 *  along the sleeve's own line, kept inside the sleeve everywhere but on the
 *  cut's side, where it reaches into the chest. At rest it is inside the
 *  sleeve and the chest and nothing shows; arm out, it is the arm's round
 *  underside all the way to the shoulder. Centre, half-extents, on the right,
 *  and `lean`: how far it moves out per unit down, along the sleeve. */
const SCAN_ARM_PLUG = {
  at: [0.1125, 0.69, -0.025], radii: [0.030, 0.13, 0.035], lean: -0.37,
  band: 0.006,       // the height steps its depth is read off the cut edge in
  overlap: -0.004,    // and how far past that edge it reaches, front and back
  square: 4,          // how square its cross-section is: 2 an ellipse, higher squarer
};
/*
  Below the armpit the arm is its sleeve, and nothing more.

  The cut decides the shoulder, but under it the distance weighting decides,
  and the scan was generated with the arm hanging against the jacket - fused
  to it in places, so the mesh itself runs from the sleeve into the side of
  the torso. The weighting follows that surface and hands the arm the whole
  side and front panel of the jacket under it, pocket and all. Raise the arm
  and that panel comes with it: a web of jacket from the armpit to the hip,
  stretched between the arm and the body - the opposite of a clean cut.

  So under the armpit the arm keeps only what lies on the sleeve: an elliptical
  tube round the sleeve's own centre line, measured off the scan in cross
  section. The centre drifts in toward the shoulder as it climbs (the arm
  hangs out from the body); `across` and `through` are the sleeve's half-width
  side to side and front to back; `keep` is the margin, which sits in the gap
  between the sleeve's inner wall (about 1.1) and the jacket wall beside it
  (about 1.4). The hand, below `from`, is only ever the arm's and is left alone.
  Mirrored for the left arm.
*/
const SCAN_SLEEVE = {
  bottom: [0.185, 0.48],   // sleeve centre x at this height...
  top: [0.152, 0.66],      // ...and at this one
  z: -0.035,
  across: 0.045,
  through: 0.058,
  keep: 1.25,
  from: 0.48,
  over: 0.05,              // and how far past the armpit the sleeve is still the arm's
};

/**
 * Which side of the cut a point is on, and how far: positive on the arm's,
 * negative on the body's, zero on the knife itself. The same knife weighScan
 * cuts the weights with - the plane and the depth limit over the armpit, the
 * sleeve's tube under it - put as one distance, so splitAtTheCut can part the
 * seam exactly where the knife crosses each edge. Mirrored for the left arm.
 */
/** How far outboard of the wall a point is: `to` under the armpit, `up` over
 *  it, pivoting at the armpit so the line's foot stays put. */
function wallSide(x, y, z) {
  const turn = x < 0 ? -1 : 1;
  const { at } = SCAN_ARM_WALL;
  const to = y >= at[1] ? SCAN_ARM_WALL.up : SCAN_ARM_WALL.to;
  return ((x - at[0] * turn) * to[0] * turn + (y - at[1]) * to[1] + (z - at[2]) * to[2])
    / Math.hypot(to[0], to[1], to[2]);
}

/**
 * The fill's cross-section (SCAN_ARM_PLUG) at any height, and the point on it
 * nearest a given point: what the seam over the arm's cut is laid onto. Its
 * depth front to back is the cut edge's own at that height, from `rim` - the
 * points of the arm's cut edge - as the fill's is. `turn` is the side.
 */
function plugSection(rim, turn) {
  const plug = SCAN_ARM_PLUG;
  const [cx, cy] = plug.at;
  const [rx, ry] = plug.radii;
  const depth = new Map();
  for (const p of rim) {
    const band = Math.round(p.y / plug.band);
    const was = depth.get(band);
    if (was) { was[0] = Math.min(was[0], p.z); was[1] = Math.max(was[1], p.z); } else depth.set(band, [p.z, p.z]);
  }
  const depthAt = (y) => {
    const band = y / plug.band;
    const lo = depth.get(Math.floor(band)) ?? depth.get(Math.ceil(band));
    const hi = depth.get(Math.ceil(band)) ?? lo;
    if (!lo) return null;
    const t = band - Math.floor(band);
    return [lo[0] + (hi[0] - lo[0]) * t, lo[1] + (hi[1] - lo[1]) * t];
  };
  const e = 2 / plug.square;
  return {
    nearest(p) {
      const deep = depthAt(p.y);
      const zMid = deep ? (deep[0] + deep[1]) / 2 : plug.at[2];
      const zHalf = deep ? (deep[1] - deep[0]) / 2 + plug.overlap : plug.radii[2];
      // Along the capsule, the section narrows only in its rounded ends.
      const along = Math.abs(((p.y - cy) / ry) * 4);
      const round = along <= 3 ? 1 : Math.sqrt(Math.max(0, 1 - (along - 3) ** 2));
      const x0 = cx + plug.lean * (p.y - cy);
      let best = null;
      let far = Infinity;
      for (let k = 0; k < 96; k += 1) {
        const aim = (k / 96) * Math.PI * 2;
        const c = Math.cos(aim);
        const s = Math.sin(aim);
        const x = x0 + round * Math.sign(c) * Math.abs(c) ** e * rx;
        const z = zMid + round * Math.sign(s) * Math.abs(s) ** e * zHalf;
        const d = (x - p.x * turn) ** 2 + (z - p.z) ** 2;
        if (d < far) { far = d; best = [x, z, c, s]; }
      }
      const [x, z, c, s] = best;
      const normal = new THREE.Vector3(
        turn * Math.sign(c) * Math.abs(c) ** (2 - e) / rx, 0, Math.sign(s) * Math.abs(s) ** (2 - e) / zHalf,
      ).normalize();
      return { at: new THREE.Vector3(turn * x, p.y, z), normal };
    },
  };
}

function armCutSide(x, y, z) {
  const turn = x < 0 ? -1 : 1;
  const sleeve = SCAN_SLEEVE;
  const drift = (sleeve.top[0] - sleeve.bottom[0]) / (sleeve.top[1] - sleeve.bottom[1]);
  const centre = turn * (sleeve.bottom[0] + drift * (y - sleeve.bottom[1]));
  const tube = (sleeve.keep - Math.hypot((x - centre) / sleeve.across, (z - sleeve.z) / sleeve.through))
    * sleeve.across;
  const plane = wallSide(x, y, z);
  const under =Math.min(tube, SCAN_ARM_PIT - y, plane);
  // Below the weld the sleeve is all the arm's and nothing there is cut; the
  // only edge is across the foot of the weld, where the sleeve meets it.
  const below = Math.min(SCAN_ARM_WELD - y, plane);
  const over = Math.min(y - SCAN_ARM_PIT, plane,
    Math.max(SCAN_ARM_BACK - z, Math.min(tube, SCAN_ARM_PIT + sleeve.over - y)));
  return Math.max(below, under, over);
}

/**
 * The colour of the scan's texture under a vertex, as [r, g, b], or null when
 * the picture cannot be read - no texture, or no page to draw it on (a test).
 */
function textureUnder(geometry, picture) {
  const uv = geometry.getAttribute('uv');
  const image = picture?.image;
  if (!uv || !image?.width || typeof document === 'undefined') return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const pen = canvas.getContext('2d', { willReadFrequently: true });
    pen.drawImage(image, 0, 0);
    const pixels = pen.getImageData(0, 0, image.width, image.height).data;
    return (v) => {
      const u = uv.getX(v) - Math.floor(uv.getX(v));
      let t = uv.getY(v) - Math.floor(uv.getY(v));
      if (picture.flipY) t = 1 - t;
      const x = Math.min(image.width - 1, Math.floor(u * image.width));
      const y = Math.min(image.height - 1, Math.floor(t * image.height));
      const at = (y * image.width + x) * 4;
      return [pixels[at], pixels[at + 1], pixels[at + 2]];
    };
  } catch {
    return null;
  }
}

const SCAN_JOINTS = [
  {
    name: 'spine',
    at: [0, 0, 0],
    seed: (x, y) => Math.abs(x) < 0.06 && y > 0.55 && y < 0.80,
    /*
      Two lengths, not one: the spine, and a collarbone across the top of it.

      With the spine alone, every point on the shoulder was nearer the arm than
      the middle of the chest, so the arm owned the whole shoulder — and a
      shoulder that swings out with the arm drags the chest out with it. From
      above that reads as a man twice his own width, with the surface torn open
      where the part that followed the arm parted from the part that did not.
      A collarbone is the thing a real shoulder hangs off, and putting one in
      is what stops the arm claiming it.
    */
    spans: [[[0, HIP_Y - 0.03, 0], [0, 0.84, 0]], [[-0.13, 0.80, 0], [0.13, 0.80, 0]]],
  },
  { name: 'head', at: [0, 0.92, 0], spans: [[[0, 0.88, 0], [0, 1.0, 0]]],
    seed: (x, y) => y > 0.90 && Math.abs(x) < 0.10 },
  /*
    A collarbone each side, between the chest and the arm.

    The arm swings a hundred and forty degrees in a glide. One joint has to
    absorb all of that in the width of a shoulder, and it cannot: whatever the
    weights say, the skin between what turned and what did not is stretched
    through the same angle, and past about ninety degrees it stops being a
    stretch and opens — the black gashes at both shoulders, looking straight
    into the sleeve.

    A real shoulder does not work that way either. The clavicle takes part of
    the reach and the shoulder joint the rest, so neither turns far enough to
    tear. Splitting it is exact rather than approximate, because both halves
    turn about the same axis: a rotation of theta about an axis is a rotation
    of 0.45 theta followed by one of 0.55 theta about that same axis, so the
    hand still lands exactly where the built arm put it.
  */
  { name: 'clavL', at: [-0.045, 0.80, 0], parent: 'spine',
    spans: [[[-0.04, 0.80, 0], [-0.115, 0.79, 0]]], side: -1,
    seed: (x, y) => x < -0.05 && x > -0.13 && y > 0.76 && y < 0.86 },
  { name: 'clavR', at: [0.045, 0.80, 0], parent: 'spine',
    spans: [[[0.04, 0.80, 0], [0.115, 0.79, 0]]], side: 1,
    seed: (x, y) => x > 0.05 && x < 0.13 && y > 0.76 && y < 0.86 },
  { name: 'armL', at: [-0.115, 0.79, 0], parent: 'clavL',
    spans: [[[-0.125, 0.72, 0], [-0.13, 0.42, 0]]], side: -1, setback: SCAN_ARM_SETBACK,
    seed: (x, y) => x < -0.145 && x > -0.24 && y > 0.44 && y < 0.70 },
  { name: 'armR', at: [0.115, 0.79, 0], parent: 'clavR',
    spans: [[[0.125, 0.72, 0], [0.13, 0.42, 0]]], side: 1, setback: SCAN_ARM_SETBACK,
    seed: (x, y) => x > 0.145 && x < 0.24 && y > 0.44 && y < 0.70 },
  { name: 'legL', at: [-0.051, HIP_Y, 0], spans: [[[-0.051, HIP_Y - 0.04, 0], [-0.055, 0.02, 0]]], side: -1,
    seed: (x, y) => x < -0.015 && x > -0.13 && y < 0.38 },
  { name: 'legR', at: [0.051, HIP_Y, 0], spans: [[[0.051, HIP_Y - 0.04, 0], [0.055, 0.02, 0]]], side: 1,
    seed: (x, y) => x > 0.015 && x < 0.13 && y < 0.38 },
  /*
    And the wings it came with.

    It was generated wearing a spread pair, and the game strapped an elytra on
    over the top of them: two pairs at once, which is what "2 elytra" was. The
    answer is not to cut its wings off — that was tried, and every rule that
    took the feathers also took a strip of sleeve or left a ruff across the
    shoulders that read as a backpack, and the weld needed to close the wound
    afterwards merged eight thousand vertices that shared a place but not a
    texture coordinate, which is what put cracks all over a figure that had
    none. They are better wings than the built sheet anyway. So they get a
    joint each and fold on the same signal, and the built pair comes off.
  */
  { name: 'wingL', at: [-0.10, 0.78, 0.05], spans: [[[-0.16, 0.85, 0.05], [-0.68, 1.10, 0.05]]], side: -1, wing: true,
    seed: (x) => x < -0.30 },
  { name: 'wingR', at: [0.10, 0.78, 0.05], spans: [[[0.16, 0.85, 0.05], [0.68, 1.10, 0.05]]], side: 1, wing: true,
    seed: (x) => x > 0.30 },
];
/** The joints, in the order the skeleton holds them — which is what a skin
 *  index means. Exported so a test can name what it found rather than count. */
export const SCAN_JOINT_NAMES = SCAN_JOINTS.map((joint) => joint.name);

/**
 * How far from the midline a person still reaches, at this height — the
 * envelope that separates the figure from what it is wearing on its back.
 * Anything outside it is wing, and the wing joint takes it over a hand's width
 * of blending rather than at a line, so the root bends instead of tearing.
 */
function scanWidest(y) {
  if (y > 0.84) return 0.13;    // above the shoulders: a head and a neck
  if (y > 0.58) return 0.19;    // shoulders, and the arms hanging off them
  if (y > 0.14) return 0.24;    // arms at the sides, hands the widest thing
  return 0.32;                  // and the feet, which turn out
}
/*
  Narrow, deliberately.

  A wide blend at the wing root does not soften the fold, it webs it: the
  feathers stay joined to the jacket by a sheet of stretched triangles that
  tears open as the sweep goes past inside out, which from above is the mess
  across the shoulders. A wing is a thing that is hinged to a back, not grown
  out of it, so it gets close to a hinge — and the seam that leaves is under
  the wing, which is the one place on the figure nothing can see.
*/
const SCAN_WING_BLEND = 0.03;
/**
 * And a little more sweep while the arm is reaching on a firework.
 *
 * The wing root and the deltoid are neighbours on this body - it was
 * generated with its wings grown out of its back beside the shoulders - so a
 * shoulder that swings ninety degrees forward passes through the root, and
 * the leading edge comes out through the sleeve in shards. No weighting fixes
 * that: the two surfaces are simply in the same place, and the only thing
 * that moves them apart is moving one of them.
 *
 * So the wings sweep back by this much more while the arm is out, and come
 * back as it does. It is small enough not to read as a flap and enough to
 * clear an arm.
 */
const SCAN_WING_CLEAR = 0.25;
/**
 * The scan's wings are modelled as an angel's — spread out *and up* from the
 * shoulders, about thirty-seven degrees above the horizontal.
 *
 * That is fine while it stands and wrong the moment it flies. A glide lays the
 * body down about the eye, so what was up on the figure becomes forward in the
 * world, and a wing thirty-seven degrees above the shoulder becomes a wing
 * thirty-seven degrees ahead of the head — which is what those pink slabs
 * across the face were. Levelling them in the figure's own frame is the fix,
 * and it costs the standing pose nothing, because a folded wing is swept back
 * along the spine anyway.
 */
const SCAN_WING_LEVEL = 0.62;
/**
 * Folding is mostly downward, not backward.
 *
 * Sweeping a wing ninety degrees about the spine takes it from out at the side
 * to straight out behind, and since the two roots are only a hand apart the
 * pair then overlap across the back as a chunky X — which is the backpack,
 * seen from behind. A folded wing hangs *down* the back with the tip near the
 * waist and only a little sweep in it, so most of the fold belongs on the
 * other axis.
 */
const SCAN_WING_FOLD = 1.1;
const SCAN_WING_TUCK = 0.6;
/**
 * How sharply a vertex prefers its nearest joint.
 *
 * The sixth power was a splint for the wrong measurement. While distance was
 * straight-line, a soft blend let the arm claim the flank and web the two
 * together, so the blend had to be squeezed almost to nothing to keep them
 * apart — and a shoulder with almost no blend in it does not bend, it tears:
 * the arm swings a hundred and forty degrees in a glide and the triangles
 * between what moved and what did not stretch into the black gashes at both
 * shoulders.
 *
 * Measured along the surface the two are far apart on their own, so the blend
 * can go back to being a blend. Squared spreads the give at each joint over
 * about a hand's width of skin, which is what closes the gashes, and still
 * leaves the flank ninety per cent chest — because over the surface the flank
 * is four times further from the arm than from the middle of the chest, and
 * no exponent turns that around.
 */
const SKIN_FALLOFF = 2;
/** Added to every distance so a vertex sitting on a bone is not divided by
 *  zero, and so the joint itself blends rather than snapping. */
const SKIN_SOFTEN = 0.015;
/** Half the width of the band across the midline where left and right share a
 *  limb. Legs are set 0.051 apart, so this keeps them from dragging on each
 *  other while still letting the crotch stretch between them. */
const SKIN_MIDLINE = 0.03;
/**
 * How much of an arm's swing the collarbone takes rather than the shoulder.
 *
 * None of it, and that is the answer rather than a number to tune. Whatever
 * share the collarbone takes, it takes by rotating the top of the torso, and
 * the torso is the one part of this figure that was photographed from every
 * side and needs no help from us: the jacket has a shoulder line, lapels, a
 * collar and a zip, and all four survive exactly as long as nothing turns
 * them. At 0.45 the shoulders swelled into round pads and the lapels went
 * with them; at 0.80 they hunched far enough forward that from below the
 * whole figure read as a ball.
 *
 * The self-test's chest-drag check passed at both — 0.7 cm and 1.2 cm on a
 * figure one unit tall, inside a two-centimetre tolerance — so that check is
 * a floor and not a verdict, and it was read as a verdict twice. At zero the
 * chest moves 0.0 cm, because it is not asked to move at all: the scan is
 * left as the generator made it and only the arms swing off it.
 *
 * What it buys the shoulder is a blend, and the blend is not needed any more.
 * It was added when straight-line weighting let the arm claim the flank and
 * tear a gash at the joint; weighting along the surface keeps them apart on
 * its own, and the gashes are painted out separately. What it costs is that
 * from directly overhead, wings out, the sleeve passes through the wing root
 * — a diagnostic angle, against a torso that is on screen the whole time.
 */
const SCAN_CLAVICLE = 0;
/**
 * Where the firework arm points while a rocket is burning.
 *
 * A direction, not an angle, and that is the whole of the fix. This was a turn
 * of so many radians about the bone's own X, swept until the *displacement* of
 * the hand came out forward — which it did, 46 cm of it — while the arm itself
 * ended up straight out from the body like a raised hand, because the pose it
 * starts from has the arms swept back along the flanks and turning them 126
 * degrees from there lands square to the spine rather than ahead of the head.
 * Three sign changes went by before it was clear the number was never the
 * problem: measuring how far a hand moved cannot tell you where it ended up.
 *
 * So the arm is aimed. The rotation is whatever takes the arm's own rest
 * direction — the shoulder-to-fist vector this mesh actually has, see
 * handOfTheScan() — onto this one, and the direction is written in the body's
 * frame: +Y is the crown, which in a glide is where the figure is going, +X is
 * its right, and +Z is its back, which in a glide is up. Mostly along the
 * flight path, a little outboard so the arm clears its own head, and a little
 * skyward so the firework is not held into the chest.
 *
 * Because it is a direction it survives the mesh being regenerated: a new body
 * with the arm modelled at a different angle aims the same way, where a fixed
 * turn would land somewhere new.
 */
const SCAN_ROCKET_AIM = new THREE.Vector3(0.92, -0.15, 0.25).normalize();
/** Diving, both arms take that reach: from the first pitch (radians, nose
 *  down) they start out, and by the second they are all the way. */
const SCAN_DIVE = [0.5, 0.8];
/** The left arm's version of it: the body is one figure, so its mirror. */
const SCAN_DIVE_AIM_L = SCAN_ROCKET_AIM.clone().multiply(new THREE.Vector3(-1, 1, 1));
/** First person on the scan: how far down the arm, shoulder to grip, its
 *  hand is cut from - the forearm and the fist, not the upper arm. */
const SCAN_HAND_FROM = -1;
/** A joint's scale when its part is not to be drawn: the Lego arm and the
 *  head fold into their joints rather than being cut out of the mesh. */
const SCAN_FOLDED = 1e-4;
/**
 * The scanned body from inside it. `back` sets it behind the eye (body
 * units), which is where a face is: the camera is at the middle of the head
 * and this body's chest is ahead of that, so from there looking down was
 * looking at the inside of the jacket - its lining is modelled. And it is
 * cut by a plane through the eye itself, `tilt` below level, keeping what is
 * ahead and below: a cut through the point you look from is only ever seen
 * edge on, so there is never an opening to look into.
 */
const SCAN_FIRST_PERSON = { back: 0.1, tilt: 0.9 };
/**
 * The scan's first-person hands, gliding and diving, as the box poses are
 * written: [across, down, forward, pitch, yaw, roll] for each hand, the left
 * mirrored when it is applied. Solved in view space rather than typed in:
 *
 * The whole arm is drawn - it is one closed piece of the mesh - so the pose
 * has to carry the shoulder off the frame. Gliding it goes out of the bottom
 * corners, turned palm down so the inside of the upper arm, where the cut
 * is, faces away; the firework hand is turned a little less, or the firework
 * is under it. Diving the arms come in from the sides, out.
 */
const SCAN_HAND_GLIDE = {
  R: [0.68, 0.68, 0.9, -1.279, -0.235, 0.135],
  L: [0.68, 0.68, 0.9, -1.167, -0.827, 0.194],
};
const SCAN_HAND_DIVE = {
  R: [0.87, 0.33, 0.9, -1.29, 0.02, 0.74],
  L: [0.87, 0.33, 0.9, -1.29, 0.02, 0.74],
};
/** Scratch for placing that cut. */
/**
 * A swing of the sword, seconds: wound back, then brought down through, the
 * length of a Minecraft arm swing. And how far it carries the blade and the
 * arm, radians, and the share of it spent winding back.
 */
const SWING_S = 0.3;
const SWING_BLADE = 1.4;
const SWING_ARM = 1.15;
const _swingTurn = new THREE.Quaternion();
const _swingAxis = new THREE.Vector3(1, 0, 0);
/**
 * Where the generated sword points out of the fist, in the arm's own frame -
 * the body's, when the arm hangs: straight out in front, level, the way a
 * blade is carried, so the swing winds it up over the shoulder. The firework
 * the fist is shaped round lies outboard, along the fingers, and the generated
 * blade carried along it sticks out sideways. The built sword keeps the
 * firework's line.
 */
const SWORD_REST = new THREE.Vector3(0, 0, -1);
const _swordNose = new THREE.Vector3();
const _swordAim = new THREE.Quaternion();
/**
 * Where the generated sword points on screen in first person, at rest: where
 * the built sword in the box fist points (measured in the camera's frame) -
 * up, a little toward the middle, and into the scene. The scanned fist holds
 * it along the firework, off toward the right edge.
 */
const SWORD_VIEW_AIM = new THREE.Vector3(-0.333, 0.886, -0.323).normalize();
const _swordView = new THREE.Quaternion();
const _swordWant = new THREE.Vector3();
const _swingArm = new THREE.Quaternion();
const _swingView = new THREE.Quaternion();
const _swingLevel = new THREE.Vector3();
/**
 * The parts of a swing, as shares of it: wound back until SWING_WIND,
 * brought down through until SWING_STRIKE, and back to rest by the end.
 */
const SWING_WIND = 0.35;
const SWING_STRIKE = 0.65;
/**
 * Where a swing is at `t`, 0 as it starts to 1 when it is over: how far the
 * arm is raised, 0 to 1, and how far the blade is turned about the arm's
 * hinge - positive wound back over the shoulder, negative brought through.
 * Each part eased, so it never jumps. One object, read at once by the caller.
 */
const _swingPose = { lift: 0, cut: 0 };
function swingPose(t) {
  const ease = (a, b, u) => a + ((b - a) * (1 - Math.cos(Math.PI * u))) / 2;
  if (!(t < 1)) {
    _swingPose.lift = 0;
    _swingPose.cut = 0;
  } else if (t < SWING_WIND) {
    const u = Math.max(0, t) / SWING_WIND;
    _swingPose.lift = ease(0, 1, u);
    _swingPose.cut = ease(0, 1, u);
  } else if (t < SWING_STRIKE) {
    const u = (t - SWING_WIND) / (SWING_STRIKE - SWING_WIND);
    _swingPose.lift = ease(1, 0.4, u);
    _swingPose.cut = ease(1, -1, u);
  } else {
    const u = (t - SWING_STRIKE) / (1 - SWING_STRIKE);
    _swingPose.lift = ease(0.4, 0, u);
    _swingPose.cut = ease(-1, 0, u);
  }
  return _swingPose;
}

/** The built sword, pommel to point, in body units: a scanned one is scaled to it. */
const SWORD_LEN = 0.45;
/** The view model's sword in the box fist: bigger than life, and up out of it. */
const HAND_SWORD_SIZE = 1.45;
const HAND_SWORD_AT = 0.035;
/** How far that sword leans back in the scanned fist, which holds it bolt upright. */
const HAND_SWORD_LEAN = 0.45;

/**
 * The sword: blade, guard, grip and pommel, in body units (the figure is one
 * unit tall). Built about the middle of its grip, which is the same point
 * the firework stands on, so a sword can be held exactly where and how the
 * firework is: every pose that holds one holds the other. The blade is 0.3
 * and the whole of it 0.45 from pommel to point, about a third of the
 * figure, which is an arming sword at the hip of a
 * six-foot figure, which is a sword and not a dagger or a greatsword.
 */
function makeSword(mat) {
  const sword = new THREE.Group();
  sword.name = 'sword';
  const steel = mat(0xb9c1c9);
  const edge = mat(0x7d8790);
  const brass = mat(0xb08a3c);
  const leather = mat(0x3a2618);
  const blade = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.3, 0.006), steel);
  blade.position.y = 0.2035;
  const fuller = new THREE.Mesh(new THREE.BoxGeometry(0.006, 0.26, 0.0075), edge);
  fuller.position.y = 0.1935;
  const tip = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.022, 0.0055), steel);
  tip.position.y = 0.3645;
  const point = new THREE.Mesh(new THREE.BoxGeometry(0.005, 0.012, 0.005), steel);
  point.position.y = 0.3815;
  const guard = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.016, 0.022), brass);
  guard.position.y = 0.0455;
  const grip = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.075, 0.018), leather);
  grip.position.y = 0;
  const pommel = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.022, 0.03), brass);
  pommel.position.y = -0.0485;
  sword.add(blade, fuller, tip, point, guard, grip, pommel);
  return sword;
}

/**
 * Where a scanned sword is held, in its own units, and how long it is. Cut
 * into forty slices up its height, a sword is widest at the crossguard, and the
 * short side of that is the hilt: one that came back standing on its point is
 * turned over (half a turn about X: the same sword, not its mirror) and measured
 * again. The grip is half way from pommel to guard, the middle of its slice
 * across; it goes at the origin of the group that holds it. See loadSwordModel.
 */
function measureSwordGrip(root) {
  const points = [];
  const v = new THREE.Vector3();
  root.traverse((child) => {
    const position = child.isMesh ? child.geometry?.attributes?.position : null;
    if (!position) return;
    for (let i = 0; i < position.count; i++) points.push(v.fromBufferAttribute(position, i).applyMatrix4(child.matrixWorld).clone());
  });
  if (!points.length) return { x: 0, y: 0, z: 0, length: 1 };
  // Reduced rather than spread: a scan has tens of thousands of points.
  const lo = points.reduce((m, p) => Math.min(m, p.y), Infinity);
  const length = points.reduce((m, p) => Math.max(m, p.y), -Infinity) - lo || 1;
  const slice = (y) => Math.min(39, Math.max(0, Math.floor(((y - lo) / length) * 40)));
  const slices = Array.from({ length: 40 }, () => ({ x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity }));
  for (const p of points) {
    const s = slices[slice(p.y)];
    s.x0 = Math.min(s.x0, p.x);
    s.x1 = Math.max(s.x1, p.x);
    s.z0 = Math.min(s.z0, p.z);
    s.z1 = Math.max(s.z1, p.z);
  }
  const width = (s) => Math.max(s.x1 - s.x0, s.z1 - s.z0);
  const guard = slices.reduce((best, s, i) => (width(s) > width(slices[best]) ? i : best), 0);
  if (guard >= 20) {
    root.rotateX(Math.PI).updateMatrixWorld(true);
    return measureSwordGrip(root);
  }
  const y = lo + (((guard + 0.5) / 40) * length) / 2;
  const g = slices[slice(y)];
  const x = Number.isFinite(g.x0) ? (g.x0 + g.x1) / 2 : 0;
  const z = Number.isFinite(g.z0) ? (g.z0 + g.z1) / 2 : 0;
  return { x, y, z, length };
}

const _clipAt = new THREE.Vector3();
const _clipDown = new THREE.Vector3();
const _clipNone = new THREE.Vector3(0, 1, 0);
/** Scratch for building that turn, and for the arm's own rest direction. */
const _swing = new THREE.Quaternion();
const _reach = new THREE.Vector3();
// Turning the arm so that a normally held firework ends up aiming along the
// thrust: where the firework points out of the fist, where the thrust goes in
// the shoulder's own frame, and that frame itself.
const _reachWant = new THREE.Vector3();
const _reachFrom = new THREE.Quaternion();
// Spinning the fist round the firework: see spinTheGrip.
const _spinQuat = new THREE.Quaternion();
const _spinAim = new THREE.Quaternion();
const _spinTwist = new THREE.Quaternion();
const _spinRest = new THREE.Quaternion();
const _spinAxis = new THREE.Vector3();
/** Passes of neighbour-averaging over the skin weights. See weighScan(). */
const SKIN_SMOOTHING = 12;
/**
 * A joint with less than this share of the leader's say gets no say.
 *
 * Weight falls off with distance, and distance never reaches zero: out at the
 * hand the shoulder is four times nearer than the chest, which with an inverse
 * square leaves the chest still holding about a tenth of every knuckle. That
 * is nothing standing. Putting the arm up to fly is ninety degrees on the
 * shoulder against a chest that did not move, and a tenth of ninety degrees
 * pulled the fingers apart into a splayed claw - a hand that closes on a
 * firework standing and opens into one flying.
 *
 * A hand is rigid. So is a wing, which the arms held two percent of for the
 * same reason and dragged forward by the root whenever the arm reached. What
 * is NOT rigid is a joint boundary, where two joints genuinely share the skin
 * and the shares are comparable - and a floor measured against the leader
 * rather than against a fixed number leaves those alone while clearing out
 * the long-range dribble everywhere else.
 */
const SKIN_MINOR = 0.25;
/** Passes of smoothing after that cut, to put the seams back. See weighScan. */
const SKIN_HEALING = 4;

/**
 * How far the wing lifts out of its own plane by the tip, as a fraction of
 * standing height. Applied by the square of how far out a point is, so the
 * root sits flat against the back and the curve gathers toward the tip —
 * which is the shape a shell has and a board does not.
 *
 * This used to have a partner that displaced along Y as well, meant as droop.
 * Y is in the plane the outline is drawn in, so it was not droop at all: it
 * sheared the outline backward, by the square of the span, and a square-law
 * shear turns two straight edges into two arcs. That is why the wings came out
 * as fat rounded lobes — a moth, or a pair of leaves — however the outline
 * itself was drawn. Sweep belongs in the wing's attitude, where it can be
 * measured; the outline should be the shape it says it is.
 */
const WING_CAMBER = 0.03;
/** Where the wing meets the back. Everything outboard of this bends. */
const WING_ROOT_X = 0.045;
/** The tip, and so half the spread. */
const WING_TIP_X = 0.505;

/** How far out a point is: 0 at the root, 1 at the tip. */
function wingFraction(x) {
  return clamp((Math.abs(x) - WING_ROOT_X) / (WING_TIP_X - WING_ROOT_X), 0, 1);
}

/** One outline point, bent — for the pieces built from the outline directly. */
function bentPoint(x, y) {
  return new THREE.Vector3(x, y, WING_CAMBER * wingFraction(x) ** 2);
}

/**
 * How much darker the wing gets by the tip, as a fraction of its own colour.
 *
 * A flat panel of one colour has nothing in it to read. Lambert shading gives
 * it almost nothing either: the surface barely curves, so every point on it
 * faces about the same way and takes about the same light. Elytra are shells
 * with a darkening toward the margin, so the wing carries that in its vertices
 * — which costs nothing per frame and gives the surface somewhere to go.
 */
const WING_TIP_SHADE = 0.78;

/**
 * Paint the span gradient into the geometry, in place.
 *
 * Vertex colours rather than a second material or a texture: one attribute,
 * no extra draw call, and it survives the kit weave being multiplied over the
 * top of it.
 */
function shadeWing(geometry) {
  const position = geometry.getAttribute('position');
  const colours = new Float32Array(position.count * 3);
  for (let i = 0; i < position.count; i += 1) {
    const shade = 1 - (1 - WING_TIP_SHADE) * wingFraction(position.getX(i));
    colours[i * 3] = shade;
    colours[i * 3 + 1] = shade;
    colours[i * 3 + 2] = shade;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colours, 3));
}

/**
 * Bend an extruded wing into a shell, in place.
 *
 * The displacement is a function of x alone, so the top surface, the bottom
 * surface and the rim all move together and the solid stays solid. The normals
 * are then thrown away and recomputed, which is the entire point of doing it:
 * the flat prism's normals were what made it shade like a sheet of paper.
 */
function bendWing(geometry) {
  const position = geometry.getAttribute('position');
  for (let i = 0; i < position.count; i += 1) {
    const t = wingFraction(position.getX(i)) ** 2;
    position.setZ(i, position.getZ(i) + WING_CAMBER * t);
  }
  position.needsUpdate = true;
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
}

/**
 * A photograph of a material, turned into a weave.
 *
 * Two steps, and both matter. It is reduced to luminance, so the jacket's
 * olive and the wing's near-white stop fighting the colour the model asked
 * for — a detail map should say where the threads are, not what colour they
 * are. Then it is scaled so its mean lands on WEAVE_MEAN, so multiplying by it
 * leaves a garment roughly the colour it was given rather than a fraction of
 * it, and the four of them stop being four different exposures.
 *
 * Returns a canvas to use in place of the image, or null if there is no canvas
 * to draw on — in which case the caller keeps the photograph, which is what
 * the model looked like before any of this and is not worse than nothing.
 */
function toWeave(image) {
  if (typeof document === 'undefined' || !image?.width) return null;
  let canvas;
  try {
    canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(image, 0, 0);
    const frame = context.getImageData(0, 0, canvas.width, canvas.height);
    const pixels = frame.data;
    let sum = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const luma = pixels[i] * 0.299 + pixels[i + 1] * 0.587 + pixels[i + 2] * 0.114;
      pixels[i] = luma;
      pixels[i + 1] = luma;
      pixels[i + 2] = luma;
      sum += luma;
    }
    const mean = sum / (pixels.length / 4);
    if (!(mean > 1)) return null;
    const gain = WEAVE_MEAN / mean;
    for (let i = 0; i < pixels.length; i += 4) {
      const lit = Math.min(255, pixels[i] * gain);
      pixels[i] = lit;
      pixels[i + 1] = lit;
      pixels[i + 2] = lit;
    }
    context.putImageData(frame, 0, 0);
    return canvas;
  } catch {
    // A tainted canvas, or no 2d context. The photograph still dresses the
    // model; it just dresses it in its own colour, as it always did.
    return null;
  }
}

export class Avatar {
  constructor(scene, shared = null) {
    /**
     * The shared uniform block, so the figure can be lit by the same weather
     * the ground is. See effects.js litLikeTheWorld.
     */
    this.shared = shared;
    this.root = new THREE.Group();
    this.root.name = 'avatar';
    scene.add(this.root);

    const body = new THREE.Group();
    this.body = body;
    this.root.add(body);

    // The fill is for surfaces the key light does not reach, so how much a part
    // needs depends on how well lit it already is. The wings are the exception
    // on this body: their broad faces are canted up and back, toward the sky
    // and the sun, so they are the one part that is reliably lit — and giving
    // them a jacket's worth of fill took them to 182 against a body at 95 and a
    // landscape at 100, which is a character with two lamps strapped to its
    // back.
    const mat = (colour, fill = SELF_FILL) => {
      const emissive = new THREE.Color(colour).multiplyScalar(fill);
      const level = emissive.r * 0.299 + emissive.g * 0.587 + emissive.b * 0.114;
      if (level > 0 && level < FILL_FLOOR) emissive.multiplyScalar(FILL_FLOOR / level);
      const made = new THREE.MeshLambertMaterial({ color: colour, emissive });
      // Lit by the world's own weather, not only by its sun: the cloud deck's
      // moving shadow crosses the ground, and a figure that stays bright while
      // the ground darkens reads as pasted on to the photograph.
      return this.shared ? litLikeTheWorld(made, this.shared) : made;
    };
    // Kept so a texture can be dropped onto the right pieces once it arrives.
    this.cloth = { jacket: [], trousers: [], wing: [], rocket: [] };

    // Proportions as fractions of standing height, and they are a person's.
    //
    // They were Minecraft's, which is a different thing. Measured against real
    // anthropometry the figure was 1.68x too wide across the chest, 1.80x
    // across the shoulders and 2.09x across the hips — that is "why do I feel
    // so big", "the player size should match up" and "the player width does not
    // feel real".
    //
    // It is also why looking down in first person filled the screen with a wall
    // of cloth. Your own chest sits a quarter of a metre from your eye; at half
    // a metre wide it is not a chest you are looking at, it is a wall.
    //
    //   measure          was     now     a real person
    //   chest width      0.26    0.17    0.155
    //   chest depth      0.15    0.105   0.10
    //   shoulder span    0.415   0.231   0.23
    //   hip span         0.24    0.135   0.115
    //   head height      0.16    0.135   0.13
    this.torso = new THREE.Mesh(new THREE.BoxGeometry(0.17, 0.3, 0.105), mat(JACKET));
    this.torso.position.y = 0.66;
    body.add(this.torso);
    this.cloth.jacket.push(this.torso.material);

    // A neck. The chest tops out at 0.81 and the jaw starts at 0.832, so
    // without one there are twenty-two thousandths of a height — four
    // centimetres on a person — of open sky between the head and the
    // shoulders, and the head reads as floating above the body rather than
    // sitting on it.
    this.neck = new THREE.Mesh(new THREE.BoxGeometry(0.058, 0.045, 0.058), mat(SKIN));
    this.neck.position.y = 0.822;
    body.add(this.neck);

    this.head = new THREE.Mesh(new THREE.BoxGeometry(0.125, 0.135, 0.135), mat(SKIN));
    this.head.position.y = 0.9;
    body.add(this.head);

    // The crown lands on exactly 1.0, because the model is built one unit tall
    // and scaled by the player's height — a hair that stopped at 0.9775 made
    // everyone 2 cm shorter than the number they had set, and put the eye
    // fractionally higher up the skull than it belongs.
    const hairMat = mat(0x2f2a26);
    this.hair = new THREE.Mesh(new THREE.BoxGeometry(0.132, 0.045, 0.142), hairMat);
    this.hair.position.y = 1 - 0.045 / 2;
    body.add(this.hair);

    // Hair over the back of the skull as well as the top of it. From the chase
    // camera you spend most of your time looking at the back of your own head,
    // and a cap alone leaves that a blank tan box.
    this.hairBack = new THREE.Mesh(new THREE.BoxGeometry(0.129, 0.105, 0.026), hairMat);
    this.hairBack.position.set(0, 0.912, 0.0605);
    body.add(this.hairBack);

    // Eyes. Two blocks and nothing else, but they are the difference between a
    // head and a tan box: a box has no front, so without them there was no
    // telling which way the figure faced at any distance at all. The model
    // faces -Z, so they sit a whisker proud of the front face and are children
    // of the head, which turns under them when you look about.
    const eyeGeo = new THREE.BoxGeometry(0.024, 0.017, 0.006);
    const eyeMat = mat(0x25201c);
    for (const side of [-1, 1]) {
      const eye = new THREE.Mesh(eyeGeo, eyeMat);
      eye.position.set(side * 0.029, 0.013, -0.0665);
      this.head.add(eye);
    }

    // Arms hang beside the chest, not inside it.
    //
    // At x = 0.088 with a chest 0.17 wide, the shoulder joint sat three
    // thousandths outside the jacket and 45 per cent of each arm was buried in
    // it — so the standing figure had no arms in silhouette at all, just a
    // slab with a head, and the firework appeared to float beside a shoulder
    // with nothing holding it. Biacromial breadth is 0.23 of stature, which
    // puts the joints at 0.115 and the inner face of the arm flush with the
    // side of the chest: the whole arm shows, and the shoulder still joins.
    this.armL = this.makeLimb(0.055, ARM_LENGTH, mat(SLEEVE), -0.115, 0.79);
    this.armR = this.makeLimb(0.055, ARM_LENGTH, mat(SLEEVE), 0.115, 0.79);

    // Hands, because a person has them and because a sleeve ending in mid-air
    // is where the firework appeared to be held by nothing. The wrist is at
    // 0.485 of stature and the fingertips at 0.38, which is what these are.
    const handGeo = new THREE.BoxGeometry(0.052, 0.09, 0.062);
    const handY = -0.15 - 0.045;
    this.fistL = new THREE.Mesh(handGeo, mat(SKIN));
    this.fistL.position.y = handY;
    this.armL.limb.add(this.fistL);
    this.fistR = new THREE.Mesh(handGeo, mat(SKIN));
    this.fistR.position.y = handY;
    this.armR.limb.add(this.fistR);
    // The legs reach the ground.
    //
    // They were 0.36 long from a hip at 0.51, so they stopped at 0.15 — a
    // sixth of a body height above the sole, twenty-seven centimetres on a
    // person. The boots were parked at 0.015 to 0.035 *below* the origin, so
    // the picture was a pair of boots buried to the ankle with a hand's span of
    // nothing between them and the trousers. That is "still floating or
    // underground, and the feet are separate", and it is both halves of it.
    //
    // Hip 0.51 (the underside of the torso), leg 0.46, boot 0.05: the boot top
    // meets the leg bottom at 0.05 and the sole lands on exactly 0. See the
    // boots below, which are positioned from these numbers rather than beside
    // them.
    //
    // Set apart far enough to be two of them. At x = 0.030 with a leg 0.062
    // wide the pair overlapped by two thousandths, so they drew as one column
    // of trouser from hip to floor — a figure standing on a plinth. Thigh
    // centres are about 0.045 of stature apart, which leaves 0.028 between
    // them: five centimetres of daylight on a person, and enough that the
    // glide tuck can bring the feet together without them passing through each
    // other.
    // 0.078 thick and set at 0.051, so the pair measures 0.180 across the
    // thighs against a bitrochanteric breadth of 0.191, with 44 mm of daylight
    // between them on a 1.83 m player. They were 0.062 at 0.030, which is both
    // too thin for a thigh and two thousandths short of the gap needed to be
    // two of anything: they intersected, and drew as one column of trouser
    // from hip to floor.
    this.legL = this.makeLimb(0.078, LEG_LENGTH, mat(TROUSERS), -0.051, HIP_Y);
    this.legR = this.makeLimb(0.078, LEG_LENGTH, mat(TROUSERS), 0.051, HIP_Y);
    body.add(this.armL.pivot, this.armR.pivot, this.legL.pivot, this.legR.pivot);
    this.cloth.jacket.push(this.armL.limb.material, this.armR.limb.material);
    this.cloth.trousers.push(this.legL.limb.material, this.legR.limb.material);

    // Toes point forward, which is -Z.
    //
    // A boot is a child of its leg, and the leg mesh is centred on itself, so
    // the offset that puts the boot's top against the leg's bottom is half the
    // leg plus half the boot. Derived rather than typed, because typing it is
    // how the boots ended up hanging a quarter of a metre clear of the legs.
    const bootGeo = new THREE.BoxGeometry(0.088, BOOT_HEIGHT, 0.135);
    const bootY = -(LEG_LENGTH + BOOT_HEIGHT) / 2;
    this.bootL = new THREE.Mesh(bootGeo, mat(BOOTS));
    this.bootL.position.set(0, bootY, -0.02);
    this.legL.limb.add(this.bootL);
    this.bootR = new THREE.Mesh(bootGeo, mat(BOOTS));
    this.bootR.position.set(0, bootY, -0.02);
    this.legR.limb.add(this.bootR);

    // Wings sit on the back, which is +Z.
    this.wings = new THREE.Group();
    // Behind the back, not inside it. The torso is 0.15 deep about its own
    // axis, so its back face is at 0.075 — parking the wings at 0.08 left five
    // thousandths of a height between them, which at human scale is a
    // centimetre, and the spars and the folded canvas ate straight through it.
    // That is the elytra "halfway in the player". A further four centimetres
    // clears the jacket at every pose.
    this.wings.position.set(0, 0.76, 0.092);
    body.add(this.wings);
    const wingMat = mat(WING, WING_FILL);
    // The membrane carries a gradient of its own — see shadeWing.
    wingMat.vertexColors = true;
    const wingEdge = mat(WING_EDGE, WING_FILL);
    this.wingL = this.makeWing(wingMat, wingEdge, -1);
    this.wingR = this.makeWing(wingMat, wingEdge, 1);
    this.wings.add(this.wingL, this.wingR);

    // The spine the two shells are hinged to.
    //
    // Without it the pair met at the centreline with nothing between them, and
    // from the chase camera — which is where you look at this from — the whole
    // thing read as one continuous sheet with a notch cut out of the top,
    // rather than as two wings worn on a back. A hang-glider, not an elytra.
    //
    // Sized off the roots rather than picked: the outline starts at WING_ROOT_X
    // either side, so the gap between the shells is exactly twice that, and the
    // spine fills it with a millimetre of daylight left at each edge so the
    // seam still reads. It spans the root chord, which is the outline's own
    // first and last y, and it stands a little proud of the shells so it
    // catches the light as a separate surface instead of disappearing into
    // them.
    const rootTop = 0.090;
    const rootBottom = -0.137;
    const spine = new THREE.Mesh(
      new THREE.BoxGeometry(WING_ROOT_X * 2 - 0.004, rootTop - rootBottom, 0.036),
      wingEdge,
    );
    spine.position.set(0, (rootTop + rootBottom) / 2, 0.012);
    this.wings.add(spine);
    this.spine = spine;

    this.cloth.wing.push(wingMat);

    // The selected rocket, in your right hand — the way Minecraft shows the
    // firework you are about to use. Visible in first person too, since the
    // arms are, so the slot you are on is readable without the HUD.
    const rocketMat = mat(ROCKET);
    this.noseMat = mat(0xffffff);
    this.rocket = this.makeRocket(rocketMat, this.noseMat, mat(0x6b5334));
    // The limb mesh is a box of its own length centred on its origin, so the
    // hand is at -length/2. The grip goes there; which way the rocket then
    // points is decided every frame by aimRocket.
    // In the fist, not up the sleeve: the grip sits at the centre of the hand
    // that closes around it, which is where the hand now is.
    // On the pivot, not on the sleeve.
    //
    // Visibility inherits, and the scanned body stands in for the sleeve — so
    // with the sleeve hidden the firework in the fist went with it. The pivot
    // is the shoulder joint and turns with the arm exactly as the sleeve does;
    // the sleeve is a box centred on its own length below it, so the same point
    // in the fist is that much further down from here. `aimRocket` reads the
    // pivot's world rotation for the same reason, and gets the same answer:
    // the sleeve carries an offset and no rotation of its own.
    this.rocket.position.set(0, ARM_LENGTH / -2 + handY, -0.02);
    this.armR.pivot.add(this.rocket);
    /** Where the built fist is, in the shoulder's own frame. The scanned body
     *  has its own, further out and further down, and the firework has to be
     *  in whichever hand is on screen. See handOfTheScan(). */
    this.builtGrip = this.rocket.position.clone();
    this.cloth.rocket = [rocketMat];
    this.rocketColour = -1;
    // And the sword, held where the firework is held: see holdSword().
    this.sword = makeSword(mat);
    this.sword.visible = false;
    // At the grip from the start, so it never stands up out of the shoulder
    // before the first frame has put it in the hand.
    this.sword.position.copy(this.rocket.position);
    this.armR.pivot.add(this.sword);
    this.swingTime = 1;
    this.lastSwings = 0;

    // The view model: your arms and the firework in one of them, drawn in view
    // space instead of world space.
    //
    // The world body alone left first person with nothing of you in it at all.
    // Stand, walk, fall — pure scenery, because your arms hang at your sides
    // behind your own eyes and nothing in front of you is you. Turning the
    // glide pose about the eye fixed the flying case in world space and made
    // this one worse: the shoulders end up a hand's width *behind* the camera,
    // so an arm has to be longer than an arm to reach into frame at all.
    //
    // Everything that draws a first-person hand draws it this way for exactly
    // that reason: in view space you place the arm where it should look, and
    // the frame is the only geometry it has to agree with. The world arms are
    // hidden in first person so there is never a second pair.
    //
    // Materials are shared with the world body, so one kit texture dresses
    // both and the nose keeps the colour of the slot you are on.
    this.viewModel = new THREE.Group();
    this.viewModel.name = 'view-model';
    this.viewModel.visible = false;
    this.handR = this.makeHand(this.armR.limb.material, mat(SKIN));
    this.handL = this.makeHand(this.armL.limb.material, mat(SKIN));
    this.handRocket = this.makeRocket(rocketMat, this.noseMat, mat(0x6b5334));
    // Clear of the fist rather than half inside it: the tube is 9.5 cm and the
    // fist 8.5, so anything under a quarter of a metre up buries the thing you
    // are meant to be able to read the colour off.
    this.handRocket.position.set(0, 0.155, 0);
    this.handR.add(this.handRocket);
    // The view model's sword shares the world one's geometry and materials.
    // A little bigger than life, as every first-person sword is: what is in
    // your hand is the thing you are looking at. HAND_SWORD_SIZE and
    // HAND_SWORD_AT, because holdSword puts it back there after a swing.
    this.handSword = this.sword.clone();
    this.handSword.scale.setScalar(HAND_SWORD_SIZE);
    this.handSword.position.set(0, HAND_SWORD_AT, 0);
    this.handSword.visible = false;
    this.handR.add(this.handSword);
    this.viewModel.add(this.handR, this.handL);
    /** Look-lag and the shove a firework gives the arm. */
    this.handSway = { yaw: 0, pitch: 0, lastYaw: 0, lastPitch: 0 };
    this.handPunch = 0;
    this.lastRockets = 0;

    /**
     * How the arms sit in a first-person glide: how far the shoulder swings
     * and how wide the pair is set.
     *
     * Fields rather than constants because they cannot be reasoned out on
     * paper. Where a hand lands on screen depends on the camera's pitch and
     * the FOV of the moment as much as on the arm, so both were swept in the
     * running game with the camera the rig actually places — see
     * tools/probe.mjs. Guessing them from the model's own axis is what put the
     * hands eleven centimetres in front of a fifteen-centimetre near plane and
     * off both edges of the screen.
     */
    // Swept in the running game against four look angles. The screen position
    // came back identical at every one of them, which is the pose pivot doing
    // its job: it turns about the eye, so your hands stay where they are in the
    // frame however you pitch. At -3.05 and 0.26 the fist lands at (0.87, 0.41)
    // and the firework at (0.87, 0.35) — out at the edges, above the horizon
    // you are flying at rather than across it.
    this.glidePose = { reach: -3.05, spread: 0.26 };

    /**
     * How the open wings sit on your back.
     *
     * Three Euler angles rather than three numbers typed into the pose, because
     * what they produce is not what they look like: the wing is drawn in the
     * body's XY plane and then the whole body is laid face down, so a rotation
     * that reads as "tilt" on paper comes out as sweep in the air. They are
     * solved against the flight path instead — see tools/wingpose.mjs, which
     * reports the sweep and the dihedral a set of angles actually produces.
     */
    // Solved against the camera you actually watch from, which is the part
    // that was missing. 28 degrees of sweep along the mid-chord line, 5 of
    // dihedral so the tips sit above the shoulders rather than hanging below
    // them, and — the number that matters — a face 0.85 square to the chase
    // camera at every pitch from a climb to a steep dive.
    //
    // It was 40 degrees of sweep and *minus* 22 of dihedral, so the tips hung
    // 30 cm below the shoulders: a wing hanging off a body rather than one
    // holding it up. Fixing that alone gave a wing flat to the airflow and
    // 0.06 square to the camera — correct, and useless. The chase camera sits
    // 16 degrees above the flight line in level flight, so a horizontal wing
    // seen from there is a blade, and a blade has no shape to read: it looks
    // like it is on backwards or inside out because there is nothing in the
    // silhouette to say it is not. The wing is set at a real angle to the
    // airflow now, which is what a beetle's shell is and what Minecraft's
    // elytra are, and it is the surface you see rather than the edge.
    //
    // And then the search that found it was run inside a box that did not
    // contain the answer. Its first angle was pinned at the edge of the range
    // in every candidate it returned, which is what a boundary optimum looks
    // like, and past that edge there are poses that hold the tips *above* the
    // root at every pitch you fly at without giving up any of the face. Over
    // the pitches of a real glide — a shallow dive through to a climb — the
    // old pose ran -13.6, -9.2, -4.6, +3.4 degrees of dihedral: tips below the
    // root except when pulling up, which is a wing hanging off a body, and is
    // "it kinda looks backwards or upside down". This one runs +8.1 at worst,
    // sweeps 29.6 back, and is 0.88 square to the chase camera, which is what
    // the old one measured.
    this.wingPose = { x: 1.3, y: -0.5, z: -0.3 };

    this.walkPhase = 0;
    /** 0 on the ground, 1 well into snow. The snow sets it. */
    this.wading = 0;
    this.glideBlend = 0;
    /** Scratch for the pose pivot, and the damped first-person set-back. */
    this._pivot = new THREE.Vector3();
    this._rollAxis = new THREE.Vector3();
    this._rollQ = new THREE.Quaternion();
    this._leanEuler = new THREE.Euler();
    this.backBlend = 0;
    /** Scratch for aiming the firework along the thrust. */
    this._aim = new THREE.Vector3();
    this._world = new THREE.Vector3();
    this._aimQuat = new THREE.Quaternion();
    this._holdQuat = new THREE.Quaternion();
    /** Where the shoulders point. Its own value, not a copy of the camera's. */
    this.bodyYaw = 0;
    this.firstPerson = false;
    /** Optional generated mesh; null until asked for. See loadModel(). */
    this.model = null;
    /** Its skeleton, by joint name, once it has one. See rigTheScan(). */
    this.scanBones = null;
    this.scanBoneList = [];
    this.scanSkins = [];
    this.root.visible = false;
  }

  makeLimb(width, length, material, x, y) {
    const pivot = new THREE.Group();
    pivot.position.set(x, y, 0);
    const limb = new THREE.Mesh(new THREE.BoxGeometry(width, length, width), material);
    limb.position.y = -length / 2;
    pivot.add(limb);
    return { pivot, limb, length };
  }

  /**
   * A firework: paper tube, cone nose, guide stick. Built by hand rather than
   * generated — a text-to-3D pass on this came back at fifty thousand
   * triangles with no UVs and no material, for a prop that is thirteen
   * centimetres long and covered by a hand at arm's length. This is about a
   * hundred triangles, takes the paper texture properly, and the nose is a
   * flat colour so the strength can be read off it.
   *
   * Points along +Y, so the caller turns it onto whatever axis it wants.
   */
  makeRocket(paper, nose, stick) {
    const group = new THREE.Group();

    // Full size of the real thing — a hand's length of tube and a stick as
    // long again. It was built at two thirds of this and read as a matchstick
    // in the hand and as nothing at all from the chase camera; the colour on
    // the nose is meant to be readable, and at that size it was not.
    // Everything sits above the group origin, because the origin is the *grip*
    // — the point a fist closes around, a little below the middle of the tube.
    // Aiming the thing then turns it in the hand instead of swinging it round
    // some point in mid-air, which is what left it floating beside the fist.
    const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.026, 0.14, 10), paper);
    tube.position.y = 0.04;
    const cone = new THREE.Mesh(new THREE.ConeGeometry(0.026, 0.05, 10), nose);
    cone.position.y = 0.135;
    const guide = new THREE.Mesh(new THREE.CylinderGeometry(0.005, 0.005, 0.15, 5), stick);
    guide.position.y = -0.1;

    group.add(tube, cone, guide);
    return group;
  }

  /** One view-model forearm: sleeve and fist, reaching along its own +Y. */
  makeHand(sleeve, skin) {
    const group = new THREE.Group();
    const forearm = new THREE.Mesh(new THREE.BoxGeometry(0.085, 0.32, 0.085), sleeve);
    forearm.position.y = -0.05;
    const fist = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.085, 0.09), skin);
    fist.position.y = 0.15;
    group.add(forearm, fist);
    group.userData.box = [forearm, fist];
    return group;
  }

  /**
   * The same hand, cut from the scan: its own forearm and fist, turned into
   * the view model's frame so the first-person hands are the body's rather
   * than two boxes.
   *
   * The arm is one piece of the mesh (see SCAN_ARM_WALL), so what belongs to
   * it is simply what is weighted to it. Only the far end is taken - from
   * SCAN_HAND_FROM of the way down - because the rest of the arm would be
   * behind the eye. The frame is the box hand's: +Y down the arm to the fist,
   * the grip at the firework's place, +X the body's right and +Z what
   * completes them, which is the arm's front, and faces up once the arm is
   * reached out ahead.
   */
  makeScanHand(side) {
    if (!this.scanSkins?.length) return null;
    const arm = SCAN_JOINTS.findIndex((joint) => joint.name === `arm${side}`);
    const turn = side === 'L' ? -1 : 1;
    const shoulder = new THREE.Vector3().fromArray(SCAN_JOINTS[arm].at);
    const [gx, gy, gz] = SCAN_GRIP_LOCK.grip;
    const reach = new THREE.Vector3(gx * turn, gy, gz);
    const grip = shoulder.clone().add(reach);
    const down = reach.clone().normalize();
    const across = new THREE.Vector3(1, 0, 0).addScaledVector(down, -down.x).normalize();
    const front = new THREE.Vector3().crossVectors(across, down);
    const from = reach.length() * SCAN_HAND_FROM;
    const hand = new THREE.Group();
    const p = new THREE.Vector3();
    const away = new THREE.Vector3();
    for (const skinned of this.scanSkins) {
      const source = skinned.geometry;
      const position = source.getAttribute('position');
      const normal = source.getAttribute('normal');
      const uv = source.getAttribute('uv');
      const skinIndex = source.getAttribute('skinIndex');
      const skinWeight = source.getAttribute('skinWeight');
      const index = source.getIndex();
      if (!index || !skinIndex) continue;
      const keep = new Int32Array(position.count).fill(-1);
      const out = { position: [], normal: [], uv: [] };
      let kept = 0;
      const first = skinIndex.array;
      const share = skinWeight.array;
      for (let v = 0; v < position.count; v += 1) {
        if (first[v * 4] !== arm || share[v * 4] < 0.999) continue;
        p.fromBufferAttribute(position, v);
        if (away.copy(p).sub(shoulder).dot(down) < from) continue;
        p.sub(grip);
        out.position.push(p.dot(across), p.dot(down), p.dot(front));
        if (normal) {
          p.fromBufferAttribute(normal, v);
          out.normal.push(p.dot(across), p.dot(down), p.dot(front));
        }
        if (uv) out.uv.push(uv.getX(v), uv.getY(v));
        keep[v] = kept;
        kept += 1;
      }
      const triangles = [];
      const corners = index.array;
      for (let t = 0; t < corners.length; t += 3) {
        const a = keep[corners[t]];
        if (a < 0) continue;
        const b = keep[corners[t + 1]];
        const c = keep[corners[t + 2]];
        if (b >= 0 && c >= 0) triangles.push(a, b, c);
      }
      if (!triangles.length) continue;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(out.position, 3));
      if (out.normal.length) geometry.setAttribute('normal', new THREE.Float32BufferAttribute(out.normal, 3));
      else geometry.computeVertexNormals();
      if (out.uv.length) geometry.setAttribute('uv', new THREE.Float32BufferAttribute(out.uv, 2));
      geometry.setIndex(triangles);
      // Its own copy of the look, without the body's first-person cut.
      const look = skinned.material.clone();
      look.clippingPlanes = null;
      const piece = new THREE.Mesh(geometry, look);
      piece.frustumCulled = false;
      hand.add(piece);
    }
    if (!hand.children.length) return null;
    // The grip where the firework sits in the box hand.
    hand.position.copy(this.handRocket.position);
    // The turn from this hand's frame back to the shoulder's, where the
    // standing grip is measured - so the firework can be held here exactly as
    // it is held there (see aimRocket).
    hand.userData.frame = new THREE.Quaternion().setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(across, down, front),
    );
    // And that grip worked out, for until it has been measured: carried, nose
    // out the front and a little outboard (HELD_REST) - the channel the
    // fingers close round.
    const lay = Math.cos(HELD_REST[0]);
    hand.userData.rest = new THREE.Quaternion().setFromUnitVectors(ROCKET_AXIS, new THREE.Vector3(
      lay * Math.sin(HELD_REST[1]) * turn, Math.sin(HELD_REST[0]), -lay * Math.cos(HELD_REST[1]),
    ));
    return hand;
  }

  /**
   * One wing.
   *
   * It was three boxes: a slab, a smaller slab for the tip, and a bar along
   * the top. At any distance the wings *are* the silhouette of a gliding
   * figure, and a silhouette made of rectangles reads as a thrown crate. This
   * is the real outline instead — broad at the shoulder, swept back, tapering
   * to a point — extruded from a profile, which costs a few dozen triangles
   * and is the difference between a wing and a plank.
   *
   * The extrusion alone was still a prism, though: one polygon pushed 14 mm
   * along Z, so every point on the top surface shared a normal and the whole
   * wing shaded as one flat colour whatever the light was doing. A pale board.
   * Real elytra are shells — they curve down and back from the shoulder — and
   * that curve is what puts a gradient across the surface and makes it read as
   * a wing rather than as a cut-out. So the extrusion is bent after the fact
   * and its normals recomputed from the geometry that results: one pass over a
   * few hundred floats at build time, and nothing at all per frame.
   *
   * The profile is drawn for the right wing and mirrored by negating x, so one
   * set of numbers describes both and they cannot drift apart.
   */
  makeWing(material, edgeMaterial, side) {
    const group = new THREE.Group();

    // Outline in fractions of standing height: x outboard from the spine, y
    // along the back with +y toward the shoulders.
    //
    //   span 0.475   root chord 0.215   tip chord 0.028   aspect 2.21:1
    //   spread 2 x 0.525 = 1.05 of standing height
    //
    // The tip is the point of it, in both senses. The previous outline put its
    // outermost vertex at 0.505 with neighbours at 0.009 and -0.145, so the
    // last fifth of the wing carried a chord of 0.154 — 28 cm of wing hanging
    // off the end. That is not a wingtip, it is a paddle. The tip chord is
    // 0.028 now, the leading edge runs almost straight out before it kinks
    // into the sweep, and the trailing edge carries its depth inboard where a
    // wing's depth belongs.
    //
    // It ran to x = 0.8 originally, so the pair spanned 1.60 of height — 2.9
    // metres on a 1.83 metre player, nine times his own width. That is a hang
    // glider, and from the chase camera it was the entire frame with a person
    // hanging under it as a detail. An elytron spans about as wide as its
    // wearer is tall, which is where the span comes from.
    //
    // The aspect ratio was reasoned out the same way — an elytron is about
    // 1.5:1 — and 1.5 came out looking like a moth. Depth is what does it: at
    // 1.5 the chord is two thirds of the span and the pair read as leaves
    // stuck on a back however the edges are drawn. Slenderness is what reads
    // as a wing, so it is 2.2. Both numbers are checked in the self-test,
    // because the silhouette is the character.
    const outline = [
      [0.050, 0.090], [0.230, 0.072], [0.400, 0.020], [0.525, -0.070],
      [0.510, -0.098], [0.330, -0.132], [0.170, -0.137], [0.050, -0.125],
    ];
    const shape = new THREE.Shape();
    shape.moveTo(side * outline[0][0], outline[0][1]);
    for (const [x, y] of outline.slice(1)) shape.lineTo(side * x, y);
    shape.closePath();

    const membrane = new THREE.Mesh(
      new THREE.ExtrudeGeometry(shape, {
        depth: 0.012,
        bevelEnabled: true,
        bevelThickness: 0.003,
        bevelSize: 0.003,
        bevelSegments: 1,
        curveSegments: 1,
      }),
      material,
    );
    membrane.position.z = -0.006;
    shadeWing(membrane.geometry);
    // Extrusion runs along +Z and the outline is drawn in XY, which is already
    // the plane a wing lies in: outboard along X, along the back on Y. Then it
    // is bent out of that plane — see bendWing, and the comment on the method.
    bendWing(membrane.geometry);
    group.add(membrane);

    // The leading edge, darker and standing a little proud, built from the
    // outline's own front points so it follows the bend instead of cutting
    // across it. One straight bar over a curved wing is the join that gives a
    // flat plank away, and it is what the old single 0.8-long spar was.
    const front = outline.slice(0, 4).map(([x, y]) => bentPoint(side * x, y));
    for (let i = 0; i < front.length - 1; i += 1) {
      const a = front[i];
      const b = front[i + 1];
      const segment = new THREE.Mesh(
        new THREE.BoxGeometry(a.distanceTo(b), 0.024, 0.034),
        edgeMaterial,
      );
      segment.position.copy(a).lerp(b, 0.5);
      segment.rotation.z = Math.atan2(b.y - a.y, b.x - a.x);
      group.add(segment);
    }

    group.userData.side = side;
    return group;
  }

  setVisible(visible) {
    this.root.visible = visible;
  }

  /**
   * The body as a shadow sees it: a capsule from the hips to the shoulders, in
   * world space, as the body is posed this frame — standing up on foot, laid
   * along the flight path in a glide. Returns its radius in metres and fills
   * `a` and `b` with the ends. See PLAYER_SHADOW_GLSL.
   *
   * Worked from the root and the posed body directly, not from the drawn mesh,
   * so it is there in first person with the body switched off as well: from
   * inside, the shadow moving under you is most of what tells you how high you
   * are.
   */
  shadowCaster(a, b) {
    this.root.updateMatrix();
    this.body.updateMatrix();
    const m = (this._casterMatrix ??= new THREE.Matrix4()).multiplyMatrices(this.root.matrix, this.body.matrix);
    // The body is modelled a unit tall, feet at nought; the ends sit a
    // radius in from the soles and the crown.
    a.set(0, 0.14, 0).applyMatrix4(m);
    b.set(0, 0.86, 0).applyMatrix4(m);
    // Wider with the wings out, which are most of a glider's shadow.
    const spread = 0.15 + 0.07 * (this.glideBlend ?? 0);
    return this.root.scale.x * spread;
  }

  /**
   * Hang the view model off the camera. It rides the camera's transform, so it
   * is stuck to the frame the way a held thing is, and it is depth-tested like
   * everything else — walk your fist into a wall and the wall wins, which is
   * what Minecraft does too.
   */
  attachTo(camera) {
    if (this.viewModel.parent === camera) return;
    camera.add(this.viewModel);
  }

  /**
   * An optional generated character mesh, in place of the built model.
   *
   * Made with TRELLIS.2 on Hugging Face, then cut down here: the generator
   * reconstructs what it sees, and what it saw was a figure standing on an
   * implied floor — so it built the floor too, welded under the boots. That
   * slab and eleven thousand triangles of it are removed, the textures are
   * halved and re-encoded, and the normals and UVs are quantised, which takes
   * it from 3.9 MB to under 900 KB.
   *
   * It is off by default and says why in the settings: it is one fused mesh
   * with no skeleton, so it cannot walk, cannot open its wings, and cannot be
   * cut down for the first-person body. It is more detailed standing still and
   * worse at everything else. That is a real trade, so it is offered as one
   * rather than chosen for you.
   */
  /**
   * Load the scanned body, once: a second call while the first is still loading gets
   * the same answer rather than starting another. Switching the setting on,
   * off and on again inside a load started a second one, and what it loaded -
   * attached, but never `this.model` - stayed drawn with the setting off.
   */
  loadModel(base = ASSET_BASE) {
    if (this.model) return Promise.resolve(true);
    this.loadingModel ??= this.loadModelNow(base).finally(() => { this.loadingModel = null; });
    return this.loadingModel;
  }

  async loadModelNow(base = ASSET_BASE) {
    if (globalThis.__TERRAGLIDE_INLINE_WORKER__) return false;
    if (!settings.get('detailedPlayerModel')) return false;
    if (this.model) return true;
    try {
      const inline = globalThis.__TERRAGLIDE_REQUIRE__;
      const { GLTFLoader } = inline
        ? inline('vendor/three/loaders/GLTFLoader.js')
        : await import('../../vendor/three/loaders/GLTFLoader.js');
      const [gltf, baked] = await Promise.all([
        new Promise((resolve, reject) =>
          new GLTFLoader().load(`${base}player.glb`, resolve, undefined, reject)),
        loadBakedBody(`${base}player.bend`),
      ]);
      const model = gltf.scene;
      // Everything from here on is done on the page, and on a slow machine it was half a
      // second in one go. A frame can be drawn between any two of these.
      const aFrame = () => new Promise((resolve) => { setTimeout(resolve); });
      await aFrame();
      const place = this.placeTheScan(model);
      await aFrame();

      /*
        Paper is not a mirror and neither is a person.

        TRELLIS writes metallicFactor 1.0 with a metal-roughness map on
        everything it makes. A fully metallic surface has no diffuse colour at
        all — it shows you its reflections — so under a hemisphere light and a
        sun the photograph is barely visible through it. That is a property of
        the file rather than of the scan: the same fault was found and fixed in
        tools/glb-optimise.py, but this asset was made before that, so it is
        undone here at load instead of re-encoding a picture to get at one
        number.

        This was *not* the black smudging, though it was blamed for it and the
        blame survived a commit. The smudging was the mesh's normals arriving
        at a stride the file never declared — see assets/manifest.json — and
        this material change on its own left the figure exactly as blotchy as
        before. Two faults in one file, and fixing the visible one first is how
        you talk yourself into thinking the other is gone.
      */
      model.traverse((child) => {
        if (!child.isMesh || !child.material) return;
        child.material = child.material.clone();
        /*
          Filtered anisotropically, or the whole point of shipping a 1024-pixel
          atlas is thrown away at the door.

          three.js defaults a texture to an anisotropy of 1, which samples a
          surface seen at an angle along one axis only — so every part of the
          figure that is not square to the camera comes back soft no matter how
          much picture is behind it. That is most of a body most of the time.
          The rest of this project already asks for 16 on the ground; the
          character was getting 1.
        */
        const picture = child.material.map;
        if (picture) {
          picture.anisotropy = Math.max(picture.anisotropy || 1, 16);
          picture.needsUpdate = true;
        }
        child.material.metalness = 0;
        child.material.roughness = 0.85;
        child.material.metalnessMap = null;
        child.material.roughnessMap = null;
        child.material.side = THREE.DoubleSide;
        child.material.needsUpdate = true;
      });

      /*
        On the body, not on the root.

        The pose lives on `body` — it is rotated and moved every frame for the
        lean, the bank and the prone glide, about the eye. Hung off the root
        instead, the scan ignored all of it and stood bolt upright while
        gliding, which is most of what "it does not work with movement" is.
      */
      const scanned = this.rigTheScan(model, place, baked);
      scanned.visible = false;
      this.body.add(scanned);
      this.root.updateMatrixWorld(true);
      // Bound after it is in the scene and while every joint is still at rest,
      // because that pose is what the weights are measured against.
      for (const skinned of this.scanSkins) skinned.bind(new THREE.Skeleton(this.scanBoneList));
      // And its hands for the view from its own eyes, before there is a view of it at all.
      const hands = {};
      for (const side of ['R', 'L']) {
        await aFrame();
        hands[side] = this.makeScanHand(side);
      }
      this.scanHands = hands;
      this.model = scanned;
      this.applyModelMode();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Where the scanned right hand actually is.
   *
   * The firework hangs off the built shoulder at the built fist — and the
   * built arm is not the scanned one. The scan reaches further down and
   * further out, so the rocket sat in mid-air an inch from the hand rather
   * than in it, which is most of what "flying rockets" has been about. Both
   * bodies turn about the same shoulder, so the fix is to measure the scan's
   * own fist once and give the rocket that offset instead.
   *
   * Measured rather than guessed: the fist is the far end of whatever the
   * right arm owns, so take the vertices that follow that joint almost
   * entirely, keep the lowest tenth of them, and average.
   */
  handOfTheScan() {
    const arm = SCAN_JOINTS.findIndex((joint) => joint.name === 'armR');
    const held = [];
    for (const mesh of this.scanSkins) {
      const position = mesh.geometry.getAttribute('position');
      const index = mesh.geometry.getAttribute('skinIndex');
      const weight = mesh.geometry.getAttribute('skinWeight');
      for (let v = 0; v < position.count; v += 1) {
        for (let k = 0; k < 4; k += 1) {
          if (index.getComponent(v, k) !== arm) continue;
          if (weight.getComponent(v, k) < 0.7) continue;
          held.push([position.getY(v), position.getX(v), position.getZ(v)]);
          break;
        }
      }
    }
    if (held.length < 20) return null;
    held.sort((a, b) => a[0] - b[0]);
    // The lowest tenth is the fingertips, and the rocket's own origin is the
    // grip — the point a fist closes around — so aiming at the fingertips hung
    // it off the ends of the fingers. The lowest third averages to the middle
    // of the hand, which is where a fist is.
    const fist = held.slice(0, Math.max(10, Math.round(held.length * 0.33)));
    const grip = new THREE.Vector3();
    for (const [y, x, z] of fist) grip.add(_grip.set(x, y, z));
    grip.multiplyScalar(1 / fist.length);
    /*
      And how big that fist is, because the firework has to fill it.

      The built rocket's tube is 52 mm across and the built figure's hand is 52
      mm across: it fills that fist exactly, which is why it has always looked
      held. The scanned figure's hand is a different size altogether, and the
      same rocket in it read as a toothpick poking out of a closed fist -
      nothing about the pose was wrong, the object was simply too small for the
      hand it was in.

      So measure the fist across, not along: the arm runs down y here, so the
      span that matters is the x-z one. The mean of the two gives a grip
      diameter that one long finger or a stray knuckle cannot throw.
    */
    const low = [Infinity, Infinity];
    const high = [-Infinity, -Infinity];
    for (const [, x, z] of fist) {
      low[0] = Math.min(low[0], x); high[0] = Math.max(high[0], x);
      low[1] = Math.min(low[1], z); high[1] = Math.max(high[1], z);
    }
    this.scanFist = ((high[0] - low[0]) + (high[1] - low[1])) / 2;
    /*
      And lift it into the grip.

      The mean of the fist's vertices is the middle of the whole hand, and a
      hand does not hold a stick through its middle - it holds it through the
      ring the curled fingers make, which is in the *upper* half of a closed
      fist, between the thumb and the forefinger. Sitting the rocket on the
      mean put it through the bottom of the fist, below the little finger,
      which reads as a thing about to fall out rather than a thing being held.

      So it rises by a share of the fist's own height, measured here rather
      than assumed: the hand runs from the fingertips at the bottom of this set
      to the wrist at the top of it.
    */
    const tips = fist[0][0];
    const wrist = fist[fist.length - 1][0];
    grip.y += (wrist - tips) * GRIP_RISE;
    // And out of the hand, not through it. This fist is a closed lump of mesh
    // with no hole in it, so anything put at its centre comes out the other
    // side - the tail poking through the palm. Held against the outside of the
    // fingers instead, which is where a hand that cannot open has to hold
    // something.
    grip.x += this.scanFist * GRIP_OUT + GRIP_NUDGE[1];
    grip.y += GRIP_NUDGE[0];
    // And behind the fingers rather than in front of them. A fist this model
    // cannot open hides whatever passes through its middle, so what makes a
    // thing read as held is the fingers crossing *in front of* it. The hand's
    // knuckles face forward, so the tube goes back.
    grip.z += this.scanFist * GRIP_BACK;
    /*
      And which way the hand is set up to hold something.

      Picking a world angle for the firework to lie at is guessing: it came out
      cutting across the fingers on the diagonal, which is not how a hand holds
      a stick. A closed fist is longer in one direction than the other, and that
      long direction *is* the channel the fingers curl around. So measure it -
      the dominant horizontal axis of the fist's own vertices, which is one
      line of covariance - and lay the firework along that.
    */
    let sxx = 0;
    let sxz = 0;
    let szz = 0;
    const midX = fist.reduce((sum, v) => sum + v[1], 0) / fist.length;
    const midZ = fist.reduce((sum, v) => sum + v[2], 0) / fist.length;
    for (const [, x, z] of fist) {
      sxx += (x - midX) * (x - midX);
      sxz += (x - midX) * (z - midZ);
      szz += (z - midZ) * (z - midZ);
    }
    this.scanGripTurn = 0.5 * Math.atan2(2 * sxz, sxx - szz);
    // Into the shoulder's frame, where the rocket lives. At rest that joint
    // has no rotation, so this is a subtraction.
    const shoulder = SCAN_JOINTS.find((joint) => joint.name === 'armR').at;
    return grip.sub(_grip.set(shoulder[0], shoulder[1], shoulder[2]));
  }

  /**
   * A face for the scan, because it was generated without one.
   *
   * The head comes back as a smooth egg — no eyes, no mouth, nothing on either
   * side of it — and a head with no front is a figure with no direction: from
   * any distance at all you cannot tell which way it is looking, which is the
   * same reason the built model has two blocks for eyes rather than none.
   * Regenerating the mesh would be the honest fix and the generator is behind
   * a daily quota, so it gets a drawn-on face in the meantime: two eyes and a
   * smile, in the same dark the built model uses, sitting a couple of
   * millimetres proud of the skull so they never sink into it.
   *
   * Hung off the head joint, so it turns when the head turns.
   */
  makeScanFace(skins = []) {
    /*
      Laid on the head, not stood off it.

      These were boxes pushed a couple of millimetres proud of the skull, which
      is fine head-on and wrong from anywhere else: a curved head seen from the
      side shows them edge-on as black tabs hanging off the silhouette, which
      is the floating. A flat piece turned to face straight out of the head has
      no edge to show — from the side it is a line, and from behind it is
      nothing.
    */
    const face = new THREE.Group();
    const ink = new THREE.MeshStandardMaterial({
      color: 0x25201c, roughness: 0.9, metalness: 0, side: THREE.DoubleSide,
    });
    /*
      Where the head is, measured off *this* mesh rather than written down from
      the last one.

      The ball used to be two constants — radius 0.071 about (0, 0.01, -0.042)
      — read off the body that happened to be shipping when the face was
      written, and a body regenerated at a different resolution has a head of
      its own size in its own place. It moved by three centimetres, which is
      half a head, and both eyes ended up hanging in the air above the skull.

      The mesh already knows. Skinning has just given every vertex a dominant
      joint, so the vertices the head owns are the head: their middle is its
      middle and their mean distance from it is its radius. Nothing about the
      face is a number about one particular file any more.
    */
    const joint = SCAN_JOINTS.findIndex((j) => j.name === 'head');
    const stand = SCAN_JOINTS[joint].at[1];
    const head = [];
    const point = new THREE.Vector3();
    for (const skin of skins) {
      const position = skin.geometry.getAttribute('position');
      const index = skin.geometry.getAttribute('skinIndex').array;
      const weight = skin.geometry.getAttribute('skinWeight').array;
      for (let v = 0; v < position.count; v += 1) {
        // Mostly the head's, so the neck and the collar do not drag the middle
        // of the ball down into the shoulders. The four shares make one.
        let share = 0;
        for (let k = v * 4; k < v * 4 + 4; k += 1) if (index[k] === joint) share = Math.max(share, weight[k]);
        if (share < 0.6) continue;
        head.push(point.clone().set(
          position.getX(v), position.getY(v) - stand, position.getZ(v),
        ));
      }
    }
    const middle = new THREE.Vector3();
    for (const at of head) middle.add(at);
    if (head.length) middle.multiplyScalar(1 / head.length);
    let radius = 0;
    for (const at of head) radius += at.distanceTo(middle);
    radius = head.length ? radius / head.length : 0.071;
    for (const at of head) at.sub(middle);
    /*
      A ball is a good enough guess for where a head is and not for where its
      *face* is. This one has a jaw that recedes, so the middle of the mouth —
      the lowest part of it — came out inside the chin and only the corners
      showed. The mesh knows where its own surface is, so ask it: take the
      vertices anywhere near the direction wanted and keep the one that reaches
      furthest along it.
    */
    const outward = new THREE.Vector3();
    // Everything below is drawn in proportion to the head it goes on. The
    // numbers were chosen against a radius of 0.071, so that is what they are
    // in fractions of.
    const of = radius / 0.071;
    // Asked a hundred and twenty-five times, so the list is a plain one: x, y, z, and the
    // least of it that has to be in that direction - within ~30 degrees.
    const list = new Float64Array(head.length * 4);
    head.forEach((at, i) => list.set([at.x, at.y, at.z, at.length() * 0.86], i * 4));
    const reachOf = ({ x, y, z }) => {
      let far = radius;
      for (let i = 0; i < list.length; i += 4) {
        const along = list[i] * x + list[i + 1] * y + list[i + 2] * z;
        if (along >= list[i + 3] && along > far) far = along;
      }
      return far;
    };
    /** Where the head's surface is at a place on the face, and which way it
     *  faces there. `into` and `at` are filled in; the return is `at`. */
    const surfaceAt = (x, y, lift, into, at) => {
      into.set(x, y, 0);
      const z = Math.sqrt(Math.max(radius * radius - x * x - y * y, 1e-6));
      into.z = -z;
      into.normalize();
      return at.copy(middle).addScaledVector(into, reachOf(into) + lift);
    };
    const put = (mesh, x, y, lift = 0.0015) => {
      // Where the sphere's surface is in that direction, and which way it
      // faces there.
      surfaceAt(x, y, lift, outward, mesh.position);
      /*
        Aimed, not rotated onto.

        Turning +Z onto the outward direction is ambiguous about roll — the
        shortest rotation from (0, 0, 1) to something pointing the other way is
        a half turn about *some* axis, and which one you get decides whether
        the mouth reads as a smile or a frown. It came out a frown. Aiming the
        piece keeps its up upright, which is the whole difference.
      */
      mesh.lookAt(_grip.copy(mesh.position).add(outward));
      face.add(mesh);
    };
    for (const side of [-1, 1]) {
      put(new THREE.Mesh(new THREE.PlaneGeometry(0.022 * of, 0.016 * of), ink),
        side * 0.030 * of, 0.018 * of, 0.0015 * of);
    }
    /*
      One stroke, not a row of tiles.

      Every version of this mouth until now was separate pieces laid along a
      curve, and separate pieces on a curved surface leave gaps however many
      of them there are. Five bars one step long met at their centres and
      parted at their corners; nine overlapping bars closed the gaps and then
      fought each other for every shared pixel, so the mouth came apart along
      its own length instead. Both faults are the same fault, and the number of
      bars was never going to fix it: a smile is one continuous thing and has
      to be built as one.

      So it is a ribbon. Walk the curve, and at each step ask the head where
      its surface is and which way it faces — the same question the eyes ask —
      then step sideways across that surface by half the stroke's width to get
      the two edges. Join them up. One mesh, no seams to leave open and no
      overlaps to argue about depth.
    */
    const steps = 40;
    const half = 0.0034 * of;                             // half the stroke
    const spread = 0.026 * of;                            // corner to corner
    const drop = 0.017 * of;                              // below the middle
    const curve = 0.011 * of;                             // how much it smiles
    const along = (t) => {
      const x = t * spread;
      return [x, -drop - (1 - t * t) * curve];
    };
    const points = [];
    const centre = new THREE.Vector3();
    const ahead = new THREE.Vector3();
    const sideways = new THREE.Vector3();
    for (let i = 0; i <= steps; i += 1) {
      const t = (i / steps) * 2 - 1;                      // -1 .. 1
      const [x, y] = along(t);
      surfaceAt(x, y, 0.0015 * of, outward, centre);
      // The direction the stroke is running in, measured on the surface
      // rather than assumed, so the width stays square to it round the curve.
      const step = 1 / steps;
      const [ax, ay] = along(Math.min(t + step, 1));
      const [bx, by] = along(Math.max(t - step, -1));
      surfaceAt(ax, ay, 0.0015 * of, _grip, ahead);
      surfaceAt(bx, by, 0.0015 * of, _grip, sideways);
      ahead.sub(sideways);
      sideways.crossVectors(outward, ahead).normalize().multiplyScalar(half);
      points.push(
        centre.x + sideways.x, centre.y + sideways.y, centre.z + sideways.z,
        centre.x - sideways.x, centre.y - sideways.y, centre.z - sideways.z,
      );
    }
    const strip = new THREE.BufferGeometry();
    strip.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
    const seam = [];
    for (let i = 0; i < steps; i += 1) {
      const a = i * 2;
      seam.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    strip.setIndex(seam);
    strip.computeVertexNormals();
    face.add(new THREE.Mesh(strip, ink));
    return face;
  }

  /**
   * Normalise to a 1-unit-tall figure standing on the origin and facing
   * -Z, matching the built model's convention so the same root transform
   * drives both.
   *
   * The turn is not cosmetic. A scan has no idea which way is forward, and
   * this one was reconstructed facing +Z while every other thing in this
   * file — the eyes, the toes, the direction the shoulders lead in — faces
   * -Z. It was therefore on backwards from the day it was added: every
   * photograph of it is the back of a head, and in a glide it flew face
   * down and feet first with the firework out behind it.
   */
  placeTheScan(model) {
    model.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    const centre = box.getCenter(new THREE.Vector3());
    /*
      Measured to the top of the head, not the top of the box.

      The wings reach higher than the crown does, so scaling the bounding box
      to one unit made the wings a body height and the person seven eighths
      of one — everybody 20 cm shorter than the number in their settings, and
      every measurement taken off the figure was of a shorter man than the
      one being drawn. A head is on the midline and a wing tip is not, so the
      crown is the highest point in a narrow column up the middle.
    */
    const crown = this.crownOf(model, centre, size.y);
    const scale = 1 / Math.max(crown - box.min.y, 1e-6);
    const place = new THREE.Matrix4().makeRotationY(Math.PI);
    place.premultiply(new THREE.Matrix4().makeScale(scale, scale, scale));
    // A half turn about Y negates x and z, so the centring adds where it
    // would otherwise subtract.
    place.premultiply(new THREE.Matrix4().makeTranslation(
      centre.x * scale, -box.min.y * scale, centre.z * scale,
    ));
    return place;
  }

  /**
   * The top of the head: the highest point in a narrow column up the midline.
   *
   * Anything a scanned figure wears on its back can out-reach its own skull —
   * this one's wings do, by an eighth of its height — and the bounding box
   * cannot tell the two apart. A column is enough to, because a head is on the
   * midline and a wing tip is a long way off it.
   */
  crownOf(model, centre, tall) {
    const near = tall * 0.06;
    const point = new THREE.Vector3();
    let top = -Infinity;
    model.traverse((child) => {
      const position = child.isMesh && child.geometry?.getAttribute('position');
      if (!position) return;
      for (let v = 0; v < position.count; v += 1) {
        point.fromBufferAttribute(position, v).applyMatrix4(child.matrixWorld);
        if (Math.abs(point.x - centre.x) > near) continue;
        if (point.y > top) top = point.y;
      }
    });
    return Number.isFinite(top) ? top : centre.y + tall / 2;
  }

  /**
   * Put a skeleton inside the scan, so it moves when the built figure moves.
   *
   * The mesh is baked into body space first — scaled, stood on the floor and
   * turned to face -Z — so that the bones can be laid out in exactly the
   * numbers the built rig uses above rather than in whatever frame the scanner
   * happened to leave. Then every vertex is given the four joints nearest it,
   * weighted by distance, which is what makes a shoulder bend instead of
   * shearing off: hard parenting to the nearest bone is the same rig with the
   * blending removed, and it tears at every joint.
   *
   * Working that out is most of a second's work, so it is read from a file where there
   * is one for this body: see bakedBody.js.
   */
  rigTheScan(source, place, baked = null) {
    const group = new THREE.Group();
    const bones = SCAN_JOINTS.map(() => new THREE.Bone());
    const named = {};
    SCAN_JOINTS.forEach((joint, i) => { named[joint.name] = bones[i]; });
    // Most joints hang off the spine, which sits at the origin and never
    // turns: it is the "not a limb" bone, not a back that bends. The arms hang
    // off a collarbone instead, so `at` is read as a place on the body and
    // turned into an offset from whatever the joint hangs on.
    for (let i = 1; i < bones.length; i += 1) {
      const joint = SCAN_JOINTS[i];
      const parent = joint.parent ? named[joint.parent] : bones[0];
      const from = joint.parent ? SCAN_JOINTS.find((j) => j.name === joint.parent).at : [0, 0, 0];
      bones[i].position.set(
        joint.at[0] - from[0], joint.at[1] - from[1], joint.at[2] - from[2],
      );
      parent.add(bones[i]);
    }

    this.scanBoneList = bones;
    this.scanBones = named;
    this.scanSkins = [];
    source.updateMatrixWorld(true);
    const meshes = [];
    source.traverse((child) => { if (child.isMesh) meshes.push(child); });
    const into = new THREE.Matrix4();
    for (const mesh of meshes) {
      const geometry = mesh.geometry.clone();
      geometry.applyMatrix4(into.copy(place).multiply(mesh.matrixWorld));
      if (!wearBakedBody(geometry, baked, mesh.geometry)) this.weighScan(geometry, mesh.material?.map);
      const skinned = new THREE.SkinnedMesh(geometry, mesh.material);
      // three.js sorts what it draws by how far the middle of it is, and would put every
      // corner through the bones to find that: a quarter of a second on a slow machine. It
      // deforms, but not to further off than this, however the arms and legs are held: so
      // somebody behind you is not drawn. You are always in your own.
      skinned.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0.5, 0), 2.5);
      // Always carrying the cut, which in third person is set to cut nothing,
      // so switching view does not recompile the material.
      this.scanClip ??= new THREE.Plane(_clipNone, 1e9);
      skinned.material.clippingPlanes = [this.scanClip];
      // And both ways it is drawn are made together: see applyModelMode and world/ahead.js.
      skinned.userData.sides = [THREE.FrontSide, THREE.DoubleSide];
      group.add(skinned);
      this.scanSkins.push(skinned);
    }
    group.add(bones[0]);
    // The face goes on the head joint, so it turns with the head and is hidden
    // with the rest of the scan in first person.
    this.scanFace = this.makeScanFace(this.scanSkins);
    named.head.add(this.scanFace);
    // Pinned, not measured: handOfTheScan() still derives these numbers (and
    // is how SCAN_GRIP_LOCK was captured), but the live hold reads from the
    // lock so the arm cut cannot drag it. See SCAN_GRIP_LOCK.
    this.scanFist = SCAN_GRIP_LOCK.fist;
    this.scanGripTurn = SCAN_GRIP_LOCK.turn;
    this.scanGrip = new THREE.Vector3().fromArray(SCAN_GRIP_LOCK.grip);
    if (GRIP_GROOVE) this.cutTheGrip();
    return group;
  }

  /**
   * Cut a groove in the fist for the firework to sit in.
   *
   * This is the thing six rounds of moving the rocket about could never fix.
   * That hand is a closed fist of solid mesh with no hole in it, so a firework
   * placed anywhere that *looks* held has to pass through skin: it vanishes
   * into the knuckles and comes out the other side, which is "it's going
   * through his hand", and it is true of every position, angle and size. The
   * only placement that does not clip is one that touches nothing, and that
   * one floats. There is no third option while the hand is solid.
   *
   * So the hand gets the hole. Every vertex of the fist that lies inside the
   * tube is pushed straight out to its surface, which presses a channel the
   * exact shape of the firework into the closed hand — the fingers then wrap a
   * groove instead of being run through by a stick. No triangle is added or
   * removed, nothing is unwelded, and the mesh stays as closed as it was.
   *
   * It is cut once, at load, in the bind pose, against the rest attitude. That
   * is the attitude the firework is carried at while standing, which is the
   * only time anyone is looking at the hand closely; while a rocket burns the
   * arm is out in front and the tube is aimed along the flight path anyway.
   */
  cutTheGrip() {
    const arm = this.scanBones?.armR;
    const bones = this.scanBoneList ?? [];
    const which = bones.indexOf(arm);
    if (!this.scanGrip || which < 0 || !this.scanFist) return;
    const shoulder = SCAN_JOINTS.find((joint) => joint.name === 'armR').at;
    // Where the tube is, in the same mesh coordinates the vertices are in: the
    // grip is measured in the shoulder's frame, and at rest that frame is a
    // translation.
    const foot = _carry.set(
      this.scanGrip.x + shoulder[0],
      this.scanGrip.y + shoulder[1],
      this.scanGrip.z + shoulder[2],
    ).clone();
    const rest = Math.cos(HELD_REST[0]);
    const along = new THREE.Vector3(
      rest * Math.sin(HELD_REST[1]), Math.sin(HELD_REST[0]), -rest * Math.cos(HELD_REST[1]),
    ).normalize();
    // A little wider than the tube, so the groove clears it rather than
    // touching it everywhere and z-fighting along the whole length.
    const bore = 0.026 * clamp((this.scanFist / BUILT_FIST) * GRIP_FILL, 1, 3) * 1.06;
    const spot = new THREE.Vector3();
    const off = new THREE.Vector3();
    let cut = 0;
    for (const mesh of this.scanSkins) {
      const place = mesh.geometry.getAttribute('position');
      const index = mesh.geometry.getAttribute('skinIndex');
      const weight = mesh.geometry.getAttribute('skinWeight');
      for (let v = 0; v < place.count; v += 1) {
        let mine = false;
        for (let k = 0; k < 4; k += 1) {
          if (index.getComponent(v, k) === which && weight.getComponent(v, k) >= 0.7) mine = true;
        }
        if (!mine) continue;
        spot.fromBufferAttribute(place, v);
        off.subVectors(spot, foot);
        const down = off.dot(along);
        // Only along the length that is actually in the hand, and a little
        // past each end so the groove has an opening rather than a blind hole.
        if (down < -0.14 || down > 0.14) continue;
        off.addScaledVector(along, -down);
        const out = off.length();
        if (out >= bore || out < 1e-6) continue;
        off.multiplyScalar(bore / out);
        place.setXYZ(v, foot.x + along.x * down + off.x,
          foot.y + along.y * down + off.y,
          foot.z + along.z * down + off.z);
        cut += 1;
      }
      /*
        Positions only. Recomputing the normals afterwards is the obvious next
        line and it wrecks the figure: this geometry has split vertices along
        every texture seam, so computeVertexNormals hands back a faceted hand
        and a faceted forearm, which looked exactly like the groove had torn
        the mesh. The groove is a couple of millimetres deep and the normals it
        leaves behind are near enough.
      */
      if (cut) place.needsUpdate = true;
    }
    this.scanGripCut = cut;
  }

  /**
   * Which joints each vertex follows, and by how much.
   *
   * Measured *along the surface*, not through the air, and that is the whole
   * of it. Straight-line distance cannot tell a flank from an arm: the side of
   * a jacket and the inside of the sleeve beside it are two centimetres apart,
   * so the arm bone wins the entire flank, and then the arm drags half the
   * chest with it every time it swings — which from behind, in a glide, was a
   * body flattened into a pancake with its legs ballooned out sideways,
   * because the legs had taken the hips the same way and the wings had taken
   * the shoulders.
   *
   * Over the surface those distances are honest. To get from the flank to the
   * sleeve you have to go up and around the armpit, so the flank is a long way
   * from the arm and a short way from the chest, and it stays with the chest.
   *
   * So: weld by position (a texture seam is one place, and the walk has to
   * cross it), seed each joint with a patch of body nobody could argue about,
   * and let every joint's distance spread out from its own seeds through the
   * mesh. Each vertex then leans on whichever joints are nearest *through the
   * body*, which is what a joint actually moves.
   */
  weighScan(geometry, picture) {
    const position = geometry.getAttribute('position');
    const index = geometry.getIndex();
    const count = position.count;
    const joints = SCAN_JOINTS.length;
    const { reach, welded, near, nodes } = this.surfaceReach(position, index);

    /*
      Smoothed over the mesh before anything is chosen.

      A distance can jump between neighbours where the surface does — the
      sleeve and the shoulder of the jacket lie against each other but are only
      joined round the armpit, so two vertices a millimetre apart can be a
      hand's walk apart over the skin. Straight off the distances that gives a
      ragged interleave of pure arm and pure collarbone along the shoulder
      seam, and a boundary that jumps is a boundary that opens: those were the
      black gashes, seen straight into the sleeve.

      Averaging each vertex's weights with its neighbours a few times turns the
      interleave into a gradient. It is done on the welded mesh and to every
      joint at once, so the total is preserved and no joint can be smoothed
      away.
    */
    /*
      And the hand-over rises towards the back.

      A shoulder seam is not a level ring. It sits low at the front, where the
      arm swings forward off the chest, and climbs over the top towards the
      spine - which is what a sleeve looks like on anybody. Level, it read as a
      band drawn round the arm with a ruler.

      Done by raking the arms' setback rather than by moving the joint: less of
      it at the back, so the arm reaches further up there and the line lifts;
      full at the front, where it was already right.
    */
    const lift = new Float32Array(nodes);
    {
      const behind = new Float32Array(nodes);
      const outX = new Float32Array(nodes);
      for (let v = 0; v < count; v += 1) {
        behind[welded[v]] = position.getZ(v);
        outX[welded[v]] = Math.abs(position.getX(v));
      }
      for (let n = 0; n < nodes; n += 1) {
        // Rake tips the ring front-to-back. Sway tips it across: the more of
        // it there is, the lower the seam sits out on the arm and the higher
        // it climbs toward the body, which turns a level band into the diagonal
        // that runs from the collar down to the armpit.
        lift[n] = -SCAN_ARM_RAKE * clamp(behind[n] / SCAN_ARM_REACH, -1, 1)
          - SCAN_ARM_SWAY * clamp((outX[n] - SCAN_ARM_HIP) / SCAN_ARM_REACH, -1, 1);
      }
    }

    let raw = new Float32Array(nodes * joints);
    for (let n = 0; n < nodes; n += 1) {
      let total = 0;
      for (let j = 0; j < joints; j += 1) {
        const d = reach[j][n] + (SCAN_JOINTS[j].setback === undefined
          ? 0 : SCAN_JOINTS[j].setback + lift[n]);
        const w = Number.isFinite(d) ? 1 / Math.pow(d + SKIN_SOFTEN, SKIN_FALLOFF) : 0;
        raw[n * joints + j] = w;
        total += w;
      }
      if (total > 0) for (let j = 0; j < joints; j += 1) raw[n * joints + j] /= total;
    }
    let next = new Float32Array(nodes * joints);
    for (let pass = 0; pass < SKIN_SMOOTHING; pass += 1) {
      for (let n = 0; n < nodes; n += 1) {
        const neighbours = near[n];
        for (let j = 0; j < joints; j += 1) {
          let sum = raw[n * joints + j];
          for (const m of neighbours) sum += raw[m * joints + j];
          next[n * joints + j] = sum / (neighbours.length + 1);
        }
      }
      const swap = raw; raw = next; next = swap;
    }

    /*
      And the arms stop at the body.

      scanWidest says how far from the midline a person still reaches at a
      given height. Past that you are not on a person any more, you are on the
      pair of wings they are wearing - and an arm has no business moving a
      wing. Nothing enforced that: the envelope was written and never used, so
      the only thing keeping the shoulder off the feathers was that the walk
      across the mesh to the wing root is a bit longer than the walk to the
      sleeve. It is not much longer. The shoulder held a slice of the wing
      root, and reaching on a firework took that slice with it and drove the
      leading edge through the jacket.

      Faded out over a wing blend rather than cut at a line, so the root still
      bends where it meets the back instead of tearing off it.
    */
    {
      // The collarbones as well as the shoulders. Cutting the arm off at the
      // wing and leaving the collarbone on it just moves the problem one joint
      // along: the pair between them still owned a strip of feathers, and the
      // strip showed up as the hand-over line running down the wing instead of
      // stopping at the arm.
      const armJoints = [];
      SCAN_JOINTS.forEach((joint, j) => {
        if (/^(arm|clav)[LR]$/.test(joint.name)) armJoints.push(j);
      });
      const outX = new Float32Array(nodes);
      const atY = new Float32Array(nodes);
      for (let v = 0; v < count; v += 1) {
        const n = welded[v];
        outX[n] = Math.abs(position.getX(v));
        atY[n] = position.getY(v);
      }
      for (let n = 0; n < nodes; n += 1) {
        // The fade ENDS at the envelope rather than starting there, so the
        // whole of it happens on skin that is arm and nothing else: the arm
        // bends where it is on its own, and by the time the wing starts it
        // has no hold left to bend it with. Starting the fade at the envelope
        // instead puts the gradient on the wing, which is the thing that was
        // not supposed to move.
        const past = outX[n] - (scanWidest(atY[n]) - SCAN_WING_BLEND * 0.5);
        if (past <= 0) continue;
        const keep = Math.max(0, 1 - past / SCAN_WING_BLEND);
        let total = 0;
        for (const j of armJoints) raw[n * joints + j] *= keep;
        for (let j = 0; j < joints; j += 1) total += raw[n * joints + j];
        if (total > 0) for (let j = 0; j < joints; j += 1) raw[n * joints + j] /= total;
      }
    }

    // The floor, applied once the gradient is settled: anything that is only
    // still there because distance never quite runs out goes, and what is left
    // is renormalised so the vertex still adds to one.
    for (let n = 0; n < nodes; n += 1) {
      let most = 0;
      for (let j = 0; j < joints; j += 1) most = Math.max(most, raw[n * joints + j]);
      if (most <= 0) continue;
      const floor = most * SKIN_MINOR;
      let total = 0;
      for (let j = 0; j < joints; j += 1) {
        if (raw[n * joints + j] < floor) raw[n * joints + j] = 0;
        total += raw[n * joints + j];
      }
      if (total > 0) for (let j = 0; j < joints; j += 1) raw[n * joints + j] /= total;
    }

    /*
      Then smoothed again, briefly.

      The floor is a cut, and a cut across a boundary is a boundary that
      jumps: where one joint led eighty-twenty the twenty went, and where it
      led fifty-forty-five it stayed, so the seam between the collarbone and
      the shoulder came back as the ragged interleave the first smoothing
      existed to remove - visible as shards of shoulder poking through the
      sleeve as soon as the arm turned.

      A few passes put the gradient back at the seams and change nothing where
      the floor actually mattered: out at the hand every neighbour is the same
      joint at full weight, and averaging that with itself is itself.
    */
    for (let pass = 0; pass < SKIN_HEALING; pass += 1) {
      for (let n = 0; n < nodes; n += 1) {
        const neighbours = near[n];
        for (let j = 0; j < joints; j += 1) {
          let sum = raw[n * joints + j];
          for (const m of neighbours) sum += raw[m * joints + j];
          next[n * joints + j] = sum / (neighbours.length + 1);
        }
      }
      const swap = raw; raw = next; next = swap;
    }

    /*
      Slice the arm off at a plane.

      Last of all, after the floor and the healing passes, so nothing blends
      arm weight back across it. When it ran before them the healing smeared
      the arm onto two thousand body vertices and raising the arm dragged the
      chest.

      The distance weighting decides where the arm ends by which seed patch is
      nearest across the mesh, which cannot be aimed - dozens of tries moved
      the seam by feel. A plane is aimed: a knife at a point and an angle, and
      where it passes through the arm is the seam. `at` is a point on it, `to`
      its normal pointing down the arm toward the hand, on the figure's right;
      the left mirrors. The hand side is the arm's; the body keeps the rest.
      `soft` feathers the cut so the skin bends rather than tears; `only` is how
      much say the arm and its collarbone must already have for the plane to
      touch a node, so it stays on the shoulder and off the chest, and it never
      touches a wing.
    */
    {
      const px = new Float32Array(nodes);
      const py = new Float32Array(nodes);
      const pz = new Float32Array(nodes);
      for (let v = 0; v < count; v += 1) {
        const n = welded[v];
        px[n] = position.getX(v); py[n] = position.getY(v); pz[n] = position.getZ(v);
      }
      const ix = {}; const ic = {}; const iw = {};
      SCAN_JOINTS.forEach((joint, j) => {
        if (joint.name === 'armL') ix.L = j; if (joint.name === 'armR') ix.R = j;
        if (joint.name === 'clavL') ic.L = j; if (joint.name === 'clavR') ic.R = j;
        if (joint.name === 'wingL') iw.L = j; if (joint.name === 'wingR') iw.R = j;
      });
      // Which nodes are the jacket's green, where the picture can be read.
      const coat = new Uint8Array(nodes);
      const colour = textureUnder(geometry, picture);
      if (colour) {
        for (let v = 0; v < count; v += 1) {
          const [r, g, b] = colour(v);
          if (g > r * 1.12 && g > b * 1.3) coat[welded[v]] = 1;
        }
      }
      for (let n = 0; n < nodes; n += 1) {
        const side = px[n] < 0 ? 'L' : 'R';
        const arm = ix[side];
        const shoulder = raw[n * joints + arm] + raw[n * joints + ic[side]];
        if (shoulder < SCAN_ARM_WALL.only) continue;
        if (raw[n * joints + iw[side]] > 0.15) continue;
        // Only at the shoulder, not down the whole arm. The plane is a wall
        // with no bottom, so left to run it slices the inner arm off the outer
        // all the way to the wrist - a seam down the length of the sleeve. The
        // cut is an armhole: it lives in the band from the armpit up, and below
        // that the arm is one solid piece the natural weights already own.
        if (py[n] < SCAN_ARM_PIT) continue;
        const d = wallSide(px[n], py[n], pz[n]);
        // A clean slice, so hard and everywhere in the zone, not a blend in a
        // thin band. Over the whole shoulder the plane alone decides: on the
        // hand side the node is all arm, on the body side it keeps its other
        // joints and none of the arm. The boundary is then exactly where the
        // plane crosses the surface - one line - instead of the ragged
        // interleave the scan's own weights leave.
        if (d > 0) {
          for (let j = 0; j < joints; j += 1) raw[n * joints + j] = (j === arm ? 1 : 0);
        } else {
          let body = 0;
          for (let j = 0; j < joints; j += 1) if (j !== arm) body += raw[n * joints + j];
          for (let j = 0; j < joints; j += 1) {
            raw[n * joints + j] = j === arm ? 0 : (body > 0 ? raw[n * joints + j] / body : 0);
          }
        }
      }
      /*
        No arm weight on a wing vertex, anywhere.

        The scan was generated with its wings grown out of its back, welded
        to the deltoid, so the distance weighting leaves the arm a claim on
        the feathers behind the shoulder. The plane above steps around those
        vertices rather than cut them - the two surfaces share a place, and a
        plane through one runs through the other - so they keep that claim,
        and it reads as a second, ragged cut edge scattered across the wing:
        the mess that made the seam look like anything but a slice. They are
        under the elytra where nothing sees them, so giving them wholly back
        to the wing and the body they mostly belong to costs nothing and
        closes the loop on the one arm the eye can find.
      */
      for (let n = 0; n < nodes; n += 1) {
        const side = px[n] < 0 ? 'L' : 'R';
        const arm = ix[side];
        if (raw[n * joints + iw[side]] <= 0.06 || raw[n * joints + arm] <= 0) continue;
        raw[n * joints + arm] = 0;
        let rest = 0;
        for (let j = 0; j < joints; j += 1) rest += raw[n * joints + j];
        if (rest > 0) for (let j = 0; j < joints; j += 1) raw[n * joints + j] /= rest;
        else raw[n * joints + iw[side]] = 1;
      }
      /*
        And nothing inboard of the plane is the arm, up at the shoulder.

        The gate that lets the plane cut a node needs the arm and its
        collarbone to already own a third of it, so the shreds in the crevice
        behind the deltoid - low on both, arm only because nothing else was
        nearer over the torn weld - slip past it and keep a stray arm claim
        the plane never overrode. They sit on the body side of the line, so
        up in the shoulder band, where the cut lives, the plane alone decides
        for every node the arm might touch: outboard of the line it is arm,
        inboard it is not, gate or no gate. Below the band the natural weights
        hold, so the length of the arm is left as it was.
      */
      for (let n = 0; n < nodes; n += 1) {
        if (py[n] < SCAN_ARM_PIT) continue;
        const side = px[n] < 0 ? 'L' : 'R';
        const arm = ix[side];
        if (raw[n * joints + arm] <= 0) continue;
        const d = wallSide(px[n], py[n], pz[n]);
        // Keep it only if it is outboard of the line and no further back than
        // the arm reaches short of the elytra. The feather roots that survive
        // as shards sit outboard, so the plane keeps them, but back where the
        // wing is welded on - so a depth limit is what tells the two apart and
        // keeps the cut off the elytra.
        if (d > 0 && (pz[n] < SCAN_ARM_BACK || (coat[n] && pz[n] < SCAN_ARM_COAT))) continue;
        raw[n * joints + arm] = 0;
        let rest = 0;
        for (let j = 0; j < joints; j += 1) rest += raw[n * joints + j];
        if (rest > 0) for (let j = 0; j < joints; j += 1) raw[n * joints + j] /= rest;
        else raw[n * joints + ic[side]] = 1;
      }
      /*
        And the back wall of the shoulder, jacket back to SCAN_ARM_COAT: outboard
        of the wall and green, it is the arm's whatever the weighting said,
        unless it is more wing than anything.
      */
      for (let n = 0; n < nodes; n += 1) {
        if (!coat[n] || py[n] < SCAN_ARM_PIT || pz[n] < SCAN_ARM_BACK || pz[n] >= SCAN_ARM_COAT) continue;
        const side = px[n] < 0 ? 'L' : 'R';
        const arm = ix[side];
        const d = wallSide(px[n], py[n], pz[n]);
        if (d <= 0) continue;
        let lead = 0;
        for (let j = 1; j < joints; j += 1) if (raw[n * joints + j] > raw[n * joints + lead]) lead = j;
        if (lead === iw[side]) continue;
        for (let j = 0; j < joints; j += 1) raw[n * joints + j] = (j === arm ? 1 : 0);
      }
      /*
        And the feathers behind the arm are the wing's. Outboard of the wall and
        behind the depth limit, what is not the jacket's green is the face of
        the folded wing, pressed against the back of the sleeve - but the
        weighting gave half of it to the chest, so when the wing folded that
        half stayed where it was, and with the arm raised it hung in the air in
        grey shards where the arm had been. Only under the armpit: over it the
        feathers are the wing's root, bridged across the back of the shoulder,
        and folding them with the wing tears the bridge. Only where the picture
        can be read.
      */
      if (colour) {
        for (let n = 0; n < nodes; n += 1) {
          if (coat[n] || py[n] < SCAN_ARM_WELD || py[n] >= SCAN_ARM_PIT + SCAN_SLEEVE.over || pz[n] < SCAN_ARM_BACK) continue;
          const side = px[n] < 0 ? 'L' : 'R';
          const d = wallSide(px[n], py[n], pz[n]);
          if (d <= 0) continue;
          let lead = 0;
          for (let j = 1; j < joints; j += 1) if (raw[n * joints + j] > raw[n * joints + lead]) lead = j;
          if (lead === ix[side] || lead === iw[side]) continue;
          for (let j = 0; j < joints; j += 1) raw[n * joints + j] = (j === iw[side] ? 1 : 0);
        }
      }
      /*
        And under the armpit, the arm keeps only its sleeve. See SCAN_SLEEVE:
        anything the arm owns down there that is off the sleeve's tube - the
        jacket wall and front panel the weighting bridged onto - goes back to
        the body, so raising the arm lifts the sleeve and leaves the jacket.
      */
      const sleeve = SCAN_SLEEVE;
      const drift = (sleeve.top[0] - sleeve.bottom[0]) / (sleeve.top[1] - sleeve.bottom[1]);
      const spine = SCAN_JOINTS.findIndex((joint) => joint.name === 'spine');
      /*
        Below the weld the sleeve and the jacket are apart, so there the sleeve
        is not a shape to measure but everything the arm reaches over the
        surface without climbing past the weld: from the heart of the tube, out
        to its edges however ragged, and never onto the jacket. The tube's own
        edge sliced the inner wall of the sleeve there, and every slice was a
        splinter of cap sticking out under a raised arm.
      */
      const apart = new Uint8Array(nodes);
      const walk = [];
      for (let n = 0; n < nodes; n += 1) {
        if (py[n] >= SCAN_ARM_WELD || py[n] < sleeve.from) continue;
        const turn = px[n] < 0 ? -1 : 1;
        const centre = turn * (sleeve.bottom[0] + drift * (py[n] - sleeve.bottom[1]));
        const u = (px[n] - centre) / sleeve.across;
        const w = (pz[n] - sleeve.z) / sleeve.through;
        if (u * u + w * w < 1) { apart[n] = 1; walk.push(n); }
      }
      while (walk.length) {
        const n = walk.pop();
        for (const m of near[n]) {
          if (apart[m] || py[m] >= SCAN_ARM_WELD || py[m] < sleeve.from) continue;
          if ((px[m] < 0) !== (px[n] < 0) || raw[m * joints + iw[px[m] < 0 ? 'L' : 'R']] > 0.06) continue;
          apart[m] = 1;
          walk.push(m);
        }
      }
      for (let n = 0; n < nodes; n += 1) {
        if (py[n] >= SCAN_ARM_PIT + sleeve.over || py[n] < sleeve.from) continue;
        const side = px[n] < 0 ? 'L' : 'R';
        const arm = ix[side];
        const turn = side === 'L' ? -1 : 1;
        if (py[n] < SCAN_ARM_WELD) {
          if (apart[n]) {
            for (let j = 0; j < joints; j += 1) raw[n * joints + j] = (j === arm ? 1 : 0);
            continue;
          }
          if (raw[n * joints + arm] <= 0) continue;
          raw[n * joints + arm] = 0;
          let rest = 0;
          for (let j = 0; j < joints; j += 1) rest += raw[n * joints + j];
          if (rest > 0) for (let j = 0; j < joints; j += 1) raw[n * joints + j] /= rest;
          else raw[n * joints + spine] = 1;
          continue;
        }
        const centre = turn * (sleeve.bottom[0] + drift * (py[n] - sleeve.bottom[1]));
        const u = (px[n] - centre) / sleeve.across;
        const w = (pz[n] - sleeve.z) / sleeve.through;
        const d = wallSide(px[n], py[n], pz[n]);
        // And under the armpit, only outboard of the wall: the sleeve is welded
        // to the jacket for a hand's width below it, and the knife carries on
        // down through the weld in the same line. The tube's own wall is
        // curved, and the arm's lid across it was a chord with the crease of
        // the sleeve standing proud of it - the jagged dark strips under a
        // raised arm. On the wall the lid lies on the cut, and nothing reaches
        // past it.
        const onSleeve = u * u + w * w < sleeve.keep * sleeve.keep && d > 0;
        /*
          On the sleeve, it is the arm's - all of it. Just over the armpit the
          depth limit above splits the sleeve front from back, and the back of
          the upper sleeve stayed with the body: raise the arm and its underside
          was open. The feather roots that limit is there for sit up at the
          back of the shoulder, off the tube, so taking the tube takes the
          sleeve and leaves them. Never a wing vertex, never inboard of the
          cut, and only where the arm and its collarbone already have the same
          say the cut itself asks for - the flank of the chest next to the arm
          is inside the tube's reach but is the chest's, and stays so.
        */
        if (onSleeve) {
          const claim = raw[n * joints + arm] + raw[n * joints + ic[side]];
          if (raw[n * joints + iw[side]] <= 0.06 && claim >= SCAN_ARM_WALL.only) {
            for (let j = 0; j < joints; j += 1) raw[n * joints + j] = (j === arm ? 1 : 0);
          }
          continue;
        }
        if (py[n] >= SCAN_ARM_PIT || raw[n * joints + arm] <= 0) continue;
        raw[n * joints + arm] = 0;
        let rest = 0;
        for (let j = 0; j < joints; j += 1) rest += raw[n * joints + j];
        if (rest > 0) for (let j = 0; j < joints; j += 1) raw[n * joints + j] /= rest;
        else raw[n * joints + spine] = 1;
      }
      // And the sliver at the foot of the weld stays on the body. See
      // SCAN_ARM_SLIVER.
      const sliver = SCAN_ARM_SLIVER;
      for (let n = 0; n < nodes; n += 1) {
        if (py[n] < sliver.from || py[n] >= sliver.to || Math.abs(px[n]) >= sliver.inside) continue;
        const arm = ix[px[n] < 0 ? 'L' : 'R'];
        if (raw[n * joints + arm] <= 0) continue;
        raw[n * joints + arm] = 0;
        let rest = 0;
        for (let j = 0; j < joints; j += 1) rest += raw[n * joints + j];
        if (rest > 0) for (let j = 0; j < joints; j += 1) raw[n * joints + j] /= rest;
        else raw[n * joints + spine] = 1;
      }
    }


    /*
      Arm weight is all or nothing.

      A body vertex that carries even a fifth of an arm's pull drifts when the
      arm turns, and two thousand torso vertices carried exactly that from the
      distance falloff - so raising the arm dragged the chest however cleanly
      the seam was cut. The seam plane only re-cuts the shoulder it gates on;
      it never reaches these. So, last: unless an arm joint is the one a vertex
      most belongs to, it gets none of that arm at all, and the rest is
      renormalised. Only vertices the arm actually owns move with it, and the
      body is frozen outright - the Lego joint asked for, at the cost of a hard
      seam, which is what a Lego joint is.
    */
    {
      const arms = [];
      SCAN_JOINTS.forEach((joint, j) => { if (/^arm[LR]$/.test(joint.name)) arms.push(j); });
      for (let n = 0; n < nodes; n += 1) {
        let lead = 0;
        let most = -1;
        for (let j = 0; j < joints; j += 1) {
          const w = raw[n * joints + j];
          if (w > most) { most = w; lead = j; }
        }
        if (arms.includes(lead)) {
          // The arm owns it, so all of it: a vertex left 60/40 between arm and
          // chest moves partway and smears the seam. The arm is one rigid piece.
          for (let j = 0; j < joints; j += 1) raw[n * joints + j] = j === lead ? 1 : 0;
          continue;
        }
        let total = 0;
        for (const j of arms) raw[n * joints + j] = 0;
        for (let j = 0; j < joints; j += 1) total += raw[n * joints + j];
        if (total > 0) for (let j = 0; j < joints; j += 1) raw[n * joints + j] /= total;
      }
    }

    const share = new Array(joints);
    const skinIndex = new Uint16Array(count * 4);
    const skinWeight = new Float32Array(count * 4);
    for (let v = 0; v < count; v += 1) {
      let total = 0;
      const n = welded[v];
      for (let j = 0; j < joints; j += 1) share[j] = raw[n * joints + j];
      for (let k = 0; k < 4; k += 1) {
        let best = -1;
        let most = 0;
        for (let j = 0; j < share.length; j += 1) {
          if (share[j] > most) { most = share[j]; best = j; }
        }
        if (best < 0) break;
        skinIndex[v * 4 + k] = best;
        skinWeight[v * 4 + k] = most;
        total += most;
        share[best] = 0;
      }
      if (total > 0) for (let k = 0; k < 4; k += 1) skinWeight[v * 4 + k] /= total;
      else skinWeight[v * 4] = 1;
    }
    geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndex, 4));
    geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeight, 4));
    this.splitAtTheCut(geometry, picture);
    this.eraseTheTail(geometry);
    this.closeTheTail(geometry, picture);
  }

  /**
   * Close the opening eraseTheTail leaves in the chest's side.
   *
   * The jacket is a shell, and taking the tail away leaves a hole that looks
   * into it. Every loop of open edge on the body there gets a flat lid in the
   * jacket's colour, facing out, the same as the lids on the cut itself.
   */
  closeTheTail(geometry, picture) {
    const index = geometry.getIndex();
    if (!index) return;
    const tail = SCAN_ARM_TAIL;
    const position = geometry.getAttribute('position');
    const skinIndex = geometry.getAttribute('skinIndex');
    const skinWeight = geometry.getAttribute('skinWeight');
    const count = position.count;
    const tri = index.array;
    const onArm = (v) => /^arm/.test(SCAN_JOINTS[skinIndex.getX(v)].name) && skinWeight.getX(v) > 0.999;
    const near = (v) => {
      const y = position.getY(v);
      return y >= tail.from - 0.01 && y < SCAN_ARM_PIT + 0.01 && position.getZ(v) < tail.back + 0.03
        && Math.abs(position.getX(v)) > 0.07;
    };
    const grid = 1e-5;
    const place = new Map();
    const nodeOf = (v) => {
      const key = `${Math.round(position.getX(v) / grid)},${Math.round(position.getY(v) / grid)},${Math.round(position.getZ(v) / grid)}`;
      let n = place.get(key);
      if (n === undefined) { n = place.size; place.set(key, n); }
      return n;
    };
    const edges = new Map();
    for (let t = 0; t < tri.length; t += 3) {
      if (onArm(tri[t]) || onArm(tri[t + 1]) || onArm(tri[t + 2])) continue;
      for (let k = 0; k < 3; k += 1) {
        const p = tri[t + k];
        const q = tri[t + (k + 1) % 3];
        const a = nodeOf(p);
        const b = nodeOf(q);
        if (a === b) continue;
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        const edge = edges.get(key);
        if (edge) edge.uses += 1;
        else edges.set(key, { uses: 1, a, b, p, q });
      }
    }
    const next = new Map();
    for (const edge of edges.values()) {
      if (edge.uses === 1 && near(edge.p) && near(edge.q)) next.set(edge.a, edge);
    }
    const loops = [];
    const seen = new Set();
    for (const begin of next.keys()) {
      if (seen.has(begin)) continue;
      const loop = [];
      let at = begin;
      let closed = false;
      while (next.has(at) && !seen.has(at)) {
        seen.add(at);
        const edge = next.get(at);
        loop.push(edge);
        at = edge.b;
        if (at === begin) { closed = true; break; }
      }
      if (closed && loop.length >= 3) loops.push(loop);
    }
    if (!loops.length) return;
    const colour = textureUnder(geometry, picture);
    const point = (v) => new THREE.Vector3(position.getX(v), position.getY(v), position.getZ(v));
    const added = [];
    const lids = [];
    for (const loop of loops) {
      const middle = new THREE.Vector3();
      for (const edge of loop) middle.add(point(edge.p));
      middle.divideScalar(loop.length);
      const normal = new THREE.Vector3();
      const u = new THREE.Vector3();
      const w = new THREE.Vector3();
      for (const edge of loop) {
        const q = point(edge.q);
        normal.add(u.subVectors(point(edge.p), q).cross(w.subVectors(middle, q)));
      }
      normal.normalize();
      // Out of the side, not into the chest.
      if (normal.x * Math.sign(middle.x) <= 0) continue;
      let look = loop[0].p;
      if (colour) {
        const green = loop.map((edge) => edge.p).filter((v) => {
          const [r, g, b] = colour(v);
          return g > r * 1.12 && g > b * 1.3;
        });
        if (green.length) look = green[Math.floor(green.length / 2)];
      }
      // One colour across the lid, and each point the skin of the edge it is on.
      const centre = count + added.length;
      added.push([loop[0].p, look, middle, normal]);
      const rim = new Map();
      for (const edge of loop) {
        rim.set(edge.a, count + added.length);
        added.push([edge.p, look, point(edge.p), normal]);
      }
      for (const edge of loop) lids.push(rim.get(edge.b), rim.get(edge.a), centre);
    }
    if (!added.length) return;
    for (const name of Object.keys(geometry.attributes)) {
      const attr = geometry.getAttribute(name);
      const size = attr.itemSize;
      const grown = new (name === 'skinIndex' ? Uint16Array : Float32Array)((count + added.length) * size);
      grown.set(attr.array.subarray(0, count * size));
      added.forEach(([from, look, p, n], i) => {
        const at = (count + i) * size;
        for (let s = 0; s < size; s += 1) {
          if (name === 'position') grown[at + s] = [p.x, p.y, p.z][s];
          else if (name === 'normal') grown[at + s] = [n.x, n.y, n.z][s];
          else if (name === 'skinIndex' || name === 'skinWeight') grown[at + s] = attr.getComponent(from, s);
          else grown[at + s] = attr.getComponent(look, s);
        }
      });
      geometry.setAttribute(name, new THREE.BufferAttribute(grown, size));
    }
    geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from([...tri, ...lids]), 1));
  }

  /**
   * Erase the jagged tail at the foot of the cut. See SCAN_ARM_TAIL.
   *
   * The chest's lid is cut level at the height: a lid triangle wholly below it
   * goes, one across it keeps the part above, cut straight. And the chest's
   * own surface beside the cut below that height - at the wall or outboard
   * of it, ahead of the wing - goes.
   */
  eraseTheTail(geometry) {
    const index = geometry.getIndex();
    const first = geometry.userData.firstLid;
    if (!index || first === undefined) return;
    const tail = SCAN_ARM_TAIL;
    const position = geometry.getAttribute('position');
    const skinIndex = geometry.getAttribute('skinIndex');
    const skinWeight = geometry.getAttribute('skinWeight');
    const count = position.count;
    const onArm = (v) => /^arm/.test(SCAN_JOINTS[skinIndex.getX(v)].name) && skinWeight.getX(v) > 0.999;
    const y = (v) => position.getY(v);
    const strip = (v) => {
      const x = position.getX(v);
      const z = position.getZ(v);
      return y(v) >= tail.from && y(v) < tail.below && z < tail.back && Math.abs(x) > 0.05
        && !/^(arm|wing)/.test(SCAN_JOINTS[skinIndex.getX(v)].name)
        && wallSide(x, y(v), z) > tail.near;
    };
    const extra = [];            // [from, to, t]: a new point along an edge
    const made = new Map();
    const cutAt = (a, b) => {
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      let id = made.get(key);
      if (id === undefined) {
        id = count + extra.length;
        extra.push([a, b, (tail.below - y(a)) / (y(b) - y(a))]);
        made.set(key, id);
      }
      return id;
    };
    const tri = index.array;
    const out = [];
    for (let t = 0; t < tri.length; t += 3) {
      const c = [tri[t], tri[t + 1], tri[t + 2]];
      const lid = c.some((v) => v >= first);
      if (!lid) {
        if (!c.every(strip)) out.push(...c);
        continue;
      }
      if (c.some(onArm) || c.every((v) => y(v) >= tail.below)) { out.push(...c); continue; }
      const low = c.map((v) => y(v) < tail.below);
      const lows = low.filter(Boolean).length;
      if (lows === 3) continue;
      // Keep what is above the line: rotate so the odd corner out is first.
      const odd = lows === 1 ? low.indexOf(true) : low.indexOf(false);
      const A = c[odd];
      const B = c[(odd + 1) % 3];
      const C = c[(odd + 2) % 3];
      if (lows === 2) {
        out.push(A, cutAt(A, B), cutAt(A, C));
      } else {
        const ab = cutAt(A, B);
        const ac = cutAt(A, C);
        out.push(ab, B, C, ab, C, ac);
      }
    }
    if (extra.length) {
      for (const name of Object.keys(geometry.attributes)) {
        const attr = geometry.getAttribute(name);
        const size = attr.itemSize;
        const grown = new (name === 'skinIndex' ? Uint16Array : Float32Array)((count + extra.length) * size);
        grown.set(attr.array.subarray(0, count * size));
        extra.forEach(([a, b, k], i) => {
          const at = (count + i) * size;
          const high = y(a) >= tail.below ? a : b;
          for (let s = 0; s < size; s += 1) {
            grown[at + s] = name === 'skinIndex' || name === 'skinWeight'
              ? attr.getComponent(high, s)
              : attr.getComponent(a, s) * (1 - k) + attr.getComponent(b, s) * k;
          }
          if (name === 'normal') {
            const l = Math.hypot(grown[at], grown[at + 1], grown[at + 2]) || 1;
            for (let s = 0; s < 3; s += 1) grown[at + s] /= l;
          }
        });
        geometry.setAttribute(name, new THREE.BufferAttribute(grown, size));
      }
    }
    geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(out), 1));
  }

  /**
   * Tear the mesh along the cut, so the arm comes away rather than stretches.
   *
   * With the weights all or nothing, every vertex is wholly an arm's or wholly
   * the body's - but a triangle is not. The ones along the seam have a corner
   * on each side, and turning the arm drags those corners apart into a web of
   * stretched skin between the sleeve and the chest. A Lego arm has no web:
   * the pieces are separate.
   *
   * Handing each seam triangle whole to one side or the other leaves the edge
   * a sawtooth - every tooth a triangle - so instead each one is cut where the
   * knife (armCutSide) crosses the two edges that cross the seam: its lone
   * corner keeps the small triangle, the other two keep the rest. Neighbours
   * share those points, so the edge is one continuous line along the knife
   * rather than a row of teeth. And before cutting, a vertex whose neighbours are nearly
   * all on the other side is noise - a single spike the weighting left - and
   * joins them. In the rest pose nothing moves; turning the arm opens the seam
   * cleanly instead of stretching it.
   */
  splitAtTheCut(geometry, picture) {
    const index = geometry.getIndex();
    if (!index) return;
    const position = geometry.getAttribute('position');
    const skinIndex = geometry.getAttribute('skinIndex');
    const skinWeight = geometry.getAttribute('skinWeight');
    const count = position.count;
    const joints = SCAN_JOINTS.length;
    const arms = new Set();
    SCAN_JOINTS.forEach((joint, j) => { if (/^arm[LR]$/.test(joint.name)) arms.add(j); });
    // Which arm owns each vertex outright, or -1 for the body.
    const owner = new Int32Array(count).fill(-1);
    for (let v = 0; v < count; v += 1) {
      const j = skinIndex.getX(v);
      if (arms.has(j) && skinWeight.getX(v) > 0.999) owner[v] = j;
    }
    const tri = index.array;

    // Weld by position, so a texture seam does not read as a gap in the surface.
    const grid = 1e-4;
    const place = new Map();
    const welded = new Int32Array(count);
    let nodes = 0;
    for (let v = 0; v < count; v += 1) {
      const key = `${Math.round(position.getX(v) / grid)},${Math.round(position.getY(v) / grid)},${Math.round(position.getZ(v) / grid)}`;
      let n = place.get(key);
      if (n === undefined) { n = nodes; nodes += 1; place.set(key, n); }
      welded[v] = n;
    }
    const near = Array.from({ length: nodes }, () => new Set());
    for (let t = 0; t < tri.length; t += 3) {
      const a = welded[tri[t]];
      const b = welded[tri[t + 1]];
      const c = welded[tri[t + 2]];
      near[a].add(b).add(c); near[b].add(a).add(c); near[c].add(a).add(b);
    }
    const label = new Int32Array(nodes);
    const sample = new Int32Array(nodes);     // a vertex standing for each node
    for (let v = 0; v < count; v += 1) { label[welded[v]] = owner[v]; sample[welded[v]] = v; }

    // Spikes: a node whose neighbours are three quarters on another side joins them.
    const start = Int32Array.from(label);
    const tally = new Map();
    for (let pass = 0; pass < 2; pass += 1) {
      const next = Int32Array.from(label);
      for (let n = 0; n < nodes; n += 1) {
        if (near[n].size < 3) continue;
        tally.clear();
        for (const m of near[n]) tally.set(label[m], (tally.get(label[m]) ?? 0) + 1);
        let best = label[n];
        let most = 0;
        for (const [side, k] of tally) if (k > most) { most = k; best = side; }
        if (best !== label[n] && most >= 0.75 * near[n].size) next[n] = best;
      }
      label.set(next);
    }
    // A vertex that changed sides takes that side's skin: all arm, or the skin
    // of a neighbour on the body.
    for (let v = 0; v < count; v += 1) {
      const side = label[welded[v]];
      if (side === owner[v]) continue;
      if (side >= 0) {
        skinIndex.setXYZW(v, side, 0, 0, 0);
        skinWeight.setXYZW(v, 1, 0, 0, 0);
      } else {
        let donor = -1;
        // A neighbour that was the body's all along: one only just moved there
        // may not have had its own skin changed yet.
        for (const m of near[welded[v]]) if (label[m] < 0 && start[m] < 0) { donor = sample[m]; break; }
        if (donor < 0) continue;
        skinIndex.setXYZW(v, skinIndex.getX(donor), skinIndex.getY(donor), skinIndex.getZ(donor), skinIndex.getW(donor));
        skinWeight.setXYZW(v, skinWeight.getX(donor), skinWeight.getY(donor), skinWeight.getZ(donor), skinWeight.getW(donor));
      }
      owner[v] = side;
    }

    // Cut each seam triangle through its two crossing edges, where the knife
    // crosses them. Halfway along each edge zigzags across the scan's long
    // thin triangles - the teeth under a raised sleeve - while the knife is a
    // smooth surface, so cutting on it leaves one clean line. Halfway only
    // where the two ends disagree with the knife: a spike moved above.
    const knife = new Float32Array(count);
    for (let v = 0; v < count; v += 1) {
      knife[v] = armCutSide(position.getX(v), position.getY(v), position.getZ(v));
    }
    const along = (a, b) => {
      const fa = knife[a];
      const fb = knife[b];
      const agree = (fa > 0) !== (fb > 0) && (owner[a] >= 0) === (fa > 0) && (owner[b] >= 0) === (fb > 0);
      return agree ? fa / (fa - fb) : 0.5;
    };
    const extra = [];            // [end, end, the end whose skin it takes, side, how far from a to b]
    const mids = new Map();
    const mid = (a, b, side) => {
      const key = (Math.min(a, b) * count + Math.max(a, b)) * (joints + 1) + (side + 1);
      let id = mids.get(key);
      if (id === undefined) {
        id = count + extra.length;
        extra.push([a, b, owner[a] === side ? a : b, side, along(a, b)]);
        mids.set(key, id);
      }
      return id;
    };
    const out = [];
    for (let t = 0; t < tri.length; t += 3) {
      const v = [tri[t], tri[t + 1], tri[t + 2]];
      const o = [owner[v[0]], owner[v[1]], owner[v[2]]];
      if (o[0] === o[1] && o[1] === o[2]) { out.push(v[0], v[1], v[2]); continue; }
      const lone = o[0] === o[1] ? 2 : (o[0] === o[2] ? 1 : (o[1] === o[2] ? 0 : -1));
      if (lone < 0) { out.push(v[0], v[1], v[2]); continue; }   // three sides at once: never on this body
      const L = v[lone];
      const P = v[(lone + 1) % 3];
      const Q = v[(lone + 2) % 3];
      const own = owner[L];
      const rest = owner[P];
      out.push(L, mid(L, P, own), mid(L, Q, own));
      out.push(mid(L, P, rest), P, Q);
      out.push(mid(L, P, rest), Q, mid(L, Q, rest));
    }
    if (!extra.length) return;
    // Grow every attribute by the new points: where the knife crossed the edge
    // for where it is and how it looks, and the skin of its own side.
    for (const name of Object.keys(geometry.attributes)) {
      const attr = geometry.getAttribute(name);
      const size = attr.itemSize;
      const grown = new (name === 'skinIndex' ? Uint16Array : Float32Array)((count + extra.length) * size);
      for (let v = 0; v < count; v += 1) {
        for (let s = 0; s < size; s += 1) grown[v * size + s] = attr.getComponent(v, s);
      }
      extra.forEach(([a, b, from, side, t], i) => {
        const at = (count + i) * size;
        if (name === 'skinIndex' || name === 'skinWeight') {
          for (let s = 0; s < size; s += 1) {
            grown[at + s] = side >= 0
              ? (s === 0 ? (name === 'skinIndex' ? side : 1) : 0)
              : attr.getComponent(from, s);
          }
          return;
        }
        for (let s = 0; s < size; s += 1) {
          grown[at + s] = attr.getComponent(a, s) * (1 - t) + attr.getComponent(b, s) * t;
        }
        if (name === 'normal') {
          const l = Math.hypot(grown[at], grown[at + 1], grown[at + 2]) || 1;
          for (let s = 0; s < 3; s += 1) grown[at + s] /= l;
        }
      });
      geometry.setAttribute(name, new THREE.BufferAttribute(grown, size));
    }
    geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(out), 1));
    this.capTheCut(geometry, count, picture);
    this.plugTheArm(geometry, picture, count);
  }

  /**
   * Close both sides of the cut, so the pieces are solid.
   *
   * The scan has the sleeve fused to the jacket under the arm - one sheet of
   * surface from the chest into the sleeve, with no inner wall to either -
   * so however cleanly the seam is parted, raising the arm opens a hole in
   * the side of the chest and another along the underside of the sleeve, and
   * both look into a hollow figure. A Lego arm comes off a Lego body with
   * both pieces closed. So every loop the cut leaves open, on the arm and on
   * the body, gets a lid: a fan from the loop's middle, one colour, lit flat.
   * In the rest pose the two lids lie on each other inside the figure, where
   * nothing sees them. `first` is where the points the cut added begin.
   */
  /** See SCAN_ARM_PLUG. */
  plugTheArm(geometry, picture, first) {
    const position = geometry.getAttribute('position');
    const skinIndex = geometry.getAttribute('skinIndex');
    const skinWeight = geometry.getAttribute('skinWeight');
    const index = geometry.getIndex();
    if (!index) return;
    const count = position.count;
    const colour = textureUnder(geometry, picture);
    const [cx, cy, cz] = SCAN_ARM_PLUG.at;
    const [rx, ry, rz] = SCAN_ARM_PLUG.radii;
    // A long capsule: round the whole way, rounding off only at its ends.
    const solid = new THREE.CapsuleGeometry(1, 6, 8, 24, 12);
    const shape = solid.getAttribute('position');
    const bend = solid.getAttribute('normal');
    const plugs = [];
    for (const name of ['armL', 'armR']) {
      const arm = SCAN_JOINTS.findIndex((joint) => joint.name === name);
      const turn = name === 'armL' ? -1 : 1;
      // Its look: the sleeve's own green from its inner side - the side it
      // carries on from, and the one a raised arm shows underneath. The upper
      // arm's outside is lit brighter in the picture, and a fill that colour
      // stood out against the sleeve beside it.
      const sleeve = SCAN_SLEEVE;
      const drift = (sleeve.top[0] - sleeve.bottom[0]) / (sleeve.top[1] - sleeve.bottom[1]);
      const near = [];
      for (let v = 0; v < first; v += 1) {
        if (skinIndex.getX(v) !== arm || skinWeight.getX(v) < 0.999) continue;
        const y = position.getY(v);
        if (y < 0.45 || y > 0.64) continue;
        const centre = sleeve.bottom[0] + drift * (y - sleeve.bottom[1]);
        const across = (position.getX(v) * turn - centre) / sleeve.across;
        const through = (position.getZ(v) - sleeve.z) / sleeve.through;
        if (Math.abs(Math.atan2(through, across)) < 0.75 * Math.PI) continue;
        if (colour) {
          const [r, g, b] = colour(v);
          if (!(g > r * 1.12 && g > b * 1.3)) continue;
        }
        near.push(v);
      }
      if (!near.length) continue;
      const light = (v) => {
        if (!colour) return 0;
        const [r, g, b] = colour(v);
        return r * 0.3 + g * 0.59 + b * 0.11;
      };
      near.sort((m, n) => light(m) - light(n));
      // The sleeve's own skin round the fill, away from the cut: the fill is
      // kept inside it, so at rest it never shows through, and only on the
      // cut's side - where the sleeve has no skin - does it reach past, into
      // the chest.
      // Any skin outboard of the cut, the arm's or the shoulder's over it: the
      // top of the shoulder is the collarbone's, and the fill must stay under
      // it too.
      const skin = [];
      for (let v = 0; v < first; v += 1) {
        if (position.getX(v) * turn <= 0) continue;
        const x = position.getX(v);
        const y = position.getY(v);
        const z = position.getZ(v);
        if (Math.abs(y - cy) > ry + 0.02 || (wallSide(x, y, z) < 0.01 && y < SCAN_ARM_PIT + SCAN_SLEEVE.over + 0.03)) continue;
        skin.push([x * turn - SCAN_ARM_PLUG.lean * (y - cy) - cx, y, z - cz]);
      }
      plugs.push({ arm, turn, skin, look: near[Math.floor(0.5 * (near.length - 1))] });
    }
    if (!plugs.length) { solid.dispose(); return; }
    const each = shape.count;
    // Front to back, the fill is as deep as the sleeve's cut edge at each
    // height, so the sleeve runs on into it flush: no lip where the sleeve's
    // edge stood proud of a narrower fill, and no rounded end short of the
    // body. From the arm's own cut rim - the points the cut added, on the arm,
    // which run from `first` to where the lids begin.
    const cutTo = geometry.userData.firstLid ?? count;
    for (const plug of plugs) {
      plug.depth = new Map();
      for (let v = first; v < cutTo; v += 1) {
        if (skinIndex.getX(v) !== plug.arm || position.getX(v) * plug.turn <= 0) continue;
        const band = Math.round(position.getY(v) / SCAN_ARM_PLUG.band);
        const z = position.getZ(v);
        const was = plug.depth.get(band);
        if (was) { was[0] = Math.min(was[0], z); was[1] = Math.max(was[1], z); } else plug.depth.set(band, [z, z]);
      }
    }
    const depthAt = (plug, y) => {
      const band = y / SCAN_ARM_PLUG.band;
      const lo = plug.depth.get(Math.floor(band));
      const hi = plug.depth.get(Math.ceil(band));
      if (!lo || !hi) return null;
      const t = band - Math.floor(band);
      return [lo[0] + (hi[0] - lo[0]) * t, lo[1] + (hi[1] - lo[1]) * t];
    };
    // How far out each point of the fill may go: all the way, unless the
    // sleeve's skin in that direction is nearer - except where the cut edge
    // sets its depth, which is flush with the sleeve by construction.
    for (const plug of plugs) {
      plug.reach = new Float32Array(each).fill(1);
      for (let i = 0; i < each; i += 1) {
        if (depthAt(plug, cy + (shape.getY(i) / 4) * ry)) continue;
        const ox = shape.getX(i) * rx;
        const oz = shape.getZ(i) * rz;
        const out = Math.hypot(ox, oz);
        if (out < 1e-6) continue;
        const y = cy + (shape.getY(i) / 4) * ry;
        const aim = Math.atan2(oz, ox);
        let wall = Infinity;
        for (const [sx, sy, sz] of plug.skin) {
          if (Math.abs(sy - y) > 0.012) continue;
          let turned = Math.atan2(sz, sx) - aim;
          turned = Math.atan2(Math.sin(turned), Math.cos(turned));
          if (Math.abs(turned) > 0.25) continue;
          wall = Math.min(wall, Math.hypot(sx, sz));
        }
        if (wall < Infinity) plug.reach[i] = Math.min(1, (0.85 * wall) / out);
      }
    }
    const total = count + each * plugs.length;
    for (const name of Object.keys(geometry.attributes)) {
      const attr = geometry.getAttribute(name);
      const size = attr.itemSize;
      const grown = new (name === 'skinIndex' ? Uint16Array : Float32Array)(total * size);
      grown.set(attr.array.subarray(0, count * size));
      plugs.forEach((plug, k) => {
        const { arm, turn, look, reach } = plug;
        for (let i = 0; i < each; i += 1) {
          const at = (count + k * each + i) * size;
          const y = cy + (shape.getY(i) / 4) * ry;
          const f = reach[i];
          const deep = depthAt(plug, y);
          const zMid = deep ? (deep[0] + deep[1]) / 2 : cz;
          const zHalf = deep ? (deep[1] - deep[0]) / 2 + SCAN_ARM_PLUG.overlap : rz;
          // Squared off round its middle (a superellipse, SCAN_ARM_PLUG.square):
          // full depth right out to its front and back, so the dome over the
          // seam is inside it rather than bulging past it, and square where it
          // meets the body rather than rounding off short of it.
          const sx = shape.getX(i);
          const sz = shape.getZ(i);
          const round = Math.hypot(sx, sz);
          const aim = Math.atan2(sz, sx);
          const e = 2 / SCAN_ARM_PLUG.square;
          const ux = round * Math.sign(Math.cos(aim)) * Math.abs(Math.cos(aim)) ** e;
          const uz = round * Math.sign(Math.sin(aim)) * Math.abs(Math.sin(aim)) ** e;
          const p = [turn * (cx + ux * rx * f + SCAN_ARM_PLUG.lean * (y - cy)), y, zMid + uz * zHalf * f];
          const bx = Math.sign(Math.cos(aim)) * Math.abs(Math.cos(aim)) ** (2 - e);
          const bz = Math.sign(Math.sin(aim)) * Math.abs(Math.sin(aim)) ** (2 - e);
          const side = Math.hypot(bend.getX(i), bend.getZ(i));
          const n = [turn * side * bx / rx, bend.getY(i) / (ry / 4), side * bz / zHalf];
          const l = Math.hypot(n[0], n[1], n[2]) || 1;
          for (let c = 0; c < size; c += 1) {
            if (name === 'position') grown[at + c] = p[c];
            else if (name === 'normal') grown[at + c] = n[c] / l;
            else if (name === 'skinIndex') grown[at + c] = c === 0 ? arm : 0;
            else if (name === 'skinWeight') grown[at + c] = c === 0 ? 1 : 0;
            else grown[at + c] = attr.getComponent(look, c);
          }
        }
      });
      geometry.setAttribute(name, new THREE.BufferAttribute(grown, size));
    }
    const tri = Array.from(index.array);
    const faces = solid.getIndex().array;
    plugs.forEach(({ turn }, k) => {
      for (let f = 0; f < faces.length; f += 3) {
        const a = count + k * each + faces[f];
        const b = count + k * each + faces[f + 1];
        const c = count + k * each + faces[f + 2];
        // Mirrored, the winding turns inside out; turn it back.
        if (turn < 0) tri.push(a, c, b); else tri.push(a, b, c);
      }
    });
    geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(tri), 1));
    solid.dispose();
  }

  capTheCut(geometry, first, picture) {
    const position = geometry.getAttribute('position');
    const skinIndex = geometry.getAttribute('skinIndex');
    const skinWeight = geometry.getAttribute('skinWeight');
    const count = position.count;
    const tri = geometry.getIndex().array;
    const arms = new Set();
    SCAN_JOINTS.forEach((joint, j) => { if (/^arm[LR]$/.test(joint.name)) arms.add(j); });
    const sideOf = (v) => (arms.has(skinIndex.getX(v)) && skinWeight.getX(v) > 0.999 ? skinIndex.getX(v) : -1);
    // One node per place on each side: the copies of a point either side of a
    // texture seam are one point on the loop.
    const grid = 1e-5;
    const place = new Map();
    const nodeOf = (v, side) => {
      const key = `${side},${Math.round(position.getX(v) / grid)},${Math.round(position.getY(v) / grid)},${Math.round(position.getZ(v) / grid)}`;
      let n = place.get(key);
      if (n === undefined) { n = place.size; place.set(key, n); }
      return n;
    };
    // The edges along the cut, and how many triangles on their side use each:
    // one, and it is the edge of a hole.
    const edges = new Map();
    for (let t = 0; t < tri.length; t += 3) {
      const side = sideOf(tri[t]);
      for (let k = 0; k < 3; k += 1) {
        const p = tri[t + k];
        const q = tri[t + (k + 1) % 3];
        if (p < first || q < first) continue;
        const a = nodeOf(p, side);
        const b = nodeOf(q, side);
        if (a === b) continue;
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        const edge = edges.get(key);
        if (edge) edge.uses += 1;
        else edges.set(key, { uses: 1, a, b, p, q, side });
      }
    }
    const next = new Map();
    const tangled = new Set();
    for (const edge of edges.values()) {
      if (edge.uses !== 1) continue;
      if (next.has(edge.a)) tangled.add(edge.a);
      next.set(edge.a, edge);
    }
    // Walk each hole round; one that does not close, or crosses itself, is left.
    const loops = [];
    const seen = new Set();
    for (const begin of next.keys()) {
      if (seen.has(begin)) continue;
      const loop = [];
      let at = begin;
      let closed = false;
      while (next.has(at) && !seen.has(at)) {
        seen.add(at);
        const edge = next.get(at);
        loop.push(edge);
        at = edge.b;
        if (at === begin) { closed = true; break; }
      }
      if (closed && loop.length >= 3 && !loop.some((edge) => tangled.has(edge.a))) loops.push(loop);
    }
    if (!loops.length) return;

    // How light the texture is under a vertex, if the picture can be read.
    const colour = textureUnder(geometry, picture);
    const light = colour && ((v) => {
      const [r, g, b] = colour(v);
      return r * 0.3 + g * 0.59 + b * 0.11;
    });

    const added = [];    // [vertex it copies, x, y, z, normal, the loop's look, skin]
    const lids = [];
    const point = (v) => new THREE.Vector3(position.getX(v), position.getY(v), position.getZ(v));
    // The middle of each piece: an arm, or the body.
    const heart = new Map();
    for (let v = 0; v < count; v += 1) {
      const side = sideOf(v);
      if (!heart.has(side)) heart.set(side, [new THREE.Vector3(), 0]);
      const sum = heart.get(side);
      sum[0].add(point(v));
      sum[1] += 1;
    }
    for (const loop of loops) {
      const middle = new THREE.Vector3();
      for (const edge of loop) middle.add(point(edge.p));
      middle.divideScalar(loop.length);
      // Wound against the edge it closes, so it faces out the way the surface
      // round it does; lit by the sum of its triangles, so flat.
      const normal = new THREE.Vector3();
      const u = new THREE.Vector3();
      const w = new THREE.Vector3();
      for (const edge of loop) {
        const q = point(edge.q);
        normal.add(u.subVectors(point(edge.p), q).cross(w.subVectors(middle, q)));
      }
      normal.normalize();
      // The jacket is a shell with a lining, and the knife goes through both:
      // the lining's loop sits inside the jacket's, wound the other way. Its
      // lid would face into the piece, black with the lining, over the
      // jacket's. The jacket's lid closes the cut on its own; the lining's is
      // left off.
      const [sum, many] = heart.get(loop[0].side);
      if (normal.dot(u.copy(middle).sub(w.copy(sum).divideScalar(many))) <= 0) continue;
      // One colour, off the rim. Not its darkest: the scan baked the crease
      // of the armpit into its texture near black, and a lid that colour
      // reads as the hole it closes. The rim ranked by how light it is, three
      // quarters of the way up - the jacket, not the crease and not a
      // highlight - and from the jacket's green where the rim has any, since a
      // rim mostly crease and feather has little else to offer. Without the
      // picture to hand, the rim point nearest the middle.
      let look = loop[0].p;
      if (light) {
        const rim = loop.map((edge) => edge.p);
        const green = rim.filter((v) => { const [r, g, b] = colour(v); return g > r * 1.12 && g > b * 1.3; });
        const ranked = (green.length ? green : rim).sort((m, n) => light(m) - light(n));
        look = ranked[Math.floor(0.75 * (ranked.length - 1))];
      } else {
        let best = Infinity;
        for (const edge of loop) {
          const d = point(edge.p).distanceToSquared(middle);
          if (d < best) { best = d; look = edge.p; }
        }
      }
      // The rim keeps its own skin, so the lid moves with the edge it closes;
      // the middle takes the arm, or the body's skin averaged round the rim.
      const side = loop[0].side;
      const pull = new Map();
      for (const edge of loop) {
        for (let k = 0; k < 4; k += 1) {
          const j = skinIndex.getComponent(edge.p, k);
          pull.set(j, (pull.get(j) ?? 0) + skinWeight.getComponent(edge.p, k));
        }
      }
      const strongest = side >= 0 ? [[side, 1]] : [...pull].sort((m, n) => n[1] - m[1]).slice(0, 4);
      const total = strongest.reduce((sum, [, k]) => sum + k, 0) || 1;
      const skin = [0, 0, 0, 0, 0, 0, 0, 0];
      strongest.forEach(([j, k], i) => { skin[i] = j; skin[4 + i] = k / total; });
      // The body's lid lies on the wall. Its rim runs out past the wall at the
      // back of the shoulder, along the feather roots the body keeps, and a
      // fan out to there stood off the side of the chest like a fin - the
      // shoulder left floating where the arm had been. Pressed back onto the
      // wall it is the flat side of the body, and nothing more.
      const { at, up } = SCAN_ARM_WALL;
      const turn = middle.x < 0 ? -1 : 1;
      const wall = new THREE.Vector3(up[0] * turn, up[1], up[2]).normalize();
      const onWall = (p) => {
        if (side >= 0 || p.y < SCAN_ARM_PIT || p.z < SCAN_ARM_BACK) return p;
        const d = (p.x - at[0] * turn) * wall.x + (p.y - at[1]) * wall.y + (p.z - at[2]) * wall.z;
        return d > 0 ? p.addScaledVector(wall, -d) : p;
      };
      const flat = side >= 0 ? normal : wall.clone().multiplyScalar(wall.dot(normal) < 0 ? -1 : 1);
      // The arm's own cut is closed by a strip from its edge onto the fill
      // (SCAN_ARM_PLUG): from each point of the cut edge to the nearest point
      // on the fill's surface at that height. It starts on the sleeve and ends
      // on the fill, so it is flush with both - no crack between them, and
      // nothing standing proud of either. See SCAN_ARM_SEAM.
      if (side >= 0 && loop.length >= SCAN_ARM_SEAM.rim) {
        const seam = SCAN_ARM_SEAM;
        const surface = geometry.getAttribute('normal');
        const section = plugSection(loop.map((edge) => point(edge.p)), turn);
        const rings = [];
        for (let r = 0; r <= seam.rings; r += 1) {
          const t = r / seam.rings;
          const ring = new Map();
          for (const edge of loop) {
            ring.set(edge.a, count + added.length);
            const rimPoint = point(edge.p);
            const onto = section.nearest(rimPoint);
            const p = rimPoint.clone().lerp(onto.at, t);
            const own = new THREE.Vector3(surface.getX(edge.p), surface.getY(edge.p), surface.getZ(edge.p)).normalize();
            const lit = own.lerp(onto.normal, t).normalize();
            added.push([edge.p, p.x, p.y, p.z, lit, look, null]);
          }
          rings.push(ring);
        }
        for (let r = 0; r < seam.rings; r += 1) {
          const outer = rings[r];
          const inner = rings[r + 1];
          for (const edge of loop) {
            lids.push(outer.get(edge.b), outer.get(edge.a), inner.get(edge.a));
            lids.push(outer.get(edge.b), inner.get(edge.a), inner.get(edge.b));
          }
        }
        // What is left inside is inside the fill; a fan closes it.
        const centre = count + added.length;
        added.push([look, middle.x, middle.y, middle.z, normal.clone(), look, skin]);
        const last = rings[seam.rings];
        for (const edge of loop) lids.push(last.get(edge.b), last.get(edge.a), centre);
        continue;
      }
      const centre = count + added.length;
      const c = onWall(middle.clone());
      added.push([look, c.x, c.y, c.z, flat, look, skin]);
      const rim = new Map();
      for (const edge of loop) {
        rim.set(edge.a, count + added.length);
        const p = onWall(point(edge.p));
        added.push([edge.p, p.x, p.y, p.z, flat, look, null]);
      }
      for (const edge of loop) lids.push(rim.get(edge.b), rim.get(edge.a), centre);
    }

    for (const name of Object.keys(geometry.attributes)) {
      const attr = geometry.getAttribute(name);
      const size = attr.itemSize;
      const grown = new (name === 'skinIndex' ? Uint16Array : Float32Array)((count + added.length) * size);
      grown.set(attr.array.subarray(0, count * size));
      added.forEach(([from, x, y, z, normal, look, skin], i) => {
        const at = (count + i) * size;
        for (let s = 0; s < size; s += 1) {
          if (name === 'position') grown[at + s] = [x, y, z][s];
          else if (name === 'normal') grown[at + s] = [normal.x, normal.y, normal.z][s];
          else if (name === 'skinIndex' && skin) grown[at + s] = skin[s];
          else if (name === 'skinWeight' && skin) grown[at + s] = skin[4 + s];
          else if (name === 'skinIndex' || name === 'skinWeight') grown[at + s] = attr.getComponent(from, s);
          else grown[at + s] = attr.getComponent(look, s);
        }
      });
      geometry.setAttribute(name, new THREE.BufferAttribute(grown, size));
    }
    geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from([...tri, ...lids]), 1));
    geometry.userData.firstLid = count;
  }

  /**
   * How far every vertex is from every joint, walking over the mesh.
   *
   * One Dijkstra per joint from that joint's seed patch, over the mesh welded
   * by position — welded because a texture seam is stored as two vertices at
   * one place, and a walk that will not cross one is not a walk over the
   * surface, it is a walk over the pieces the atlas was cut into.
   */
  surfaceReach(position, index) {
    const count = position.count;
    const joints = SCAN_JOINTS.length;
    // Weld. A tenth of a millimetre on a figure a metre tall.
    const grid = 1e-4;
    const place = new Map();
    const welded = new Int32Array(count);
    const px = [];
    const py = [];
    const pz = [];
    for (let v = 0; v < count; v += 1) {
      const x = position.getX(v);
      const y = position.getY(v);
      const z = position.getZ(v);
      const key = `${Math.round(x / grid)},${Math.round(y / grid)},${Math.round(z / grid)}`;
      let id = place.get(key);
      if (id === undefined) {
        id = px.length;
        place.set(key, id);
        px.push(x); py.push(y); pz.push(z);
      }
      welded[v] = id;
    }
    const nodes = px.length;

    // Neighbours, from the triangles.
    const near = new Array(nodes);
    for (let n = 0; n < nodes; n += 1) near[n] = [];
    const link = (a, b) => {
      if (a !== b && !near[a].includes(b)) { near[a].push(b); near[b].push(a); }
    };
    const idx = index ? index.array : null;
    const tris = idx ? idx.length : count;
    for (let t = 0; t + 2 < tris; t += 3) {
      const a = welded[idx ? idx[t] : t];
      const b = welded[idx ? idx[t + 1] : t + 1];
      const c = welded[idx ? idx[t + 2] : t + 2];
      link(a, b); link(b, c); link(c, a);
    }

    const out = [];
    for (let j = 0; j < joints; j += 1) {
      const joint = SCAN_JOINTS[j];
      const far = new Float64Array(nodes).fill(Infinity);
      // A tiny binary heap. Nothing here is big enough to want more.
      const heapNode = [];
      const heapCost = [];
      const push = (node, cost) => {
        heapNode.push(node); heapCost.push(cost);
        let i = heapNode.length - 1;
        while (i > 0) {
          const up = (i - 1) >> 1;
          if (heapCost[up] <= heapCost[i]) break;
          [heapNode[up], heapNode[i]] = [heapNode[i], heapNode[up]];
          [heapCost[up], heapCost[i]] = [heapCost[i], heapCost[up]];
          i = up;
        }
      };
      const pop = () => {
        const top = heapNode[0];
        const last = heapNode.pop();
        const lastCost = heapCost.pop();
        if (heapNode.length) {
          heapNode[0] = last; heapCost[0] = lastCost;
          let i = 0;
          for (;;) {
            const l = i * 2 + 1;
            const r = l + 1;
            let small = i;
            if (l < heapNode.length && heapCost[l] < heapCost[small]) small = l;
            if (r < heapNode.length && heapCost[r] < heapCost[small]) small = r;
            if (small === i) break;
            [heapNode[small], heapNode[i]] = [heapNode[i], heapNode[small]];
            [heapCost[small], heapCost[i]] = [heapCost[i], heapCost[small]];
            i = small;
          }
        }
        return top;
      };
      let seeded = 0;
      for (let n = 0; n < nodes; n += 1) {
        if (!joint.seed || !joint.seed(px[n], py[n], pz[n])) continue;
        far[n] = 0;
        push(n, 0);
        seeded += 1;
      }
      /*
        A seed patch that catches nothing loses the joint outright — its
        distance stays infinite, its weight stays zero, and whatever it was
        meant to hold is quietly handed to whichever joint is next nearest.
        On a mesh shaped differently to the one the patches were measured on
        that is silent and total: the spine went missing on a figure whose
        chest happened to have no vertex on the midline, and the arms and legs
        divided the torso between them. So a joint that finds nothing falls
        back to the vertices nearest where it turns.
      */
      if (!seeded) {
        let best = Infinity;
        for (let n = 0; n < nodes; n += 1) {
          const d = (px[n] - joint.at[0]) ** 2 + (py[n] - joint.at[1]) ** 2
            + (pz[n] - joint.at[2]) ** 2;
          if (d < best) best = d;
        }
        const within = (Math.sqrt(best) + 0.05) ** 2;
        for (let n = 0; n < nodes; n += 1) {
          const d = (px[n] - joint.at[0]) ** 2 + (py[n] - joint.at[1]) ** 2
            + (pz[n] - joint.at[2]) ** 2;
          if (d > within) continue;
          far[n] = 0;
          push(n, 0);
        }
      }
      while (heapNode.length) {
        const cost = heapCost[0];
        const n = pop();
        if (cost > far[n]) continue;
        for (const m of near[n]) {
          const step = cost + Math.hypot(px[m] - px[n], py[m] - py[n], pz[m] - pz[n]);
          if (step < far[m]) { far[m] = step; push(m, step); }
        }
      }
      out.push(far);
    }
    return { reach: out, welded, near, nodes };
  }

  /**
   * Hand the built figure's pose to the scan's skeleton.
   *
   * Copied rather than shared, because the built rig's pivots carry the boxes
   * as well and the scan is a second body wearing the same joints.
   */
  /** The thrust line: straight out of the eye, in the world. */
  aimVector(player, out) {
    const yaw = player?.yaw ?? 0;
    const pitch = player?.pitch ?? 0;
    const cp = Math.cos(pitch);
    return out.set(cp * Math.sin(yaw), Math.sin(pitch), -cp * Math.cos(yaw));
  }

  /** Where a lit firework is aimed: the look vector, lifted toward the sky in flight (ROCKET_FLIGHT_LIFT). */
  flightAim(player, out) {
    this.aimVector(player, out);
    const lift = ROCKET_FLIGHT_LIFT * clamp(this.glideBlend ?? 0, 0, 1);
    if (!(lift > 0.001)) return out;
    // World up, less the part of it along the aim: the way to lift it.
    _liftUp.set(0, 1, 0).addScaledVector(out, -out.y);
    if (_liftUp.lengthSq() < 1e-6) return out;
    _liftUp.normalize();
    return out.multiplyScalar(Math.cos(lift)).addScaledVector(_liftUp, Math.sin(lift));
  }

  poseScan(open = 0, player = null) {
    const bone = this.scanBones;
    if (!bone) return;
    bone.head.quaternion.copy(this.head.quaternion);
    // Half the reach on the collarbone, the rest on the shoulder. Both about
    // the same axis, so the two together are exactly the built arm's turn.
    /*
      And the arms let go of the built pose as the wings open.

      The built figure throws its shoulders back a hundred and forty degrees
      to glide, which is right for a figure whose arm is a box on a hinge and
      wrong for this one: the scan's arm owns the skin over its own shoulder,
      so swinging it that far bunches the deltoid and the top of the chest up
      into the neck, and from below the whole figure came out as a ball with a
      head on it. Nothing about the torso needed posing to begin with — this
      body was *generated* with its wings spread, which is to say it was
      generated flying, and the honest thing to do with a pose the mesh
      already has is to stop overwriting it.

      So the arm copies the built one while the wings are shut, and is left
      exactly as the generator built it once they are open, blended by the
      same number that opens them. Walking still swings the arms; gliding
      shows the figure the generator made.
    */
    const held = 1 - open;
    for (const side of ['L', 'R']) {
      const want = this[`arm${side}`].pivot.quaternion;
      bone[`clav${side}`].quaternion.identity().slerp(want, SCAN_CLAVICLE * held);
      bone[`arm${side}`].quaternion.identity().slerp(want, (1 - SCAN_CLAVICLE) * held);
    }
    // The one exception, and it is one joint: the arm holding the firework
    // reaches forward while it is burning. Applied on top of whatever the arm
    // already has rather than instead of it, and scaled by `open` so it is
    // only ever a flying pose — on the ground the built swing still rules.
    // A dive puts it out too, and the other with it.
    const outR = Math.max(this.scanReach ?? 0, this.scanDive ?? 0);
    if (outR > 0.001) {
      /*
        From wherever this body's arm actually points to where it should.

        handOfTheScan() measures the shoulder-to-fist vector off the mesh, and
        on a body too coarse to measure one it returns nothing — which, with
        the aim guarded on it, made the arm sit still and report zero rather
        than fail. An arm hangs off its joint, so -Y is the honest fallback and
        the reach still happens.
      */
      _reach.copy(this.scanGrip ?? _swing.set(0, -1, 0, 0)).normalize();
      _swing.setFromUnitVectors(_reach, SCAN_ROCKET_AIM);
      bone.armR.quaternion.slerp(_swing, outR * open);
      // Where the arm points is settled. Which way up the hand is round it is
      // not, and that is aimRocket's to finish - see spinTheGrip. Only while
      // a firework burns: diving, the hand keeps its grip.
      this.spinTheGrip(player, bone, this.scanReach * open);
    }
    if ((this.scanDive ?? 0) > 0.001) {
      // The left arm's rest is the right's mirror, and so is its aim.
      _reach.copy(this.scanGrip ?? _swing.set(0, -1, 0, 0)).normalize();
      _reach.x = -_reach.x;
      _swing.setFromUnitVectors(_reach, SCAN_DIVE_AIM_L);
      bone.armL.quaternion.slerp(_swing, this.scanDive * open);
    }
    bone.legL.quaternion.copy(this.legL.pivot.quaternion);
    bone.legR.quaternion.copy(this.legR.pivot.quaternion);
    /*
      The wings are the one joint that is not a copy, because the scan's are
      modelled already open and the built ones are modelled shut: the same
      angle means opposite things on the two bodies. So they take the signal
      rather than the pose — fully out at full deployment, swept back along the
      spine at none — which is the same sweep the built pair makes, arrived at
      from the other end.
    */
    const fold = SCAN_WING_FOLD * (1 - open)
      + SCAN_WING_CLEAR * clamp(Math.max(this.scanReach ?? 0, this.scanDive ?? 0), 0, 1);
    // Levelled always, swept back and tucked further down when they are shut.
    const down = SCAN_WING_LEVEL + SCAN_WING_TUCK * (1 - open);
    bone.wingL.rotation.set(0, fold, down);
    bone.wingR.rotation.set(0, -fold, -down);

  }

  /**
   * The scanned firework, in place of the built one.
   *
   * The rocket is the one object on the character you look at from a hand's
   * breadth away — it is in your fist in first person, held up in front of the
   * camera — and it was five boxes. A generated mesh is worth having for
   * exactly that reason and for no other: it is a prop with no real-world
   * counterpart to fetch, so nothing invented is displacing anything measured.
   *
   * It goes inside the pivot the built one lives in rather than replacing it,
   * so every line that aims, holds and hides the rocket keeps working without
   * knowing which of the two is showing. The nose material still takes the
   * slot's colour; on the scanned one the whole mesh is tinted with it
   * instead, because a photograph of red and white paper has no separate nose
   * to recolour.
   */
  /**
   * Load the scanned firework, once: a second call while the first is still loading gets
   * the same answer rather than starting another. Switching the setting on,
   * off and on again inside a load started a second one, and what it loaded -
   * attached, but never `this.rocketModel` - stayed drawn with the setting off.
   */
  loadRocketModel(base = ASSET_BASE) {
    if (this.rocketModel) return Promise.resolve(true);
    this.loadingRocket ??= this.loadRocketModelNow(base).finally(() => { this.loadingRocket = null; });
    return this.loadingRocket;
  }

  async loadRocketModelNow(base = ASSET_BASE) {
    if (globalThis.__TERRAGLIDE_INLINE_WORKER__) return false;
    if (!scannedRocketWanted()) return false;
    if (this.rocketModel) return true;
    try {
      const inline = globalThis.__TERRAGLIDE_REQUIRE__;
      const { GLTFLoader } = inline
        ? inline('vendor/three/loaders/GLTFLoader.js')
        : await import('../../vendor/three/loaders/GLTFLoader.js');
      const gltf = await new Promise((resolve, reject) =>
        new GLTFLoader().load(`${base}rocket.glb`, resolve, undefined, reject),
      );
      const mesh = gltf.scene;
      // The built rocket stands along +Y above the group origin, and the origin
      // is the grip — the point a fist closes around, a little below the middle
      // of the tube — because aiming then turns the thing in the hand instead
      // of swinging it round a point in mid-air. The scanned one was
      // photographed standing up, so it needs the same convention and nothing
      // else: every line that aims, holds and hides the rocket is untouched.
      const box = new THREE.Box3().setFromObject(mesh);
      const size = box.getSize(new THREE.Vector3());
      const centre = box.getCenter(new THREE.Vector3());
      const scale = ROCKET_LEN / Math.max(size.y, 1e-6);
      mesh.scale.setScalar(scale);
      // Its foot sits *at* the grip, not below it. The built rocket hangs a
      // little of its tube and a guide stick below the fist, which is right
      // for a hand that is modelled open; this fist is a closed lump with no
      // hole in it, so anything below the grip comes out through the palm.
      // Its foot sits *below* the grip, so the fist is around the middle of it
      // with a tail showing underneath. That is what makes a closed hand read
      // as holding something rather than balancing it: an object with the hand
      // in the middle of it is held; an object with the hand at one end of it
      // is resting on the hand.
      mesh.position.set(
        -centre.x * scale,
        -box.min.y * scale - SCAN_ROCKET_FOOT,
        -centre.z * scale,
      );
      const held = new THREE.Group();
      held.add(mesh);
      this.rocketModel = held;
      this.rocketTints = [];
      mesh.traverse((child) => {
        if (!child.isMesh) return;
        child.material = child.material.clone();
        child.material.metalness = 0;
        child.material.roughness = 0.85;
        this.rocketTints.push(child.material);
      });
      this.rocket.add(held);
      this.handRocket?.add(held.clone(true));
      this.applyRocketModel();
      return true;
    } catch (err) {
      // Say so. A silent catch here is how "the player GLB never loads" stayed
      // a mystery for a week: the asset is optional, so failing is allowed, but
      // failing quietly means nobody can tell a missing file from a broken one.
      console.warn('TerraGlide: scanned firework not loaded —', err?.message ?? err);
      return false;
    }
  }

  /**
   * The scanned sword, for the scanned body — generated the way the firework
   * was, from a reference picture, and held the way the built sword is: in
   * the same fist, at the same grip, swung by the same arm.
   *
   * Where the hand goes is measured off the mesh rather than guessed. Cut
   * into slices up its length, a sword is narrowest at the grip and widest at
   * the crossguard, and nothing else on it comes close: the guard is the
   * widest slice, the pommel is the bottom, and the grip is the middle of the
   * two. That point goes at the group's origin, which is the grip of the
   * built sword too, so every pose that holds one holds the other.
   */
  /**
   * Load the generated sword, once: a second call while the first is still loading gets
   * the same answer rather than starting another. Switching the setting on,
   * off and on again inside a load started a second one, and what it loaded -
   * attached, but never `this.swordModel` - stayed drawn with the setting off.
   */
  loadSwordModel(base = ASSET_BASE) {
    if (this.swordModel) return Promise.resolve(true);
    this.loadingSword ??= this.loadSwordModelNow(base).finally(() => { this.loadingSword = null; });
    return this.loadingSword;
  }

  async loadSwordModelNow(base = ASSET_BASE) {
    if (globalThis.__TERRAGLIDE_INLINE_WORKER__) return false;
    if (!scannedRocketWanted()) return false;
    if (this.swordModel) return true;
    try {
      const inline = globalThis.__TERRAGLIDE_REQUIRE__;
      const { GLTFLoader } = inline
        ? inline('vendor/three/loaders/GLTFLoader.js')
        : await import('../../vendor/three/loaders/GLTFLoader.js');
      const gltf = await new Promise((resolve, reject) =>
        new GLTFLoader().load(`${base}sword.glb`, resolve, undefined, reject),
      );
      const mesh = gltf.scene;
      mesh.updateMatrixWorld(true);
      const grip = measureSwordGrip(mesh);
      const scale = SWORD_LEN / Math.max(grip.length, 1e-6);
      mesh.scale.setScalar(scale);
      mesh.position.set(-grip.x * scale, -grip.y * scale, -grip.z * scale);
      mesh.traverse((child) => {
        if (!child.isMesh) return;
        // A sword is metal, but a baked photograph already carries its
        // highlights; a little metalness keeps the steel from going flat.
        child.material.metalness = 0.2;
        child.material.roughness = 0.45;
        child.castShadow = false;
      });
      const held = new THREE.Group();
      held.name = 'scanned-sword';
      held.add(mesh);
      this.swordModel = held;
      this.sword.add(held);
      this.handSword?.add(held.clone(true));
      this.applySwordModel();
      return true;
    } catch (err) {
      console.warn('TerraGlide: scanned sword not loaded —', err?.message ?? err);
      return false;
    }
  }

  /** The scanned sword or the built one, never both. */
  applySwordModel() {
    const useModel = !!this.swordModel && scannedRocketWanted();
    this.swordModelShown = useModel;
    for (const holder of [this.sword, this.handSword]) {
      if (!holder) continue;
      for (const child of holder.children) child.visible = child.isGroup ? useModel : !useModel;
    }
  }

  /** Show one rocket or the other, never both. */
  applyRocketModel() {
    const useModel = !!this.rocketModel && scannedRocketWanted();
    for (const holder of [this.rocket, this.handRocket]) {
      if (!holder) continue;
      for (const child of holder.children) {
        // The generated one is the only Group in there; the built one is meshes.
        child.visible = child.isGroup ? useModel : !useModel;
      }
    }
    // Force the tint to be re-applied on the next frame.
    this.rocketColour = -1;
  }

  /**
   * Show whichever of the two bodies is wanted, and only that one — but a body
   * is not everything on it.
   *
   * This hid `body` outright, and the wings are a child of `body`, and so is
   * the arm the firework hangs from. So turning the scanned model on took the
   * elytra off your back and the rocket out of your hand: you glided with
   * nothing between you and the air. The scan stands in for a person, not for
   * their kit — nobody scanned your elytra — so only the person goes.
   *
   * The pose still comes from `body` either way. It is rotated and moved every
   * frame for the lean, the bank and the glide, and the scan hangs inside it,
   * so it has to stay visible whichever body is showing.
   */
  applyModelMode() {
    /*
      The firework goes into whichever hand is about to be drawn, and hangs off
      that hand's own joint.

      It used to hang off the built shoulder at the scanned fist's offset,
      which is only the same place while the scanned arm is copying the built
      one. The moment it stops — and it stops as soon as the wings open, so
      the glide can show the arms the generator built — the built shoulder
      swings a hundred and forty degrees and takes the firework with it, and
      it ends up alone in the sky a metre from anybody's hand.
    */
    if (this.builtGrip) {
      const inScanHand = !!this.model && settings.get('detailedPlayerModel')
        && !!this.scanGrip && !!this.scanBones?.armR;
      const holder = inScanHand ? this.scanBones.armR : this.armR.pivot;
      if (this.rocket.parent !== holder) holder.add(this.rocket);
      this.rocket.position.copy(inScanHand ? this.scanGrip : this.builtGrip);
      // Sized to whichever hand it is in. BUILT_FIST is what the rocket was
      // drawn to fill; the scan's own fist is measured in handOfTheScan.
      const fits = inScanHand && this.scanFist
        ? clamp((this.scanFist / BUILT_FIST) * GRIP_FILL, 1, 3) : 1;
      // Girth to the fist, length by rather less. Scaled evenly, filling a
      // hand 2.3 times the built one made the firework 44 cm long - a sword,
      // not something you put in a pocket. The square root keeps it thick
      // enough to be gripped and about 29 cm long, and a firework is allowed
      // to be stout.
      const along = Math.sqrt(fits);
      if (this.rocket.scale.x !== fits) this.rocket.scale.set(fits, along, fits);
    }
    // In first person too: the scan's head folds away instead (see update),
    // and its hands are cut for the view model (makeScanHand).
    const useModel = !!this.model && settings.get('detailedPlayerModel');
    if (this.model) this.model.visible = useModel;
    // From inside it, only the faces that look at you. Two-sided - which the
    // scan needs from outside, see loadModel - a body seen from within its own
    // outline is the inside of a jacket and two trouser tubes.
    const facing = this.firstPerson ? THREE.FrontSide : THREE.DoubleSide;
    for (const skinned of this.scanSkins ?? []) {
      if (skinned.material.side === facing) continue;
      skinned.material.side = facing;
      skinned.material.needsUpdate = true;
    }
    for (const part of this.skin()) part.visible = !useModel;
    // The head is not this method's to show. First person takes it off so that
    // looking down shows your legs rather than the inside of your own skull,
    // and that decision outranks this one.
    if (this.firstPerson) {
      this.head.visible = false;
      this.hair.visible = false;
      this.hairBack.visible = false;
    }
  }

  /** The parts a scanned body stands in for. Everything else is kit. */
  skin() {
    return [
      this.torso, this.neck, this.head, this.hair, this.hairBack,
      this.armL?.limb, this.armR?.limb, this.legL?.limb, this.legR?.limb,
    ].filter(Boolean);
  }

  /**
   * Optional kit textures from the assets folder. Same shape as the scenery
   * loader, and the same manifest, but with no provider gate: see the note by
   * WEAVE_MEAN for why the character is not held to the world's rule, and for
   * why what arrives is turned into a weave rather than used as a colour.
   * Missing files are not an error — the flat colours underneath are what a
   * garment is, and they are what the single-file build ships with.
   */
  async loadTextures(base = ASSET_BASE) {
    if (typeof document === 'undefined' || typeof fetch !== 'function') return;
    // The single-file build has no assets folder beside it, and asking for one
    // over file:// is a CORS error in the console rather than a 404. Don't ask.
    if (globalThis.__TERRAGLIDE_INLINE_WORKER__) return;
    let manifest;
    try {
      const response = await fetch(`${base}manifest.json`, { cache: 'force-cache' });
      if (!response.ok) return;
      manifest = await response.json();
    } catch {
      return;
    }
    const files = manifest?.kit;
    if (!files) return;

    const loader = new THREE.TextureLoader();
    for (const part of ['jacket', 'trousers', 'wing', 'rocket']) {
      const file = files[part];
      if (!file || !this.cloth[part].length) continue;
      loader.load(
        `${base}${file}`,
        (texture) => {
          const weave = toWeave(texture.image);
          if (weave) texture.image = weave;
          texture.colorSpace = THREE.SRGBColorSpace;
          texture.wrapS = THREE.RepeatWrapping;
          texture.wrapT = THREE.RepeatWrapping;
          texture.needsUpdate = true;
          for (const material of this.cloth[part]) {
            // A repeat sized to the garment, not one image stretched over it.
            //
            // The wrapping was set to repeat and the repeat itself never was,
            // so it stayed at one — and a box's UVs run nought to one across
            // each face, which means the whole photograph of the weave was
            // spread over the whole chest. Magnified about fifty times, cloth
            // stops looking like cloth and starts looking like tarpaulin, which
            // is what you saw when you looked down at yourself.
            //
            // Each mesh gets its own copy so a sleeve and a chest, which are
            // very different sizes, both come out at the size of real fabric.
            const own = texture.clone();
            own.needsUpdate = true;
            const size = this.clothSizeOf(material);
            own.repeat.set(
              Math.max(1, Math.round(size.x * CLOTH_TILES_PER_HEIGHT)),
              Math.max(1, Math.round(size.y * CLOTH_TILES_PER_HEIGHT)),
            );
            material.map = own;
            material.needsUpdate = true;
          }
        },
        undefined,
        () => {},
      );
    }
  }

  /**
   * How big the garment on this material actually is, in body heights.
   *
   * Found by asking the body rather than by a table beside it, so reshaping a
   * limb reshapes its weave too.
   */
  clothSizeOf(material) {
    let found = { x: 0.2, y: 0.3 };
    this.root.traverse((object) => {
      if (object.material !== material || !object.geometry) return;
      object.geometry.computeBoundingBox();
      const box = object.geometry.boundingBox;
      found = {
        x: Math.max(box.max.x - box.min.x, box.max.z - box.min.z),
        y: box.max.y - box.min.y,
      };
    });
    return found;
  }

  /**
   * First person shows the same body with the head taken off, so looking down
   * shows your legs instead of the inside of your own skull.
   */
  setFirstPerson(firstPerson) {
    if (this.firstPerson === firstPerson) return;
    this.firstPerson = firstPerson;
    this.head.visible = !firstPerson;
    this.hair.visible = !firstPerson;
    this.hairBack.visible = !firstPerson;
    this.applyModelMode();
  }

  /**
   * @param {object} player
   * @param {number} dt
   */
  update(player, dt, camera) {
    const height = player.height;
    this.root.scale.setScalar(height);
    this.root.position.copy(player.renderPosition);

    const gliding = player.mode === 'glide';
    const flying = player.mode === 'fly';
    this.glideBlend = damp(this.glideBlend, gliding || flying ? 1 : 0, 7, dt);

    /*
      How long since a firework, and whether the scanned arm is still out.

      The scanned body is generated flying and is left alone in the air — see
      poseScan — but a firework is a thing you hold *out*, and an arm hanging
      at your side while a rocket burns off your hip is the one moment that
      pose has nothing to say about. So one arm goes forward, and only that
      arm: no shoulder, no chest, no second limb, nothing that can bunch the
      jacket up again.

      It comes back down when both of two things are true — three seconds
      clear of the last firework, and nosed over. Climbing is what a firework
      is *for*, so the arm staying out through the climb is the pose matching
      what the player is doing; it relaxes as the arc tips over the top.
    */
    this.sinceRocket = player.rocketsFired !== this.firedCount
      ? 0 : Math.min((this.sinceRocket ?? 99) + dt, 99);
    this.firedCount = player.rocketsFired;
    const powered = this.sinceRocket < 3 || (player.pitch ?? 0) > 0;
    this.scanReach = damp(this.scanReach ?? 0, powered ? 1 : 0, 5, dt);
    // And both arms out in a dive: nosed down past thirty degrees they start
    // to come out, and by forty-six they are all the way, the firework arm's
    // reach on both sides.
    const diving = (gliding || flying) && player.elytraDeployed && !player.onGround
      ? clamp((-(player.pitch ?? 0) - SCAN_DIVE[0]) / (SCAN_DIVE[1] - SCAN_DIVE[0]), 0, 1) : 0;
    this.scanDive = damp(this.scanDive ?? 0, diving, 5, dt);

    const forwardSpeed =
      player.velocity.x * Math.sin(player.yaw) - player.velocity.z * Math.cos(player.yaw);
    const sideSpeed =
      player.velocity.x * Math.cos(player.yaw) + player.velocity.z * Math.sin(player.yaw);

    // Where the shoulders want to point.
    //
    // Standing still they stay where they are, and only come round once the
    // neck has twisted further than it likes. Walking, they lead with the
    // direction of travel — strafing turns you side-on, the way it does in
    // Minecraft. Flying, the body *is* the flight path, so it locks to the
    // look direction and the split goes away.
    //
    // Taking the absolute of the forward component is what stops the body
    // spinning through 180° when you walk backwards: reversing keeps your
    // shoulders where they were and runs the legs the other way instead.
    const lookYaw = player.yaw;
    let target = this.bodyYaw;
    if (gliding || flying) {
      target = lookYaw;
    } else if (player.horizontalSpeed > 0.6) {
      target = lookYaw + clamp(
        Math.atan2(sideSpeed, Math.abs(forwardSpeed)), -BODY_LIMIT, BODY_LIMIT,
      );
    } else {
      const twist = wrapAngle(lookYaw - this.bodyYaw);
      if (Math.abs(twist) > BODY_LIMIT) {
        target = lookYaw - Math.sign(twist) * BODY_LIMIT;
      }
    }
    this.bodyYaw = dampAngle(this.bodyYaw, target, BODY_TURN, dt);
    // A barrel roll turns you, not just the view. Rolling the camera alone
    // left the figure flying serenely level while the horizon spun, which
    // reads as a broken camera rather than as a manoeuvre.
    const roll = this.rollSource ? this.rollSource() : 0;
    // Rolled, the body is the aircraft and goes exactly where it points. Over
    // the top of a loop the bearing reads half a turn round with the roll half
    // a turn round to match (camera/cameraRig.js, steerBarrel); easing the
    // shoulders round after it would swing the figure through a half turn it
    // never made.
    if ((gliding || flying) && roll) this.bodyYaw = lookYaw;

    // The model faces -Z, so the root turns by the negative of the bearing.
    this.root.rotation.set(0, -this.bodyYaw, 0);
    // Whatever the shoulders did not turn, the neck does.
    const neck = wrapAngle(lookYaw - this.bodyYaw);

    // Gliding lays the body along the flight path. The head points where you
    // look: level flight is face down, a dive is head down, a climb stands up.
    const glidePitch = player.pitch - Math.PI / 2;
    // On foot the body leans with the grade — a fraction of it, the way a
    // walker actually leans, rather than standing perpendicular to a hillside
    // like a flagpole. The pose turns about the neck, so leaning does not move
    // the head off the camera.
    const lean = gliding || flying ? glidePitch : -(player.groundSlope ?? 0) * 0.45;
    this.bodyLean = damp(this.bodyLean ?? this.body.rotation.x, lean, 9, dt);
    // On foot the body also banks with the grade across it. Standing along a
    // contour is what anyone does on a steep hillside, and standing upright out
    // of one is what a flagpole does.
    const bank = gliding || flying
      ? 0
      : clamp(sideSpeed * 0.05, -0.25, 0.25) - (player.groundBank ?? 0) * 0.45;
    this.bodyBank = roll ? 0 : damp(this.bodyBank ?? this.body.rotation.z, bank, 8, dt);
    if (roll) {
      // About the way you are pointing: the body's own head-to-toe line once
      // it is laid along the flight path, which is where the eyes are looking.
      // A turn about the model's Z instead — what this used to be — is a roll
      // standing up and a spin lying down, so in a glide the figure pirouetted
      // flat while the camera rolled. Positive is the right wing down, so a
      // positive turn about the forward line.
      this._rollAxis.set(0, Math.cos(this.bodyLean), Math.sin(this.bodyLean));
      this._rollQ.setFromAxisAngle(this._rollAxis, roll);
      this.body.quaternion.setFromEuler(this._leanEuler.set(this.bodyLean, 0, 0)).premultiply(this._rollQ);
    } else {
      this.body.rotation.set(this.bodyLean, 0, this.bodyBank);
    }
    // Turn the pose about the base of the neck rather than about the origin
    // under the feet, so that whatever the body does the head stays where the
    // eyes are and the spine trails out behind it. See POSE_PIVOT. The lift
    // that used to be here was papering over the same thing.
    this._pivot.set(0, POSE_PIVOT, 0).applyEuler(this.body.rotation);
    // +Z is behind you, so this walks the model backwards out of the view.
    this.backBlend = damp(this.backBlend, this.firstPerson ? BODY_BACK : 0, 10, dt);
    this.body.position.set(
      -this._pivot.x,
      POSE_PIVOT - this._pivot.y,
      -this._pivot.z + this.backBlend,
    );

    // How long the step is and how often it comes, against a walk's. Both grow
    // with speed and neither alone: a person at 3 mph takes 1.8 steps a second
    // with the legs 0.4 rad out, and at 7 mph 2.7 with them 0.75 out. They used
    // to share one number, so the slower the walk the longer each step hung —
    // a metre and a half a stride at any speed, which is a giant's.
    const pace = player.horizontalSpeed / (WALK_MPS * Math.pow(player.scale, 0.75));
    const stride = clamp(0.57 * Math.pow(pace, 0.75), 0, 1.8);
    const strafing = Math.abs(sideSpeed) > Math.abs(forwardSpeed) * 1.2 && stride > 0.15;
    if (player.onGround || player.swimming) this.walkPhase += dt * 5.65 * Math.sqrt(Math.min(pace, 6));
    else this.walkPhase = damp(this.walkPhase % (Math.PI * 2), 0, 4, dt);

    const swing = Math.sin(this.walkPhase) * 0.7 * stride * (1 - this.glideBlend);
    // Strafing swings the legs sideways instead of marching on the spot.
    const side = strafing ? swing : 0;
    const fore = strafing ? swing * 0.25 : swing;
    this.legL.pivot.rotation.x = fore;
    this.legR.pivot.rotation.x = -fore;
    this.legL.pivot.rotation.z = side * 0.5;
    this.legR.pivot.rotation.z = -side * 0.5;
    this.armL.pivot.rotation.x = -fore * 0.8;
    this.armR.pivot.rotation.x = fore * 0.8;
    this.armL.pivot.rotation.z = 0;
    this.armR.pivot.rotation.z = 0;

    this.poseLeap(player, dt);
    // In snow a leg pushes its way through, and does not step as far.
    this.legL.pivot.rotation.x *= 1 - 0.35 * this.wading;
    this.legR.pivot.rotation.x *= 1 - 0.35 * this.wading;

    // Arms reach out in front in the air — which is what you see of yourself.
    //
    // Not as far in front from inside your own head. The pose turns about your
    // eyes, so a shoulder swung a hundred and forty degrees brings the hand up
    // past your face, and what you are holding in it arrives on the lens: a
    // firework three centimetres from your eye, filling a quarter of the
    // screen as a pale disc. From outside the same sweep is right — a glider
    // reaches.
    const tuck = this.glideBlend;
    //
    // -1.85 was chosen to keep the firework off the lens and went too far the
    // other way: it left the hand four centimetres in front of the eye, and
    // the near plane is fifteen. Gliding in first person you saw nothing of
    // yourself at all — no arms, no hands, no rocket, just landscape.
    //
    // Swept for it instead of guessed. Your shoulder is a quarter of a metre
    // behind your eye when you are lying face down, so however far the arm
    // swings the hand can only get about 0.36 m in front of the camera, and it
    // peaks around -2.7. Past that it starts coming back.
    const reach = this.firstPerson ? this.glidePose.reach : -2.5;
    this.armL.pivot.rotation.x = this.armL.pivot.rotation.x * (1 - tuck) + reach * tuck;
    this.armR.pivot.rotation.x = this.armR.pivot.rotation.x * (1 - tuck) + reach * tuck;
    // In first person the arms are swept wider so they frame the view instead
    // of filling it — you should see the world, with your arms at the edges.
    // From outside they go wider still: a glider seen from behind is mostly
    // silhouette, and arms tight to the body turn it into a blob.
    //
    // Out, not across. An arm hangs along -Y from its shoulder, so a positive
    // Z rotation swings it toward +X — which for the *left* arm is over the
    // chest and out the other side. Both signs were that way round, so a
    // gliding figure crossed its arms in front of itself: the left hand
    // finished at x +0.26 and the right at -0.26, mirrored from where they
    // stand, and the firework held in the right hand appeared on the left of
    // the body with nothing near it. Which is a thing you can see in a
    // screenshot and cannot see in a wireframe, and is why the hands are
    // measured in the self-test now.
    //
    // 0.62 put the hand 0.58 m out at 0.25 m ahead, which is 66 degrees off the
    // view axis — outside the frame at every FOV the game offers, so widening
    // the arms to "frame the view" pushed them out of it. 0.32 lands them at
    // 50 degrees against a half-frame of 55 at the default 78 FOV: the hands
    // sit near the edges and the forearms sweep in from the corners, which is
    // the shape that was wanted.
    const spread = this.firstPerson ? this.glidePose.spread : 0.85;
    this.armL.pivot.rotation.z = this.armL.pivot.rotation.z * (1 - tuck) - spread * tuck;
    this.armR.pivot.rotation.z = this.armR.pivot.rotation.z * (1 - tuck) + spread * tuck;

    // Legs together and trailing along the body, with a little bend at the
    // hip. Splayed straight legs read as two blocks end-on from behind, which
    // is exactly the angle you see yourself from in third person.
    this.legL.pivot.rotation.x -= 0.34 * tuck;
    this.legR.pivot.rotation.x -= 0.34 * tuck;
    //
    // Apart at the ankle, not crossed at it. Bringing the legs together was
    // meant to stop them reading as two blocks end-on; taken this far it did
    // the opposite. Each foot swings 50 mm and the hips are only 44 mm apart,
    // so the ankles crossed by 31 mm and the pair drew as one featureless
    // rectangle — which from directly behind is the largest thing on the
    // character. The other way round leaves 145 mm between the boots, which is
    // roughly what a person's feet do in the air and reads as a pair of legs.
    this.legL.pivot.rotation.z = this.legL.pivot.rotation.z * (1 - tuck) - 0.06 * tuck;
    this.legR.pivot.rotation.z = this.legR.pivot.rotation.z * (1 - tuck) + 0.06 * tuck;

    // The nose takes the colour of the slot you are on, so what is in your
    // hand and what is lit in the hotbar are visibly the same rocket.
    const slot = player.selectedSlot ?? 0;
    if (slot !== this.rocketColour) {
      this.rocketColour = slot;
      const colour = ROCKET_COLOURS[clamp(slot, 0, ROCKET_COLOURS.length - 1)];
      this.noseMat.color.set(colour);
      /*
        The scanned one has no separate nose, so the whole of it takes the
        slot's colour — lightly, so the paper still reads as paper.

        "Lightly" was 0.55 of the way to white, and against that firework's own
        red-and-white stripes it came to nothing: rendered at all five slots,
        the mean colour of the lit rocket moved by three units out of 255
        between the first and the last, which is invisible. The built rocket
        was fine the whole time, because its nose is a plain material with no
        picture on it to fight. 0.20 is where the stripes take the slot's
        colour and still read as striped paper.
      */
      for (const material of this.rocketTints ?? []) {
        material.color.set(colour);
        material.color.lerp(WHITE_TINT, 0.20);
      }
    }

    const open = player.elytraDeployed ? Math.max(this.glideBlend, 0.6) : 0;
    // Wings are strapped to your back, and now that the pose turns about your
    // eyes rather than your ankles they are where a back is: directly behind
    // your head. Drawing them in first person put a metre of canvas through
    // the camera. You cannot see your own wings, so do not draw them.
    /*
      One pair of wings at a time.

      The scanned body came with its own, spread from its shoulders, and they
      are better wings than this sheet is — so when it is the body on screen,
      the built pair comes off and the scan's fold on the same signal instead.
      Drawing both is what "2 elytra" was.
    */
    this.wings.visible = player.elytraDeployed && !this.firstPerson
      && !(this.model && this.model.visible);
    const wing = this.wingPose;
    this.wingL.rotation.set(wing.x * open, -wing.y + 1.5 * (1 - open), wing.z * open);
    this.wingR.rotation.set(wing.x * open, wing.y - 1.5 * (1 - open), -wing.z * open);

    // The head keeps looking where you look, whatever the shoulders are doing.
    this.head.rotation.y = -neck;
    this.hair.rotation.y = -neck;
    this.hairBack.rotation.y = -neck;
    if (!this.firstPerson) {
      this.head.rotation.x = damp(
        this.head.rotation.x,
        gliding || flying ? clamp(-glidePitch - 1.1, -1.2, 0.6) : clamp(-player.pitch, -0.9, 0.9),
        10,
        dt,
      );
    }

    // What is left of you in first person.
    //
    // The arms come off: they are the view model's job now, and two right arms
    // is worse than none. The wings come off with them — they are strapped to
    // your back, which since the pose turns about your eyes is directly behind
    // your head, and a metre of canvas through the camera is not a wing you
    // can see. Chest and legs stay while you are on your feet or falling and
    // go in a glide, where they are behind your head rather than below you and
    // only ever appear as a shape passing through the near plane.
    // First person is the whole body, less the head you are looking out of.
    //
    // Hiding the chest and the arms and drawing a hand in the corner instead
    // fixed one problem and caused a worse one: looking down showed a pair of
    // boots with nothing above them and a firework floating off to one side,
    // which is not what a first-person body mod looks like. What those mods
    // do is simpler — draw everything, and put the camera where the eyes are,
    // which is at the *front* of the head rather than on the spine. That last
    // part is what keeps the chest out of your face, and the camera rig does
    // it now, so the chest can come back.
    //
    // The wings stay off. They are strapped across your back a hand's width
    // behind your skull, and no offset makes a metre of canvas at that range
    // into something you can see rather than something you are inside.
    const inside = this.firstPerson;
    const prone = inside && this.glideBlend > 0.5;
    // Unless a scanned body is standing in for it, in which case this line was
    // quietly undoing the swap every frame and drawing the built chest inside
    // the scanned one.
    this.torso.visible = !(this.model && this.model.visible);
    /*
      Your legs stay on when you are gliding.

      They were hidden with the arms, and the arms had a reason: prone, the
      pose turns about your eye, so the shoulder arrives *at* the camera and
      an arm drawn from there is a slab across a fifth of the screen. None of
      that is true of a leg. A leg in a prone glide trails behind and below
      you, a good metre from the eye, which is exactly where the mod this
      copies puts it — look down while flying and your own boots are the thing
      that tells you you are a body in the air rather than a floating camera.
      Hiding them is why "can't see body when flying".

      hideWhatIsInYourEye is still the backstop, so an attitude nobody
      predicted cannot put a boot through the lens.
    */
    this.legL.pivot.visible = true;
    this.legR.pivot.visible = true;

    // Which arms you get depends on where your shoulders have ended up.
    //
    // Standing, the shoulder is a quarter of a metre below your eye and the
    // arm hangs down from it. Look down and there it is, at half a metre,
    // seen from the side — which is the whole reason the body is drawn at all,
    // and a view model would be a worse version of it.
    //
    // Prone in a glide the pose turns about your eye, so the shoulder arrives
    // *at* the camera and the arm reaches away from it. You are then looking
    // down the length of a 0.7 m box from its own root, and what that draws is
    // a flat slab across a fifth of the screen whatever it is coloured or lit
    // like — not an arm. No arm pose fixes it, because the problem is that the
    // camera is inside the shoulder.
    //
    // That is the case a view model exists for, and there has been one here
    // all along: hands drawn in view space at a distance chosen for the frame
    // rather than inherited from a skeleton. So the glide gets those, the
    // world arms come off with them so there is never a second pair, and the
    // world firework comes off too because the view model carries its own.
    // And on foot with the sword out, in first person: Minecraft always draws
    // the held sword in the corner of the screen and swings it across, and a
    // fight where you never see your own blade does not read as a fight.
    const sworded = this.firstPerson && player.selectedSlot === SWORD_SLOT && !player.dead;
    const handed = prone || sworded;
    this.armL.pivot.visible = !handed;
    this.armR.pivot.visible = !handed;
    this.viewModel.visible = handed;

    // The view model is placed in the frame rather than in the world, so it is
    // posed here rather than by the body pose above — and before aimRocket,
    // which turns the firework in a hand whose rotation this sets.
    //
    // It had stopped being called at all when the world arms took over. The
    // group sat at the camera's own origin, so switching back to it drew
    // nothing: every part of it was at (0, 0, 0), inside the near plane.
    if (this.viewModel.visible) this.updateHand(player, dt, camera);
    // After every limb has been posed and before the rocket is aimed off the
    // shoulder, so the scanned body arrives at the same attitude in the same
    // frame rather than a frame behind the arm holding its firework.
    this.poseScan(open, player);
    // From inside the scan: no head to look out through, and no arms while the
    // view model's hands stand in for them. Both are separate pieces of the
    // mesh, so folding the joint takes the piece away cleanly.
    if (this.scanBones) {
      this.scanBones.head.scale.setScalar(this.firstPerson ? SCAN_FOLDED : 1);
      const handed = this.viewModel.visible && !!this.model?.visible ? SCAN_FOLDED : 1;
      this.scanBones.armL.scale.setScalar(handed);
      this.scanBones.armR.scale.setScalar(handed);
    }
    // And from inside it, set back to the face and cut through the eye - see
    // SCAN_FIRST_PERSON. The head is gone, but the collar and the chest were
    // all round the camera, and looking down put it inside the jacket.
    if (this.scanClip && this.model) {
      const inside = this.firstPerson && !!this.model?.visible && !!camera;
      this.model.position.z = inside ? SCAN_FIRST_PERSON.back : 0;
      if (inside) {
        this.root.updateMatrixWorld(true);
        const { tilt } = SCAN_FIRST_PERSON;
        _clipDown.set(0, -Math.sin(tilt), -Math.cos(tilt)).transformDirection(this.model.matrixWorld);
        this.scanClip.setFromNormalAndCoplanarPoint(_clipDown, camera.getWorldPosition(_clipAt));
      } else {
        this.scanClip.set(_clipNone, 1e9);
      }
    }
    this.aimRocket(player);
    // Last, because it measures against where the camera actually is.
    this.hideWhatIsInYourEye(camera);
    this.holdSword(player, dt);
  }

  /**
   * Where a foot is, out in the world, as it is drawn. The body leans with a hill
   * and takes its legs along, so on a slope that is not under the hips.
   *
   * @param {number} side -1 left, 1 right
   * @param {number} aside how far out from the middle, in heights
   * @param {number} on how far on from the ankle, towards the toe, in heights
   * @param {boolean} still with the leg hanging down, and not where its step has got to
   */
  footAt(side, aside, on, still) {
    const { pivot } = side < 0 ? this.legL : this.legR;
    const at = (this._foot ??= new THREE.Vector3()).set(side * aside, HIP_Y - LEG_LENGTH, -on);
    if (!still) at.sub(pivot.position).applyQuaternion(pivot.quaternion).add(pivot.position);
    // The scan is set back from your eyes in first person.
    if (this.model?.visible) at.z += this.model.position.z;
    this.body.updateWorldMatrix(true, false);
    return at.applyMatrix4(this.body.matrixWorld);
  }

  /**
   * A jump: up off one leg with the arms thrown up after it, opening out over the
   * top, legs together and reaching for the ground on the way down, and the hips
   * dropping as they take the landing.
   *
   * It used to be the walk, stopped: whatever the legs were doing when you left
   * the ground they went on slowly doing, and you slid up and down like a chess
   * piece. Read off how fast you are rising rather than off a clock, so it fits a
   * jump of any height, a fall off a roof, and the Moon.
   */
  poseLeap(player, dt) {
    const off = player.mode === 'fall' && !player.onGround && !player.swimming && !player.dead;
    const rising = (player.velocity?.y ?? 0) / (LEAP_MPS * Math.sqrt(player.scale ?? 1));
    if (off) {
      if (!this.aloft) {
        // Up off whichever leg is behind, and further apart the faster you were going.
        this.leapLead = Math.sin(this.walkPhase) >= 0 ? 1 : -1;
        this.leapRun = clamp(player.horizontalSpeed / 3.2, 0, 1);
      }
      this.aloft = (this.aloft ?? 0) + Math.max(dt, 1e-4);
      this.fellAt = Math.min(this.fellAt ?? 0, rising);
    } else {
      if (this.aloft > FALL_AFTER_S && player.onGround) {
        this.landing = clamp(-(this.fellAt ?? 0), 0.4, 1.4);
      }
      this.aloft = 0;
      this.fellAt = 0;
    }
    // A step down off a kerb is not a jump.
    const leaping = off && (rising > 0.15 || this.aloft > FALL_AFTER_S || (this.leap ?? 0) > 0.3);
    this.leap = damp(this.leap ?? 0, leaping ? 1 : 0, leaping ? 18 : 14, dt);
    this.landing = damp(this.landing ?? 0, 0, 7, dt);
    this.leapRise = damp(this.leapRise ?? 0, off ? clamp(rising, -1, 1) : 0, 16, dt);
    if (this.leap < 0.002 && this.landing < 0.002) return;

    const on = this.leap * (1 - this.glideBlend);
    const up = smoothstep(-0.25, 0.7, this.leapRise);
    const down = smoothstep(0.1, -0.8, this.leapRise);
    const run = this.leapRun ?? 0;
    const lead = this.leapLead ?? 1;
    // The leg in front comes up, the one behind has just pushed off. Coming
    // down they meet, a little in front of you, where the ground is about to be.
    const front = up * (0.35 + 0.45 * run) + down * (0.16 + 0.16 * run);
    const back = -up * (0.12 + 0.55 * run) + down * (0.10 - 0.16 * run);
    const mix = (limb, x, z) => {
      const r = limb.pivot.rotation;
      r.x += (x - r.x) * on;
      r.z += (z - r.z) * on;
    };
    mix(this.legL, lead > 0 ? front : back, -0.05);
    mix(this.legR, lead > 0 ? back : front, 0.05);
    // From inside, hands thrown up are hands in front of your eyes: half as far.
    const reach = this.firstPerson ? 0.45 : 1;
    // A long way to fall, and the arms start looking for something to hold.
    const flail = smoothstep(0.7, 1.6, this.aloft ?? 0) * Math.sin((this.aloft ?? 0) * 9) * 0.35;
    const fling = (0.75 - 0.35 * run) * up;
    const out = (0.22 * up + 0.95 * down) * reach;
    mix(this.armL, (fling + (lead > 0 ? -0.45 : 1.0) * run * up + 0.25 * down + flail) * reach, -out);
    mix(this.armR, (fling + (lead > 0 ? 1.0 : -0.45) * run * up + 0.25 * down - flail) * reach, out);

    // And down on both feet, one a little in front of the other, the hips
    // dropping by what that takes off the length of the legs.
    const dip = this.landing * (1 - this.leap) * (1 - this.glideBlend);
    if (dip > 0.002) {
      const open = Math.sqrt((2 * LANDING_DIP * dip) / LEG_LENGTH);
      this.legL.pivot.rotation.x += open * lead;
      this.legR.pivot.rotation.x -= open * lead;
      this.armL.pivot.rotation.z -= 0.35 * dip * reach;
      this.armR.pivot.rotation.z += 0.35 * dip * reach;
      this.root.position.y -= LANDING_DIP * dip * player.height;
    }
  }

  /**
   * The sword, when it is the slot you are on, in place of the firework — in
   * the same fist, at the same grip, so every pose the arm already has for
   * holding something holds it. A swing is an arc of the arm and the blade
   * together, started whenever the player's swing count moves on: yours from
   * a click, anybody else's from the flag the server relays.
   */
  holdSword(player, dt) {
    const held = player.selectedSlot === SWORD_SLOT;
    if ((player.swings ?? 0) !== this.lastSwings) {
      this.lastSwings = player.swings ?? 0;
      this.swingTime = 0;
    }
    this.swingTime = Math.min(1, this.swingTime + dt / SWING_S);
    const { lift, cut } = swingPose(this.swingTime);
    // About the arm's own hinge, the axis the arm swings on - not the
    // sword's. The sword lies in the fist turned however the grip turned it
    // (the scanned fist spins it most of a right angle), and a turn about its
    // own axis then throws the blade sideways or down instead of up. A turn
    // about +X lifts what points forward: the arm out in front, the blade up
    // and back over the shoulder.
    _swingTurn.setFromAxisAngle(_swingAxis, cut * SWING_BLADE);

    const holder = this.rocket.parent ?? this.armR.pivot;
    if (this.sword.parent !== holder) holder.add(this.sword);
    this.sword.position.copy(this.rocket.position);
    if (this.swordModelShown) {
      // The generated sword: the firework's grip, turned from where its nose
      // goes to where a blade goes (SWORD_REST), then the swing on that.
      _swordAim.setFromUnitVectors(_swordNose.copy(ROCKET_AXIS).applyQuaternion(this.rocket.quaternion), SWORD_REST);
      this.sword.quaternion.copy(_swingTurn).multiply(_swordAim).multiply(this.rocket.quaternion);
    } else {
      this.sword.quaternion.copy(_swingTurn).multiply(this.rocket.quaternion);
    }
    // Sized to the fist it is in, the way the firework is. The built sword is
    // boxes drawn for the built fist, and grows evenly with the firework in a
    // scanned one. The scanned sword takes the firework's own fit - girth to
    // the fist, length by its square root - since at its life size its grip
    // was a quarter the bore that big fist closes round: a knitting needle
    // poking out of a boxing glove.
    if (this.swordModelShown) this.sword.scale.copy(this.rocket.scale);
    else this.sword.scale.setScalar(this.rocket.scale.x || 1);
    this.sword.visible = held && this.rocket.visible;
    if (held) this.rocket.visible = false;
    // The arm goes with the blade: up, over and down — on the built body, and
    // on the scanned one, whose arm copied the built arm's pose before this
    // and would otherwise stand still while the blade swung in its fist.
    if (lift > 0 && held) {
      if (this.armR.pivot.visible) this.armR.pivot.rotation.x += lift * SWING_ARM;
      const bone = this.scanBones?.armR;
      if (bone && this.model?.visible) bone.quaternion.multiply(_swingArm.setFromAxisAngle(_swingAxis, lift * SWING_ARM));
    }

    this.handSword.visible = held && this.viewModel.visible;
    if (held) this.handRocket.visible = false;
    else this.handRocket.visible = true;
    // In the scan's own fist the sword lies where the firework does - in the
    // channel the fingers close round, at the firework's size for that fist -
    // and swings from there. The box fist holds it upright, a little big.
    // In first person the blade goes back toward you and then down and
    // away, a little less far each way than the world one: the hand already
    // travels across the frame with it (see updateHand). About the screen's
    // own level, carried into the hand: the hands are turned every which way
    // to sit in the corner, and the scanned one's own X is nearer the line
    // of sight than across it - a turn about that lays the blade on its side.
    const scanFist = !!this.scanHands?.R?.visible;
    _swingView.copy(this.handR.quaternion).invert();
    _swingTurn.setFromAxisAngle(
      _swingLevel.copy(_swingAxis).applyQuaternion(_swingView),
      // The scan's fist holds it bolt upright, where the box fist leans it
      // into the scene; leaned the same way, so winding back draws it up
      // beside you rather than straight at your eye.
      Math.max(cut, 0) * 0.6 + Math.min(cut, 0) * 0.8 - (scanFist ? HAND_SWORD_LEAN : 0),
    );
    if (scanFist && this.swordModelShown) {
      // The generated sword: the firework's grip, turned from where its nose
      // goes to SWORD_VIEW_AIM in the hand's frame, then the same swing about
      // the screen's level, without the lean (it is aimed, not upright).
      this.handSword.position.copy(this.handRocket.position);
      _swordView.copy(this.viewModel.quaternion).multiply(this.handR.quaternion).invert();
      _swordAim.setFromUnitVectors(
        _swordNose.copy(ROCKET_AXIS).applyQuaternion(this.handRocket.quaternion),
        _swordWant.copy(SWORD_VIEW_AIM).applyQuaternion(_swordView),
      );
      _swingTurn.setFromAxisAngle(_swingLevel, Math.max(cut, 0) * 0.6 + Math.min(cut, 0) * 0.8);
      this.handSword.quaternion.copy(_swingTurn).multiply(_swordAim).multiply(this.handRocket.quaternion);
      this.handSword.scale.copy(this.handRocket.scale);
    } else if (scanFist) {
      this.handSword.position.copy(this.handRocket.position);
      this.handSword.quaternion.copy(_swingTurn).multiply(this.handRocket.quaternion);
      if (this.swordModelShown) this.handSword.scale.copy(this.handRocket.scale);
      else this.handSword.scale.setScalar(this.handRocket.scale.x);
    } else {
      this.handSword.position.set(0, HAND_SWORD_AT, 0);
      this.handSword.quaternion.copy(_swingTurn);
      this.handSword.scale.setScalar(HAND_SWORD_SIZE);
    }
  }

  /** Swing now. The game calls this for your own sword; others swing by count. */
  swing() {
    this.swingTime = 0;
  }

  /**
   * Nothing of yours may be drawn inside your own eye.
   *
   * A backstop rather than a fix: the arm sweep is tuned so the hand stays out
   * of the frame, but attitudes compound — a hard pull-up while looking over
   * your shoulder puts things where no single number predicted. Anything of
   * your own body closer than arm's reach is not something you would see, it
   * is something you would be inside, so it is simply not drawn. The distance
   * is measured from the camera the rig actually placed, which is why this
   * runs after the pose rather than as part of it.
   */
  hideWhatIsInYourEye(camera) {
    if (!camera || !this.firstPerson) {
      if (this.rocket) this.rocket.visible = true;
      return;
    }
    // The view model carries its own firework. Drawing the world one as well
    // is two fireworks, one of them inside your head.
    if (this.viewModel.visible) {
      if (this.rocket) this.rocket.visible = false;
      return;
    }
    this.root.updateMatrixWorld(true);
    const limit = TOO_CLOSE_M * (this.root.scale.x || 1);
    for (const part of [this.rocket]) {
      if (!part) continue;
      part.getWorldPosition(this._world);
      part.visible = this._world.distanceTo(camera.position) > limit;
    }
    // The legs are drawn in first person now, so they are guarded too — a hard
    // pull-up while looking over your shoulder is exactly the attitude no
    // single pose number predicts.
    for (const leg of [this.legL, this.legR]) {
      if (!leg?.pivot?.visible) continue;
      leg.limb.getWorldPosition(this._world);
      if (this._world.distanceTo(camera.position) <= limit) leg.pivot.visible = false;
    }
  }

  /**
   * Turn the hand about the forearm until it holds the firework the way it
   * holds it standing.
   *
   * The reach above settles where the arm POINTS, and nothing settles which
   * way up the hand is round that line - so the firework, aimed along the
   * thrust by aimRocket afterwards, met the fingers at one angle standing and
   * a different one climbing. Same hand, same firework, two grips, and the
   * flying one had the tube lying across the fingertips.
   *
   * A turn about the arm's own long axis is exactly the freedom that is
   * spare: it spins the fist round the firework without moving the arm off
   * the line it was put on. So take the turn that WOULD make the grip the
   * standing grip, keep only the part of it that is about the forearm - the
   * twist, in the swing-and-twist sense - and spend that. What is left over
   * is the part no roll of the wrist could have fixed anyway.
   *
   * Weighted by the same signal as the reach, so it arrives and leaves with
   * it rather than snapping on.
   */
  spinTheGrip(player, bone, amount) {
    if (!(amount > 0.001) || !this._gripRest || !this.scanGrip || !player) return;
    this.root.updateMatrixWorld(true);
    bone.armR.getWorldQuaternion(_reachFrom);
    // What the firework is being asked to do, in the hand's own frame...
    this.flightAim(player, _reachWant);
    _spinQuat.setFromUnitVectors(ROCKET_AXIS, _reachWant);
    _spinAim.copy(_reachFrom).invert().multiply(_spinQuat);
    // ...against what it does standing.
    _spinQuat.copy(this._gripRest).invert().premultiply(_spinAim);
    // The twist of that about the forearm: project the rotation's vector part
    // onto the axis and keep the scalar part. A quaternion with its vector on
    // an axis is a rotation about that axis, and normalising what is left is
    // the twist - no trigonometry, and it degrades gracefully when the turn is
    // mostly swing, which is the case this has to survive.
    _spinAxis.copy(this.scanGrip).normalize();
    const along = _spinAxis.x * _spinQuat.x + _spinAxis.y * _spinQuat.y
      + _spinAxis.z * _spinQuat.z;
    _spinTwist.set(_spinAxis.x * along, _spinAxis.y * along, _spinAxis.z * along,
      _spinQuat.w);
    if (_spinTwist.lengthSq() < 1e-8) return;
    _spinTwist.normalize();
    _spinRest.identity().slerp(_spinTwist, clamp(amount, 0, 1));
    bone.armR.quaternion.multiply(_spinRest);
  }

  /**
   * Point the firework where it is about to push you.
   *
   * It used to lie along the forearm, which is where a hand holds a stick and
   * not where a rocket is aimed: look straight up and the thing that was going
   * to throw you at the sky was still pointing off to one side. Thrust runs
   * along your look vector, so the rocket does — in the world model by undoing
   * the arm's rotation, and in the view model by undoing the hand's, since
   * there "along your look" is simply forward out of the screen.
   */
  aimRocket(player) {
    const yaw = player.yaw ?? 0;
    this.flightAim(player, this._aim);
    this._aimQuat.setFromUnitVectors(ROCKET_AXIS, this._aim);
    // Only while it is pushing you. The rest of the time it is carried, on the
    // same signal that puts the arm forward — three seconds clear of the last
    // firework and nosed over, and it comes back to the hand.
    const lit = clamp(this.scanReach ?? 0, 0, 1);
    this.root.updateMatrixWorld(true);
    // Whatever it is hanging from, which is the built shoulder or the scan's
    // own arm bone depending on which body is on screen — not the built
    // shoulder always, or the aim is undone by a joint the rocket is not on.
    const holder = this.rocket.parent ?? this.armR.pivot;
    holder.getWorldQuaternion(this._holdQuat);
    // Along the fist's own long axis where that has been measured, which is
    // the direction the fingers curl around, rather than a world angle
    // guessed at and then argued about.
    const turn = HELD_REST[1];
    const rest = Math.cos(HELD_REST[0]);
    _carry.set(
      rest * Math.sin(yaw + turn),
      Math.sin(HELD_REST[0]),
      -rest * Math.cos(yaw + turn),
    );
    _carryQuat.setFromUnitVectors(ROCKET_AXIS, _carry);
    /*
      Carried: one grip, kept.

      Undoing the joint outright pins the firework to a fixed world angle,
      and a fixed world angle is not a grip. Walking swings the arm about
      0.8 radians front to back and a glide lays the whole body down through
      seventy, and through both of those the hand turned while the firework
      did not: measured in the hand's own frame the tube rolled 62 degrees
      across one stride and sat 110 degrees off standing in a glide. The
      hold that reads as gripped standing read as a hand opening and closing
      on it walking, and as a stick lying across the fingers gliding.

      The firework is a child of the joint it is held by, so its local turn
      IS the grip: hold that number still and the hold is the same hold
      wherever the arm goes. It is measured rather than written down, once,
      the first time this runs on a figure standing upright and not
      mid-stride — which is the pose the grip was tuned against and the only
      one that can be read off the rig rather than guessed at.

      Until that frame arrives it is worked out live against the joint's
      resting rotation, which comes to the same answer standing; the cached
      one is what carries it into a walk and a glide.
    */
    // Per holder, because the built shoulder and the scan's arm bone are two
    // different frames: a grip measured against one is nonsense against the
    // other, and the detailed model can be switched off mid-game.
    if (this._gripRestFor !== holder) {
      this._gripRest = null;
      this._gripRestFor = holder;
    }
    if (!this._gripRest && this.glideBlend < 0.02
      && Math.abs(this.armR.pivot.rotation.x) < 0.02) {
      holder.getWorldQuaternion(_restHold);
      this._gripRest = _restHold.clone().invert().multiply(_carryQuat);
    }
    if (this._gripRest) {
      _carryLocal.copy(this._gripRest);
    } else {
      // On the scan the resting rotation is the chest's, because the
      // collarbone and the shoulder are both set from the built arm's swing
      // and are both identity when it is not swinging; on the built figure
      // it is simply the shoulder's parent.
      const still = (this.scanBones && holder === this.scanBones.armR
        ? this.scanBones.clavR?.parent : holder.parent) ?? holder;
      still.getWorldQuaternion(_restHold);
      _carryLocal.copy(_restHold).invert().multiply(_carryQuat);
    }
    /*
      And how much of the aim the HAND still has to do.

      None of it, in the air: poseScan turns the arm until the firework it
      is holding already points along the thrust, so the tube is aimed and
      the grip is the standing grip at the same time — which is the whole
      point, and turning the firework in the hand on top of that would undo
      it. On the ground the arm does not reach at all (the reach is scaled
      by the same signal that opens the wings), so there the firework has to
      turn in the hand or a rocket fired standing would not point anywhere.
    */
    const byArm = this._gripRest && this.scanBones && holder === this.scanBones.armR
      ? clamp(this.glideBlend, 0, 1) : 0;
    /*
      Aimed: the tube along the look vector, which is the whole point of a
      thrust line - but swung there from the grip by the least turn that
      does it, not set to it outright.

      Setting it outright undid the joint and picked a turn about the tube's
      own length out of nowhere, so a burning firework was the agreed grip
      spun 84 degrees in the fist, stripes and fins and all - and, since that
      was only done at full burn, it snapped back the moment the burn eased
      off. Swung, it keeps the grip's turn and only tilts as far as the aim
      needs. And in the air that is nothing at all (byArm, above).
    */
    _aimLocal.copy(this._holdQuat).invert().multiply(this._aimQuat);
    _gripAxis.copy(ROCKET_AXIS).applyQuaternion(_carryLocal);
    _thrustAxis.copy(ROCKET_AXIS).applyQuaternion(_aimLocal);
    _aimLocal.setFromUnitVectors(_gripAxis, _thrustAxis).multiply(_carryLocal);
    this.rocket.quaternion.slerpQuaternions(_carryLocal, _aimLocal, lit * (1 - byArm));

    if (!this.viewModel.visible) return;
    // In the scan's own fist it is held, not aimed, and held the agreed way:
    // the standing grip, the firework's own turn in the shoulder's frame,
    // carried into the frame this hand was cut in. The hand's pose points it.
    const held = this.scanHands?.R;
    if (held?.visible) {
      const grip = this._gripRest && this._gripRestFor === this.scanBones?.armR
        ? this._gripRest : held.userData.rest;
      this.handRocket.quaternion.copy(held.userData.frame).invert().multiply(grip);
      return;
    }
    this._aimQuat.setFromUnitVectors(ROCKET_AXIS, VIEW_AIM);
    this._holdQuat.copy(this.viewModel.quaternion).multiply(this.handR.quaternion);
    this.handRocket.quaternion.copy(this._holdQuat).invert().multiply(this._aimQuat);
  }

  /**
   * Where the view model sits, and how it moves.
   *
   * Anchored to the frustum rather than to fixed metres, so the bottom-right
   * corner is the bottom-right corner whether the frame is a phone stood on
   * end or an ultrawide; scaled with you, so a giant's fist is a giant's fist
   * and still covers the same part of the screen; blended between the carried
   * pose and the flying one by the same number the body uses, so opening the
   * wings sweeps your arms forward rather than swapping them; and given the
   * three motions a carried thing has — it lags behind a turn and swings back,
   * it bobs with your stride, and it kicks when the firework in it lights.
   */
  updateHand(player, dt, camera) {
    if (!camera) return;
    const tan = Math.tan((camera.fov * Math.PI) / 360);
    const aspect = camera.aspect || 1;
    this.viewModel.scale.setScalar(player.scale);
    // The scan's own hands whenever the scan is the body on show, the boxes
    // otherwise. Cut once, the first time they are wanted.
    const scanned = !!this.model?.visible;
    if (scanned && !this.scanHands) {
      this.scanHands = { R: this.makeScanHand('R'), L: this.makeScanHand('L') };
    }
    for (const side of ['R', 'L']) {
      const hand = this[`hand${side}`];
      const cut = this.scanHands?.[side];
      if (cut && cut.parent !== hand) hand.add(cut);
      if (cut) {
        cut.visible = scanned;
        // Body units to metres: the scan is one unit tall.
        cut.scale.setScalar(player.height / (player.scale || 1));
      }
      for (const box of hand.userData.box ?? []) box.visible = !(scanned && cut);
    }
    // And the firework sized to that fist exactly as the world one is: the
    // same fill of the fist, and the same body-units-to-metres the hand
    // itself is drawn at - the world one gets that from the root.
    const inFist = scanned && !!this.scanHands?.R && !!this.scanFist;
    const fits = inFist ? clamp((this.scanFist / BUILT_FIST) * GRIP_FILL, 1, 3) : 1;
    const tall = inFist ? player.height / (player.scale || 1) : 1;
    this.handRocket.scale.set(fits * tall, Math.sqrt(fits) * tall, fits * tall);

    const glide = this.glideBlend;
    // Diving, the glide pose gives way to the dive's, on the signal that puts
    // the scanned body's arms out.
    const dive = clamp(this.scanDive ?? 0, 0, 1);
    const mix = (a, b, t) => a.map((v, k) => v + (b[k] - v) * t);
    // The left arm only exists once the wings are open; carried, there is
    // nothing in it worth a quarter of the screen. It is the right arm's
    // mirror, so one set of numbers drives both - the box pair's, or the
    // scan's, whose two hands are turned differently (see SCAN_HAND_GLIDE).
    let right;
    let left;
    if (scanned && this.scanHands?.R) {
      right = mix(SCAN_HAND_GLIDE.R, SCAN_HAND_DIVE.R, dive);
      left = mix(SCAN_HAND_GLIDE.L, SCAN_HAND_DIVE.L, dive);
    } else {
      left = mix(HAND_GLIDE, HAND_DIVE, dive);
      right = mix(HAND_HELD, left, glide);
    }
    // Half-frustum at the depth this pose actually sits at, not at some fixed
    // reference depth: the glide pose is further out than the carried one, and
    // measuring both against the same plane would drag it toward the middle.
    const place = (hand, pose, side) => {
      const half = tan * pose[2];
      hand.position.set(side * half * aspect * pose[0], -half * pose[1], -pose[2]);
      hand.rotation.set(pose[3], side * pose[4], side * pose[5]);
    };
    // A swing carries the hand across the frame with the blade: in toward the
    // middle and up as it winds back, then down and out past its corner as it
    // comes through - Minecraft's arc, from the hand's own corner. The turn of
    // the blade itself is holdSword's.
    const { lift, cut } = swingPose(this.swingTime);
    if (lift > 0 && player.selectedSlot === SWORD_SLOT) {
      right = right.slice();
      right[0] -= lift * 0.35;
      right[1] -= Math.max(cut, 0) * 0.25 - Math.min(cut, 0) * 0.2;
    }
    place(this.handR, right, 1);
    place(this.handL, left, -1);
    this.handL.visible = glide > 0.02;
    this.handL.scale.setScalar(glide);

    const sway = this.handSway;
    const yawStep = wrapAngle(player.yaw - sway.lastYaw);
    const pitchStep = player.pitch - sway.lastPitch;
    sway.lastYaw = player.yaw;
    sway.lastPitch = player.pitch;
    sway.yaw = damp(clamp(sway.yaw - yawStep * 0.9, -0.28, 0.28), 0, 7, dt);
    sway.pitch = damp(clamp(sway.pitch - pitchStep * 0.9, -0.24, 0.24), 0, 7, dt);

    if (player.rocketsFired !== this.lastRockets) {
      this.lastRockets = player.rocketsFired;
      this.handPunch = 1;
    }
    this.handPunch = damp(this.handPunch, 0, 6, dt);

    const stride = player.onGround ? clamp(0.57 * Math.pow(player.horizontalSpeed / WALK_MPS, 0.75), 0, 1.4) : 0;
    // Sway, bob and the firework's shove ride on top of whichever pose is in
    // force, so they read the same carried or flying.
    this.viewModel.position.set(
      Math.sin(this.walkPhase) * 0.02 * stride + sway.yaw * 0.24,
      -Math.abs(Math.cos(this.walkPhase)) * 0.016 * stride +
        sway.pitch * 0.22 -
        this.handPunch * 0.05,
      -this.handPunch * 0.12,
    );
    this.viewModel.rotation.set(sway.pitch * 0.5 + this.handPunch * 0.5, sway.yaw * 0.7, 0);
  }
}
