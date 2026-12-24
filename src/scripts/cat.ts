// The cat on the HoverCat page. It behaves the way the app's cat does on a Mac, with the page
// standing in for the desktop: it walks along the top edge of things, sits, washes, naps, hops
// to another edge when the one it is on scrolls away, wakes when it is petted, and falls to
// the nearest edge when it is picked up and dropped.
//
// An "edge" is any element with data-ledge. data-ledge="text" means the first line of the
// element's text rather than its box, and data-ledge-drop (in em) lowers the edge from the top
// of the line box to the top of the letters.
//
// One cat roams the whole page. The little desktop further down (an element with
// data-cat-scene) has cats of its own: each is another startCat() rooted in the scene, given a
// coat and a home edge, and it keeps to the scene's edges while the page's cat keeps off them.
//
// The art is the app's own: one 8x4 sheet of 32px cells per coat (src/assets/hovercat/, copied
// from the HoverCat repo, where art/make_cat.py draws them).

const CELL = 32;
type Frame = readonly [col: number, row: number];
const FRAMES = {
  idle: [[0, 0]],
  alert: [[1, 0]],
  yawn: [[2, 0]],
  sleep: [[3, 0], [4, 0]],
  wash: [[5, 0], [6, 0], [7, 0]],
  cheer: [[0, 1], [1, 1]],
  blink: [[6, 1]],
  walkRight: [[0, 2], [1, 2]],
  walkLeft: [[2, 2], [3, 2]],
  leapRight: [[0, 3], [1, 3]],
  leapLeft: [[2, 3], [3, 3]],
} as const satisfies Record<string, readonly Frame[]>;
export type Pose = keyof typeof FRAMES;

type Ledge = { el: HTMLElement; x1: number; x2: number; y: number };
type Mode = 'sit' | 'walk' | 'wash' | 'yawn' | 'sleep' | 'alert' | 'cheer' | 'jump' | 'fall' | 'drag';

const WALK = 70; // px a second
const GRAVITY = 2600; // px a second, each second
const rand = (a: number, b: number) => a + Math.random() * (b - a);

export type CatOptions = {
  /** This cat's own sheet. Without one it wears the page's --sheet, the coat picked above. */
  sheet?: string;
  /** What a screen reader calls it. */
  name?: string;
  /** The edge it starts on, and how far along it (0 to 1). Without one it drops onto the first edge. */
  start?: HTMLElement;
  at?: number;
  /** Stays on the edge it is on instead of hopping to others, unless it is carried off. */
  home?: boolean;
  /** The stretch of its starting edge it keeps to (0 to 1 each), so two cats can share one edge. */
  span?: [number, number];
  /** How it is drawn when the visitor has asked for less motion. */
  rest?: Pose;
  /** Starts out asleep, so there is a sleeping cat to wake as soon as the page is up. */
  asleep?: boolean;
};

export function startCat(root: HTMLElement, opts: CatOptions = {}) {
  const layer = document.createElement('div');
  layer.className = 'hc-catlayer';
  if (opts.sheet) layer.style.setProperty('--sheet', `url("${opts.sheet}")`);
  // The scene this cat belongs to, or null for the cat that has the whole page.
  const scene = root.closest('[data-cat-scene]');
  // The sprite is a 32px cell with air around the cat, so the part that takes a click or a
  // drag is a smaller button inside it, and the page under the air stays clickable.
  const sprite = document.createElement('div');
  sprite.className = 'hc-cat';
  const cat = document.createElement('button');
  cat.type = 'button';
  cat.className = 'hc-cat__hit';
  cat.setAttribute('aria-label', opts.name ? `Pet ${opts.name}` : 'Pet the cat');
  sprite.appendChild(cat);
  layer.appendChild(sprite);
  root.appendChild(layer);

  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let size = sprite.offsetWidth || 96;
  const px = () => size / CELL;

  // Where the cat is: the middle of its feet, in the root's own coordinates.
  let x = 0;
  let y = 0;
  let ledge: Ledge | null = null;
  let mode: Mode = 'sit';
  let pose: Pose = 'idle';
  let since = 0; // seconds in this mode
  let until = 2; // when to think again
  let target = 0; // walk: where to
  let vy = 0;
  let jump: { x0: number; y0: number; x1: number; y1: number; lift: number; time: number; to: Ledge } | null = null;
  let awake = 0; // things done since the last nap
  let scrolledAt = 0;
  let pets = 0;
  // Woken from a nap by a tap: it looks about for a moment, then yawns and goes back to sleep.
  let dozing = false;

  // ---------------------------------------------------------------- edges
  const navHeight = () => (document.getElementById('nav')?.offsetHeight ?? 64) + 6;
  function measure(el: HTMLElement, base = root.getBoundingClientRect()): Ledge | null {
    let r: DOMRect | undefined;
    if (el.dataset.ledge === 'text') {
      const range = document.createRange();
      range.selectNodeContents(el);
      r = range.getClientRects()[0];
    }
    r ??= el.getBoundingClientRect();
    if (r.width < size * 0.9 || r.height === 0) return null;
    const drop = Number(el.dataset.ledgeDrop ?? 0) * parseFloat(getComputedStyle(el).fontSize);
    return { el, x1: r.left - base.left, x2: r.right - base.left, y: r.top - base.top + drop };
  }
  function ledges(): Ledge[] {
    const base = root.getBoundingClientRect();
    return [...root.querySelectorAll<HTMLElement>('[data-ledge]')].filter((el) => el.closest('[data-cat-scene]') === scene).flatMap((el) => measure(el, base) ?? []);
  }
  /** Is this height (in root coordinates) on screen, with room for the cat above it? */
  function onScreen(top: number) {
    const v = top + root.getBoundingClientRect().top;
    return v - size > navHeight() && v < innerHeight - 4;
  }
  const half = () => size * 0.34;
  /** Where on an edge this cat may stand: all of it, or its own stretch of the edge it started on. */
  const reach = (l: Ledge): [number, number] => {
    const mine = opts.span && l.el === opts.start ? opts.span : [0, 1];
    const lo = l.x1 + (l.x2 - l.x1) * mine[0] + half();
    return [lo, Math.max(lo, l.x1 + (l.x2 - l.x1) * mine[1] - half())];
  };
  const clampTo = (l: Ledge, at: number) => Math.min(Math.max(at, reach(l)[0]), reach(l)[1]);

  // ---------------------------------------------------------------- drawing
  let shown = '';
  function draw(now: number) {
    const frames = FRAMES[pose];
    const speed = pose === 'sleep' ? 700 : pose === 'wash' ? 230 : pose === 'cheer' ? 260 : 170;
    const [col, row] = frames[Math.floor(now / speed) % frames.length];
    const at = `${-col * size}px ${-row * size}px`;
    if (at !== shown) sprite.style.backgroundPosition = shown = at;
    // Whole pixels of the art, so the cat never blurs between two of them.
    const step = px();
    const left = Math.round((x - size / 2) / step) * step;
    const top = Math.round((y - size + step) / step) * step;
    sprite.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }

  function be(next: Mode, forSeconds = 0, as?: Pose) {
    mode = next;
    since = 0;
    until = forSeconds;
    if (as) pose = as;
  }
  const sit = (forSeconds = rand(1.6, 4.2)) => be('sit', forSeconds, 'idle');

  // ---------------------------------------------------------------- moves
  function hopTo(to: Ledge, at = rand(to.x1, to.x2)) {
    const x1 = clampTo(to, at);
    const far = Math.hypot(x1 - x, to.y - y);
    jump = { x0: x, y0: y, x1, y1: to.y, lift: Math.min(220, 60 + far * 0.18), time: Math.min(1.15, 0.42 + far / 1100), to };
    ledge = null;
    be('jump', jump.time, x1 >= x ? 'leapRight' : 'leapLeft');
  }
  function drop() {
    ledge = null;
    vy = 0;
    be('fall', 0, 'alert');
  }
  function heart() {
    const h = document.createElement('span');
    h.className = 'hc-heart';
    h.style.left = `${x - px() * 4 + rand(-10, 10)}px`;
    h.style.top = `${y - size - px() * 2}px`;
    h.addEventListener('animationend', () => h.remove());
    layer.appendChild(h);
  }
  function pet() {
    pets += 1;
    heart();
    // With motion turned down nothing redraws on its own, so the look of surprise is drawn by hand.
    if (still) {
      pose = 'alert';
      draw(0);
      setTimeout(() => {
        pose = opts.rest ?? 'idle';
        draw(0);
      }, 900);
      return;
    }
    if (mode === 'jump' || mode === 'fall') return;
    if (mode === 'sleep' || mode === 'yawn') dozing = true;
    awake = 0;
    be('alert', 0.9, 'alert');
  }

  /** What to do next, once the cat has sat for a while. */
  function think() {
    const all = ledges();
    // A cat with a home only looks for another edge when it has none: after a fall to the floor.
    if (opts.home) {
      if (!ledge) {
        const near = all.sort((a, b) => Math.hypot((a.x1 + a.x2) / 2 - x, a.y - y) - Math.hypot((b.x1 + b.x2) / 2 - x, b.y - y))[0];
        return near ? hopTo(near, x) : sit();
      }
    } else {
      const others = all.filter((l) => l.el !== ledge?.el && onScreen(l.y));
      // Off the screen, or on the floor after a fall: go and find somewhere better to sit.
      if (!ledge || !onScreen(y)) {
        const best = others.sort((a, b) => Math.abs(a.y - y) - Math.abs(b.y - y))[0];
        return best ? hopTo(best) : sit();
      }
    }
    const others = opts.home ? [] : all.filter((l) => l.el !== ledge?.el && onScreen(l.y));
    awake += 1;
    const roll = Math.random();
    if (roll < 0.46) {
      target = rand(...reach(ledge));
      if (Math.abs(target - x) < size * 0.6) return sit(rand(0.8, 1.6));
      return be('walk', 0, target > x ? 'walkRight' : 'walkLeft');
    }
    if (roll < 0.64 && others.length) return hopTo(others[Math.floor(Math.random() * others.length)]);
    // A cat with a home naps often, as the app's does on a window it has settled on.
    if (opts.home && awake > 2 && roll >= 0.66) return be('yawn', 1.1, 'yawn');
    if (roll < 0.8) return be('wash', rand(1.8, 3.2), 'wash');
    if (awake > 4 && roll < 0.95) return be('yawn', 1.1, 'yawn');
    return sit();
  }

  function tick(dt: number, now: number) {
    since += dt;

    // An edge can move under the cat (a question opens above it, the window is resized).
    // The cat goes with it, the way the app's cat rides a window that is dragged.
    if (ledge && mode !== 'jump' && mode !== 'fall' && mode !== 'drag') {
      const again = measure(ledge.el);
      if (!again) drop();
      else {
        ledge = again;
        y = again.y;
        if (mode !== 'walk') x = clampTo(again, x);
      }
    }
    // Scrolled out of sight: wake up and come along, a moment after the page settles.
    if (!opts.home && (mode === 'sit' || mode === 'sleep' || mode === 'wash') && !onScreen(y) && now - scrolledAt > 450 && now - scrolledAt < 4000) return think();

    switch (mode) {
      case 'sit':
        pose = since % 3.4 > 3.25 ? 'blink' : 'idle';
        if (since > until) {
          if (dozing) {
            dozing = false;
            be('yawn', 1.1, 'yawn');
          } else think();
        }
        break;
      case 'walk': {
        const dir = Math.sign(target - x);
        x += dir * WALK * dt;
        if (!ledge || dir === 0 || (target - x) * dir <= 0) {
          x = target;
          sit();
        }
        break;
      }
      case 'wash':
      case 'alert':
      case 'cheer':
        // A cat that was woken stays up a few seconds, long enough to see it was you.
        if (since > until) sit(dozing ? rand(2.2, 3.6) : undefined);
        break;
      case 'yawn':
        if (since > until) be('sleep', rand(9, 18), 'sleep');
        break;
      case 'sleep':
        if (since > until) {
          awake = 0;
          be('alert', 0.7, 'alert');
        }
        break;
      case 'jump': {
        if (!jump) return sit();
        const p = Math.min(1, since / jump.time);
        // The edge may have moved while the cat was in the air: land where it is now.
        const to = measure(jump.to.el) ?? jump.to;
        const yEnd = to.y;
        x = jump.x0 + (jump.x1 - jump.x0) * p;
        y = jump.y0 + (yEnd - jump.y0) * p - jump.lift * 4 * p * (1 - p);
        if (p >= 1) {
          ledge = to;
          x = clampTo(to, x);
          y = to.y;
          jump = null;
          sit(rand(0.8, 2));
        }
        break;
      }
      case 'fall': {
        const before = y;
        vy += GRAVITY * dt;
        y += vy * dt;
        const under = ledges()
          .filter((l) => x > l.x1 - half() && x < l.x2 + half() && l.y >= before - 1 && l.y <= y)
          .sort((a, b) => a.y - b.y)[0];
        // With nothing underneath, the bottom of the window is the floor, as it is on a Mac.
        const base = root.getBoundingClientRect();
        const floor = Math.min(root.offsetHeight - 2, Math.max(innerHeight - base.top - 2, before));
        if (under) {
          ledge = under;
          y = under.y;
          x = clampTo(under, x);
          sit(rand(0.6, 1.4));
        } else if (y >= floor) {
          y = floor;
          sit(rand(0.9, 1.6));
        }
        break;
      }
      case 'drag':
        break;
    }
  }

  // ---------------------------------------------------------------- hands
  let grab: { id: number; dx: number; dy: number; sx: number; sy: number; moved: boolean } | null = null;
  const local = (e: PointerEvent) => {
    const base = root.getBoundingClientRect();
    return { px: e.clientX - base.left, py: e.clientY - base.top };
  };
  cat.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const { px: gx, py: gy } = local(e);
    grab = { id: e.pointerId, dx: x - gx, dy: y - gy, sx: e.clientX, sy: e.clientY, moved: false };
    // So the drag carries on when the pointer leaves the cat. A pointer that is already gone
    // cannot be captured, and that must not stop the pet.
    try {
      cat.setPointerCapture(e.pointerId);
    } catch {}
  });
  cat.addEventListener('pointermove', (e) => {
    if (!grab || e.pointerId !== grab.id) return;
    if (!grab.moved && Math.hypot(e.clientX - grab.sx, e.clientY - grab.sy) < 7) return;
    if (still) return;
    if (!grab.moved) {
      grab.moved = true;
      ledge = null;
      jump = null;
      be('drag', 0, 'alert');
      sprite.classList.add('is-held');
    }
    const { px: gx, py: gy } = local(e);
    x = Math.min(Math.max(gx + grab.dx, size / 2), root.offsetWidth - size / 2);
    y = Math.min(Math.max(gy + grab.dy, size), root.offsetHeight);
  });
  const release = (e: PointerEvent) => {
    if (!grab || e.pointerId !== grab.id) return;
    const moved = grab.moved;
    grab = null;
    sprite.classList.remove('is-held');
    if (moved) drop();
  };
  cat.addEventListener('pointerup', release);
  cat.addEventListener('pointercancel', release);
  // A click is a pet. It also fires after a drag, which is not one.
  let dragged = false;
  cat.addEventListener('pointerdown', () => (dragged = false));
  cat.addEventListener('pointermove', () => grab?.moved && (dragged = true));
  cat.addEventListener('click', () => {
    if (!dragged) pet();
  });
  addEventListener('scroll', () => (scrolledAt = performance.now()), { passive: true });
  addEventListener('resize', () => {
    size = sprite.offsetWidth || size;
    if (ledge) {
      const again = measure(ledge.el);
      if (again) {
        ledge = again;
        y = again.y;
        x = clampTo(again, x);
      }
    }
    if (still) draw(0);
  });

  // ---------------------------------------------------------------- start
  function place() {
    size = sprite.offsetWidth || size;
    const first = (opts.start && measure(opts.start)) || ledges()[0];
    if (!first) return false;
    x = clampTo(first, first.x1 + (first.x2 - first.x1) * (opts.at ?? 0.82));
    if (still || opts.start) {
      // Already sitting where it belongs.
      ledge = first;
      y = first.y;
      if (still) pose = opts.rest ?? 'idle';
      else if (opts.asleep) be('sleep', rand(7, 13), 'sleep');
      else sit(rand(0.4, 2.4));
      draw(0);
    } else {
      // Dropped in from above the page, onto the headline.
      y = first.y - Math.min(innerHeight, 520);
      drop();
    }
    sprite.classList.add('is-here');
    return true;
  }

  // A scene's cats rest while their scene is off the screen.
  let watched = true;
  if (scene && 'IntersectionObserver' in window) {
    new IntersectionObserver((seen) => (watched = seen[seen.length - 1].isIntersecting), { rootMargin: '200px' }).observe(root);
  }
  let last = 0;
  function loop(now: number) {
    const dt = Math.min(0.05, (now - last) / 1000 || 0);
    last = now;
    if (watched) {
      tick(dt, now);
      draw(now);
    }
    requestAnimationFrame(loop);
  }
  // The headline's place depends on its typeface, so wait for it before finding the edge.
  (document.fonts?.ready ?? Promise.resolve()).then(() => {
    if (!place()) return;
    if (!still) requestAnimationFrame((t) => ((last = t), loop(t)));
  });

  return {
    /** Swap the coat: the same cat, wearing another sheet. */
    wear(nextSheet: string) {
      // Every sprite on the page reads --sheet, so the drawings change coat with the cat.
      root.style.setProperty('--sheet', `url("${nextSheet}")`);
      if (!still && mode !== 'jump' && mode !== 'fall' && mode !== 'drag') be('alert', 0.7, 'alert');
    },
    /** A small celebration, and a hop over to `el` if it is an edge on screen. */
    cheer(el?: HTMLElement | null) {
      for (let i = 0; i < 4; i += 1) setTimeout(heart, i * 160);
      if (still) return;
      const to = el && measure(el);
      if (to && onScreen(to.y)) return hopTo(to, (to.x1 + to.x2) / 2);
      if (mode !== 'jump' && mode !== 'fall' && mode !== 'drag') be('cheer', 2.2, 'cheer');
    },
    pets: () => pets,
  };
}
