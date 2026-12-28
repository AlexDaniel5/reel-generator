/*
 * Taking captions out of a picture they are a part of, while keeping what is behind
 * them. Letters hide what they are drawn on, so there it is filled in from right
 * beside them; but they are thin. The plate they often stand on is mostly see-through:
 * it only darkens (or lightens) the picture by some share, and that can be undone.
 *
 * Everything here works on the pixels of one strip of the video, frame after frame.
 */

/** Frames of a part of a video, one after the other, as yuv420p. Both sides are even. */
export interface Strip {
  width: number;
  height: number;
  data: Uint8Array;
}

/** A line or lines of text that was seen in a frame. In pixels of the strip. */
export interface Sighting {
  frame: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Frames `from` up to, not including, `to`. */
export interface Span {
  from: number;
  to: number;
}

/** Black and white in the brightness of a video. */
const BLACK = 16;
const WHITE = 235;
const GREY = 128;

/** Look at no more than this many frames to learn about a caption. */
const LOOKS = 16;
/** A plate that lets through less than this leaves too little to bring back. */
const MIN_SEEN_THROUGH = 0.15;
/** One that lets through more than this is not a plate. */
const MAX_SEEN_THROUGH = 0.88;
/** Captions fade in or out for up to this many frames, */
const MAX_FADE = 14;
/** until there is less than this share of them left, */
const GONE = 0.06;
/** and lose no more than this share of their strength from one to the next. */
const MAX_FADE_STEP = 0.55;
/** Letters are about as bright as each other: no more than this below the brightest, */
const MAX_PALER = 70;
/** or else a word in a colour, which is at least this strong. */
const COLOURFUL = 60;
/** Where the surroundings differ less than this from those in another frame, nothing has moved. */
const SAME = 3;
/** So many frames away from a caption there is nothing left of it. */
const CLEAR = 4;
/** The letters of a line are never further apart than this many times its height. */
const MAX_GAP = 1.2;

interface Area {
  x0: number;
  y0: number;
  x1: number; // not included
  y1: number;
}

interface Plate extends Area {
  /** The share of the picture that shows through. */
  through: number;
  /** What it is mixed with. */
  base: typeof BLACK | typeof WHITE;
}

/** Pixels that show nothing of the picture (1), in the planes for brightness and for colour. */
interface Hole {
  lost: Uint8Array;
  lostColour: Uint8Array;
}

/** What a plane may have in it, and how much each of its pixels is to be trusted. */
interface Seen {
  values: Float32Array;
  shares: Float32Array;
}

/** One caption, from when it appears until it is gone. */
interface Caption extends Span, Letters {}

interface Letters {
  /** The letters: which pixels of the strip. */
  strokes: Int32Array;
  /** Pixels just around the letters. */
  beside: Int32Array;
  /** How much brighter the letters are than what is beside them. */
  contrast: number;
  /** The brightness of the letters. */
  level: number;
}

/**
 * Take out the captions that were seen, in place. Returns the frames in which there
 * was one and the picture could be restored; in all others nothing was changed.
 * `line`: the height of a line of the text, in pixels.
 */
export async function removeCaptions(strip: Strip, sightings: Sighting[], line: number): Promise<Span[]> {
  const work = new Restorer(strip, line);
  const captions = await work.findCaptions(sightings);
  return work.restore(captions);
}

class Restorer {
  private readonly width: number;
  private readonly height: number;
  private readonly frames: number;
  private readonly frameSize: number;
  /** Wider than half a letter's stroke, and narrower than the gaps in most letters. */
  private readonly reach: number;
  private light = true;
  private readonly lettered = new Map<number, boolean>();

  constructor(
    private readonly strip: Strip,
    private readonly line: number,
  ) {
    this.width = strip.width;
    this.height = strip.height;
    this.frameSize = (this.width * this.height * 3) / 2;
    this.frames = Math.floor(strip.data.length / this.frameSize);
    this.reach = Math.max(2, Math.round(0.16 * line));
  }

  /** The brightness of a frame. */
  private luma(frame: number): Uint8Array {
    const from = frame * this.frameSize;
    return this.strip.data.subarray(from, from + this.width * this.height);
  }

  // --- finding the captions ---------------------------------------------------

  /** From when to when each caption is there, and which pixels its letters are. */
  async findCaptions(sightings: Sighting[]): Promise<Caption[]> {
    const usable = sightings
      .filter((s) => s.frame >= 0 && s.frame < this.frames)
      .sort((a, b) => a.frame - b.frame);
    if (usable.length === 0) return [];
    const areaOf = (s: Sighting): Area => ({
      x0: Math.max(0, Math.floor(s.x0 - 0.3 * this.line)),
      x1: Math.min(this.width, Math.ceil(s.x1 + 0.3 * this.line)),
      y0: Math.max(0, Math.floor(s.y0 - 0.2 * this.line)),
      y1: Math.min(this.height, Math.ceil(s.y1 + 0.2 * this.line)),
    });
    // Light letters, or dark ones? Outlines are the opposite of the letters, so with
    // them it hardly matters which of the two is found: both go.
    const lighter = usable.filter((s) => {
      const [up, down] = [true, false].map((light) => sharpest(this.detail(this.luma(s.frame), areaOf(s), light)));
      return up! >= 0.8 * down!;
    });
    this.light = lighter.length * 2 >= usable.length;

    const captions: Caption[] = [];
    const taken = (frame: number) => captions.some((c) => frame >= c.from && frame < c.to);
    for (const s of usable) {
      if (taken(s.frame)) continue;
      await breathe();
      const caption = this.follow(s.frame, areaOf(s), captions);
      if (caption) captions.push(caption);
    }
    if (captions.length === 0) return [];

    // Short ones can come and go between two looks. They are like the others: in the same
    // place, as bright, and still for at least a few frames.
    const everywhere: Area = {
      x0: Math.min(...usable.map((s) => areaOf(s).x0)),
      x1: Math.max(...usable.map((s) => areaOf(s).x1)),
      y0: Math.min(...usable.map((s) => areaOf(s).y0)),
      y1: Math.max(...usable.map((s) => areaOf(s).y1)),
    };
    const usual = {
      strokes: middle(captions.map((c) => c.strokes.length)),
      level: middle(captions.map((c) => c.level)),
      contrast: middle(captions.map((c) => Math.abs(c.contrast))),
    };
    for (let frame = 1; frame < this.frames; frame += 3) {
      if (taken(frame)) continue;
      await breathe();
      const caption = this.follow(frame, everywhere, captions);
      if (
        caption &&
        caption.to - caption.from >= 4 &&
        caption.strokes.length >= 0.12 * usual.strokes &&
        Math.abs(caption.level - usual.level) < 30 &&
        Math.abs(caption.contrast) > 0.6 * usual.contrast
      ) {
        captions.push(caption);
      }
    }
    return captions.sort((a, b) => a.from - b.from);
  }

  /** The caption that is in an area in this frame, and how long it stays as it is. */
  private follow(frame: number, area: Area, others: Caption[]): Caption | null {
    const luma = this.luma(frame);
    const least = Math.max(25, 0.45 * sharpest(this.detail(luma, area, this.light)));
    const first = this.lettersIn(frame, luma, area, least);
    if (!first) return null;
    const free = (f: number) => f >= 0 && f < this.frames && !others.some((c) => f >= c.from && f < c.to);
    const extent = (letters: Letters): Span => {
      let from = frame;
      while (free(from - 1) && this.shows(letters, from - 1)) from--;
      let to = frame + 1;
      while (free(to) && this.shows(letters, to)) to++;
      return { from, to };
    };
    let span = extent(first);

    // The letters stand still and what is behind them mostly doesn't, so many frames
    // together tell them apart better than one. The reader may have left out some words
    // at either end, so go on from those it did find.
    const row = { ...area, x0: 0, x1: this.width };
    const together = this.lettersIn(frame, this.steadiest(span), row, least, area);
    const letters = together && together.strokes.length > 0.4 * first.strokes.length ? together : first;
    span = extent(letters);

    // A caption that fades is still there while it can be made out. Another one in its place
    // has something in common with it as well, but that doesn't become less and less.
    const fade = (start: number, step: number) => {
      let last = Math.min(1, this.contrastIn(letters, start - step) / letters.contrast);
      for (let n = 0; n <= MAX_FADE; n++) {
        const f = start + n * step;
        const now = free(f) ? this.contrastIn(letters, f) / letters.contrast : 0;
        if (now < GONE) return n;
        if (now > last - 0.02 || now < last - MAX_FADE_STEP) return 0;
        last = now;
      }
      return 0;
    };
    span.from -= fade(span.from - 1, -1);
    span.to += fade(span.to, 1);
    return { ...letters, ...span };
  }

  /** Whether these very letters are in a frame, at full strength. */
  private shows(letters: Letters, frame: number): boolean {
    const contrast = this.contrastIn(letters, frame);
    if (contrast / letters.contrast >= 0.6) return true;
    if (contrast / letters.contrast <= 0 || Math.abs(contrast) < 6) return false;
    // Before something about as bright as they are, they hardly stand out.
    const luma = this.luma(frame);
    let same = 0;
    for (const p of letters.strokes) if (Math.abs(luma[p]! - letters.level) < 25) same++;
    return same >= 0.85 * letters.strokes.length;
  }

  private contrastIn(letters: Letters, frame: number): number {
    const luma = this.luma(frame);
    return average(luma, letters.strokes) - average(luma, letters.beside);
  }

  /**
   * What stays of each pixel over many frames: close to the least of its brightness, or for
   * dark letters the most. Not the very least, or one blurred frame would wipe out a letter.
   */
  private steadiest(span: Span): Uint8Array {
    const looks = some(span).map((f) => this.luma(f));
    const at = Math.floor((this.light ? 0.25 : 0.75) * (looks.length - 1));
    const values = new Uint8Array(looks.length);
    return Uint8Array.from({ length: this.width * this.height }, (_, p) => {
      for (let i = 0; i < looks.length; i++) values[i] = looks[i]![p]!;
      return values.sort()[at]!;
    });
  }

  /**
   * The thin bright (or dark) shapes in an area, that stand out by at least `least`. With
   * `from`, only those that go on from the ones in there. `frame` is for their colour.
   */
  private lettersIn(frame: number, luma: Uint8Array, area: Area, least: number, from?: Area): Letters | null {
    const detail = this.detail(luma, area, this.light);
    const { width: w, height: h } = this;
    const wide = area.x1 - area.x0;
    const all: number[] = [];
    for (let i = 0; i < detail.length; i++) {
      if (detail[i]! >= least) all.push((area.y0 + Math.floor(i / wide)) * w + area.x0 + (i % wide));
    }
    const within = from ? all.filter((p) => p % w >= from.x0 && p % w < from.x1) : all;
    if (within.length < 12) return null;
    // The brightest are letters. Bright things behind them needn't be.
    const shades = Uint8Array.from(within, (p) => (this.light ? luma[p]! : 255 - luma[p]!)).sort();
    const full = shades[Math.floor(0.85 * (shades.length - 1))]!;
    const at = frame * this.frameSize + w * h;
    const colour = (p: number) => {
      const q = at + (Math.floor(p / w) >> 1) * (w / 2) + ((p % w) >> 1);
      return Math.abs(this.strip.data[q]! - GREY) + Math.abs(this.strip.data[q + (w * h) / 4]! - GREY);
    };
    let strokes = all.filter((p) => {
      const shade = this.light ? luma[p]! : 255 - luma[p]!;
      return shade >= full - MAX_PALER || colour(p) >= COLOURFUL;
    });
    if (from) {
      const filled = new Uint8Array(w);
      for (const p of strokes) filled[p % w] = 1;
      const reach = (x: number, step: number) => {
        let end = x;
        for (let gap = 0; gap <= MAX_GAP * this.line; gap++) {
          const next = end + step * (gap + 1);
          if (next < 0 || next >= w) break;
          if (filled[next]) [end, gap] = [next, -1];
        }
        return end;
      };
      const [left, right] = [reach(from.x0, -1), reach(from.x1 - 1, 1)];
      strokes = strokes.filter((p) => p % w >= left && p % w <= right);
    }
    if (strokes.length < 12) return null;
    const far = this.distances(strokes, this.reach + 3);
    const beside: number[] = [];
    // Not right at the edge, which is a mixture of both.
    for (let p = 0; p < far.length; p++) if (far[p]! > 2 && far[p]! <= this.reach + 2) beside.push(p);
    if (beside.length === 0) return null;
    const contrast = average(luma, strokes) - average(luma, beside);
    if (Math.abs(contrast) < 15 || contrast > 0 !== this.light) return null;
    return { strokes: Int32Array.from(strokes), beside: Int32Array.from(beside), contrast, level: average(luma, strokes) };
  }

  /** How much each pixel of an area stands out from what is around it, if it is part of something thin. */
  private detail(luma: Uint8Array, area: Area, light: boolean): Uint8Array {
    const w = area.x1 - area.x0;
    const h = area.y1 - area.y0;
    const part = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = luma[(area.y0 + y) * this.width + area.x0 + x]!;
        part[y * w + x] = light ? v : 255 - v;
      }
    }
    const without = widest(leastAround(part, w, h, this.reach), w, h, this.reach);
    return part.map((v, i) => Math.max(0, v - without[i]!));
  }

  /** How far every pixel is from the nearest of some others, up to `most`. */
  private distances(pixels: ArrayLike<number> & Iterable<number>, most: number): Float32Array {
    const { width: w, height: h } = this;
    const out = new Float32Array(w * h).fill(most + 1);
    for (const p of pixels) out[p] = 0;
    const from = (p: number, q: number, step: number) => {
      if (out[q]! + step < out[p]!) out[p] = out[q]! + step;
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (x > 0) from(p, p - 1, 1);
        if (y > 0) from(p, p - w, 1);
        if (x > 0 && y > 0) from(p, p - w - 1, 1.41);
        if (x < w - 1 && y > 0) from(p, p - w + 1, 1.41);
      }
    }
    for (let y = h - 1; y >= 0; y--) {
      for (let x = w - 1; x >= 0; x--) {
        const p = y * w + x;
        if (x < w - 1) from(p, p + 1, 1);
        if (y < h - 1) from(p, p + w, 1);
        if (x < w - 1 && y < h - 1) from(p, p + w + 1, 1.41);
        if (x > 0 && y < h - 1) from(p, p + w - 1, 1.41);
      }
    }
    return out;
  }

  // --- bringing back the picture ----------------------------------------------

  async restore(captions: Caption[]): Promise<Span[]> {
    const plates = this.platesOf(captions);
    if (plates === "solid") return [];
    const holes: Hole[] = [];
    for (const [i, c] of captions.entries()) {
      await breathe();
      holes.push(this.uncover(c, plates[i] ?? null));
    }
    for (const i of captions.keys()) await this.fill(captions, holes, i);
    return captions.map(({ from, to }) => ({ from, to }));
  }

  /**
   * The plate behind each caption, or null for one without. All captions of a video look
   * the same, so what most have in common is right for all of them.
   */
  private platesOf(captions: Caption[]): (Plate | null)[] | "solid" {
    const found = captions.map((c) => this.plateOf(c));
    const plates = found.filter((p) => p !== null);
    if (plates.length < 0.5 * captions.length) return captions.map(() => null);
    const base = plates.filter((p) => p.base === BLACK).length * 2 >= plates.length ? BLACK : WHITE;
    const alike = plates.filter((p) => p.base === base);
    const through = middle(alike.map((p) => p.through));
    if (through < MIN_SEEN_THROUGH) return "solid";

    const margins = captions.flatMap((c, i) => {
      const plate = found[i];
      if (!plate || plate.base !== base) return [];
      const text = this.boundsOf(c.strokes);
      return [{ x: text.x0 - plate.x0, right: plate.x1 - text.x1, y0: plate.y0, y1: plate.y1 }];
    });
    const usual = {
      beside: middle(margins.flatMap((m) => [m.x, m.right])),
      y0: middle(margins.map((m) => m.y0)),
      y1: middle(margins.map((m) => m.y1)),
    };
    return captions.map((c, i) => {
      const own = found[i];
      const text = this.boundsOf(c.strokes);
      const near = (value: number | undefined, expected: number) =>
        value !== undefined && Math.abs(value - expected) <= 0.25 * this.line ? value : expected;
      // Two lines have a higher plate than one, so only where the text agrees with it.
      const lines = text.y0 >= usual.y0 && text.y1 <= usual.y1;
      return {
        base,
        through,
        x0: Math.max(0, near(own?.x0, Math.round(text.x0 - usual.beside))),
        x1: Math.min(this.width, near(own?.x1, Math.round(text.x1 + usual.beside))),
        y0: lines ? near(own?.y0, usual.y0) : (own?.y0 ?? usual.y0),
        y1: lines ? near(own?.y1, usual.y1) : (own?.y1 ?? usual.y1),
      };
    });
  }

  private boundsOf(pixels: Int32Array): Area {
    const area = { x0: this.width, y0: this.height, x1: 0, y1: 0 };
    for (const p of pixels) {
      const x = p % this.width;
      const y = Math.floor(p / this.width);
      if (x < area.x0) area.x0 = x;
      if (x >= area.x1) area.x1 = x + 1;
      if (y < area.y0) area.y0 = y;
      if (y >= area.y1) area.y1 = y + 1;
    }
    return area;
  }

  /**
   * Find the edges of the plate: lines around the text across which the picture becomes
   * darker (or lighter) by the same share everywhere, whatever is behind.
   */
  private plateOf(caption: Caption): Plate | null {
    const text = this.boundsOf(caption.strokes);
    const { width: w, height: h } = this;
    const looks = some(caption).map((f) => this.luma(f));
    const farthest = Math.round(1.1 * this.line);
    /**
     * `at(d, k)`: the pixel at distance d from the text on one side, k along that side.
     * Compares averages over short stretches, since what is behind has edges of its own.
     */
    const edge = (at: (d: number, k: number) => number | null, length: number, base: number) => {
      const stretch = Math.max(4, Math.min(Math.round(0.6 * this.line), Math.floor(length / 2)));
      let best: { distance: number; through: number; doubt: number } | null = null;
      for (let d = 1; d <= farthest; d++) {
        if (at(d + 1, 0) === null) return best; // the picture ends
        let [oo, oi, ii, n] = [0, 0, 0, 0];
        for (const luma of looks) {
          for (let from = 0; from + stretch <= length; from += stretch) {
            let [o, i] = [0, 0];
            for (let k = from; k < from + stretch; k++) {
              o += luma[at(d + 1, k)!]!;
              i += luma[at(d - 2, k)!]!;
            }
            o = Math.abs(o / stretch - base);
            i = Math.abs(i / stretch - base);
            if (o < 12) continue; // as dark as the plate: tells nothing
            oo += o * o;
            oi += o * i;
            ii += i * i;
            n++;
          }
        }
        if (n < 3 || n < (0.2 * length * looks.length) / stretch) continue;
        const through = oi / oo;
        const misfit = Math.sqrt(Math.max(0, ii - through * oi) / oo); // as a share of the brightness
        if (through > MAX_SEEN_THROUGH || misfit > 0.5 * (1 - through)) continue;
        const doubt = through + 2 * misfit;
        if (!best || doubt < best.doubt - 0.015) best = { distance: d, through, doubt };
      }
      return best;
    };
    const inside = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? y * w + x : null);
    for (const base of [BLACK, WHITE] as const) {
      const above = edge((d, k) => inside(text.x0 + k, text.y0 - d), text.x1 - text.x0, base);
      const below = edge((d, k) => inside(text.x0 + k, text.y1 - 1 + d), text.x1 - text.x0, base);
      if (!above || !below || Math.abs(above.through - below.through) > 0.2) continue;
      const left = edge((d, k) => inside(text.x0 - d, text.y0 + k), text.y1 - text.y0, base);
      const right = edge((d, k) => inside(text.x1 - 1 + d, text.y0 + k), text.y1 - text.y0, base);
      // The left and right are short, and there may be nothing bright enough behind them.
      const beside = left?.distance ?? right?.distance ?? Math.round((above.distance + below.distance) / 2);
      return {
        base,
        through: (above.through + below.through) / 2,
        x0: text.x0 - (left?.distance ?? beside) + 1,
        x1: text.x1 + (right?.distance ?? beside) - 1,
        y0: text.y0 - above.distance + 1,
        y1: text.y1 + below.distance - 1,
      };
    }
    return null;
  }

  /** Undo the plate. Returns what remains to be filled in. */
  private uncover(caption: Caption, plate: Plate | null): Hole {
    const { width: w, height: h } = this;
    const spread = this.spreadOf(caption, plate);
    const far = this.distances(caption.strokes, spread + 1);
    const lost = new Uint8Array(w * h);
    for (let p = 0; p < lost.length; p++) if (far[p]! <= spread) lost[p] = 1;
    if (plate) this.markEdges(lost, plate);
    // A few pixels left over between letters are too few to tell anything by, all the more
    // behind a plate, where compression left little of the picture.
    const few = plate ? 2 : 1;
    const solid = leastAround(lost.map((v) => 1 - v), w, h, few);
    const kept = widest(solid, w, h, few);
    for (let p = 0; p < lost.length; p++) if (!kept[p]) lost[p] = 1;

    // Colour has half the resolution, and that of the letters runs into what is beside them.
    const [cw, ch] = [w / 2, h / 2];
    const lostColour = new Uint8Array(cw * ch);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) if (lost[y * w + x]) lostColour[(y >> 1) * cw + (x >> 1)] = 1;
    }
    const wider = widest(lostColour, cw, ch, 1);
    if (plate) {
      const colourPlate = {
        x0: Math.floor(plate.x0 / 2),
        x1: Math.ceil(plate.x1 / 2),
        y0: Math.floor(plate.y0 / 2),
        y1: Math.ceil(plate.y1 / 2),
      };
      for (let frame = caption.from; frame < caption.to; frame++) {
        const [luma, ...colours] = this.planes(frame);
        const through = this.throughIn(luma, caption, plate, frame);
        clear(luma, w, plate, plate.base, through, lost);
        for (const colour of colours) clear(colour, cw, colourPlate, GREY, through, wider);
      }
    }
    return { lost, lostColour: wider };
  }

  private planes(frame: number): [Uint8Array, Uint8Array, Uint8Array] {
    const from = frame * this.frameSize;
    const size = this.width * this.height;
    const part = (start: number, length: number) => this.strip.data.subarray(from + start, from + start + length);
    return [part(0, size), part(size, size / 4), part(size + size / 4, size / 4)];
  }

  /**
   * Fill in what the letters hid. Where nothing moves, other frames show what is there: the
   * ones just before and after. Everywhere else it is made up from what is around it.
   */
  private async fill(captions: Caption[], holes: Hole[], index: number): Promise<void> {
    const { width: w, height: h } = this;
    const { lost, lostColour } = holes[index]!;
    const caption = captions[index]!;
    const [luma, colour] = [filler(lost, w), filler(lostColour, w / 2)];
    // Also from beyond the captions next to this one, whose letters are in other places.
    const others: { frame: number; lost: Uint8Array }[] = [];
    const add = (frame: number) => {
      if (frame < 0 || frame >= this.frames) return null;
      const there = captions.findIndex((c) => frame >= c.from && frame < c.to);
      if (there < 0 && this.hasLetters(frame, captions)) return null; // one that was overlooked
      others.push({ frame, lost: there < 0 ? new Uint8Array(w * h) : holes[there]!.lost });
      return captions[there];
    };
    // Not the very next frame, where a last trace of a caption that faded may be left.
    const before = add(caption.from - CLEAR);
    if (before) add(before.from - CLEAR);
    const after = add(caption.to - 1 + CLEAR);
    if (after) add(after.to - 1 + CLEAR);

    const bounds = this.boundsOf(Int32Array.from(lost.keys()).filter((p) => lost[p]));
    for (let frame = caption.from; frame < caption.to; frame++) {
      if (frame % 8 === 0) await breathe();
      const seen = this.seenElsewhere(frame, lost, others, bounds);
      const [y, u, v] = this.planes(frame);
      luma(y, seen?.luma);
      colour(u, seen?.colours[0]);
      colour(v, seen?.colours[1]);
    }
  }

  /** Whether there is anything like these captions in a frame. */
  private hasLetters(frame: number, captions: Caption[]): boolean {
    const known = this.lettered.get(frame);
    if (known !== undefined) return known;
    const all = captions.map((c) => this.boundsOf(c.strokes));
    const area = {
      x0: Math.min(...all.map((a) => a.x0)),
      y0: Math.min(...all.map((a) => a.y0)),
      x1: Math.max(...all.map((a) => a.x1)),
      y1: Math.max(...all.map((a) => a.y1)),
    };
    const contrast = middle(captions.map((c) => Math.abs(c.contrast)));
    const found =
      captions.some((c) => this.contrastIn(c, frame) / c.contrast > 0.3) ||
      (this.lettersIn(frame, this.luma(frame), area, 0.3 * contrast)?.strokes.length ?? 0) >
        0.12 * middle(captions.map((c) => c.strokes.length));
    this.lettered.set(frame, found);
    return found;
  }

  /** What other frames show in the place of the lost pixels, as far as nothing has moved there. */
  private seenElsewhere(
    frame: number,
    lost: Uint8Array,
    others: { frame: number; lost: Uint8Array }[],
    { x0, y0, x1, y1 }: Area,
  ): { luma: Seen; colours: [Seen, Seen] } | null {
    if (others.length === 0) return null;
    const { width: w, height: h } = this;
    const reach = Math.max(6, Math.round(0.8 * this.line));
    const area = { x0: Math.max(0, x0 - reach), y0: Math.max(0, y0 - reach), x1: Math.min(w, x1 + reach), y1: Math.min(h, y1 + reach) };
    const [aw, ah] = [area.x1 - area.x0, area.y1 - area.y0];
    const own = this.planes(frame);
    const luma = { values: new Float32Array(w * h), shares: new Float32Array(w * h) };
    const [cw, ch] = [w / 2, h / 2];
    const colours: [Seen, Seen] = [
      { values: new Float32Array(cw * ch), shares: new Float32Array(cw * ch) },
      { values: new Float32Array(cw * ch), shares: new Float32Array(cw * ch) },
    ];
    // Running totals, so that a whole neighbourhood takes four look-ups.
    const sums = new Float64Array((aw + 1) * (ah + 1));
    const counts = new Int32Array((aw + 1) * (ah + 1));
    let any = false;
    for (const other of others) {
      const theirs = this.planes(other.frame);
      for (let y = 0; y < ah; y++) {
        let [sum, count] = [0, 0];
        for (let x = 0; x < aw; x++) {
          const p = (area.y0 + y) * w + area.x0 + x;
          if (!lost[p] && !other.lost[p]) {
            const q = ((area.y0 + y) >> 1) * cw + ((area.x0 + x) >> 1);
            // Dark things are all about as bright: their colours tell them apart.
            sum +=
              Math.abs(own[0][p]! - theirs[0][p]!) +
              Math.abs(own[1][q]! - theirs[1][q]!) +
              Math.abs(own[2][q]! - theirs[2][q]!);
            count++;
          }
          const q = (y + 1) * (aw + 1) + x + 1;
          sums[q] = sums[q - aw - 1]! + sum;
          counts[q] = counts[q - aw - 1]! + count;
        }
      }
      const within = (of: Float64Array | Int32Array, l: number, t: number, r: number, b: number) =>
        of[b * (aw + 1) + r]! - of[t * (aw + 1) + r]! - of[b * (aw + 1) + l]! + of[t * (aw + 1) + l]!;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const p = y * w + x;
          if (!lost[p] || other.lost[p]) continue;
          const [l, t] = [Math.max(0, x - area.x0 - reach), Math.max(0, y - area.y0 - reach)];
          const [r, b] = [Math.min(aw, x - area.x0 + reach + 1), Math.min(ah, y - area.y0 + reach + 1)];
          const count = within(counts, l, t, r, b);
          if (count < 0.08 * (r - l) * (b - t)) continue;
          const share = Math.min(1, 2 - (2 * (within(sums, l, t, r, b) / count)) / SAME);
          if (share <= luma.shares[p]!) continue;
          any = true;
          luma.values[p] = theirs[0][p]!;
          luma.shares[p] = share;
          const q = (y >> 1) * cw + (x >> 1);
          colours.forEach((c, i) => {
            c.values[q] = theirs[i + 1]![q]!;
            c.shares[q] = share;
          });
        }
      }
    }
    return any ? { luma, colours } : null;
  }

  /**
   * How far a letter's outline, shadow and blur reach: until the brightness no longer
   * depends on the distance to it.
   */
  private spreadOf(caption: Caption, plate: Plate | null): number {
    const most = Math.max(3, Math.round(0.35 * this.line));
    // Compression disturbs what is beside a sharp edge, the more so behind a plate.
    const least = plate ? 3 : 2;
    const beyond = most + 5;
    const far = this.distances(caption.strokes, beyond);
    const sums = new Float64Array(beyond);
    const counts = new Float64Array(beyond);
    const { width: w } = this;
    for (const f of some(caption)) {
      const luma = this.luma(f);
      for (let p = 0; p < far.length; p++) {
        const d = Math.round(far[p]!);
        if (d === 0 || d >= sums.length) continue;
        if (plate) {
          const [x, y] = [p % w, Math.floor(p / w)];
          if (x < plate.x0 + 2 || x >= plate.x1 - 2 || y < plate.y0 + 2 || y >= plate.y1 - 2) continue;
        }
        sums[d]! += luma[p]!;
        counts[d]! += 1;
      }
    }
    // A few pixels only tell what is behind them.
    const enoughPixels = 0.15 * Math.max(...counts);
    const at = (d: number) => (counts[d]! > enoughPixels ? sums[d]! / counts[d]! : null);
    // What is behind may get brighter or darker by itself, at a steady rate.
    const [near, last] = [at(beyond - 4), at(beyond - 1)];
    const rate = near !== null && last !== null ? (last - near) / 3 : 0;
    const enough = 0.03 * Math.abs(caption.contrast);
    for (let d = most; d >= 1; d--) {
      const [here, next] = [at(d), at(d + 1)];
      if (here === null || next === null) continue;
      if (Math.abs(next - here - rate) > enough && Math.abs(next - here) > enough) {
        return Math.min(most, Math.max(least, plate ? d + 1 : d + 2));
      }
    }
    return least;
  }

  /** The outermost pixels of a plate are only partly covered, and its corners may be round. */
  private markEdges(lost: Uint8Array, plate: Plate): void {
    const corner = Math.max(2, Math.round(0.22 * this.line));
    for (let y = Math.max(0, plate.y0 - 2); y < Math.min(this.height, plate.y1 + 2); y++) {
      for (let x = Math.max(0, plate.x0 - 2); x < Math.min(this.width, plate.x1 + 2); x++) {
        const dx = Math.min(x - plate.x0, plate.x1 - 1 - x);
        const dy = Math.min(y - plate.y0, plate.y1 - 1 - y);
        if (dx <= 1 || dy <= 1 || dx + dy < corner) lost[y * this.width + x] = 1;
      }
    }
  }

  /** How much shows through the plate in a frame: more, while it fades. */
  private throughIn(luma: Uint8Array, caption: Caption, plate: Plate, frame: number): number {
    const strength = this.contrastIn(caption, frame) / caption.contrast;
    if (strength > 0.85) return plate.through;
    const { width: w } = this;
    const ratios: number[] = [];
    for (const [out, inside] of [[plate.y0 - 2, plate.y0 + 2], [plate.y1 + 1, plate.y1 - 3]] as const) {
      if (out < 0 || out >= this.height) continue;
      for (let x = plate.x0 + 3; x < plate.x1 - 3; x++) {
        const o = Math.abs(luma[out * w + x]! - plate.base);
        if (o >= 20) ratios.push(Math.abs(luma[inside * w + x]! - plate.base) / o);
      }
    }
    return ratios.length > 20 ? Math.min(1, Math.max(plate.through, middle(ratios))) : plate.through;
  }
}

/** This is a lot of work for one thread: let it attend to others now and then. */
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Undo what a plate did to a plane of the picture. */
function clear(plane: Uint8Array, width: number, area: Area, base: number, through: number, lost: Uint8Array): void {
  const undone = Float32Array.from({ length: 256 }, (_, v) => base + (v - base) / through);
  const [w, h] = [area.x1 - area.x0, area.y1 - area.y0];
  const part = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) part[y * w + x] = undone[plane[(area.y0 + y) * width + area.x0 + x]!]!;
  }
  // Bringing out the picture brings out its flaws as well: single pixels that compression got
  // wrong beside the sharp edges of letters, and steps between shades. So take the middle one
  // of each pixel and its neighbours, and then blend it with them.
  const known = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) known[y * w + x] = lost[(area.y0 + y) * width + area.x0 + x] ? 0 : 1;
  }
  const even = new Float32Array(w * h);
  const around = new Float32Array(9);
  for (const last of [false, true]) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (!known[y * w + x]) continue;
        let [n, sum, weight] = [0, 0, 0];
        for (let v = y > 0 ? y - 1 : 0; v <= y + 1 && v < h; v++) {
          for (let u = x > 0 ? x - 1 : 0; u <= x + 1 && u < w; u++) {
            const q = v * w + u;
            if (!known[q]) continue;
            if (last) {
              const share = (u === x ? 2 : 1) * (v === y ? 2 : 1);
              sum += share * even[q]!;
              weight += share;
              continue;
            }
            let k = n++;
            for (; k > 0 && around[k - 1]! > part[q]!; k--) around[k] = around[k - 1]!;
            around[k] = part[q]!;
          }
        }
        if (!last) even[y * w + x] = around[n >> 1]!;
        else plane[(area.y0 + y) * width + area.x0 + x] = Math.max(0, Math.min(255, Math.round(sum / weight)));
      }
    }
  }
}

/** Rounds of averaging, after a good first guess. */
const ROUNDS = 6;

/**
 * Something that fills in the marked pixels of a plane from those around them, as smoothly
 * as can be: each becomes the average of its neighbours. Where it was `seen`, that is used.
 */
function filler(lost: Uint8Array, width: number): (plane: Uint8Array, seen?: Seen) => void {
  const size = lost.length;
  const pixels: number[] = [];
  for (let p = 0; p < size; p++) if (lost[p]) pixels.push(p);
  const neighbours = new Int32Array(4 * pixels.length);
  pixels.forEach((p, i) => {
    neighbours[4 * i] = p % width > 0 ? p - 1 : p;
    neighbours[4 * i + 1] = p % width < width - 1 ? p + 1 : p;
    neighbours[4 * i + 2] = p >= width ? p - width : p;
    neighbours[4 * i + 3] = p < size - width ? p + width : p;
  });
  // The same picture at half the size, and half of that, until there are no holes left.
  const levels = [{ width, height: size / width, values: new Float32Array(size), weights: new Float32Array(size) }];
  for (let top = levels[0]!; top.width > 2 && top.height > 2; levels.push(top)) {
    const [w, h] = [Math.ceil(top.width / 2), Math.ceil(top.height / 2)];
    top = { width: w, height: h, values: new Float32Array(w * h), weights: new Float32Array(w * h) };
  }

  return (plane, seen) => {
    const { values, weights } = levels[0]!;
    values.set(plane);
    weights.fill(1);
    for (const p of pixels) {
      weights[p] = seen ? seen.shares[p]! : 0;
      values[p] = seen ? seen.values[p]! : 0;
    }
    for (let l = 1; l < levels.length; l++) shrink(levels[l - 1]!, levels[l]!);
    for (let l = levels.length - 1; l > 0; l--) enlargeInto(levels[l]!, levels[l - 1]!);

    for (let round = 0; round < ROUNDS; round++) {
      for (let i = 0, k = 0; i < pixels.length; i++, k += 4) {
        const p = pixels[i]!;
        let next = (values[neighbours[k]!]! + values[neighbours[k + 1]!]! + values[neighbours[k + 2]!]! + values[neighbours[k + 3]!]!) / 4;
        if (seen) next += seen.shares[p]! * (seen.values[p]! - next);
        values[p] = next;
      }
    }
    for (const p of pixels) plane[p] = Math.max(0, Math.min(255, Math.round(values[p]!)));
  };
}

interface Level {
  width: number;
  height: number;
  values: Float32Array;
  /** How much is known about each pixel, from 0 to 1. */
  weights: Float32Array;
}

/** Halve a picture, going by what is known of it. */
function shrink(from: Level, to: Level): void {
  for (let y = 0; y < to.height; y++) {
    for (let x = 0; x < to.width; x++) {
      let [sum, weight] = [0, 0];
      for (let v = 2 * y; v < Math.min(2 * y + 2, from.height); v++) {
        for (let u = 2 * x; u < Math.min(2 * x + 2, from.width); u++) {
          const share = from.weights[v * from.width + u]!;
          sum += share * from.values[v * from.width + u]!;
          weight += share;
        }
      }
      to.values[y * to.width + x] = weight > 0 ? sum / weight : 0;
      to.weights[y * to.width + x] = Math.min(1, weight);
    }
  }
}

/** Complete a picture with what a smaller one shows, blended between its pixels. */
function enlargeInto(small: Level, large: Level): void {
  for (let y = 0; y < large.height; y++) {
    const [v, down] = [(y >> 1) * small.width, y % 2 ? small.width : -small.width];
    const below = y % 2 ? (y >> 1) + 1 < small.height : y > 1;
    for (let x = 0; x < large.width; x++) {
      const p = y * large.width + x;
      const known = large.weights[p]!;
      if (known >= 1) continue;
      const u = x >> 1;
      const side = x % 2 ? (u + 1 < small.width ? 1 : 0) : u > 0 ? -1 : 0;
      const q = v + u;
      const r = below ? q + down : q;
      const guess =
        0.5625 * small.values[q]! + 0.1875 * (small.values[q + side]! + small.values[r]!) + 0.0625 * small.values[r + side]!;
      large.values[p] = known * large.values[p]! + (1 - known) * guess;
      large.weights[p] = 1;
    }
  }
}

/** The least value within `reach` pixels of each one, along both sides. */
function leastAround(plane: Uint8Array, width: number, height: number, reach: number): Uint8Array {
  return widest(plane.map((v) => 255 - v), width, height, reach).map((v) => 255 - v);
}

/** The greatest value within `reach` pixels of each one, along both sides. */
function widest(plane: Uint8Array, width: number, height: number, reach: number): Uint8Array {
  const across = new Uint8Array(plane.length);
  const out = new Uint8Array(plane.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let best = 0;
      for (let q = Math.max(0, x - reach); q <= Math.min(width - 1, x + reach); q++) {
        const v = plane[y * width + q]!;
        if (v > best) best = v;
      }
      across[y * width + x] = best;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let q = Math.max(0, y - reach); q <= Math.min(height - 1, y + reach); q++) {
      for (let x = 0; x < width; x++) {
        const v = across[q * width + x]!;
        if (v > out[y * width + x]!) out[y * width + x] = v;
      }
    }
  }
  return out;
}

/** How strongly the sharpest parts stand out: letters, if there are any. */
function sharpest(detail: Uint8Array): number {
  const sorted = Uint8Array.from(detail).sort();
  return sorted[Math.floor(0.95 * (sorted.length - 1))] ?? 0;
}

function some({ from, to }: Span): number[] {
  const n = Math.min(LOOKS, to - from);
  return Array.from({ length: n }, (_, i) => from + Math.floor(((i + 0.5) * (to - from)) / n));
}

const middle = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

function average(plane: Uint8Array, pixels: ArrayLike<number> & Iterable<number>): number {
  let sum = 0;
  for (let i = 0; i < pixels.length; i++) sum += plane[pixels[i]!]!;
  return sum / Math.max(1, pixels.length);
}
