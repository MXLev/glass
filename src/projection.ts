import { DECK_Y, PANE_CENTER_Y, type Config } from "./config.ts";
import type { SceneFrame } from "./scene-worker.ts";
import { SceneView, type ViewMode, type ViewTransform } from "./scene-view.ts";
import { room } from "./viewport.ts";

type Projected = [number, number, number];
interface Face {
  a: Projected;
  b: Projected;
  c: Projected;
  depth: number;
  fill: string;
}
interface CrackStroke {
  a: Projected;
  b: Projected;
  depth: number;
  stroke: string;
}

function glassColor(mode: ViewMode, stress: number, hue: number, wall: number, light: number, cosine: number, opticalStack: boolean): string {
  if (wall > 1.5 && opticalStack) return "rgba(150,192,180,.06)";
  if (wall > 1.5) return "hsl(173 33% " + (light * 36) + "%)";
  if (mode === 1) {
    const level = Math.max(0, Math.min(1, stress / 90));
    const stops = [[22, 40, 61], [41, 161, 158], [255, 99, 41]];
    const index = level < 0.5 ? 0 : 1, weight = 2 * level - index;
    return "rgb(" + stops[index].map((v, i) => Math.round((v + weight * (stops[index + 1][i] - v)) * light)).join(" ") + ")";
  }
  if (mode === 2) return wall ? "#4b7972" : "#203a3d";
  if (mode === 3) return "hsl(" + hue * 360 + " 38% " + (light * 56) + "%)";
  return wall ? "hsl(162 21% " + light * 52 + "%)" : "rgba(139,183,177," + (.14 + .12 * light + .47 * (1 - cosine) ** 5) + ")";
}

export class Projection extends SceneView {
  private readonly ctx: CanvasRenderingContext2D;
  private stand: Float32Array = new Float32Array();

  constructor(canvas: HTMLCanvasElement, aim: (x: number, y: number) => void) {
    super(canvas, aim);
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("Проекция Canvas 2D недоступна.");
    this.ctx = ctx;
  }

  protected paint(config: Config, frame: SceneFrame, mode: ViewMode, view: ViewTransform): void {
    const { width, height, vp: m, eye } = view, ctx = this.ctx;
    const project = (x: number, y: number, z: number): Projected => {
      const w = m[3] * x + m[7] * y + m[11] * z + m[15];
      return [(1 + (m[0] * x + m[4] * y + m[8] * z + m[12]) / w) * width / 2,
        (1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) * height / 2, w];
    };
    const segment = (a: Projected, b: Projected) => {
      if (Math.min(a[2], b[2]) <= .04) return;
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
    };
    ctx.fillStyle = "#182224";
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = "#2a383a";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = -10; i <= 10; i++) {
      const v = i * .16;
      segment(project(v, DECK_Y, -1.6), project(v, DECK_Y, 1.6));
      segment(project(-1.6, DECK_Y, v), project(1.6, DECK_Y, v));
    }
    ctx.stroke();

    if (view.newConfig) this.stand = room(config);
    const opticalStack = mode === 0 && !!frame.geometry.layers;
    const faces: (Face | CrackStroke)[] = [];
    const collect = (data: Float32Array, glass: boolean) => {
      const stride = glass ? 9 : 10;
      for (let i = 0; i < data.length; i += 3 * stride) {
        if (!glass && (data[i + 9] === 1 || data[i + 9] === 2)) continue;
        const x = data[i], y = data[i + 1], z = data[i + 2];
        const nx = data[i + 3], ny = data[i + 4], nz = data[i + 5];
        if (nx * (eye[0] - x) + ny * (eye[1] - y) + nz * (eye[2] - z) < 0) continue;
        const j = i + stride, k = j + stride;
        const a = project(x, y, z), b = project(data[j], data[j + 1], data[j + 2]), c = project(data[k], data[k + 1], data[k + 2]);
        if (Math.min(a[2], b[2], c[2]) <= .04) continue;
        const light = .66 + .34 * Math.max(0, -.56 * nx + .64 * ny + .72 * nz);
        const cosine = Math.min(1, Math.abs(nx * (eye[0] - x) + ny * (eye[1] - y) + nz * (eye[2] - z)) / Math.hypot(eye[0] - x, eye[1] - y, eye[2] - z));
        const fill = glass ? glassColor(mode, data[i + 6], data[i + 7], data[i + 8], light, cosine, opticalStack)
          : "rgb(" + [6, 7, 8].map(channel => Math.round(365 * light * data[i + channel])).join(" ") + ")";
        faces.push({ a, b, c, depth: (a[2] + b[2] + c[2]) / 3, fill });
      }
    };
    collect(this.stand, false);
    collect(frame.geometry.surfaces, true);
    const lines = frame.geometry.lines;
    if (opticalStack) {
      // Composite actual fracture lips at their own depth so the sphere and rails
      // occlude them and the intervening transparent plies attenuate them.
      for (let i = 0; i < lines.length; i += 8) {
        if (lines[i + 3] !== 2) continue;
        const a = project(lines[i], lines[i + 1], lines[i + 2]);
        const b = project(lines[i + 4], lines[i + 5], lines[i + 6]);
        faces.push({ a, b, depth: .5 * (a[2] + b[2]), stroke: "#c3e3d4a0" });
      }
    }
    faces.sort((a, b) => b.depth - a.depth);

    const ball = project(config.aimX, PANE_CENTER_Y + config.aimY, frame.sphereZ);
    let drawBall = config.load === "impact" && ball[2] > .04;
    const sphere = () => {
      const focalLength = Math.hypot(m[1], m[5], m[9]) * height / 2;
      const radius = config.radius * focalLength / ball[2];
      const x = ball[0], y = ball[1];
      const metal = ctx.createRadialGradient(x - .3 * radius, y - .4 * radius, 0, x, y, radius);
      metal.addColorStop(0, "#e4e9e6");
      metal.addColorStop(.45, "#859490");
      metal.addColorStop(1, "#303d3e");
      ctx.fillStyle = metal;
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, 2 * Math.PI);
      ctx.fill();
      drawBall = false;
    };
    for (const item of faces) {
      const { a, b, depth } = item;
      if (drawBall && ball[2] >= depth) sphere();
      if ("stroke" in item) {
        ctx.strokeStyle = item.stroke;
        ctx.lineWidth = .9;
        ctx.beginPath();
        segment(a, b);
        ctx.stroke();
        continue;
      }
      const { c, fill } = item;
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.lineTo(c[0], c[1]);
      ctx.closePath();
      ctx.fill();
    }

    for (const style of [0, 1, 2, 3]) {
      if (style === 2 && opticalStack) continue;
      if (style === 0 && (mode === 0 || mode === 3)) continue;
      if (style === 3 && mode === 0) continue;
      ctx.strokeStyle = ["#61908480", "#82a99f", mode === 0 ? "#c3e3d48a" : "#d7f4e2", "#d7f4e2"][style];
      ctx.lineWidth = style >= 2 && mode !== 0 ? 1.35 : .75;
      ctx.beginPath();
      for (let i = 0; i < lines.length; i += 8) {
        if (lines[i + 3] !== style) continue;
        segment(project(lines[i], lines[i + 1], lines[i + 2]), project(lines[i + 4], lines[i + 5], lines[i + 6]));
      }
      ctx.stroke();
    }
    if (drawBall) sphere();
  }
}
