import { tileKey } from './mercator.js';

/**
 * A square of the map that stays.
 *
 * A tile is three numbers, and most of the code passes them about as just that.
 * The ground asks after the same few thousand of them sixty times a second, by
 * name, and making the names was a good part of what each frame cost. So the
 * ground keeps its squares from one frame to the next: each knows its name, the
 * one it is a quarter of and the four it splits into, and whatever anybody has
 * found out about it that does not change is written on it.
 *
 * It is still a tile: anything that takes { z, x, y } takes one of these.
 */
export class Square {
  constructor(z, x, y, parent = null) {
    this.z = z;
    this.x = x;
    this.y = y;
    this.key = tileKey(z, x, y);
    this.parent = parent;
    /** The four it splits into, north-west, north-east, south-west, south-east, once somebody has asked. */
    this.four = null;
    /** The last frame it was split in, so that what nobody goes to any more can be let go of. */
    this.openedAt = 0;

    // Where it is in the world, in metres, and for which laying of the world that was.
    this.laidFor = null;
    this.size = 0;
    this.x0 = 0;
    this.z0 = 0;
    this.cx = 0;
    this.cz = 0;

    /** How near the front it comes among the ones it is sorted with. */
    this.order = 0;

    // The lowest and highest its ground can be, by the heights loaded when they last changed. See Terrain.spanOf.
    this.spanAt = NaN;
    this.known = false;
    this.lo = 0;
    this.hi = 0;

    /** The square its heights come in: itself, or the one above it at the finest zoom there is. */
    this.heights = null;
  }

  split() {
    if (!this.four) {
      const { z, x, y } = this;
      this.four = [
        new Square(z + 1, x * 2, y * 2, this),
        new Square(z + 1, x * 2 + 1, y * 2, this),
        new Square(z + 1, x * 2, y * 2 + 1, this),
        new Square(z + 1, x * 2 + 1, y * 2 + 1, this),
      ];
    }
    return this.four;
  }

  /** The square of any tile, from this one down: this one has to be the whole world. */
  find(z, x, y) {
    let square = this;
    for (let up = z - 1; up >= 0; up--) square = square.split()[((x >> up) & 1) + 2 * ((y >> up) & 1)];
    return square;
  }

  /** Let go of what nobody has opened since: a journey would otherwise be kept for as long as it lasted. */
  forget(since) {
    if (!this.four) return;
    if (this.openedAt < since) {
      this.four = null;
      return;
    }
    for (const one of this.four) one.forget(since);
  }
}

/** What a tile is called: written on it already, if it is one that stays. */
export const nameOf = (tile) => tile.key ?? tileKey(tile.z, tile.x, tile.y);

/** The tile this one is a quarter of. */
export const parentOf = (tile) => tile.parent ?? { z: tile.z - 1, x: tile.x >> 1, y: tile.y >> 1 };
