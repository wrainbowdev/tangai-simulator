import QRCode from 'qrcode';
import type { BoOption, GameMode } from '../shared/types.js';

export function isWeChatBrowser(): boolean {
  return /MicroMessenger/i.test(navigator.userAgent);
}

/**
 * Sync CSS `--app-height` to the real visible viewport height.
 * Prevents WeChat bottom navigation bar or iOS Safari toolbar from clipping controls.
 */
export function setupMobileViewport(): void {
  const applyHeight = () => {
    const h = window.visualViewport?.height || window.innerHeight;
    document.documentElement.style.setProperty('--app-height', `${Math.round(h)}px`);
  };
  applyHeight();
  window.addEventListener('resize', applyHeight);
  window.visualViewport?.addEventListener('resize', applyHeight);
  window.addEventListener('orientationchange', () => setTimeout(applyHeight, 120));
}

export function getRoomCodeFromUrl(): string | null {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('room');
  if (!raw) return null;
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return cleaned.length >= 4 && cleaned.length <= 8 ? cleaned : null;
}

export function setRoomCodeInUrl(roomCode: string | null): void {
  try {
    const url = new URL(window.location.href);
    if (roomCode) {
      url.searchParams.set('room', roomCode);
    } else {
      url.searchParams.delete('room');
    }
    window.history.replaceState({}, '', url.toString());
  } catch {
    // ignore
  }
}

export function buildRoomShareUrl(roomCode: string): string {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', roomCode);
  return url.toString();
}

export function buildInviteText(
  roomCode: string,
  boX: BoOption,
  hostName: string,
  mode: GameMode = 'snooker',
): string {
  const shareUrl = buildRoomShareUrl(roomCode);
  const modeLabel = mode === 'demon' ? '魔王模式 4人局' : `斯诺克 BO${boX}`;
  return `【弹盖模拟器 · ${modeLabel}】\n${hostName} 邀请你来课桌弹瓶盖！\n房间号：${roomCode}\n点击链接直接入座：${shareUrl}`;
}

export async function copyTextWithFallback(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through
    }
  }

  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Generate a clean, daylight tabletop-style invite poster with scannable QR code.
 * In WeChat WebView, users can long-press the resulting <img> to send directly to friends/groups.
 */
export async function generateInvitePosterDataUrl(
  roomCode: string,
  boX: BoOption,
  hostName: string,
  mode: GameMode = 'snooker',
): Promise<string> {
  const shareUrl = buildRoomShareUrl(roomCode);
  const w = 640;
  const h = 820;

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  // Warm ivory paper background
  ctx.fillStyle = '#f4f0e8';
  ctx.fillRect(0, 0, w, h);

  // Inner white boardgame card
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.roundRect(28, 28, w - 56, h - 56, 28);
  ctx.fill();
  ctx.strokeStyle = 'rgba(45, 38, 28, 0.1)';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Warm wood top accent bar
  ctx.fillStyle = '#e6c9a2';
  ctx.beginPath();
  ctx.roundRect(28, 28, w - 56, 18, [28, 28, 0, 0]);
  ctx.fill();

  // Title
  ctx.fillStyle = '#949ba5';
  ctx.font = '800 18px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('TANGAI SIMULATOR', w / 2, 96);

  ctx.fillStyle = '#23262b';
  ctx.font = '900 42px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.fillText('弹盖模拟器', w / 2, 148);

  ctx.fillStyle = '#69707a';
  ctx.font = '700 22px -apple-system, BlinkMacSystemFont, sans-serif';
  const subTitle =
    mode === 'demon'
      ? `${hostName} 邀请你加入 · 魔王模式 4人局`
      : `${hostName} 邀请你加入 · 斯诺克 BO${boX}`;
  ctx.fillText(subTitle, w / 2, 194);

  // Room code box
  ctx.fillStyle = '#f4f0e8';
  ctx.beginPath();
  ctx.roundRect(96, 228, w - 192, 124, 20);
  ctx.fill();

  ctx.fillStyle = '#69707a';
  ctx.font = '700 19px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.fillText('房间号', w / 2, 266);

  ctx.fillStyle = '#23262b';
  ctx.font = '900 60px monospace';
  ctx.fillText(roomCode.split('').join(' '), w / 2, 330);

  // QR Code
  const qrCanvas = document.createElement('canvas');
  await QRCode.toCanvas(qrCanvas, shareUrl, {
    width: 280,
    margin: 2,
    color: {
      dark: '#23262b',
      light: '#ffffff',
    },
  });

  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = 'rgba(45, 38, 28, 0.12)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect((w - 304) / 2, 390, 304, 304, 20);
  ctx.fill();
  ctx.stroke();
  ctx.drawImage(qrCanvas, (w - 280) / 2, 402, 280, 280);

  // Footer instructions
  ctx.fillStyle = '#23262b';
  ctx.font = '800 22px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.fillText('微信长按识别二维码，或输入房间号加入', w / 2, 742);

  ctx.fillStyle = '#949ba5';
  ctx.font = '600 17px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.fillText(
    mode === 'demon'
      ? '80×60cm 课桌 · 1 魔王 vs 3 勇士'
      : '80×60cm 三面隔板课桌 · 1v1 先到21分',
    w / 2,
    774,
  );

  return canvas.toDataURL('image/png');
}
