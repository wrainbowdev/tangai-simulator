import {
  CAP_STYLES,
  CapState,
  CapStyle,
  DemonModeState,
  GameMode,
  OBSTACLE_RADIUS,
  OBSTACLE_X,
  OBSTACLE_Y,
  PhysicsConfig,
  PlayerInfo,
  SIDE_WALL_LENGTH,
  TABLE_DEPTH,
  TABLE_WIDTH,
  WALL_POST_RADIUS,
} from '../shared/types.js';
import { DEMON_SETUP_MIN_Y } from '../shared/demon.js';

export interface SubtleRing {
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  life: number;
  maxLife: number;
  color: string;
}

export interface FallingCapVisual {
  playerId: string;
  style: CapStyle;
  initial: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  angle: number;
  life: number;
  maxLife: number;
}

export const AIM_HANDLE_DIST_CM = 11.0; // fixed orbit distance behind active cap (doubled cap radius = 3.2cm)

export interface RenderState {
  mode?: GameMode;
  demon?: DemonModeState;
  obstacleHollow?: boolean;
  ghostCapId?: string | null;
  demonSetup?: {
    active: boolean;
    draggingCapId: string | null;
    valid: boolean;
    edges: Array<[string, string]>;
  };
  demonRevivePreview?: {
    active: boolean;
    x: number;
    y: number;
    valid: boolean;
    styleId: string;
  };
  caps: CapState[];
  players: PlayerInfo[];
  currentTurnPlayerId: string;
  shotsRemaining: number;
  physics: PhysicsConfig;
  aimAngle: number | null;
  draggingHandle: boolean;
  charging: boolean;
  chargePower: number;
  canControl: boolean;
  isSimulating: boolean;
  remoteAim?: {
    playerId: string;
    angle: number;
    charging: boolean;
    power: number;
  } | null;
}

/**
 * Clean, bright tabletop Canvas2D renderer inspired by Nintendo Clubhouse Games & casual mobile board games.
 * Understated, natural physical feedback (no camera shake or arcade spark explosions).
 */
export class TableRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private dpr = 1;

  private widthPx = 360;
  private heightPx = 300;
  private padLeft = 18;
  private padTop = 18;
  private padRight = 18;
  private padBottom = 30;
  private scale = 4; // px per cm

  private rings: SubtleRing[] = [];
  private fallingCaps: FallingCapVisual[] = [];
  private woodPatternCanvas: HTMLCanvasElement | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not initialize 2D context');
    this.ctx = ctx;
    this.buildWoodPattern();
  }

  private buildWoodPattern(): void {
    const off = document.createElement('canvas');
    off.width = 256;
    off.height = 256;
    const octx = off.getContext('2d');
    if (!octx) return;

    // Seamless flat maple wood base (overall lighting gradient is drawn once over the full desk)
    octx.fillStyle = '#e4c79f';
    octx.fillRect(0, 0, 256, 256);

    // Horizontally seamless wood grain fibers (same y & slope at x=0 and x=256)
    for (let i = 0; i < 68; i++) {
      const y = (i * 3.76 + (i % 5) * 0.7) % 256;
      const alpha = 0.025 + (i % 4) * 0.008;
      const amp = 1.2 + (i % 3) * 0.5;
      octx.strokeStyle =
        i % 2 === 0
          ? `rgba(128, 86, 46, ${alpha})`
          : `rgba(255, 248, 236, ${alpha * 1.1})`;
      octx.lineWidth = 0.8 + (i % 2) * 0.45;
      octx.beginPath();
      for (let x = 0; x <= 256; x += 16) {
        const wy = y + Math.sin((x / 256) * Math.PI * 2 + i * 0.9) * amp;
        if (x === 0) octx.moveTo(x, wy);
        else octx.lineTo(x, wy);
      }
      octx.stroke();
    }

    this.woodPatternCanvas = off;
  }

  public resize(containerWidth: number, containerHeight: number): void {
    const marginCmX = 11.5;
    const marginCmY = 13.0;
    const totalWcm = TABLE_WIDTH + marginCmX;
    const totalHcm = TABLE_DEPTH + marginCmY;

    const scaleX = containerWidth / totalWcm;
    const scaleY = containerHeight / totalHcm;
    this.scale = Math.max(2.2, Math.min(scaleX, scaleY));

    this.widthPx = Math.floor(totalWcm * this.scale);
    this.heightPx = Math.floor(totalHcm * this.scale);

    this.padLeft = marginCmX * 0.5 * this.scale;
    this.padRight = marginCmX * 0.5 * this.scale;
    this.padTop = 4.8 * this.scale;
    this.padBottom = 8.2 * this.scale;

    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.canvas.width = Math.round(this.widthPx * this.dpr);
    this.canvas.height = Math.round(this.heightPx * this.dpr);
    this.canvas.style.width = `${this.widthPx}px`;
    this.canvas.style.height = `${this.heightPx}px`;
  }

  public tableToCanvas(xCm: number, yCm: number): { x: number; y: number } {
    return {
      x: this.padLeft + xCm * this.scale,
      y: this.padTop + yCm * this.scale,
    };
  }

  public clientToTable(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    return {
      x: (px - this.padLeft) / this.scale,
      y: (py - this.padTop) / this.scale,
    };
  }

  /** Subtle, understated contact ring (no sparks or camera shake) */
  public spawnImpact(
    xCm: number,
    yCm: number,
    intensity: number,
    color = 'rgba(255, 255, 255, 0.7)',
  ): void {
    if (intensity < 0.06) return;
    this.rings.push({
      x: xCm,
      y: yCm,
      radius: 0.6,
      maxRadius: 1.9 + intensity * 1.4,
      life: 0,
      maxLife: 0.19,
      color,
    });
  }

  public spawnFall(
    cap: CapState,
    player: PlayerInfo | undefined,
    vx: number,
    vy: number,
  ): void {
    const style =
      CAP_STYLES.find((s) => s.id === player?.styleId) ?? CAP_STYLES[0];
    this.fallingCaps.push({
      playerId: cap.playerId,
      style,
      initial: (player?.name || 'P').slice(0, 1).toUpperCase(),
      x: cap.x,
      y: cap.y,
      vx,
      vy,
      angle: cap.angle,
      life: 0,
      maxLife: 0.52,
    });
  }

  public clearEffects(): void {
    this.rings = [];
    this.fallingCaps = [];
  }

  public updateEffects(dt: number): void {
    for (let i = this.rings.length - 1; i >= 0; i--) {
      const r = this.rings[i];
      r.life += dt;
      if (r.life >= r.maxLife) {
        this.rings.splice(i, 1);
        continue;
      }
      const prog = r.life / r.maxLife;
      r.radius = 0.6 + (r.maxRadius - 0.6) * (1 - Math.pow(1 - prog, 2));
    }

    for (let i = this.fallingCaps.length - 1; i >= 0; i--) {
      const f = this.fallingCaps[i];
      f.life += dt;
      if (f.life >= f.maxLife) {
        this.fallingCaps.splice(i, 1);
        continue;
      }
      f.x += f.vx * dt * 0.42;
      f.y += f.vy * dt * 0.42 + 14 * dt;
      f.angle += 6.5 * dt;
    }
  }

  public render(state: RenderState, timeMs: number): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.scale(this.dpr, this.dpr);

    // 1. Clean warm studio floor backdrop around the desk
    this.drawFloorBackdrop(ctx);

    // 2. Falling caps dropping beneath the desk edge
    for (const f of this.fallingCaps) {
      this.drawFallingCap(ctx, f, state.physics.capRadius);
    }

    // 3. The 80x60cm natural wooden desk surface
    this.drawTableSurface(ctx);

    // 4. Center 12cm circular obstacle (hollow portal during Warrior revive)
    this.drawCenterObstacle(ctx, Boolean(state.obstacleHollow), timeMs);

    // 4.5 Demon setup baseline zone & connectivity links
    if (state.demonSetup?.active) {
      this.drawDemonSetupOverlay(ctx, state.caps, state.demonSetup);
    }

    // 5. Three-sided wooden baffles
    this.drawBaffles(ctx);

    // 5.5 Demon revive landing reticle preview
    if (state.demonRevivePreview?.active) {
      this.drawDemonRevivePreview(
        ctx,
        state.demonRevivePreview,
        state.physics.capRadius,
        timeMs,
      );
    }

    // 6. Short bottle-cap-length aim indicator + orbit drag handle (or remote aim)
    const playerMap = new Map(state.players.map((p) => [p.id, p]));
    if (!state.isSimulating && !state.demonSetup?.active && !state.demonRevivePreview?.active) {
      const activeCap = state.caps.find(
        (c) => c.playerId === state.currentTurnPlayerId && c.alive,
      );
      if (activeCap && state.canControl && state.aimAngle !== null) {
        const activePlayer = playerMap.get(activeCap.playerId);
        const activeStyle =
          CAP_STYLES.find((s) => s.id === activePlayer?.styleId) ?? CAP_STYLES[0];
        this.drawShortAimAndHandle(
          ctx,
          activeCap,
          state.aimAngle,
          state.physics.capRadius,
          activeStyle,
          state.draggingHandle,
        );
      } else if (state.remoteAim) {
        const cap = state.caps.find(
          (c) => c.playerId === state.remoteAim!.playerId && c.alive,
        );
        if (cap) {
          this.drawRemoteAim(ctx, cap, state.remoteAim, state.physics.capRadius);
        }
      }
    }

    // 7. Bottle caps
    for (const cap of state.caps) {
      if (!cap.alive) continue;
      const player = playerMap.get(cap.playerId);
      const isTurn =
        !state.isSimulating &&
        !state.demonSetup?.active &&
        !state.demonRevivePreview?.active &&
        cap.playerId === state.currentTurnPlayerId;
      const isDraggingSetup = state.demonSetup?.draggingCapId === cap.playerId;
      let roleBadge: { text: string; isDemon: boolean } | undefined;
      if (state.mode === 'demon' && state.demon) {
        if (cap.playerId === state.demon.demonPlayerId) {
          roleBadge = { text: '魔', isDemon: true };
        } else {
          const wIdx = state.demon.warriorOrder.indexOf(cap.playerId);
          if (wIdx >= 0) {
            roleBadge = { text: `${wIdx + 1}`, isDemon: false };
          }
        }
      }
      this.drawBottleCap(
        ctx,
        cap,
        player,
        state.physics.capRadius,
        isTurn || isDraggingSetup,
        isTurn && state.shotsRemaining > 1,
        isTurn && state.charging ? state.chargePower : 0,
        timeMs,
        roleBadge,
        Boolean(state.ghostCapId && cap.playerId === state.ghostCapId),
      );
    }

    // 8. Soft contact rings
    this.drawRings(ctx);

    ctx.restore();
  }

  private drawFloorBackdrop(ctx: CanvasRenderingContext2D): void {
    ctx.fillStyle = '#e7e2d8';
    ctx.fillRect(0, 0, this.widthPx, this.heightPx);

    // Subtle soft grid dots like a clean stationery mat / studio floor
    ctx.fillStyle = 'rgba(120, 108, 92, 0.14)';
    const step = Math.max(14, Math.round(this.scale * 4));
    for (let x = step * 0.5; x < this.widthPx; x += step) {
      for (let y = step * 0.5; y < this.heightPx; y += step) {
        ctx.beginPath();
        ctx.arc(x, y, 1, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Quiet drop-zone caption under open desk edge
    const dropY = this.padTop + TABLE_DEPTH * this.scale + this.padBottom * 0.62;
    ctx.save();
    ctx.fillStyle = 'rgba(130, 118, 102, 0.72)';
    ctx.font = `600 ${Math.max(10, Math.round(this.scale * 2.1))}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('开放边缘 · 落桌即出局', this.widthPx * 0.5, dropY);
    ctx.restore();
  }

  private drawTableSurface(ctx: CanvasRenderingContext2D): void {
    const tx = this.padLeft;
    const ty = this.padTop;
    const tw = TABLE_WIDTH * this.scale;
    const th = TABLE_DEPTH * this.scale;

    // Soft elevated desk shadow onto studio floor
    ctx.save();
    ctx.shadowColor = 'rgba(65, 48, 30, 0.24)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 9;
    ctx.fillStyle = '#b99264';
    ctx.beginPath();
    ctx.roundRect(tx, ty + 2, tw, th + 5, [2, 2, 5, 5]);
    ctx.fill();
    ctx.restore();

    // Visible birch plywood front thickness rim
    ctx.fillStyle = '#b88e5c';
    ctx.beginPath();
    ctx.roundRect(tx, ty + th - 2, tw, 8, [0, 0, 5, 5]);
    ctx.fill();

    // Main tabletop
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(tx, ty, tw, th, [0, 0, 4, 4]);
    ctx.clip();

    if (this.woodPatternCanvas) {
      const pattern = ctx.createPattern(this.woodPatternCanvas, 'repeat');
      if (pattern) {
        ctx.fillStyle = pattern;
        ctx.fillRect(tx, ty, tw, th);
      }
    } else {
      ctx.fillStyle = '#e3c49b';
      ctx.fillRect(tx, ty, tw, th);
    }

    // Soft natural daylight sheen
    const sheen = ctx.createLinearGradient(tx, ty, tx, ty + th);
    sheen.addColorStop(0, 'rgba(255, 252, 245, 0.14)');
    sheen.addColorStop(1, 'rgba(130, 88, 45, 0.08)');
    ctx.fillStyle = sheen;
    ctx.fillRect(tx, ty, tw, th);

    // Subtle inlaid reference markings (40cm baffle mark & center circle zone)
    const wallEndY = ty + SIDE_WALL_LENGTH * this.scale;
    ctx.strokeStyle = 'rgba(110, 74, 38, 0.14)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(tx + 4, wallEndY);
    ctx.lineTo(tx + tw - 4, wallEndY);
    ctx.stroke();
    ctx.setLineDash([]);

    // Bottom fully open drop edge highlight
    const edgeThick = Math.max(2, this.scale * 0.6);
    ctx.fillStyle = 'rgba(224, 90, 71, 0.36)';
    ctx.fillRect(tx, ty + th - edgeThick, tw, edgeThick);

    // Lower side-gap zone (y = 40..60cm): subtle amber dashed seam indicating low barrier
    ctx.strokeStyle = 'rgba(180, 118, 42, 0.55)';
    ctx.lineWidth = Math.max(1.6, this.scale * 0.45);
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(tx + 1, wallEndY + 2);
    ctx.lineTo(tx + 1, ty + th - 2);
    ctx.moveTo(tx + tw - 1, wallEndY + 2);
    ctx.lineTo(tx + tw - 1, ty + th - 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Gentle wall cast shadow inside top & sides
    const topShadow = ctx.createLinearGradient(tx, ty, tx, ty + 10);
    topShadow.addColorStop(0, 'rgba(80, 50, 22, 0.18)');
    topShadow.addColorStop(1, 'rgba(80, 50, 22, 0)');
    ctx.fillStyle = topShadow;
    ctx.fillRect(tx, ty, tw, 10);

    ctx.restore();
  }

  private drawBaffles(ctx: CanvasRenderingContext2D): void {
    const tx = this.padLeft;
    const ty = this.padTop;
    const tw = TABLE_WIDTH * this.scale;
    const sideH = SIDE_WALL_LENGTH * this.scale;
    const thick = Math.max(7, this.scale * 2.0);

    ctx.save();
    ctx.shadowColor = 'rgba(55, 36, 18, 0.22)';
    ctx.shadowBlur = 6;
    ctx.shadowOffsetY = 2;

    // Warm matte walnut wood guard rails
    ctx.fillStyle = '#7b5537';
    ctx.beginPath();
    ctx.roundRect(tx - thick, ty - thick, tw + thick * 2, thick, [6, 6, 0, 0]);
    ctx.fill();

    ctx.beginPath();
    ctx.roundRect(tx - thick, ty - 1, thick, sideH + 1, [0, 0, 4, 4]);
    ctx.fill();

    ctx.beginPath();
    ctx.roundRect(tx + tw, ty - 1, thick, sideH + 1, [0, 0, 4, 4]);
    ctx.fill();
    ctx.restore();

    // Subtle light bevel along the top face of rails
    ctx.strokeStyle = 'rgba(255, 240, 220, 0.25)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(tx - thick * 0.5, ty + sideH - 2);
    ctx.lineTo(tx - thick * 0.5, ty - thick * 0.5);
    ctx.lineTo(tx + tw + thick * 0.5, ty - thick * 0.5);
    ctx.lineTo(tx + tw + thick * 0.5, ty + sideH - 2);
    ctx.stroke();

    // Rounded wooden/brass end-caps at 40cm wall endpoints
    const postR = Math.max(2.6, WALL_POST_RADIUS * this.scale * 1.35);
    for (const px of [tx, tx + tw]) {
      const py = ty + sideH;
      ctx.beginPath();
      ctx.arc(px, py, postR, 0, Math.PI * 2);
      ctx.fillStyle = '#9a704c';
      ctx.fill();
      ctx.strokeStyle = '#5e3e24';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    // Lower 20cm side-gap thin outer lip bars (separated by a narrow visual slot)
    const gapSlot = Math.max(2.2, this.scale * 0.6);
    const lipThick = Math.max(2.8, this.scale * 0.85);
    const lowerH = (TABLE_DEPTH - SIDE_WALL_LENGTH) * this.scale - 2;
    ctx.fillStyle = 'rgba(138, 102, 68, 0.52)';
    ctx.beginPath();
    ctx.roundRect(tx - gapSlot - lipThick, ty + sideH + 2, lipThick, lowerH, 2);
    ctx.roundRect(tx + tw + gapSlot, ty + sideH + 2, lipThick, lowerH, 2);
    ctx.fill();
  }

  private drawCenterObstacle(
    ctx: CanvasRenderingContext2D,
    isHollow: boolean,
    timeMs: number,
  ): void {
    const pos = this.tableToCanvas(OBSTACLE_X, OBSTACLE_Y);
    const r = OBSTACLE_RADIUS * this.scale;

    ctx.save();

    if (isHollow) {
      // Hollow portal state during Warrior revive turn (pass-through until warrior clears range)
      const pulse = 0.5 + 0.5 * Math.sin(timeMs * 0.007);
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(47, 124, 246, ${0.12 + pulse * 0.08})`;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(37, 99, 235, ${0.65 + pulse * 0.3})`;
      ctx.lineWidth = 2.4;
      ctx.setLineDash([5, 4]);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.beginPath();
      ctx.arc(pos.x, pos.y, r * 0.62, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(47, 124, 246, 0.32)';
      ctx.lineWidth = 1.2;
      ctx.stroke();

      ctx.restore();
      return;
    }

    // Soft ambient shadow
    ctx.beginPath();
    ctx.arc(pos.x + 1.5, pos.y + 3, r * 1.02, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(65, 44, 22, 0.24)';
    ctx.fill();

    // Matte slate ceramic / weighted desk cylinder
    const bodyGrad = ctx.createRadialGradient(
      pos.x - r * 0.3,
      pos.y - r * 0.3,
      r * 0.1,
      pos.x,
      pos.y,
      r,
    );
    bodyGrad.addColorStop(0, '#64748b');
    bodyGrad.addColorStop(0.7, '#475569');
    bodyGrad.addColorStop(1, '#334155');

    ctx.beginPath();
    ctx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
    ctx.fillStyle = bodyGrad;
    ctx.fill();

    ctx.lineWidth = 1.5;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.stroke();

    // Clean recessed inner circle
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, r * 0.48, 0, Math.PI * 2);
    ctx.fillStyle = '#273447';
    ctx.fill();

    ctx.restore();
  }

  private drawDemonSetupOverlay(
    ctx: CanvasRenderingContext2D,
    caps: CapState[],
    setup: {
      active: boolean;
      draggingCapId: string | null;
      valid: boolean;
      edges: Array<[string, string]>;
    },
  ): void {
    const topLeft = this.tableToCanvas(0.5, DEMON_SETUP_MIN_Y);
    const botRight = this.tableToCanvas(TABLE_WIDTH - 0.5, TABLE_DEPTH - 0.5);
    const w = botRight.x - topLeft.x;
    const h = botRight.y - topLeft.y;

    ctx.save();
    ctx.fillStyle = setup.valid
      ? 'rgba(20, 160, 111, 0.09)'
      : 'rgba(224, 90, 71, 0.09)';
    ctx.strokeStyle = setup.valid
      ? 'rgba(20, 160, 111, 0.45)'
      : 'rgba(224, 90, 71, 0.52)';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.roundRect(topLeft.x, topLeft.y, w, h, 6);
    ctx.fill();
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = setup.valid
      ? 'rgba(12, 120, 82, 0.72)'
      : 'rgba(185, 61, 44, 0.78)';
    ctx.font = `700 ${Math.max(10, Math.round(this.scale * 2.1))}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText('底线摆棋区 · 4枚棋子紧挨连成整体', topLeft.x + w * 0.5, topLeft.y + 4);

    // Draw connecting links between touching caps
    const capMap = new Map(caps.map((c) => [c.playerId, c]));
    ctx.strokeStyle = setup.valid
      ? 'rgba(20, 160, 111, 0.75)'
      : 'rgba(234, 179, 8, 0.8)';
    ctx.lineWidth = Math.max(3, this.scale * 0.7);
    ctx.lineCap = 'round';
    for (const [idA, idB] of setup.edges) {
      const a = capMap.get(idA);
      const b = capMap.get(idB);
      if (!a || !b) continue;
      const pa = this.tableToCanvas(a.x, a.y);
      const pb = this.tableToCanvas(b.x, b.y);
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
      ctx.stroke();
    }

    ctx.restore();
  }

  private drawDemonRevivePreview(
    ctx: CanvasRenderingContext2D,
    preview: { x: number; y: number; valid: boolean; styleId: string },
    radiusCm: number,
    timeMs: number,
  ): void {
    const pos = this.tableToCanvas(preview.x, preview.y);
    const r = radiusCm * this.scale;
    const pulse = 0.5 + 0.5 * Math.sin(timeMs * 0.008);
    const style =
      CAP_STYLES.find((s) => s.id === preview.styleId) ?? CAP_STYLES[0];

    ctx.save();
    // Pulsing outer target ring
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, r + 4 + pulse * 3, 0, Math.PI * 2);
    ctx.strokeStyle = preview.valid
      ? `rgba(20, 160, 111, ${0.55 + pulse * 0.35})`
      : `rgba(224, 90, 71, ${0.65 + pulse * 0.3})`;
    ctx.lineWidth = 2.2;
    ctx.setLineDash([4, 3]);
    ctx.stroke();
    ctx.setLineDash([]);

    // Translucent Demon cap preview
    ctx.globalAlpha = preview.valid ? 0.65 : 0.4;
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
    ctx.fillStyle = preview.valid ? style.primary : '#e05a47';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();

    ctx.globalAlpha = 0.95;
    ctx.fillStyle = '#ffffff';
    ctx.font = `900 ${Math.max(10, Math.round(r * 0.72))}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(preview.valid ? '魔' : '×', pos.x, pos.y + 0.5);

    ctx.restore();
  }

  private drawBottleCap(
    ctx: CanvasRenderingContext2D,
    cap: CapState,
    player: PlayerInfo | undefined,
    radiusCm: number,
    isActiveTurn: boolean,
    isDoubleShot: boolean,
    chargePower: number,
    timeMs: number,
    roleBadge?: { text: string; isDemon: boolean },
    isGhost = false,
  ): void {
    const pos = this.tableToCanvas(cap.x, cap.y);
    const r = radiusCm * this.scale;
    const style =
      CAP_STYLES.find((s) => s.id === player?.styleId) ?? CAP_STYLES[0];
    const initial = (player?.name || '盖').slice(0, 1).toUpperCase();

    ctx.save();

    if (isGhost) {
      // Dashed translucent aura indicating pass-through revive state (no cap-to-cap collision)
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, r + 4.5, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(59, 130, 246, 0.72)';
      ctx.lineWidth = 1.8;
      ctx.setLineDash([4, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 0.76;
    }

    // Clean active-turn halo
    if (isActiveTurn) {
      const pulse = 0.5 + 0.5 * Math.sin(timeMs * 0.0055);
      const ringR = r + 3.2 + pulse * 2.2;
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, ringR, 0, Math.PI * 2);
      ctx.strokeStyle = isDoubleShot
        ? `rgba(224, 90, 71, ${0.55 + pulse * 0.35})`
        : `rgba(47, 124, 246, ${0.5 + pulse * 0.35})`;
      ctx.lineWidth = 2;
      ctx.stroke();

      // Clean radial charge arc around cap while holding
      if (chargePower > 0.01) {
        ctx.beginPath();
        ctx.arc(
          pos.x,
          pos.y,
          r + 5.5,
          -Math.PI / 2,
          -Math.PI / 2 + Math.PI * 2 * chargePower,
        );
        ctx.strokeStyle =
          chargePower > 0.78 ? '#e05a47' : chargePower > 0.42 ? '#eab308' : '#10b981';
        ctx.lineWidth = 2.8;
        ctx.lineCap = 'round';
        ctx.stroke();
      }
    }

    // Soft natural contact shadow
    ctx.beginPath();
    ctx.arc(pos.x + 1.2, pos.y + 2.2, r * 1.03, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(60, 38, 16, 0.25)';
    ctx.fill();

    // Crimped metal bottle cap
    ctx.translate(pos.x, pos.y);
    ctx.rotate(cap.angle);

    const teeth = 21;
    const outerR = r * 1.04;
    const valleyR = r * 0.91;

    ctx.beginPath();
    for (let i = 0; i < teeth * 2; i++) {
      const a = (i * Math.PI) / teeth;
      const rad = i % 2 === 0 ? outerR : valleyR;
      const x = Math.cos(a) * rad;
      const y = Math.sin(a) * rad;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = style.rim;
    ctx.fill();

    // Smooth painted metal crown top
    const domeR = r * 0.78;
    const grad = ctx.createRadialGradient(
      -domeR * 0.32,
      -domeR * 0.32,
      domeR * 0.1,
      0,
      0,
      domeR,
    );
    grad.addColorStop(0, style.highlight);
    grad.addColorStop(0.32, style.primary);
    grad.addColorStop(1, style.rim);

    ctx.beginPath();
    ctx.arc(0, 0, domeR, 0, Math.PI * 2);
    ctx.fillStyle = grad;
    ctx.fill();

    // Subtle crisp inner circle
    ctx.beginPath();
    ctx.arc(0, 0, domeR * 0.76, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.42)';
    ctx.lineWidth = 0.9;
    ctx.stroke();

    // Upright initial
    ctx.rotate(-cap.angle);
    ctx.fillStyle = style.accent;
    ctx.font = `800 ${Math.max(9, Math.round(r * 0.68))}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(initial, 0, 0.5);

    // Optional Demon Mode role corner badge ("魔" for Demon, "1"/"2"/"3" for Warriors)
    if (roleBadge) {
      const badgeR = Math.max(5.8, r * 0.42);
      const bx = r * 0.72;
      const by = -r * 0.72;
      ctx.beginPath();
      ctx.arc(bx, by, badgeR, 0, Math.PI * 2);
      ctx.fillStyle = roleBadge.isDemon ? '#991b1b' : '#1e293b';
      ctx.fill();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = roleBadge.isDemon ? '#fde047' : '#ffffff';
      ctx.stroke();

      ctx.fillStyle = roleBadge.isDemon ? '#fef08a' : '#ffffff';
      ctx.font = `900 ${Math.max(8, Math.round(badgeR * 1.15))}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(roleBadge.text, bx, by + 0.5);
    }

    ctx.restore();
  }

  private drawFallingCap(
    ctx: CanvasRenderingContext2D,
    f: FallingCapVisual,
    radiusCm: number,
  ): void {
    const prog = Math.min(1, f.life / f.maxLife);
    const pos = this.tableToCanvas(f.x, f.y);
    const r = radiusCm * this.scale * (1 - prog * 0.48);

    ctx.save();
    ctx.globalAlpha = Math.max(0, 1 - prog);
    ctx.translate(pos.x, pos.y);
    ctx.rotate(f.angle);
    ctx.scale(1, Math.max(0.4, Math.abs(Math.cos(prog * Math.PI * 1.8))));

    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fillStyle = f.style.primary;
    ctx.fill();
    ctx.strokeStyle = f.style.rim;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.restore();
  }

  /**
   * Short cap-length directional arrow (~1.1 cap diameter ahead of rim)
   * + fixed-radius draggable aim handle behind the cap for intuitive, misfire-free aiming.
   */
  private drawShortAimAndHandle(
    ctx: CanvasRenderingContext2D,
    cap: CapState,
    angle: number,
    radiusCm: number,
    style: CapStyle,
    draggingHandle: boolean,
  ): void {
    const start = this.tableToCanvas(cap.x, cap.y);
    const rPx = radiusCm * this.scale;
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);

    ctx.save();

    // 1. Short forward directional arrow — ~1 bottle-cap diameter ahead of rim
    const arrowStartDist = rPx + 2.5;
    const arrowLenPx = radiusCm * 2.0 * this.scale;
    const tipDist = arrowStartDist + arrowLenPx;
    const ax0 = start.x + dx * arrowStartDist;
    const ay0 = start.y + dy * arrowStartDist;
    const ax1 = start.x + dx * tipDist;
    const ay1 = start.y + dy * tipDist;

    // Shaft
    ctx.strokeStyle = style.primary;
    ctx.lineWidth = Math.max(3, this.scale * 0.78);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(ax0, ay0);
    ctx.lineTo(ax1 - dx * 5, ay1 - dy * 5);
    ctx.stroke();

    // Crisp compact arrowhead
    const headLen = Math.max(7.5, this.scale * 1.9);
    const headAngle = 0.52;
    ctx.fillStyle = style.primary;
    ctx.beginPath();
    ctx.moveTo(ax1, ay1);
    ctx.lineTo(
      ax1 - Math.cos(angle - headAngle) * headLen,
      ay1 - Math.sin(angle - headAngle) * headLen,
    );
    ctx.lineTo(
      ax1 - Math.cos(angle + headAngle) * headLen,
      ay1 - Math.sin(angle + headAngle) * headLen,
    );
    ctx.closePath();
    ctx.fill();

    // 2. Back dashed tail + draggable white orbit handle
    const handleDistPx = AIM_HANDLE_DIST_CM * this.scale;
    const hx = start.x - dx * handleDistPx;
    const hy = start.y - dy * handleDistPx;

    ctx.strokeStyle = style.primary;
    ctx.globalAlpha = 0.68;
    ctx.lineWidth = 1.8;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(start.x - dx * (rPx + 3), start.y - dy * (rPx + 3));
    ctx.lineTo(hx, hy);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    // Handle drop shadow + crisp white knob with colored rim
    const knobR = Math.max(7.5, this.scale * (draggingHandle ? 2.15 : 1.85));
    ctx.beginPath();
    ctx.arc(hx, hy + 1.5, knobR, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(40, 30, 18, 0.2)';
    ctx.fill();

    ctx.beginPath();
    ctx.arc(hx, hy, knobR, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = draggingHandle ? 3 : 2.4;
    ctx.strokeStyle = style.primary;
    ctx.stroke();

    ctx.restore();
  }

  private drawRemoteAim(
    ctx: CanvasRenderingContext2D,
    cap: CapState,
    remoteAim: { angle: number; charging: boolean; power: number },
    radiusCm: number,
  ): void {
    const start = this.tableToCanvas(cap.x, cap.y);
    const len = (radiusCm * 2.1 + 1.6) * this.scale;
    const endX = start.x + Math.cos(remoteAim.angle) * len;
    const endY = start.y + Math.sin(remoteAim.angle) * len;

    ctx.save();
    ctx.strokeStyle = remoteAim.charging
      ? 'rgba(224, 90, 71, 0.65)'
      : 'rgba(35, 38, 43, 0.35)';
    ctx.lineWidth = 2;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(endX, endY);
    ctx.stroke();
    ctx.restore();
  }

  private drawRings(ctx: CanvasRenderingContext2D): void {
    for (const r of this.rings) {
      const alpha = Math.max(0, 1 - r.life / r.maxLife);
      const pos = this.tableToCanvas(r.x, r.y);
      ctx.save();
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, r.radius * this.scale, 0, Math.PI * 2);
      ctx.strokeStyle = r.color;
      ctx.globalAlpha = alpha * 0.38;
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.restore();
    }
  }
}
