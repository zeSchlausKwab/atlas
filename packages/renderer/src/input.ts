export interface InputActions {
  pan(dx: number, dy: number): void;
  orbit(dx: number, dy: number): void;
  zoom(delta: number, x: number, y: number): void;
  /** Optional smooth animated zoom handler (used by double-click & keyboard +/-). */
  smoothZoom?(delta: number, x: number, y: number): void;
  click(x: number, y: number): void;
  command(command: "finish" | "choose" | "cancel" | "reset"): void;
}

interface TouchPoint {
  x: number;
  y: number;
}
interface TouchPair {
  x: number;
  y: number;
  distance: number;
  angle: number;
  ax: number;
  ay: number;
  bx: number;
  by: number;
}
interface TouchGesture {
  startDist: number;
  startAngle: number;
  startMidX: number;
  startMidY: number;
  startA: TouchPoint;
  startB: TouchPoint;
  rotating: boolean;
  tilting: boolean;
}
interface VelocitySample {
  dx: number;
  dy: number;
  t: number;
}

function prefersReducedMotion() {
  return (
    typeof matchMedia === "function" &&
    matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function wrapAngleDelta(delta: number) {
  if (delta > Math.PI) return delta - 2 * Math.PI;
  if (delta < -Math.PI) return delta + 2 * Math.PI;
  return delta;
}

/** Normalizes pointer, touch (pinch/rotate/tilt), double-click, trackpad, inertia and keyboard gestures. */
export class MapInput {
  private abort = new AbortController();
  private touches = new Map<number, TouchPoint>();
  private touchGesture?: TouchGesture;
  private inertiaFrame = 0;
  private samples: VelocitySample[] = [];
  private drag?: {
    mode: "pan" | "orbit";
    id: number;
    x: number;
    y: number;
    startX: number;
    startY: number;
    moved: boolean;
  };

  constructor(
    private canvas: HTMLCanvasElement,
    private actions: InputActions,
  ) {
    const options = { signal: this.abort.signal };
    canvas.addEventListener(
      "pointerdown",
      (event) => {
        this.stopInertia();
        if (event.pointerType === "touch") {
          if (this.touches.size >= 2) return;
          event.preventDefault();
          this.touches.set(event.pointerId, {
            x: event.clientX,
            y: event.clientY,
          });
          canvas.setPointerCapture(event.pointerId);
          if (this.touches.size === 2) {
            this.drag = undefined;
            this.samples = [];
            const pair = this.touchPair()!;
            this.touchGesture = {
              startDist: Math.max(1, pair.distance),
              startAngle: pair.angle,
              startMidX: pair.x,
              startMidY: pair.y,
              startA: { x: pair.ax, y: pair.ay },
              startB: { x: pair.bx, y: pair.by },
              rotating: false,
              tilting: false,
            };
            return;
          }
        }
        if (this.drag || ![0, 2].includes(event.button)) return;
        event.preventDefault();
        canvas.focus({ preventScroll: true });
        this.samples = [];
        this.drag = {
          mode:
            event.button === 2 || event.metaKey || event.ctrlKey
              ? "orbit"
              : "pan",
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          startX: event.clientX,
          startY: event.clientY,
          moved: false,
        };
        canvas.setPointerCapture(event.pointerId);
      },
      options,
    );

    canvas.addEventListener(
      "pointermove",
      (event) => {
        if (this.touches.has(event.pointerId)) {
          const before = this.touchPair();
          this.touches.set(event.pointerId, {
            x: event.clientX,
            y: event.clientY,
          });
          const after = this.touchPair();
          if (before && after) {
            event.preventDefault();
            const g =
              (this.touchGesture ??= {
                startDist: Math.max(1, before.distance),
                startAngle: before.angle,
                startMidX: before.x,
                startMidY: before.y,
                startA: { x: before.ax, y: before.ay },
                startB: { x: before.bx, y: before.by },
                rotating: false,
                tilting: false,
              });
            const dxMid = after.x - before.x;
            const dyMid = after.y - before.y;
            const dAngle = wrapAngleDelta(after.angle - before.angle);
            const netDyA = after.ay - g.startA.y;
            const netDyB = after.by - g.startB.y;
            const netDxA = after.ax - g.startA.x;
            const netDxB = after.bx - g.startB.x;
            const netDxMid = after.x - g.startMidX;
            const netDyMid = after.y - g.startMidY;
            const totalAngle = Math.abs(wrapAngleDelta(after.angle - g.startAngle));
            const totalPinch = Math.abs(
              Math.log2(Math.max(1, after.distance) / g.startDist),
            );
            const distDelta =
              before.distance > 0 && after.distance > 0
                ? Math.log2(after.distance / before.distance)
                : 0;

            // Detect deliberate two-finger vertical parallel drag -> tilt pitch
            // (robust to sequential per-pointer pointermove events).
            if (
              !g.tilting &&
              !g.rotating &&
              netDyA * netDyB > 0 &&
              Math.min(Math.abs(netDyA), Math.abs(netDyB)) >= 12 &&
              Math.abs(netDyMid) > Math.abs(netDxMid) * 1.25 &&
              totalPinch < 0.18 &&
              totalAngle < 0.25
            ) {
              g.tilting = true;
            }

            // Detect deliberate two-finger twist -> rotate bearing, ignoring
            // transient angle shift when only one finger moved purely vertically.
            const singleVerticalStep =
              (Math.abs(netDxA) < 2 && Math.abs(netDxB) < 2) &&
              (Math.abs(netDyA) < 2 || Math.abs(netDyB) < 2);
            if (!g.tilting && !g.rotating && !singleVerticalStep && totalAngle >= 0.14) {
              g.rotating = true;
            }

            if (g.tilting) {
              actions.orbit(0, dyMid);
              return;
            }

            actions.pan(dxMid, dyMid);
            if (before.distance > 0 && after.distance > 0) {
              const box = canvas.getBoundingClientRect();
              actions.zoom(
                distDelta,
                after.x - box.left - box.width / 2,
                after.y - box.top - box.height / 2,
              );
            }
            if (g.rotating && Math.abs(dAngle) > 1e-5) {
              const deg = (dAngle * 180) / Math.PI;
              // Orbit applies bearing += dx * 0.3; clockwise screen twist decreases bearing.
              actions.orbit(-deg / 0.3, 0);
            }
            return;
          }
        }
        const d = this.drag;
        if (!d || d.id !== event.pointerId) return;
        if (Math.hypot(event.clientX - d.startX, event.clientY - d.startY) > 5)
          d.moved = true;
        if (!d.moved) return;
        const dx = event.clientX - d.x;
        const dy = event.clientY - d.y;
        actions[d.mode](dx, dy);
        d.x = event.clientX;
        d.y = event.clientY;
        if (d.mode === "pan") {
          const now = performance.now();
          this.samples.push({ dx, dy, t: now });
          while (this.samples.length > 8 || (this.samples[0] && now - this.samples[0].t > 100)) {
            this.samples.shift();
          }
        }
      },
      options,
    );

    canvas.addEventListener(
      "pointerup",
      (event) => {
        if (this.touches.delete(event.pointerId) && this.touches.size) {
          this.touchGesture = undefined;
          this.resumeTouchPan();
          return;
        }
        this.touchGesture = undefined;
        const d = this.drag;
        if (!d || d.id !== event.pointerId) return;
        this.drag = undefined;
        if (d.mode === "pan" && !d.moved) {
          const box = canvas.getBoundingClientRect();
          actions.click(event.clientX - box.left, event.clientY - box.top);
        } else if (d.mode === "pan" && d.moved) {
          this.startInertia();
        }
      },
      options,
    );

    for (const name of ["pointercancel", "lostpointercapture"])
      canvas.addEventListener(
        name,
        (event) => {
          const id = (event as PointerEvent).pointerId;
          if (this.touches.delete(id)) {
            this.touchGesture = undefined;
            this.resumeTouchPan();
          }
          if (this.drag?.id === id) {
            this.drag = undefined;
            this.samples = [];
          }
        },
        options,
      );

    canvas.addEventListener(
      "dblclick",
      (event) => {
        event.preventDefault();
        this.stopInertia();
        const box = canvas.getBoundingClientRect();
        const x = event.clientX - box.left - box.width / 2;
        const y = event.clientY - box.top - box.height / 2;
        const delta = event.shiftKey ? -1 : 1;
        if (actions.smoothZoom) actions.smoothZoom(delta, x, y);
        else actions.zoom(delta, x, y);
      },
      options,
    );

    canvas.addEventListener("contextmenu", (e) => e.preventDefault(), options);

    canvas.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        this.stopInertia();
        const unit =
          event.deltaMode === 1
            ? 16
            : event.deltaMode === 2
              ? canvas.clientHeight
              : 1;
        if (event.metaKey) {
          actions.orbit(event.deltaX * unit, event.deltaY * unit);
          return;
        }
        const box = canvas.getBoundingClientRect();
        actions.zoom(
          -event.deltaY * unit * 0.002,
          event.clientX - box.left - box.width / 2,
          event.clientY - box.top - box.height / 2,
        );
      },
      { ...options, passive: false },
    );

    canvas.addEventListener(
      "keydown",
      (event) => {
        const shifts: Record<string, [number, number]> = {
          ArrowLeft: [-80, 0],
          ArrowRight: [80, 0],
          ArrowUp: [0, -80],
          ArrowDown: [0, 80],
        };
        const commands: Record<
          string,
          "finish" | "choose" | "cancel" | "reset"
        > = {
          Enter: "finish",
          " ": "choose",
          Escape: "cancel",
          r: "reset",
          R: "reset",
        };
        const shift = shifts[event.key],
          command = commands[event.key],
          modified = event.metaKey || event.ctrlKey || event.altKey;
        if (command) {
          if ((event.key === "r" || event.key === "R") && modified) return;
          event.preventDefault();
          this.stopInertia();
          actions.command(command);
        } else if (shift) {
          event.preventDefault();
          this.stopInertia();
          if (event.metaKey || event.ctrlKey || event.shiftKey)
            actions.orbit(shift[0] / 4, shift[1] / 4);
          else actions.pan(-shift[0], -shift[1]);
        } else if (["+", "=", "-"].includes(event.key) && !modified) {
          event.preventDefault();
          this.stopInertia();
          const delta = event.key === "-" ? -1 : 1;
          if (actions.smoothZoom) actions.smoothZoom(delta, 0, 0);
          else actions.zoom(delta, 0, 0);
        }
      },
      options,
    );
  }

  private startInertia() {
    if (
      prefersReducedMotion() ||
      typeof requestAnimationFrame !== "function" ||
      this.samples.length < 2
    ) {
      this.samples = [];
      return;
    }
    const now = performance.now();
    const recent = this.samples.filter((s) => now - s.t <= 90);
    this.samples = [];
    if (recent.length < 2) return;
    const dt = recent.at(-1)!.t - recent[0]!.t;
    if (dt < 4) return;
    let totalX = 0,
      totalY = 0;
    for (let i = 1; i < recent.length; i++) {
      totalX += recent[i]!.dx;
      totalY += recent[i]!.dy;
    }
    let vx = totalX / dt;
    let vy = totalY / dt;
    const speed = Math.hypot(vx, vy);
    if (speed < 0.15) return;
    const maxSpeed = 3.5;
    if (speed > maxSpeed) {
      vx = (vx / speed) * maxSpeed;
      vy = (vy / speed) * maxSpeed;
    }
    let last = now;
    const step = (ts: number) => {
      const frameDt = Math.min(32, Math.max(1, ts - last));
      last = ts;
      const decay = Math.exp(-frameDt / 140);
      vx *= decay;
      vy *= decay;
      if (Math.hypot(vx, vy) < 0.02) {
        this.inertiaFrame = 0;
        return;
      }
      this.actions.pan(vx * frameDt, vy * frameDt);
      this.inertiaFrame = requestAnimationFrame(step);
    };
    this.inertiaFrame = requestAnimationFrame(step);
  }

  private stopInertia() {
    if (this.inertiaFrame && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.inertiaFrame);
    }
    this.inertiaFrame = 0;
    this.samples = [];
  }

  private touchPair(): TouchPair | undefined {
    if (this.touches.size !== 2) return undefined;
    const [a, b] = [...this.touches.values()];
    return {
      x: (a!.x + b!.x) / 2,
      y: (a!.y + b!.y) / 2,
      distance: Math.hypot(b!.x - a!.x, b!.y - a!.y),
      angle: Math.atan2(b!.y - a!.y, b!.x - a!.x),
      ax: a!.x,
      ay: a!.y,
      bx: b!.x,
      by: b!.y,
    };
  }

  private resumeTouchPan() {
    const remaining = this.touches.entries().next().value;
    this.drag = remaining
      ? {
          mode: "pan",
          id: remaining[0],
          x: remaining[1].x,
          y: remaining[1].y,
          startX: remaining[1].x,
          startY: remaining[1].y,
          moved: true,
        }
      : undefined;
  }

  destroy() {
    this.stopInertia();
    this.abort.abort();
    this.drag = undefined;
    this.touchGesture = undefined;
    this.touches.clear();
  }
}
