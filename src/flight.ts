import { APPROACH, PANE_CENTER_Y, frontSurfaceZ, sphereLaunchZ, type Config } from "./config.ts";
import type { Vec3 } from "./math.ts";

export interface FlightPath {
  start: Vec3;
  end: Vec3;
  target: Vec3;
  seconds: number;
  opening: boolean;
}

// Before contact the impactor has one translational degree of freedom, along −Z.
export function flightPath(config: Config, surface: number | null = frontSurfaceZ(config)): FlightPath {
  const at = (z: number): Vec3 => [config.aimX, PANE_CENTER_Y + config.aimY, z];
  const start = sphereLaunchZ(config), plane = surface ?? frontSurfaceZ(config);
  const contactCenter = Math.min(start, plane + config.radius);
  return { start: at(start), target: at(plane), end: at(surface === null ? plane - APPROACH : contactCenter),
    seconds: Math.max(0, start - contactCenter) / config.speed, opening: surface === null };
}
