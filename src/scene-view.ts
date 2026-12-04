import { PANE_CENTER_Y, frontSurfaceZ, type Config } from "./config.ts";
import { project, viewProjection } from "./gl.ts";
import { add, cross, normalize, scale, sub, type Vec3 } from "./math.ts";
import type { SceneFrame } from "./scene-worker.ts";
import type { FlightPath } from "./flight.ts";

export type ViewMode = 0 | 1 | 2 | 3;
export type PickPoint = (x: number, y: number, stageOnly?: boolean) => void;
type ScreenPoint = [number, number];
const FIELD_OF_VIEW = 34 * Math.PI / 180;

export interface ViewTransform {
  width: number;
  height: number;
  eye: Vec3;
  vp: Float32Array;
  newConfig: boolean;
  newFrame: boolean;
}

export abstract class SceneView {
  private readonly target: Vec3 = [0, 0.54, -0.035];
  private yaw = .43;
  private pitch = .23;
  private distance = 1.87;
  private dirty = true;
  private lastConfig?: Config;
  private lastFrame?: SceneFrame;
  private lastMode = -1;
  private lastFlight?: FlightPath;
  private drag?: { id: number; x: number; y: number; startX: number; startY: number; moved: boolean; staged: boolean };

  onChange?: () => void;

  constructor(readonly canvas: HTMLCanvasElement, private readonly aim: PickPoint) {
    canvas.addEventListener("pointerdown", event => {
      if (event.button !== 0 || !event.isPrimary) return;
      this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY,
        startX: event.clientX, startY: event.clientY, moved: false, staged: event.shiftKey };
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener("pointermove", event => {
      if (!this.drag || event.pointerId !== this.drag.id) return;
      if (!this.drag.moved && Math.hypot(event.clientX - this.drag.startX, event.clientY - this.drag.startY) < 4) return;
      this.drag.moved = true;
      const x = event.clientX - this.drag.x, y = event.clientY - this.drag.y;
      this.drag.x = event.clientX; this.drag.y = event.clientY;
      this.orbit(-x * .006, y * .006);
    });
    const endDrag = () => { this.drag = undefined; };
    canvas.addEventListener("pointerup", event => {
      if (!this.drag || this.drag.id !== event.pointerId) return;
      if (!this.drag.moved) this.pick(event.clientX, event.clientY, this.drag.staged);
      endDrag();
    });
    canvas.addEventListener("pointercancel", endDrag);
    canvas.addEventListener("lostpointercapture", endDrag);
    canvas.addEventListener("wheel", event => {
      event.preventDefault();
      this.zoom(event.deltaY * .0011);
    }, { passive: false });
    canvas.addEventListener("keydown", event => {
      const actions: Record<string, () => void> = {
        ArrowLeft: () => this.orbit(.08, 0), ArrowRight: () => this.orbit(-.08, 0),
        ArrowUp: () => this.orbit(0, .08), ArrowDown: () => this.orbit(0, -.08),
        "+": () => this.zoom(-.11), "-": () => this.zoom(.11),
      };
      if (!actions[event.key]) return;
      event.preventDefault();
      actions[event.key]();
    });
  }

  private eye(): Vec3 {
    const horizontal = Math.cos(this.pitch) * this.distance;
    return add(this.target, [Math.sin(this.yaw) * horizontal, Math.sin(this.pitch) * this.distance, Math.cos(this.yaw) * horizontal]);
  }
  private orbit(dx: number, dy: number): void {
    this.yaw += dx;
    this.pitch = Math.max(-.17, Math.min(1.48, this.pitch + dy));
    this.dirty = true;
    this.onChange?.();
  }
  private zoom(amount: number): void {
    this.distance = Math.max(.74, Math.min(5.4, this.distance * Math.exp(amount)));
    this.dirty = true;
    this.onChange?.();
  }
  camera(preset: "orbit" | "front"): void {
    this.yaw = preset === "front" ? 0 : .43;
    this.pitch = preset === "front" ? 0 : .23;
    this.distance = 1.87;
    this.dirty = true;
    this.onChange?.();
  }
  private pick(x: number, y: number, stageOnly: boolean): void {
    if (!this.lastConfig) return;
    const rect = this.canvas.getBoundingClientRect();
    const eye = this.eye(), forward = normalize(sub(this.target, eye));
    const right = normalize(cross(forward, [0, 1, 0])), up = cross(right, forward);
    const tangent = Math.tan(FIELD_OF_VIEW / 2);
    const sx = (2 * (x - rect.left) / rect.width - 1) * tangent * rect.width / rect.height;
    const sy = (1 - 2 * (y - rect.top) / rect.height) * tangent;
    const ray = add(add(forward, scale(right, sx)), scale(up, sy));
    if (Math.abs(ray[2]) < 1e-5) return;
    const hit = (frontSurfaceZ(this.lastConfig) - eye[2]) / ray[2];
    if (hit <= 0) return;
    this.aim(eye[0] + hit * ray[0], eye[1] + hit * ray[1] - PANE_CENTER_Y, stageOnly);
  }

  protected abstract paint(config: Config, frame: SceneFrame, mode: ViewMode, view: ViewTransform): void;

  draw(config: Config, frame: SceneFrame, mode: ViewMode, flight?: FlightPath) {
    const dp = Math.min(devicePixelRatio, 1.4);
    const width = Math.round(this.canvas.clientWidth * dp), height = Math.round(this.canvas.clientHeight * dp);
    if (!width || !height) return;
    if (width !== this.canvas.width || height !== this.canvas.height) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.dirty = true;
    }
    const newConfig = this.lastConfig !== config, newFrame = this.lastFrame !== frame;
    const repaint = this.dirty || newFrame || newConfig || mode !== this.lastMode;
    if (!repaint && flight === this.lastFlight) return;
    const eye = this.eye(), vp = viewProjection(eye, this.target, width / height, FIELD_OF_VIEW);
    if (repaint) this.paint(config, frame, mode, { width, height, eye, vp, newConfig, newFrame });
    this.dirty = false;
    this.lastConfig = config;
    this.lastFrame = frame;
    this.lastMode = mode;
    this.lastFlight = flight;
    const screen = (point: Vec3): ScreenPoint => {
      const [x, y] = project(point, vp);
      return [(x + 1) * this.canvas.clientWidth / 2, (1 - y) * this.canvas.clientHeight / 2];
    };
    return { mark: screen([config.aimX, PANE_CENTER_Y + config.aimY, frontSurfaceZ(config)]),
      flight: flight && { start: screen(flight.start), end: screen(flight.end), target: screen(flight.target) } };
  }
}
