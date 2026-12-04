export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];
export type Symmetric3 = [number, number, number, number, number, number];

export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0],
];
export const length = (a: Vec3): number => Math.hypot(...a);
export const normalize = (a: Vec3): Vec3 => scale(a, 1 / (length(a) || 1));

export function rotate(q: Quat, v: Vec3, out: Vec3 = [0, 0, 0]): Vec3 {
  const x = v[0], y = v[1], z = v[2];
  const a = 2 * (q[1] * z - q[2] * y), b = 2 * (q[2] * x - q[0] * z), c = 2 * (q[0] * y - q[1] * x);
  out[0] = x + (a * q[3] + (q[1] * c - q[2] * b));
  out[1] = y + (b * q[3] + (q[2] * a - q[0] * c));
  out[2] = z + (c * q[3] + (q[0] * b - q[1] * a));
  return out;
}

export const conjugate = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];

export function advanceRotation(q: Quat, angularVelocity: Vec3, dt: number): Quat {
  const [x, y, z, w] = q;
  const [a, b, c] = scale(angularVelocity, 0.5 * dt);
  const next: Quat = [
    x + a * w + b * z - c * y,
    y + b * w + c * x - a * z,
    z + c * w + a * y - b * x,
    w - a * x - b * y - c * z,
  ];
  const m = Math.hypot(...next);
  return [next[0] / m, next[1] / m, next[2] / m, next[3] / m];
}

export function symMul([a, b, c, d, e, f]: Symmetric3, [x, y, z]: Vec3): Vec3 {
  return [a * x + d * y + e * z, d * x + b * y + f * z, e * x + f * y + c * z];
}

export function inverseSymmetric([a, b, c, d, e, f]: Symmetric3): Symmetric3 {
  const aa = b * c - f * f, bb = a * c - e * e, cc = a * b - d * d;
  const dd = e * f - d * c, ee = d * f - b * e, ff = d * e - a * f;
  const determinant = a * aa + d * dd + e * ee;
  if (!(determinant > 0)) throw new Error("Вырожденный тензор инерции фрагмента.");
  return [aa / determinant, bb / determinant, cc / determinant, dd / determinant, ee / determinant, ff / determinant];
}
