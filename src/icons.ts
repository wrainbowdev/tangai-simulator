/**
 * Clean, uniform geometric SVG icons for Tangai Simulator.
 * Replaces generic emoji icons with cohesive mobile-game iconography.
 */
const svg = (body: string, size = 18) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
  back: () => svg(`<path d="M15 18l-6-6 6-6"/>`),
  close: () => svg(`<path d="M18 6L6 18M6 6l12 12"/>`, 17),
  soundOn: () =>
    svg(
      `<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.8 5.8a9 9 0 0 1 0 12.4"/>`,
      17,
    ),
  soundOff: () =>
    svg(
      `<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/>`,
      17,
    ),
  sliders: () =>
    svg(
      `<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="2" y1="14" x2="6" y2="14"/><line x1="10" y1="8" x2="14" y2="8"/><line x1="18" y1="16" x2="22" y2="16"/>`,
      17,
    ),
  book: () =>
    svg(
      `<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 0 1 4.9.8c0 1.6-2.4 2.2-2.4 3.4"/><circle cx="12" cy="17.2" r="0.6" fill="currentColor" stroke="none"/>`,
      17,
    ),
  share: () =>
    svg(
      `<path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/>`,
      17,
    ),
  copy: () =>
    svg(
      `<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>`,
      16,
    ),
  qr: () =>
    svg(
      `<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v3M14 20h7"/>`,
      16,
    ),
  users: () =>
    svg(
      `<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>`,
      20,
    ),
  wifi: () =>
    svg(
      `<path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><circle cx="12" cy="20" r="1" fill="currentColor" stroke="none"/>`,
      20,
    ),
  play: () =>
    svg(`<polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/>`, 17),
  trophy: () =>
    svg(
      `<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>`,
      28,
    ),
  refresh: () =>
    svg(
      `<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>`,
      17,
    ),
  check: () => svg(`<polyline points="20 6 9 17 4 12"/>`, 17),
  smile: () =>
    svg(
      `<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5c1 1.5 2.2 2.2 3.5 2.2s2.5-.7 3.5-2.2"/><circle cx="9.2" cy="10" r="0.9" fill="currentColor" stroke="none"/><circle cx="14.8" cy="10" r="0.9" fill="currentColor" stroke="none"/>`,
      17,
    ),
};

/**
 * Clean miniature tabletop illustration for the Home screen centerpiece.
 * Shows the 80x60cm 3-walled desk, center 6cm pillar, and two bottle caps mid-aim.
 */
export function renderTableIllustration(): string {
  return `
    <svg class="hero-board-svg" viewBox="0 0 240 172" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <!-- Desk drop shadow -->
      <rect x="26" y="24" width="188" height="132" rx="8" fill="#D5CCB9"/>
      <!-- Desk plywood front rim -->
      <rect x="26" y="144" width="188" height="10" rx="4" fill="#BA905E"/>
      <!-- Maple wood tabletop -->
      <rect x="26" y="18" width="188" height="130" rx="4" fill="#E6C9A2"/>
      <!-- Subtle 40cm line -->
      <line x1="28" y1="104" x2="212" y2="104" stroke="#9B7245" stroke-opacity="0.22" stroke-dasharray="4 4"/>
      <!-- Open bottom edge & lower side-gap low rails -->
      <rect x="26" y="144" width="188" height="4" fill="#E05A47" fill-opacity="0.38"/>
      <rect x="19" y="110" width="3.5" height="36" rx="1.5" fill="#9A704C" fill-opacity="0.55"/>
      <rect x="217.5" y="110" width="3.5" height="36" rx="1.5" fill="#9A704C" fill-opacity="0.55"/>
      <!-- 3-sided walnut baffles -->
      <path d="M18 16C18 12.686 20.686 10 24 10H216C219.314 10 222 12.686 222 16V104C222 106.209 220.209 108 218 108H214V18H26V108H22C19.791 108 18 106.209 18 104V16Z" fill="#7B5537"/>
      <!-- Center 12cm circular obstacle (doubled) -->
      <circle cx="121" cy="85" r="18" fill="#8C6740" fill-opacity="0.22"/>
      <circle cx="120" cy="83" r="17.5" fill="#475569"/>
      <circle cx="120" cy="83" r="8.5" fill="#273447"/>
      <!-- Short directional arrow (~1 cap length) + back orbit aim handle -->
      <line x1="74" y1="98" x2="108" y2="83" stroke="#DC2626" stroke-width="2.8" stroke-linecap="round"/>
      <polygon points="114,80 104,80 107,88" fill="#DC2626"/>
      <line x1="60" y1="104" x2="40" y2="113" stroke="#DC2626" stroke-opacity="0.6" stroke-width="1.8" stroke-dasharray="3 3"/>
      <circle cx="38" cy="114" r="6" fill="#FFFFFF" stroke="#DC2626" stroke-width="2"/>
      <!-- Red Bottle Cap (doubled) -->
      <circle cx="75" cy="100" r="13.5" fill="#7A5229" fill-opacity="0.22"/>
      <circle cx="74" cy="98" r="13.5" fill="#991B1B"/>
      <circle cx="74" cy="98" r="10.4" fill="#DC2626"/>
      <circle cx="74" cy="98" r="7.8" stroke="white" stroke-opacity="0.45" stroke-width="1"/>
      <!-- Blue Bottle Cap (doubled) -->
      <circle cx="171" cy="60" r="13.5" fill="#7A5229" fill-opacity="0.22"/>
      <circle cx="170" cy="58" r="13.5" fill="#1E40AF"/>
      <circle cx="170" cy="58" r="10.4" fill="#2563EB"/>
      <circle cx="170" cy="58" r="7.8" stroke="white" stroke-opacity="0.45" stroke-width="1"/>
    </svg>
  `;
}
