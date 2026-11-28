import { PRESETS } from "../src/config.ts";
import { project, viewProjection } from "../src/gl.ts";
import { Projection } from "../src/projection.ts";
import { selectLayer, sheet } from "../src/sheet.ts";
import { Simulation } from "../src/simulation.ts";
import { Viewport } from "../src/viewport.ts";

// A closed crack on one known rear edge. The normal scene geometry creates the
// lips and both sides of the line; no test graphics are drawn over the canvas.
export function measureVisibility() {
  const config = { ...PRESETS.laminated, load: "ramp" };
  const sim = new Simulation(config), mesh = sim.mesh;
  let closest = Infinity, index = -1;
  for (let i = 0; i < mesh.ply.edges; i++) {
    const e = mesh.edges[i];
    if (e.faces[1] < 0) continue;
    const [a, b] = e.left.map(c => mesh.points[mesh.cornerVertex[c]]);
    const distance = Math.hypot((a.x + b.x) / 2 + .17, (a.y + b.y) / 2 - .05);
    if (distance < closest) { closest = distance; index = i; }
  }
  const pristine = sheet(sim);
  sim.broken[index + mesh.ply.edges] = 1;
  const cracked = sheet(sim);
  const [a, b] = mesh.edges[index].left.map(c => mesh.points[mesh.cornerVertex[c]]);
  const sphere = { ...config, load: "impact", radius: .047, aimX: (a.x+b.x)/2, aimY: (a.y+b.y)/2 };
  const width = 720, height = 520;
  const vp = viewProjection([0, .54, 1.835], [0, .54, -.035], width / height, 34 * Math.PI / 180);
  const lines = selectLayer(cracked, "rear").lines;
  const start = lines.findIndex((v, i) => i % 8 === 3 && v === 2) - 3;
  const pixel = offset => {
    const [x, y] = project(lines.subarray(offset, offset + 3), vp);
    return [(1+x)*width/2, (1-y)*height/2];
  };
  const [ax, ay] = pixel(start), [bx, by] = pixel(start + 4);
  const result = {};
  for (const [name, Renderer] of Object.entries({ WebGL2: Viewport, Canvas2D: Projection })) {
    const canvas = document.body.appendChild(document.createElement("canvas"));
    canvas.style.cssText = "width:720px;height:520px";
    const ctx = name === "Canvas2D" ? canvas.getContext("2d", { alpha: false, willReadFrequently: true }) : null;
    const view = new Renderer(canvas, () => {}, message => { throw new Error(message); });
    view.camera("front");
    const gl = ctx ? null : canvas.getContext("webgl2");
    const capture = (geometry, layer, cfg) => {
      view.draw(cfg, { geometry: selectLayer(geometry, layer), sphereZ: .066 }, 0);
      if (ctx) return ctx.getImageData(0, 0, width, height).data;
      const data = new Uint8Array(4 * width * height);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
      return data;
    };
    const coverage = (layer, cfg) => {
      const original = capture(pristine, layer, cfg), damaged = capture(cracked, layer, cfg);
      let count = 0;
      // Nine interior points; 1.5px covers the raster footprint of a 1px stroke.
      // 5/255 separates visible signal from rounding during compositing.
      for (let k = 1; k < 10; k++) {
        const x = ax + k * (bx - ax) / 10, y = ay + k * (by - ay) / 10;
        let visible = false;
        for (let v = Math.floor(y-1.5); v <= Math.ceil(y+1.5); v++) {
          for (let u = Math.floor(x-1.5); u <= Math.ceil(x+1.5); u++) {
            if (Math.hypot(u+.5-x, v+.5-y) > 1.5) continue;
            const i = 4 * ((gl ? height-v-1 : v) * width + u);
            for (let ch = 0; ch < 3; ch++) if (Math.abs(original[i+ch] - damaged[i+ch]) >= 5) visible = true;
          }
        }
        if (visible) count++;
      }
      return count;
    };
    result[name] = { assembly: coverage("all", config), rear: coverage("rear", config),
      front: coverage("front", config), film: coverage("film", config), covered: coverage("all", sphere) };
    canvas.remove();
  }
  return result;
}
