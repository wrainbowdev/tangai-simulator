import {
  AimPreview,
  CHARGE_CURVE_EXPONENT,
  CapState,
  DEFAULT_PHYSICS_CONFIG,
  MIN_CHARGE_POWER,
  OBSTACLE_RADIUS,
  OBSTACLE_X,
  OBSTACLE_Y,
  PhysicsConfig,
  SIDE_WALL_LENGTH,
  ShotInput,
  SimEvent,
  TABLE_DEPTH,
  TABLE_WIDTH,
  WALL_POST_RADIUS,
} from './types.js';

export const FIXED_DT = 1 / 120; // 120Hz physics step for crisp collisions
export const MAX_SIM_TIME = 12; // seconds safety ceiling

export interface PhysicsStepState {
  /** If set, the center circular obstacle is hollow until this cap exits its range (dist >= OBSTACLE_RADIUS + capRadius). */
  hollowObstacleForCapId: string | null;
  /** If set, this reviving cap ignores cap-to-cap collisions with all other caps. */
  ghostCapId?: string | null;
}

export function cloneCaps(caps: CapState[]): CapState[] {
  return caps.map((c) => ({
    ...c,
    falling: c.falling ? { ...c.falling } : undefined,
  }));
}

/**
 * Canonical shot normalization shared by client prediction and server authority
 * so optimistic client launches match server physics bit-for-bit.
 */
export function normalizeShotInput(raw: Partial<ShotInput> | null | undefined): ShotInput {
  return {
    angle: Number.isFinite(raw?.angle) ? (raw!.angle as number) : 0,
    power: Number.isFinite(raw?.power)
      ? Math.max(0.02, Math.min(1, raw!.power as number))
      : 0.3,
  };
}

/**
 * Oscillating power selector (uniform across all game modes):
 * - Sweeps back and forth between MIN_CHARGE_POWER (0.05) and 1.0 over each half-cycle `cycleMs`.
 * - Convex power curve (u^2) makes the gauge move progressively faster in the upper power range,
 *   giving fine control at low/medium power and a shorter, skill-based timing window near max power.
 */
export function computeOscillatingChargePower(
  elapsedMs: number,
  cycleMs: number = DEFAULT_PHYSICS_CONFIG.chargeCycleMs,
): number {
  const halfCycle = Math.max(400, cycleMs);
  const fullPeriod = halfCycle * 2;
  const t = Math.max(0, elapsedMs) % fullPeriod;
  const linearU = t <= halfCycle ? t / halfCycle : (fullPeriod - t) / halfCycle;
  const curved = Math.pow(Math.max(0, Math.min(1, linearU)), CHARGE_CURVE_EXPONENT);
  return MIN_CHARGE_POWER + (1 - MIN_CHARGE_POWER) * curved;
}

/**
 * Nonlinear power -> initial launch speed curve.
 * Models overcoming dry rim stiction: light hold yields subtle nudges,
 * full hold produces fast, high-energy shots.
 */
export function powerToSpeed(power: number, config: PhysicsConfig): number {
  const clamped = Math.max(0, Math.min(1, power));
  if (clamped <= 0.005) return 0;
  return (
    config.minSpeed +
    (config.maxSpeed - config.minSpeed) * Math.pow(clamped, config.powerExponent)
  );
}

export function applyLaunchImpulse(
  caps: CapState[],
  shooterId: string,
  shot: ShotInput,
  config: PhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): void {
  const cap = caps.find((c) => c.playerId === shooterId && c.alive);
  if (!cap) return;
  const speed = powerToSpeed(shot.power, config);
  cap.vx = Math.cos(shot.angle) * speed;
  cap.vy = Math.sin(shot.angle) * speed;
  cap.omega = (Math.cos(shot.angle) * 0.4 + 0.2) * (speed / 25);
}

export function areAllCapsStopped(
  caps: CapState[],
  config: PhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): boolean {
  const threshSq = config.stopSpeed * config.stopSpeed;
  for (const c of caps) {
    if (!c.alive) continue;
    const speedSq = c.vx * c.vx + c.vy * c.vy;
    if (speedSq > threshSq) return false;
  }
  return true;
}

function collideWithStaticCircle(
  cap: CapState,
  cx: number,
  cy: number,
  staticRadius: number,
  capRadius: number,
  restitution: number,
): { hit: boolean; intensity: number; hx: number; hy: number } {
  const dx = cap.x - cx;
  const dy = cap.y - cy;
  const minDist = capRadius + staticRadius;
  const distSq = dx * dx + dy * dy;
  if (distSq >= minDist * minDist) {
    return { hit: false, intensity: 0, hx: 0, hy: 0 };
  }

  const dist = Math.sqrt(distSq) || 0.0001;
  const nx = dx / dist;
  const ny = dy / dist;

  // Separate overlap
  const overlap = minDist - dist;
  cap.x += nx * overlap;
  cap.y += ny * overlap;

  const vn = cap.vx * nx + cap.vy * ny;
  if (vn >= 0) {
    return { hit: false, intensity: 0, hx: 0, hy: 0 };
  }

  const j = -(1 + restitution) * vn;
  cap.vx += j * nx;
  cap.vy += j * ny;

  // Tangential spin kick
  const tx = -ny;
  const ty = nx;
  const vt = cap.vx * tx + cap.vy * ty;
  cap.omega += (vt / Math.max(0.5, capRadius)) * 0.18;

  return {
    hit: true,
    intensity: Math.min(1, Math.abs(vn) / 140),
    hx: cx + nx * staticRadius,
    hy: cy + ny * staticRadius,
  };
}

/**
 * Advance physics by a single fixed step `dt` (internally subdivided if needed to prevent tunneling).
 */
export function stepPhysics(
  caps: CapState[],
  dt: number,
  config: PhysicsConfig,
  elapsedTime: number,
  stepState?: PhysicsStepState,
): SimEvent[] {
  const events: SimEvent[] = [];
  const r = config.capRadius;

  // Compute max speed to pick safe substeps against tunneling
  let maxSpeed = 0;
  for (const c of caps) {
    if (!c.alive) continue;
    const s = Math.hypot(c.vx, c.vy);
    if (s > maxSpeed) maxSpeed = s;
  }
  const maxStepDist = r * 0.35;
  const substeps = Math.max(1, Math.min(8, Math.ceil((maxSpeed * dt) / maxStepDist)));
  const subDt = dt / substeps;

  for (let sub = 0; sub < substeps; sub++) {
    const tNow = elapsedTime + sub * subDt;

    // 1. Integrate positions and apply serrated-rim friction
    for (const c of caps) {
      if (!c.alive) continue;

      c.x += c.vx * subDt;
      c.y += c.vy * subDt;
      c.angle += c.omega * subDt;
      c.omega *= Math.max(0, 1 - 6.5 * subDt);

      const speed = Math.hypot(c.vx, c.vy);
      if (speed <= config.stopSpeed) {
        c.vx = 0;
        c.vy = 0;
        c.omega = 0;
        continue;
      }

      // Dry Coulomb friction + low-speed stiction bite + mild linear drag
      const stictionFactor =
        speed < config.stictionThreshold ? config.stictionMultiplier : 1.0;
      const decel =
        config.kineticFriction * stictionFactor + config.linearDrag * speed;
      const nextSpeed = Math.max(0, speed - decel * subDt);
      if (nextSpeed <= config.stopSpeed * 0.5) {
        c.vx = 0;
        c.vy = 0;
        c.omega = 0;
      } else {
        const scale = nextSpeed / speed;
        c.vx *= scale;
        c.vy *= scale;
      }
    }

    // 2. Check table drop-off (bottom is fully open; lower side gaps y>40 fall out once breached)
    for (const c of caps) {
      if (!c.alive) continue;

      let fellEdge: 'bottom' | 'left' | 'right' | null = null;
      if (c.y > TABLE_DEPTH) {
        fellEdge = 'bottom';
      } else if (c.y > SIDE_WALL_LENGTH) {
        if (c.breachedSideGap === 'left' && c.x < r * 0.45) {
          fellEdge = 'left';
        } else if (c.breachedSideGap === 'right' && c.x > TABLE_WIDTH - r * 0.45) {
          fellEdge = 'right';
        } else if (c.x < 0) {
          fellEdge = 'left';
        } else if (c.x > TABLE_WIDTH) {
          fellEdge = 'right';
        }
      }

      if (fellEdge) {
        c.alive = false;
        c.falling = {
          x: c.x,
          y: c.y,
          vx: c.vx,
          vy: c.vy,
          edge: fellEdge,
        };
        events.push({
          type: 'cap_fall',
          time: tNow,
          capId: c.playerId,
          x: c.x,
          y: c.y,
          vx: c.vx,
          vy: c.vy,
          edge: fellEdge,
        });
      }
    }

    // 2.5 Check hollow center obstacle transition (solidifies the instant reviving cap exits cylinder range)
    if (stepState?.hollowObstacleForCapId) {
      const revivingId = stepState.hollowObstacleForCapId;
      const revivingCap = caps.find((c) => c.playerId === revivingId);
      const exitedCylinder =
        !revivingCap ||
        !revivingCap.alive ||
        Math.hypot(revivingCap.x - OBSTACLE_X, revivingCap.y - OBSTACLE_Y) >=
          OBSTACLE_RADIUS + r;
      if (exitedCylinder) {
        stepState.hollowObstacleForCapId = null;
        events.push({
          type: 'obstacle_solidify',
          time: tNow,
          capId: revivingId,
          x: OBSTACLE_X,
          y: OBSTACLE_Y,
        });
      }
    }

    // 3. Static boundaries (Back wall y=0, Upper side walls y<=40, Lower side-gap lips y>40, Posts, Center obstacle)
    for (const c of caps) {
      if (!c.alive) continue;

      // Clear breach flag if knocked back safely inside table
      if (c.breachedSideGap === 'left' && c.x >= r + 0.5) {
        c.breachedSideGap = undefined;
      } else if (c.breachedSideGap === 'right' && c.x <= TABLE_WIDTH - r - 0.5) {
        c.breachedSideGap = undefined;
      }

      // Back wall (y = 0, full width)
      if (c.y - r < 0) {
        c.y = r;
        if (c.vy < 0) {
          const impact = Math.abs(c.vy);
          c.vy = impact * config.wallRestitution;
          c.omega -= (c.vx / r) * 0.12;
          events.push({
            type: 'wall_hit',
            time: tNow,
            capId: c.playerId,
            wall: 'top',
            x: c.x,
            y: 0,
            intensity: Math.min(1, impact / 140),
          });
        }
      }

      // Left upper solid wall (x = 0, y <= SIDE_WALL_LENGTH)
      if (c.y <= SIDE_WALL_LENGTH && c.x - r < 0) {
        c.x = r;
        if (c.vx < 0) {
          const impact = Math.abs(c.vx);
          c.vx = impact * config.wallRestitution;
          c.omega += (c.vy / r) * 0.12;
          events.push({
            type: 'wall_hit',
            time: tNow,
            capId: c.playerId,
            wall: 'left',
            x: 0,
            y: c.y,
            intensity: Math.min(1, impact / 140),
          });
        }
      }

      // Right upper solid wall (x = TABLE_WIDTH, y <= SIDE_WALL_LENGTH)
      if (c.y <= SIDE_WALL_LENGTH && c.x + r > TABLE_WIDTH) {
        c.x = TABLE_WIDTH - r;
        if (c.vx > 0) {
          const impact = Math.abs(c.vx);
          c.vx = -impact * config.wallRestitution;
          c.omega -= (c.vy / r) * 0.12;
          events.push({
            type: 'wall_hit',
            time: tNow,
            capId: c.playerId,
            wall: 'right',
            x: TABLE_WIDTH,
            y: c.y,
            intensity: Math.min(1, impact / 140),
          });
        }
      }

      // Lower side gaps (y > SIDE_WALL_LENGTH): small lip blocks low-speed caps, fast caps fly out!
      if (c.y > SIDE_WALL_LENGTH) {
        if (!c.breachedSideGap && c.x - r < 0) {
          const vOut = -c.vx;
          if (vOut >= config.sideGapThreshold) {
            c.breachedSideGap = 'left';
            c.vx *= 0.85;
          } else {
            c.x = r;
            if (c.vx < 0) {
              c.vx = Math.abs(c.vx) * config.wallRestitution * 0.82;
              c.omega += (c.vy / r) * 0.1;
              events.push({
                type: 'wall_hit',
                time: tNow,
                capId: c.playerId,
                wall: 'lip',
                x: 0,
                y: c.y,
                intensity: Math.min(1, vOut / 140),
              });
            }
          }
        }

        if (!c.breachedSideGap && c.x + r > TABLE_WIDTH) {
          const vOut = c.vx;
          if (vOut >= config.sideGapThreshold) {
            c.breachedSideGap = 'right';
            c.vx *= 0.85;
          } else {
            c.x = TABLE_WIDTH - r;
            if (c.vx > 0) {
              c.vx = -Math.abs(c.vx) * config.wallRestitution * 0.82;
              c.omega -= (c.vy / r) * 0.1;
              events.push({
                type: 'wall_hit',
                time: tNow,
                capId: c.playerId,
                wall: 'lip',
                x: TABLE_WIDTH,
                y: c.y,
                intensity: Math.min(1, vOut / 140),
              });
            }
          }
        }
      }

      // Side wall end-cap posts at (0, 40) and (80, 40)
      const leftPost = collideWithStaticCircle(
        c,
        0,
        SIDE_WALL_LENGTH,
        WALL_POST_RADIUS,
        r,
        config.wallRestitution,
      );
      if (leftPost.hit) {
        events.push({
          type: 'wall_hit',
          time: tNow,
          capId: c.playerId,
          wall: 'post',
          x: leftPost.hx,
          y: leftPost.hy,
          intensity: leftPost.intensity,
        });
      }

      const rightPost = collideWithStaticCircle(
        c,
        TABLE_WIDTH,
        SIDE_WALL_LENGTH,
        WALL_POST_RADIUS,
        r,
        config.wallRestitution,
      );
      if (rightPost.hit) {
        events.push({
          type: 'wall_hit',
          time: tNow,
          capId: c.playerId,
          wall: 'post',
          x: rightPost.hx,
          y: rightPost.hy,
          intensity: rightPost.intensity,
        });
      }

      // Center circular obstacle (diameter 12cm => radius 6cm; skipped while hollow during warrior revive)
      if (!stepState?.hollowObstacleForCapId) {
        const obsHit = collideWithStaticCircle(
          c,
          OBSTACLE_X,
          OBSTACLE_Y,
          OBSTACLE_RADIUS,
          r,
          config.obstacleRestitution,
        );
        if (obsHit.hit) {
          events.push({
            type: 'obstacle_hit',
            time: tNow,
            capId: c.playerId,
            x: obsHit.hx,
            y: obsHit.hy,
            intensity: obsHit.intensity,
          });
        }
      }
    }

    // 4. Cap-to-Cap elastic collisions
    const minDist = r * 2;
    const minDistSq = minDist * minDist;
    const ghostId = stepState?.ghostCapId ?? null;
    for (let i = 0; i < caps.length; i++) {
      const a = caps[i];
      if (!a.alive) continue;
      for (let j = i + 1; j < caps.length; j++) {
        const b = caps[j];
        if (!b.alive) continue;
        if (ghostId && (a.playerId === ghostId || b.playerId === ghostId)) {
          continue;
        }

        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const distSq = dx * dx + dy * dy;
        if (distSq >= minDistSq) continue;

        const dist = Math.sqrt(distSq) || 0.0001;
        const nx = dx / dist;
        const ny = dy / dist;

        // Positional correction (equal mass)
        const overlap = (minDist - dist) * 0.5;
        a.x -= nx * overlap;
        a.y -= ny * overlap;
        b.x += nx * overlap;
        b.y += ny * overlap;

        const rvx = b.vx - a.vx;
        const rvy = b.vy - a.vy;
        const velAlongNormal = rvx * nx + rvy * ny;

        // Only resolve impulse if approaching (or tiny grazing contact)
        if (velAlongNormal < 0) {
          const jImpulse = -((1 + config.capRestitution) * velAlongNormal) / 2;
          const ix = jImpulse * nx;
          const iy = jImpulse * ny;

          a.vx -= ix;
          a.vy -= iy;
          b.vx += ix;
          b.vy += iy;

          // Subtle tangential spin transfer
          const tx = -ny;
          const ty = nx;
          const vt = rvx * tx + rvy * ty;
          a.omega += (vt / r) * 0.08;
          b.omega -= (vt / r) * 0.08;

          events.push({
            type: 'cap_hit',
            time: tNow,
            capA: a.playerId,
            capB: b.playerId,
            x: (a.x + b.x) * 0.5,
            y: (a.y + b.y) * 0.5,
            intensity: Math.min(1, Math.abs(velAlongNormal) / 140),
          });
        }
      }
    }
  }

  return events;
}

interface ForbiddenCircle {
  x: number;
  y: number;
  radius: number;
}

/**
 * Resolve any resting overlap for a reviving cap using the exact shortest Euclidean path
 * to a legal non-overlapping position inside the table and outside the center obstacle & all other alive caps.
 */
export function resolveCapOverlapShortestPath(
  caps: CapState[],
  targetCapId: string,
  config: PhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): boolean {
  const cap = caps.find((c) => c.playerId === targetCapId && c.alive);
  if (!cap) return false;

  const r = config.capRadius;
  const minX = r;
  const maxX = TABLE_WIDTH - r;
  const minY = r;
  const maxY = TABLE_DEPTH - r;
  const eps = 0.05;

  const otherCircles: ForbiddenCircle[] = [];
  for (const c of caps) {
    if (!c.alive || c.playerId === targetCapId) continue;
    otherCircles.push({ x: c.x, y: c.y, radius: r * 2 });
  }
  const allCircles: ForbiddenCircle[] = [
    ...otherCircles,
    { x: OBSTACLE_X, y: OBSTACLE_Y, radius: OBSTACLE_RADIUS + r },
  ];

  const isFeasible = (px: number, py: number, tol = 0): boolean => {
    if (px < minX - 1e-6 || px > maxX + 1e-6 || py < minY - 1e-6 || py > maxY + 1e-6) {
      return false;
    }
    for (const fc of allCircles) {
      const req = fc.radius - tol;
      const dx = px - fc.x;
      const dy = py - fc.y;
      if (dx * dx + dy * dy < req * req) return false;
    }
    return true;
  };

  // Already non-overlapping and inside table -> no adjustment needed
  if (isFeasible(cap.x, cap.y, 1e-4)) {
    return false;
  }

  const gx = cap.x;
  const gy = cap.y;
  const candidates: Array<{ x: number; y: number }> = [];

  // Inflated circles by tiny eps so boundary candidates cleanly satisfy strict non-overlap
  const inflated: ForbiddenCircle[] = allCircles.map((c) => ({
    x: c.x,
    y: c.y,
    radius: c.radius + eps,
  }));

  // 1. Clamped original point (in case only out of table margin)
  candidates.push({
    x: Math.max(minX, Math.min(maxX, gx)),
    y: Math.max(minY, Math.min(maxY, gy)),
  });

  // 2. Radial projections onto every forbidden circle boundary
  for (const fc of inflated) {
    const dx = gx - fc.x;
    const dy = gy - fc.y;
    const d = Math.hypot(dx, dy);
    if (d > 1e-5) {
      candidates.push({
        x: fc.x + (dx / d) * fc.radius,
        y: fc.y + (dy / d) * fc.radius,
      });
    } else {
      for (let k = 0; k < 32; k++) {
        const a = (k * Math.PI * 2) / 32;
        candidates.push({
          x: fc.x + Math.cos(a) * fc.radius,
          y: fc.y + Math.sin(a) * fc.radius,
        });
      }
    }
  }

  // 3. Exact pairwise circle-circle intersections (handles multi-cap & cap-obstacle pinches)
  for (let i = 0; i < inflated.length; i++) {
    for (let j = i + 1; j < inflated.length; j++) {
      const c1 = inflated[i];
      const c2 = inflated[j];
      const dx = c2.x - c1.x;
      const dy = c2.y - c1.y;
      const d = Math.hypot(dx, dy);
      if (d < 1e-6 || d > c1.radius + c2.radius || d < Math.abs(c1.radius - c2.radius)) {
        continue;
      }
      const a = (c1.radius * c1.radius - c2.radius * c2.radius + d * d) / (2 * d);
      const hSq = Math.max(0, c1.radius * c1.radius - a * a);
      const h = Math.sqrt(hSq);
      const mx = c1.x + (a * dx) / d;
      const my = c1.y + (a * dy) / d;
      const rx = (-dy * h) / d;
      const ry = (dx * h) / d;
      candidates.push({ x: mx + rx, y: my + ry });
      candidates.push({ x: mx - rx, y: my - ry });
    }
  }

  // 4. Exact circle-wall intersections (handles caps pressed near table edges)
  for (const fc of inflated) {
    for (const wx of [minX, maxX]) {
      const dx = wx - fc.x;
      const remSq = fc.radius * fc.radius - dx * dx;
      if (remSq >= 0) {
        const rem = Math.sqrt(remSq);
        candidates.push({ x: wx, y: fc.y + rem });
        candidates.push({ x: wx, y: fc.y - rem });
      }
    }
    for (const wy of [minY, maxY]) {
      const dy = wy - fc.y;
      const remSq = fc.radius * fc.radius - dy * dy;
      if (remSq >= 0) {
        const rem = Math.sqrt(remSq);
        candidates.push({ x: fc.x + rem, y: wy });
        candidates.push({ x: fc.x - rem, y: wy });
      }
    }
  }

  // 5. Table corners
  candidates.push(
    { x: minX, y: minY },
    { x: maxX, y: minY },
    { x: minX, y: maxY },
    { x: maxX, y: maxY },
  );

  let bestX = cap.x;
  let bestY = cap.y;
  let bestDistSq = Infinity;

  for (const pt of candidates) {
    if (!isFeasible(pt.x, pt.y)) continue;
    const dSq = (pt.x - gx) * (pt.x - gx) + (pt.y - gy) * (pt.y - gy);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestX = pt.x;
      bestY = pt.y;
    }
  }

  // Fallback fine grid scan if ever needed
  if (!Number.isFinite(bestDistSq)) {
    for (let y = minY; y <= maxY; y += 1.5) {
      for (let x = minX; x <= maxX; x += 1.5) {
        if (!isFeasible(x, y)) continue;
        const dSq = (x - gx) * (x - gx) + (y - gy) * (y - gy);
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestX = x;
          bestY = y;
        }
      }
    }
  }

  if (Number.isFinite(bestDistSq)) {
    cap.x = Number(bestX.toFixed(3));
    cap.y = Number(bestY.toFixed(3));
    return true;
  }
  return false;
}

export interface FullShotSimulation {
  finalCaps: CapState[];
  events: SimEvent[];
  hitOpponentCap: boolean;
  eliminatedIds: string[];
  duration: number;
  /** True when the center obstacle started hollow for a reviving cap and that cap never exited its range. */
  obstacleRemainedHollow: boolean;
}

export interface SimulateShotOptions {
  hollowObstacleForCapId?: string | null;
  ghostCapId?: string | null;
}

/**
 * Deterministic full-turn simulation used by both server authority and tests.
 */
export function simulateFullShot(
  initialCaps: CapState[],
  shooterId: string,
  shot: ShotInput,
  config: PhysicsConfig = DEFAULT_PHYSICS_CONFIG,
  options?: SimulateShotOptions,
): FullShotSimulation {
  const caps = cloneCaps(initialCaps);
  applyLaunchImpulse(caps, shooterId, shot, config);

  const stepState: PhysicsStepState | undefined =
    options?.hollowObstacleForCapId || options?.ghostCapId
      ? {
          hollowObstacleForCapId: options.hollowObstacleForCapId ?? null,
          ghostCapId: options.ghostCapId ?? null,
        }
      : undefined;

  const allEvents: SimEvent[] = [];
  let hitOpponentCap = false;
  const eliminatedIds: string[] = [];

  let elapsed = 0;
  const maxSteps = Math.ceil(MAX_SIM_TIME / FIXED_DT);

  for (let step = 0; step < maxSteps; step++) {
    const stepEvents = stepPhysics(caps, FIXED_DT, config, elapsed, stepState);
    elapsed += FIXED_DT;

    for (const ev of stepEvents) {
      allEvents.push(ev);
      if (ev.type === 'cap_hit') {
        if (ev.capA === shooterId || ev.capB === shooterId) {
          hitOpponentCap = true;
        }
      } else if (ev.type === 'cap_fall') {
        if (!eliminatedIds.includes(ev.capId)) {
          eliminatedIds.push(ev.capId);
        }
      }
    }

    if (step > 2 && areAllCapsStopped(caps, config)) {
      break;
    }
  }

  // Ensure clean zero velocity at rest
  for (const c of caps) {
    c.vx = 0;
    c.vy = 0;
    c.omega = 0;
    c.breachedSideGap = undefined;
  }

  // If this was a ghost revive shot and the reviving cap settled on table (and cleared any hollow cylinder),
  // resolve any resting overlap with other caps via the shortest path.
  const obstacleRemainedHollow = Boolean(stepState?.hollowObstacleForCapId);
  if (options?.ghostCapId && !obstacleRemainedHollow) {
    resolveCapOverlapShortestPath(caps, options.ghostCapId, config);
  }

  return {
    finalCaps: caps,
    events: allEvents,
    hitOpponentCap,
    eliminatedIds,
    duration: elapsed,
    obstacleRemainedHollow,
  };
}

/**
 * Short tactical raycast preview for aiming feedback (stops at first collision or maxDist).
 */
export function computeAimPreview(
  caps: CapState[],
  shooterId: string,
  angle: number,
  config: PhysicsConfig = DEFAULT_PHYSICS_CONFIG,
  maxDist = 52,
): AimPreview | null {
  const shooter = caps.find((c) => c.playerId === shooterId && c.alive);
  if (!shooter) return null;

  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  const r = config.capRadius;

  const hitState: {
    bestT: number;
    hitType: AimPreview['hitType'];
    hitCapId?: string;
    hitNormalX: number;
    hitNormalY: number;
  } = {
    bestT: maxDist,
    hitType: 'none',
    hitNormalX: 0,
    hitNormalY: 0,
  };

  // Back wall y = r
  if (dy < -1e-6) {
    const t = (r - shooter.y) / dy;
    if (t > 0 && t < hitState.bestT) {
      const hx = shooter.x + dx * t;
      if (hx >= 0 && hx <= TABLE_WIDTH) {
        hitState.bestT = t;
        hitState.hitType = 'wall';
        hitState.hitNormalX = 0;
        hitState.hitNormalY = 1;
      }
    }
  }

  // Left side wall x = r (only for y <= SIDE_WALL_LENGTH)
  if (dx < -1e-6) {
    const t = (r - shooter.x) / dx;
    if (t > 0 && t < hitState.bestT) {
      const hy = shooter.y + dy * t;
      if (hy >= 0 && hy <= SIDE_WALL_LENGTH) {
        hitState.bestT = t;
        hitState.hitType = 'wall';
        hitState.hitNormalX = 1;
        hitState.hitNormalY = 0;
      }
    }
  }

  // Right side wall x = TABLE_WIDTH - r (only for y <= SIDE_WALL_LENGTH)
  if (dx > 1e-6) {
    const t = (TABLE_WIDTH - r - shooter.x) / dx;
    if (t > 0 && t < hitState.bestT) {
      const hy = shooter.y + dy * t;
      if (hy >= 0 && hy <= SIDE_WALL_LENGTH) {
        hitState.bestT = t;
        hitState.hitType = 'wall';
        hitState.hitNormalX = -1;
        hitState.hitNormalY = 0;
      }
    }
  }

  // Circle raycast helper (swept circle of radius r against circle at (cx, cy) of radius cr)
  const testCircle = (
    cx: number,
    cy: number,
    combinedR: number,
    type: 'obstacle' | 'cap',
    capId?: string,
  ) => {
    const ox = shooter.x - cx;
    const oy = shooter.y - cy;
    const b = ox * dx + oy * dy;
    const c = ox * ox + oy * oy - combinedR * combinedR;
    const disc = b * b - c;
    if (disc < 0) return;
    const t = -b - Math.sqrt(disc);
    if (t > 0.01 && t < hitState.bestT) {
      hitState.bestT = t;
      hitState.hitType = type;
      hitState.hitCapId = capId;
      const hx = shooter.x + dx * t;
      const hy = shooter.y + dy * t;
      const len = Math.hypot(hx - cx, hy - cy) || 1;
      hitState.hitNormalX = (hx - cx) / len;
      hitState.hitNormalY = (hy - cy) / len;
    }
  };

  // Center obstacle
  testCircle(OBSTACLE_X, OBSTACLE_Y, OBSTACLE_RADIUS + r, 'obstacle');

  // Other caps
  for (const other of caps) {
    if (!other.alive || other.playerId === shooterId) continue;
    testCircle(other.x, other.y, r * 2, 'cap', other.playerId);
  }

  const endX = shooter.x + dx * hitState.bestT;
  const endY = shooter.y + dy * hitState.bestT;

  const preview: AimPreview = {
    startX: shooter.x,
    startY: shooter.y,
    endX,
    endY,
    hitType: hitState.hitType,
    hitCapId: hitState.hitCapId,
  };

  if (hitState.hitType === 'wall' || hitState.hitType === 'obstacle') {
    const dot = dx * hitState.hitNormalX + dy * hitState.hitNormalY;
    const rx = dx - 2 * dot * hitState.hitNormalX;
    const ry = dy - 2 * dot * hitState.hitNormalY;
    preview.deflectX = endX + rx * 10;
    preview.deflectY = endY + ry * 10;
  } else if (hitState.hitType === 'cap' && hitState.hitCapId) {
    const target = caps.find((c) => c.playerId === hitState.hitCapId);
    if (target) {
      // Target cap is pushed along center-to-center line (-hitNormal)
      const pushX = -hitState.hitNormalX;
      const pushY = -hitState.hitNormalY;
      preview.targetDeflectX = target.x + pushX * 12;
      preview.targetDeflectY = target.y + pushY * 12;
    }
  }

  return preview;
}
