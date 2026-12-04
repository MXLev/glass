import { DECK_Y, STANDARD_GRAVITY } from "./config.ts";
import {
  add, advanceRotation, conjugate, cross, dot, inverseSymmetric, length, rotate, scale, sub, symMul,
  type Quat, type Symmetric3, type Vec3,
} from "./math.ts";

export interface RigidBody {
  mass: number;
  position: Vec3;
  velocity: Vec3;
  angularMomentum: Vec3;
  orientation: Quat;
  inverseInertia: Symmetric3;
  localPoints: Vec3[];
  halfThickness: number;
  bornAt: number;
}

export interface MassPoint {
  position: Vec3;
  velocity: Vec3;
  mass: number;
}

export function makeRigidBody(points: MassPoint[], thickness: number, bornAt: number): RigidBody {
  let mass = 0;
  let position: Vec3 = [0, 0, 0], momentum: Vec3 = [0, 0, 0];
  for (const p of points) {
    mass += p.mass;
    position = add(position, scale(p.position, p.mass));
    momentum = add(momentum, scale(p.velocity, p.mass));
  }
  position = scale(position, 1 / mass);
  let angularMomentum: Vec3 = [0, 0, 0];
  let ixx = mass * thickness ** 2 / 12, iyy = ixx, izz = 0, ixy = 0, ixz = 0, iyz = 0;
  const localPoints = points.map(p => {
    const offset = sub(p.position, position);
    const [x, y, z] = offset;
    const m = p.mass;
    angularMomentum = add(angularMomentum, cross(offset, scale(p.velocity, m)));
    ixx += m * (y * y + z * z);
    iyy += m * (x * x + z * z);
    izz += m * (x * x + y * y);
    ixy -= m * x * y;
    ixz -= m * x * z;
    iyz -= m * y * z;
    return offset;
  });
  return {
    mass, position, velocity: scale(momentum, 1 / mass), angularMomentum, orientation: [0, 0, 0, 1],
    inverseInertia: inverseSymmetric([ixx, iyy, izz, ixy, ixz, iyz]),
    localPoints, halfThickness: thickness / 2, bornAt,
  };
}

function worldInverseInertia(body: RigidBody, vector: Vec3): Vec3 {
  const local = rotate(conjugate(body.orientation), vector);
  return rotate(body.orientation, symMul(body.inverseInertia, local));
}

export function kineticRigid(body: RigidBody): number {
  return 0.5 * (body.mass * dot(body.velocity, body.velocity)
    + dot(body.angularMomentum, worldInverseInertia(body, body.angularMomentum)));
}

function pointInverseMass(body: RigidBody, arm: Vec3, direction: Vec3): number {
  const torque = cross(arm, direction);
  return 1 / body.mass + dot(torque, worldInverseInertia(body, torque));
}

function applyImpulse(body: RigidBody, arm: Vec3, impulse: Vec3): void {
  body.velocity = add(body.velocity, scale(impulse, 1 / body.mass));
  body.angularMomentum = add(body.angularMomentum, cross(arm, impulse));
}

export function collideDeck(body: RigidBody, plane = DECK_Y, bounce = 0.19, friction = 0.46): number {
  const rotated: Vec3 = [0, 0, 0];
  let lowest = Infinity;
  for (const point of body.localPoints) lowest = Math.min(lowest, rotate(body.orientation, point, rotated)[1]);
  const half = rotate(body.orientation, [0, 0, body.halfThickness]);
  const side = half[1] > 0 ? scale(half, -1) : half[1] < 0 ? half : [0, 0, 0] as Vec3;
  const penetration = plane - (body.position[1] + lowest + side[1]);
  if (penetration < 0) return 0;
  body.position[1] += penetration;

  let arm: Vec3 = [0, 0, 0];
  let count = 0;
  for (const point of body.localPoints) {
    rotate(body.orientation, point, rotated);
    if (rotated[1] - lowest > 1e-5) continue; // Group coincident contact points within 10 µm.
    arm[0] += rotated[0]; arm[1] += rotated[1]; arm[2] += rotated[2];
    count++;
  }
  arm = add(scale(arm, 1 / count), side);
  const normal: Vec3 = [0, 1, 0];
  const contactVelocity = add(body.velocity, cross(worldInverseInertia(body, body.angularMomentum), arm));
  if (contactVelocity[1] >= 0) return 0;
  const restitution = contactVelocity[1] < -0.25 ? bounce : 0; // Suppress slow micro-bounces.
  const normalImpulse = -(1 + restitution) * contactVelocity[1] / pointInverseMass(body, arm, normal);
  applyImpulse(body, arm, scale(normal, normalImpulse));
  const postVelocity = add(body.velocity, cross(worldInverseInertia(body, body.angularMomentum), arm));
  const slip: Vec3 = [postVelocity[0], 0, postVelocity[2]];
  const slipSpeed = length(slip);
  if (friction > 0 && slipSpeed > 1e-8) {
    const tangent = scale(slip, -1 / slipSpeed);
    const tangentImpulse = Math.min(friction * normalImpulse, slipSpeed / pointInverseMass(body, arm, tangent));
    applyImpulse(body, arm, scale(tangent, tangentImpulse));
  }
  return normalImpulse;
}

export function advanceBody(body: RigidBody, duration: number): void {
  const rate = length(worldInverseInertia(body, body.angularMomentum));
  const count = Math.max(1, Math.ceil(duration * rate / 0.16));
  const dt = duration / count;
  for (let i = 0; i < count; i++) {
    body.position = add(body.position, scale(body.velocity, dt));
    body.position[1] -= 0.5 * STANDARD_GRAVITY * dt ** 2;
    body.velocity[1] -= STANDARD_GRAVITY * dt;
    const spin = worldInverseInertia(body, body.angularMomentum);
    const half = advanceRotation(body.orientation, spin, dt / 2);
    const localSpin = symMul(body.inverseInertia, rotate(conjugate(half), body.angularMomentum));
    body.orientation = advanceRotation(body.orientation, rotate(half, localSpin), dt);
    collideDeck(body);
  }
}

export function bodyPoint(body: RigidBody, local: Vec3, out: Vec3): Vec3 {
  rotate(body.orientation, local, out);
  out[0] += body.position[0]; out[1] += body.position[1]; out[2] += body.position[2];
  return out;
}
