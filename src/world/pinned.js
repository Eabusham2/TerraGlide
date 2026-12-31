/**
 * Somewhere for a pattern to hold on to.
 *
 * The world's own origin moves: every forty kilometres the frame is laid down
 * again under you (geo/frame.js), and everything measured from it gets new
 * numbers for the same place. Ground is built from where it is on the planet, so
 * it does not notice. A pattern worked out from world coordinates would — the
 * clouds overhead and the waves below would all jump to somewhere else in one
 * frame.
 *
 * So this keeps count of how far the origin has moved, and a pattern adds it
 * back on. Where you were a frame ago is the one place whose old and new numbers
 * are both known, and that is all it takes.
 */
export class Pinned {
  constructor() {
    /** Add these to a world x and z to get the pattern's own. */
    this.x = 0;
    this.z = 0;
    this.serial = null;
    this.last = { x: 0, z: 0, nx: 0, ny: 0 };
    this.moved = { x: 0, z: 0 };
  }

  /** Once a frame, before anything reads it. `at` is anywhere near the camera. */
  follow(frame, at) {
    const { last, moved } = this;
    if (this.serial !== null && this.serial !== frame.anchorSerial) {
      frame.normToWorld(last.nx, last.ny, moved);
      this.x += last.x - moved.x;
      this.z += last.z - moved.z;
    }
    this.serial = frame.anchorSerial;
    last.x = at.x;
    last.z = at.z;
    frame.worldToNorm(at.x, at.z, last);
  }
}
