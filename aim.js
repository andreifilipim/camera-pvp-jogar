// Teste de acerto: verifica se o centro da imagem (a mira) está sobre
// a cabeça, o tronco ou os membros de alguma pessoa detectada.
//
// Com object-fit: cover centralizado, o centro da tela = centro do vídeo,
// então a mira é sempre o ponto (vw/2, vh/2) em pixels do vídeo.

const VIS = 0.35; // visibilidade mínima de um ponto do corpo

const HEAD_POINTS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const LIMBS = [
  [11, 13], [13, 15], // braço esquerdo
  [12, 14], [14, 16], // braço direito
  [23, 25], [25, 27], // perna esquerda
  [24, 26], [26, 28], // perna direita
];

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function distToSegment(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy || 1e-6;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function pointInPolygon(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function expand(poly, factor) {
  const cx = poly.reduce((s, p) => s + p.x, 0) / poly.length;
  const cy = poly.reduce((s, p) => s + p.y, 0) / poly.length;
  return poly.map((p) => ({ x: cx + (p.x - cx) * factor, y: cy + (p.y - cy) * factor }));
}

/** Converte landmarks normalizados de uma pose em pixels do vídeo. */
function toPixels(landmarks, vw, vh) {
  return landmarks.map((l) => ({ x: l.x * vw, y: l.y * vh, v: l.visibility ?? 1 }));
}

/** Monta as regiões de acerto de uma pose (em pixels do vídeo). */
export function bodyRegions(landmarks, vw, vh) {
  const P = toPixels(landmarks, vw, vh);
  const ok = (i) => P[i].v >= VIS;

  // Escala de referência: largura dos ombros, senão distância entre orelhas
  let scale = 0;
  if (ok(11) && ok(12)) scale = dist(P[11], P[12]);
  if (!scale && ok(7) && ok(8)) scale = dist(P[7], P[8]) * 2.2;
  if (!scale) scale = Math.min(vw, vh) * 0.15;

  // Cabeça: círculo em torno dos pontos do rosto
  let head = null;
  const hp = HEAD_POINTS.filter(ok).map((i) => P[i]);
  if (hp.length >= 2) {
    const cx = hp.reduce((s, p) => s + p.x, 0) / hp.length;
    const cy = hp.reduce((s, p) => s + p.y, 0) / hp.length;
    const earW = ok(7) && ok(8) ? dist(P[7], P[8]) : 0;
    const r = Math.max(earW * 0.75, scale * 0.38);
    head = { x: cx, y: cy - r * 0.15, r };
  }

  // Tronco: ombros + quadris (ou estimado se os quadris estiverem fora da imagem)
  let torso = null;
  if (ok(11) && ok(12)) {
    const ls = P[11], rs = P[12];
    let lh = P[23], rh = P[24];
    if (!(ok(23) && ok(24))) {
      // perpendicular "para baixo" à linha dos ombros
      let nx = -(rs.y - ls.y), ny = rs.x - ls.x;
      const n = Math.hypot(nx, ny) || 1;
      nx /= n; ny /= n;
      if (ny < 0) { nx = -nx; ny = -ny; }
      const d = scale * 1.5;
      lh = { x: ls.x + nx * d, y: ls.y + ny * d };
      rh = { x: rs.x + nx * d, y: rs.y + ny * d };
    }
    torso = expand([ls, rs, rh, lh], 1.15);
  }

  // Membros: segmentos com espessura
  const limbR = scale * 0.16;
  const limbs = LIMBS.filter(([a, b]) => ok(a) && ok(b)).map(([a, b]) => [P[a], P[b]]);

  return { head, torso, limbs, limbR, P, ok };
}

/**
 * Retorna 'head' | 'torso' | 'limb' | null para o ponto central da imagem.
 * Se houver várias pessoas, pega a parte de maior dano atingida.
 */
export function hitTest(poses, vw, vh) {
  if (!poses || !poses.length || !vw || !vh) return null;
  const c = { x: vw / 2, y: vh / 2 };
  const rank = { head: 3, torso: 2, limb: 1 };
  let best = null;

  for (const lm of poses) {
    const R = bodyRegions(lm, vw, vh);
    let part = null;
    if (R.head && dist(c, R.head) <= R.head.r) part = 'head';
    else if (R.torso && pointInPolygon(c, R.torso)) part = 'torso';
    else if (R.limbs.some(([a, b]) => distToSegment(c, a, b) <= R.limbR)) part = 'limb';
    if (part && (!best || rank[part] > rank[best])) best = part;
  }
  return best;
}
