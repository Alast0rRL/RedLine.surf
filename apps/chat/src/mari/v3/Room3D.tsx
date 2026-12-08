import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { reducedMotion } from '../../lib/motion';
import { CodeRain } from './CodeRain';

/*
 * 3D-комната RedHead на весь экран, за интерфейсом (просьба владельца 08.12.2026: «сделай 3д комнату,
 * и оставь старое» — оформление экрана прежнее, меняется только фон).
 *
 * Что в комнате: пол, задняя и боковые стены, потолок; на задней стене бежит красный код (холст как в
 * CodeRain, натянутый текстурой); вдоль стыков стен и пола — красный неон; в центре на полу —
 * подсвеченная площадка, на которой стоит RedHead (сама RedHead пока рисуется поверх, в интерфейсе).
 * Камера медленно покачивается, чтобы чувствовалась глубина.
 *
 * Экономия батареи: не чаще FPS кадров в секунду, плотность пикселей ≤ 2, стоп вне экрана и в фоне,
 * при «меньше движения» — один неподвижный кадр. Нет WebGL — вместо комнаты плоский падающий код.
 */

const FPS = 30;
const ROOM = { w: 7, h: 4.2, d: 8 }; // ширина, высота, глубина комнаты в условных метрах
const CODE_FPS = 12; // как часто обновляется код на стене (медленнее кадров — дешевле)

/** Цвета комнаты под тему приложения: светлая — светло-серые стены, тёмная — почти чёрные. */
function palette(dark: boolean) {
  return dark
    ? { wall: 0x161215, floor: 0x0f0c0e, ceil: 0x121012, ambient: 0.55, codeBg: '#161215', codeAlpha: 0.9 }
    : { wall: 0xeeebe8, floor: 0xe2deda, ceil: 0xf4f2f0, ambient: 1.25, codeBg: '#eeebe8', codeAlpha: 0.42 };
}

/** Холст с падающим кодом для задней стены. Возвращает холст и функцию «следующий кадр». */
function makeCodeWall(bg: string, alpha: number) {
  const W = 512;
  const H = 320;
  const CELL = 16;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  const glyphs = 'アイウエオカキクケコサシスセソタチツテト0123456789ABCDEF<>/{}[]=+*#$%&'.split('');
  const cols = Array.from({ length: Math.ceil(W / CELL) }, () => Math.floor(Math.random() * (H / CELL)));
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  ctx.font = `${CELL - 2}px ui-monospace, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const step = () => {
    // заливаем фон стены с прозрачностью — старые символы тускнеют в хвост
    ctx.globalAlpha = 0.12;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    ctx.globalAlpha = alpha;
    for (let i = 0; i < cols.length; i++) {
      const y = cols[i] * CELL;
      ctx.fillStyle = '#e53935';
      ctx.fillText(glyphs[(Math.random() * glyphs.length) | 0], i * CELL + CELL / 2, y);
      cols[i] = y > H && Math.random() > 0.96 ? 0 : cols[i] + 1;
    }
    ctx.globalAlpha = 1;
  };
  for (let i = 0; i < 40; i++) step(); // сразу с хвостами, а не с пустой стены
  return { canvas, step };
}

/** Есть ли WebGL: без него комнату не построить. */
function hasWebGL(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch {
    return false;
  }
}

export function Room3D() {
  const host = useRef<HTMLDivElement>(null);
  const [fallback] = useState(() => !hasWebGL());

  useEffect(() => {
    const el = host.current;
    if (!el || fallback) return;
    const dark = document.documentElement.dataset.theme === 'dark';
    const pal = palette(dark);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'low-power' });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    el.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(pal.wall);
    scene.fog = new THREE.Fog(pal.wall, ROOM.d * 0.9, ROOM.d * 2.2); // дальние углы мягко тонут

    const camera = new THREE.PerspectiveCamera(52, 1, 0.1, 50);
    const camBase = new THREE.Vector3(0, 1.55, ROOM.d / 2 - 0.4);
    const target = new THREE.Vector3(0, 1.35, -ROOM.d / 2);

    // ---------- стены, пол, потолок ----------
    const mat = (color: number, roughness = 0.9) => new THREE.MeshStandardMaterial({ color, roughness, metalness: 0.05 });
    const plane = (w: number, h: number, m: THREE.Material) => new THREE.Mesh(new THREE.PlaneGeometry(w, h), m);
    const disposables: { dispose(): void }[] = [];

    const floor = plane(ROOM.w, ROOM.d, mat(pal.floor, 0.55));
    floor.rotation.x = -Math.PI / 2;
    scene.add(floor);
    const ceil = plane(ROOM.w, ROOM.d, mat(pal.ceil));
    ceil.rotation.x = Math.PI / 2;
    ceil.position.y = ROOM.h;
    scene.add(ceil);
    for (const side of [-1, 1]) {
      const wall = plane(ROOM.d, ROOM.h, mat(pal.wall));
      wall.rotation.y = (-side * Math.PI) / 2;
      wall.position.set((side * ROOM.w) / 2, ROOM.h / 2, 0);
      scene.add(wall);
    }

    // задняя стена — с бегущим кодом
    const code = makeCodeWall(pal.codeBg, pal.codeAlpha);
    const codeTex = new THREE.CanvasTexture(code.canvas);
    codeTex.colorSpace = THREE.SRGBColorSpace;
    disposables.push(codeTex);
    const back = plane(ROOM.w, ROOM.h, new THREE.MeshStandardMaterial({ map: codeTex, roughness: 1, emissive: 0xffffff, emissiveMap: codeTex, emissiveIntensity: dark ? 0.55 : 0.12 }));
    back.position.set(0, ROOM.h / 2, -ROOM.d / 2);
    scene.add(back);

    // сетка на полу — тонкие красные линии «цифрового пространства»
    const grid = new THREE.GridHelper(ROOM.w, 14, 0xe53935, 0xe53935);
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = dark ? 0.22 : 0.14;
    grid.scale.z = ROOM.d / ROOM.w;
    grid.position.y = 0.002;
    scene.add(grid);

    // ---------- неон по стыкам ----------
    const neon = new THREE.MeshBasicMaterial({ color: 0xff3b3b });
    const bar = (len: number, x: number, y: number, z: number, alongZ: boolean) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(alongZ ? 0.035 : len, 0.035, alongZ ? len : 0.035), neon);
      m.position.set(x, y, z);
      scene.add(m);
    };
    bar(ROOM.w, 0, 0.02, -ROOM.d / 2 + 0.02, false); // пол у задней стены
    bar(ROOM.w, 0, ROOM.h - 0.02, -ROOM.d / 2 + 0.02, false); // потолок у задней стены
    for (const side of [-1, 1]) {
      bar(ROOM.d, (side * ROOM.w) / 2 - side * 0.02, 0.02, 0, true); // пол у боковых стен
      bar(ROOM.d, (side * ROOM.w) / 2 - side * 0.02, ROOM.h - 0.02, 0, true); // потолок у боковых
    }

    // ---------- площадка RedHead ----------
    const padZ = -3.0; // у задней стены: на экране площадка ложится прямо под RedHead
    const pad = new THREE.Mesh(new THREE.CylinderGeometry(0.7, 0.78, 0.08, 64), mat(dark ? 0x1d1719 : 0xf7f5f3, 0.4));
    pad.position.set(0, 0.04, padZ);
    scene.add(pad);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.74, 0.022, 12, 96), neon);
    ring.rotation.x = Math.PI / 2;
    ring.position.set(0, 0.085, padZ);
    scene.add(ring);

    // ---------- свет ----------
    scene.add(new THREE.HemisphereLight(0xffffff, pal.floor, pal.ambient));
    const key = new THREE.DirectionalLight(0xffffff, dark ? 0.5 : 0.9);
    key.position.set(2, 4, 3);
    scene.add(key);
    const redGlow = new THREE.PointLight(0xff3030, dark ? 6 : 3, 6, 2); // красный отсвет от площадки
    redGlow.position.set(0, 0.6, padZ);
    scene.add(redGlow);
    const backGlow = new THREE.PointLight(0xff3030, dark ? 4 : 2, 7, 2); // подсветка стены с кодом
    backGlow.position.set(0, ROOM.h * 0.6, -ROOM.d / 2 + 1);
    scene.add(backGlow);

    // ---------- размер, кадры, стоп ----------
    const resize = () => {
      const w = Math.max(1, el.clientWidth);
      const h = Math.max(1, el.clientHeight);
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      // на узком высоком экране отодвигаемся, чтобы стены были видны по бокам
      camera.fov = camera.aspect < 0.6 ? 62 : 52;
      camera.updateProjectionMatrix();
    };
    const t0 = performance.now();
    let lastCode = 0;
    const draw = (now: number) => {
      const t = (now - t0) / 1000;
      // медленное покачивание камеры: ±0.25 м вбок, ±0.08 м вверх-вниз, период ~14 с
      camera.position.set(camBase.x + Math.sin(t * 0.45) * 0.25, camBase.y + Math.sin(t * 0.31) * 0.08, camBase.z);
      camera.lookAt(target);
      ring.scale.setScalar(1 + Math.sin(t * 1.6) * 0.015);
      redGlow.intensity = (dark ? 6 : 3) * (0.85 + 0.15 * Math.sin(t * 1.6));
      if (now - lastCode > 1000 / CODE_FPS) {
        lastCode = now;
        code.step();
        codeTex.needsUpdate = true;
      }
      renderer.render(scene, camera);
    };

    let raf = 0;
    let last = 0;
    let visible = true;
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (now - last < 1000 / FPS) return;
      last = now;
      draw(now);
    };
    const start = () => {
      cancelAnimationFrame(raf);
      if (visible && document.visibilityState === 'visible') raf = requestAnimationFrame(loop);
    };

    resize();
    draw(performance.now());
    const ro = new ResizeObserver(() => {
      resize();
      draw(performance.now());
    });
    ro.observe(el);
    const still = reducedMotion();
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      if (!still) start();
    });
    io.observe(el);
    const onVis = () => !still && start();
    document.addEventListener('visibilitychange', onVis);
    if (!still) start();

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
        const mm = m.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(mm)) mm.forEach((x) => x.dispose());
        else mm?.dispose();
      });
      disposables.forEach((d) => d.dispose());
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, [fallback]);

  if (fallback) return <div className="mari3-room mari3-room--flat"><CodeRain /></div>;
  return <div ref={host} className="mari3-room" aria-hidden="true" />;
}
