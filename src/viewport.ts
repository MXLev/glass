import { DECK_Y, PANE_CENTER_Y, type Config } from "./config.ts";
import { Geometry, Program } from "./gl.ts";
import { add, type Vec3 } from "./math.ts";
import { copyFragment, copyVertex, glassFragment, glassVertex, lineFragment, lineVertex, opaqueFragment, opaqueVertex } from "./shaders.ts";
import type { SceneFrame } from "./scene-worker.ts";

import { SceneView, type ViewMode, type ViewTransform } from "./scene-view.ts";

function vertex(data: number[], p: Vec3, n: Vec3, material: number[]): void { data.push(...p, ...n, ...material); }

function box(data: number[], center: Vec3, size: Vec3, material: number[]): void {
  const [x, y, z] = size.map(s => s / 2);
  const vertices: Vec3[] = [
    [-x, -y, -z], [x, -y, -z], [x, y, -z], [-x, y, -z],
    [-x, -y, z], [x, -y, z], [x, y, z], [-x, y, z],
  ];
  const faces: [Vec3, number[]][] = [
    [[0, 0, -1], [0, 3, 2, 1]], [[0, 0, 1], [4, 5, 6, 7]],
    [[-1, 0, 0], [0, 4, 7, 3]], [[1, 0, 0], [5, 1, 2, 6]],
    [[0, -1, 0], [0, 1, 5, 4]], [[0, 1, 0], [3, 7, 6, 2]],
  ];
  for (const [normal, indices] of faces) {
    for (const i of [0, 1, 2, 0, 2, 3]) vertex(data, add(center, vertices[indices[i]]), normal, material);
  }
}

export function room(config: Config): Float32Array {
  const data: number[] = [];
  box(data, [0, DECK_Y - .06, 0], [30, .12, 30], [.15, .19, .20, 1]);
  box(data, [0, 4, -2.5], [27, 8, .08], [.12, .15, .16, 2]);
  const { width, height } = config;
  const lower = PANE_CENTER_Y - height / 2, upper = PANE_CENTER_Y + height / 2;
  const metal = [.105, .135, .144, 0], rails = [.155, .195, .20, 3];
  const rubber = [.035, .049, .055, 0], inset = [.20, .28, .29, 3];
  for (const side of [-1, 1]) {
    const x = side * (width / 2 + .027);
    const heightOfPost = upper - DECK_Y + .034;
    box(data, [x, DECK_Y + .016, -.014], [.135, .032, .26], metal);
    box(data, [x, DECK_Y + .036, -.014], [.093, .017, .178], rails);
    box(data, [x, DECK_Y + heightOfPost / 2, -.025], [.045, heightOfPost, .069], metal);
    box(data, [x + side * .016, DECK_Y + heightOfPost / 2, .010], [.008, heightOfPost, .005], inset);
    box(data, [x - side * .020, PANE_CENTER_Y, .001], [.013, height + .018, .026], rubber);
    for (const y of [lower + .055, PANE_CENTER_Y, upper - .057]) {
      box(data, [x - side * .015, y, .016], [.049, .031, .020], rails);
      box(data, [x + side * .006, y, .028], [.012, .012, .006], rubber);
    }
    for (const z of [-.104, .075]) {
      box(data, [x + side * .039, DECK_Y + .035, z], [.018, .010, .018], rails);
    }
    box(data, [x, upper + .039, -.025], [.051, .016, .077], rails);
  }
  if (config.support === "all") {
    for (const y of [lower - .012, upper + .012]) {
      box(data, [0, y, -.023], [width + .037, .039, .055], metal);
      box(data, [0, y, .006], [width + .037, .013, .005], rails);
      for (const x of [-width * .31, 0, width * .31]) {
        box(data, [x, y, .010], [.067, .029, .013], rubber);
        box(data, [x, y, .019], [.044, .017, .006], inset);
      }
    }
  }
  return Float32Array.from(data);
}

function sphere(): Float32Array {
  const data: number[] = [];
  const bands = 22, slices = 36;
  const point = (lat: number, lon: number): Vec3 => {
    const polar = lat * Math.PI / bands, azimuth = lon * 2 * Math.PI / slices;
    return [Math.cos(azimuth) * Math.sin(polar), Math.cos(polar), Math.sin(azimuth) * Math.sin(polar)];
  };
  for (let i = 0; i < bands; i++) {
    for (let j = 0; j < slices; j++) {
      const a = point(i, j), b = point(i + 1, j), c = point(i + 1, j + 1), d = point(i, j + 1);
      for (const v of [a, b, c, a, c, d]) vertex(data, v, v, [.46, .49, .49, 4]);
    }
  }
  return Float32Array.from(data);
}

export class Viewport extends SceneView {
  private readonly gl: WebGL2RenderingContext;
  private readonly opaque: Program;
  private readonly copy: Program;
  private readonly glass: Program;
  private readonly lines: Program;
  private readonly roomGeometry: Geometry;
  private readonly sphereGeometry: Geometry;
  private readonly sheetGeometry: Geometry;
  private readonly lineGeometry: Geometry;
  private readonly scene: WebGLFramebuffer;
  private readonly sceneColor: WebGLTexture;
  private readonly sceneDepth: WebGLTexture;
  private framebufferWidth = 0;
  private framebufferHeight = 0;

  constructor(canvas: HTMLCanvasElement, aim: (x: number, y: number) => void,
    lost: (message: string) => void) {
    super(canvas, aim);
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: true });
    if (!gl) throw new Error("WebGL2 недоступен.");
    this.gl = gl;
    this.opaque = new Program(gl, opaqueVertex, opaqueFragment);
    this.copy = new Program(gl, copyVertex, copyFragment);
    this.glass = new Program(gl, glassVertex, glassFragment);
    this.lines = new Program(gl, lineVertex, lineFragment);
    this.roomGeometry = new Geometry(gl, [3, 3, 4]);
    this.sphereGeometry = new Geometry(gl, [3, 3, 4]);
    this.sheetGeometry = new Geometry(gl, [3, 3, 3]);
    this.lineGeometry = new Geometry(gl, [3, 1]);
    this.sphereGeometry.update(sphere());
    const scene = gl.createFramebuffer(), color = gl.createTexture(), depth = gl.createTexture();
    if (!scene || !color || !depth) throw new Error("Не удалось выделить буферы сцены.");
    this.scene = scene; this.sceneColor = color; this.sceneDepth = depth;
    canvas.addEventListener("webglcontextlost", event => {
      event.preventDefault();
      lost("Графический контекст WebGL2 потерян.");
    });
  }

  private resize(width: number, height: number): void {
    const gl = this.gl;
    this.framebufferWidth = width; this.framebufferHeight = height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.scene);
    for (const [texture, color] of [[this.sceneColor, true], [this.sceneDepth, false]] as const) {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, color ? gl.RGBA8 : gl.DEPTH_COMPONENT24, width, height, 0,
        color ? gl.RGBA : gl.DEPTH_COMPONENT, color ? gl.UNSIGNED_BYTE : gl.UNSIGNED_INT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, color ? gl.LINEAR : gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, color ? gl.LINEAR : gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, color ? gl.COLOR_ATTACHMENT0 : gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, texture, 0);
    }
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error("Буфер сцены WebGL2 недоступен при этом разрешении.");
    }
  }

  protected paint(config: Config, frame: SceneFrame, mode: ViewMode, view: ViewTransform): void {
    const gl = this.gl;
    const { width, height, eye, vp } = view;
    if (gl.isContextLost()) return;
    if (width !== this.framebufferWidth || height !== this.framebufferHeight) this.resize(width, height);
    if (view.newConfig) this.roomGeometry.update(room(config));
    if (view.newFrame) {
      this.sheetGeometry.update(frame.geometry.surfaces, true);
      this.lineGeometry.update(frame.geometry.lines, true);
    }
    gl.viewport(0, 0, width, height);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.scene);
    gl.clearColor(.065, .086, .095, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this.opaque.use();
    this.opaque.matrix("vp", vp);
    this.opaque.vec3("eye", eye);
    this.opaque.float("panelWidth", config.width);
    this.opaque.float("size", 1);
    this.opaque.vec3("offset", [0, 0, 0]);
    this.roomGeometry.draw(gl.TRIANGLES);
    if (config.load === "impact" && Math.abs(frame.sphereZ) < 5) {
      this.opaque.float("size", config.radius);
      this.opaque.vec3("offset", [config.aimX, PANE_CENTER_Y + config.aimY, frame.sphereZ]);
      this.sphereGeometry.draw(gl.TRIANGLES);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.sceneColor);
    this.copy.use();
    this.copy.int("scene", 0);
    gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(null);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.enable(gl.DEPTH_TEST);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.sceneDepth);
    this.glass.use();
    this.glass.matrix("vp", vp);
    this.glass.vec3("eye", eye);
    const layers = frame.geometry.layers;
    const opticalStack = mode === 0 && !!layers;
    const stackDepth = config.thickness + config.rearThickness + config.filmThickness;
    const plyThickness = frame.geometry.selected === "rear" ? config.rearThickness : config.thickness;
    this.glass.float("thickness", opticalStack ? stackDepth : plyThickness);
    this.glass.int("fullStack", Number(!!layers));
    this.glass.int("scene", 0);
    this.glass.int("sceneDepth", 1);
    this.glass.int("mode", mode);
    this.sheetGeometry.draw(gl.TRIANGLES);
    this.lines.use();
    this.lines.matrix("vp", vp);
    this.lines.int("sceneDepth", 1);
    this.lines.int("mode", mode);
    this.lines.int("crackPass", opticalStack ? 1 : 0);
    this.lines.float("transmission", 1);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    this.lineGeometry.draw(gl.LINES);
    if (opticalStack) {
      // The transparent plies pass scattered light from a deeper crack. The separate
      // opaque depth texture still masks the impactor, fixtures, and floor in this pass.
      gl.disable(gl.DEPTH_TEST);
      this.lines.int("crackPass", 2);
      const near = eye[2] >= 0 ? "front" : "rear", far = near === "front" ? "rear" : "front";
      const cover = near === "front" ? config.thickness : config.rearThickness;
      const drawCuts = (layer: "front" | "rear" | "film", path: number) => {
        const [, , start, end] = layers[layer];
        this.lines.float("transmission", path ? .92 * Math.exp(-5.9 * path) : 1);
        this.lineGeometry.draw(gl.LINES, start / 4, (end - start) / 4);
      };
      drawCuts(far, cover + config.filmThickness);
      drawCuts("film", cover);
      drawCuts(near, 0);
      gl.enable(gl.DEPTH_TEST);
    }
    gl.depthMask(true);

  }
}
