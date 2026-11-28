import { cross, dot, normalize, sub, type Vec3 } from "./math.ts";

export function viewProjection(eye: Vec3, target: Vec3, aspect: number, fov: number): Float32Array {
  const back = normalize(sub(eye, target)), right = normalize(cross([0, 1, 0], back)), up = cross(back, right);
  const view = [
    right[0], up[0], back[0], 0, right[1], up[1], back[1], 0, right[2], up[2], back[2], 0,
    -dot(right, eye), -dot(up, eye), -dot(back, eye), 1,
  ];
  const f = 1 / Math.tan(fov / 2), near = 0.04, far = 35;
  const result = new Float32Array(16);
  for (let i = 0; i < 16; i += 4) {
    result[i] = view[i] * f / aspect;
    result[i + 1] = view[i + 1] * f;
    result[i + 2] = (far + near) / (near - far) * view[i + 2] + 2 * far * near / (near - far) * view[i + 3];
    result[i + 3] = -view[i + 2];
  }
  return result;
}

export function project(p: Vec3, m: Float32Array): [number, number] {
  const [x, y, z] = p;
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [(m[0] * x + m[4] * y + m[8] * z + m[12]) / w, (m[1] * x + m[5] * y + m[9] * z + m[13]) / w];
}

export class Program {
  readonly handle: WebGLProgram;
  private readonly locations = new Map<string, WebGLUniformLocation | null>();
  constructor(private readonly gl: WebGL2RenderingContext, vertex: string, fragment: string) {
    const shaders: WebGLShader[] = [];
    const program = gl.createProgram();
    if (!program) throw new Error("Не удалось выделить программу WebGL2.");
    try {
      for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
        const shader = gl.createShader(type);
        if (!shader) throw new Error("Не удалось выделить шейдер.");
        shaders.push(shader);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? "Ошибка шейдера.");
        gl.attachShader(program, shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "Ошибка линковки шейдеров.");
    } catch (error) {
      gl.deleteProgram(program);
      throw error;
    } finally {
      for (const shader of shaders) gl.deleteShader(shader);
    }
    this.handle = program;
  }
  use(): void { this.gl.useProgram(this.handle); }
  location(name: string): WebGLUniformLocation | null {
    if (!this.locations.has(name)) this.locations.set(name, this.gl.getUniformLocation(this.handle, name));
    return this.locations.get(name) ?? null;
  }
  matrix(name: string, value: Float32Array): void { this.gl.uniformMatrix4fv(this.location(name), false, value); }
  vec3(name: string, value: Vec3): void { this.gl.uniform3fv(this.location(name), value); }
  float(name: string, value: number): void { this.gl.uniform1f(this.location(name), value); }
  int(name: string, value: number): void { this.gl.uniform1i(this.location(name), value); }
}

export class Geometry {
  readonly vao: WebGLVertexArrayObject;
  readonly buffer: WebGLBuffer;
  private readonly stride: number;
  private capacity = 0;
  private count = 0;
  constructor(private readonly gl: WebGL2RenderingContext, attributes: number[]) {
    const vao = gl.createVertexArray(), buffer = gl.createBuffer();
    if (!vao || !buffer) throw new Error("Не удалось выделить буферы WebGL2.");
    this.vao = vao; this.buffer = buffer;
    this.stride = attributes.reduce((a, b) => a + b, 0);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    let offset = 0;
    for (const [i, size] of attributes.entries()) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, size, gl.FLOAT, false, 4 * this.stride, 4 * offset);
      offset += size;
    }
    gl.bindVertexArray(null);
  }
  update(data: Float32Array, dynamic = false): void {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    if (!dynamic || data.byteLength > this.capacity) {
      this.capacity = data.byteLength;
      gl.bufferData(gl.ARRAY_BUFFER, data, dynamic ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
    } else gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
    this.count = data.length / this.stride;
  }
  draw(mode: number, first = 0, count = this.count - first): void {
    if (!count) return;
    this.gl.bindVertexArray(this.vao);
    this.gl.drawArrays(mode, first, count);
  }
}
