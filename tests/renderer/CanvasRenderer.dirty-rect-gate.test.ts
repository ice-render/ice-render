/**
 * dirty-rect 门控：从「整场景」放宽到「相交级」的契约。
 *
 * 旧行为：场景里只要有任一「不可缓存的 risky 组件」（文本/点集路径/非不透明落墨），
 * 整帧一律回退全量 —— 编辑器里控制面板必然存在，导致局部重绘形同虚设（实测富场景 0 次）。
 *
 * 现契约（2026-12-20 起再放宽一层）：
 * - 干净的 risky 组件：仅当盒与本次脏区域相交才回退；但**带阴影/半透明描边的大块容器**
 *   若有不透明填充且脏区严格落在它的不透明内核里（离边缘/圆角/阴影带足够远），放行
 * - 刚变脏的 risky 组件：非文本直接放行（旧盒∪新盒 + pad 已罩住墨迹）；
 *   文本由 `TEXT_INK_PAD_RATIO` 的墨迹余量罩住后**常规文本也放行**，
 *   但粗描边（stroke 且 lineWidth>1，斜接尖刺可达数倍线宽）与编辑态仍回退
 * - 干净的已缓存 risky 组件：主画布只是 drawImage 不透明位图，不阻塞
 * - 干净但无上屏快照：无法判定 → 保守回退
 */
import CanvasRenderer from '../../src/renderer/CanvasRenderer';
import ICE from '../../src/ICE';
import ICERect from '../../src/graphic/shape/ICERect';
import ICEGroup from '../../src/graphic/container/ICEGroup';
import ICEText from '../../src/graphic/text/ICEText';
import ICEPolyLine from '../../src/graphic/link/ICEPolyLine';
import ICEStar from '../../src/graphic/shape/ICEStar';
import EventBus from '../../src/event/EventBus';
import root from '../../src/cross-platform/root';

class FakePath2D {
  _commands: any[] = [];
  _closed = false;
  moveTo(...a: any[]) {
    this._commands.push(['moveTo', ...a]);
  }
  lineTo(...a: any[]) {
    this._commands.push(['lineTo', ...a]);
  }
  rect(...a: any[]) {
    this._commands.push(['rect', ...a]);
  }
  arcTo(...a: any[]) {
    this._commands.push(['arcTo', ...a]);
  }
  closePath() {
    this._closed = true;
  }
}

const noop = () => {};
function makeCtx() {
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    clearRect: noop,
    clip: noop,
    save: noop,
    restore: noop,
    beginPath: noop,
    rect: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    ellipse: noop,
    stroke: noop,
    fill: noop,
    setTransform: noop,
    setLineDash: noop,
    drawImage: noop,
    scale: noop,
    // ICEText 渲染需要：量测返回带 actualBoundingBox* 的对象（与真实 ctx 一致）
    fillText: noop,
    strokeText: noop,
    measureText: (t: string) => ({
      width: String(t || '').length * 8,
      actualBoundingBoxAscent: 8,
      actualBoundingBoxDescent: 2,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: String(t || '').length * 8,
    }),
  };
}

function makeHarness() {
  (global as any).Path2D = FakePath2D;
  root.createPath2D = () => new FakePath2D();
  root.createOffscreenCanvas = () => ({ canvas: {}, ctx: makeCtx() });
  root.devicePixelRatio = 1;

  const ice: any = new ICE();
  ice.childNodes = [];
  ice.toolNodes = [];
  ice.root = root;
  ice.ctx = makeCtx();
  ice.canvasWidth = 800;
  ice.canvasHeight = 600;
  ice.evtBus = new EventBus();
  ice.dirty = true;
  const renderer: any = new CanvasRenderer(ice, { renderMode: 'dirty-rect' });
  renderer.start();
  ice.renderer = renderer;
  return { ice, renderer };
}

/** 不透明组件：作为「制造脏区域」的驱动，不触发 risky 门控。 */
function opaque(left: number, top: number, z: number) {
  return new ICERect({
    left,
    top,
    width: 30,
    height: 20,
    zIndex: z,
    style: { fillStyle: '#3388FF', strokeStyle: '#111827', lineWidth: 1 },
  });
}
/** 半透明组件：risky（非不透明落墨），但会被离屏缓存。 */
function alpha(left: number, top: number, z: number) {
  return new ICERect({
    left,
    top,
    width: 30,
    height: 20,
    zIndex: z,
    style: { fillStyle: 'rgba(59,130,246,0.5)', strokeStyle: '#111827', lineWidth: 1 },
  });
}
/** 小尺寸星形：risky（点集路径）且**不可缓存**（面积 < 40000），是最严格的阻塞源。 */
function smallStar(left: number, top: number, z: number) {
  return new ICEStar({
    left,
    top,
    outerRadius: 10,
    innerRadius: 4,
    spikes: 5,
    zIndex: z,
    style: { fillStyle: '#EC4899', strokeStyle: '#111827', lineWidth: 1 },
  });
}

function prime(renderer: any, ice: any) {
  renderer.__snap = new WeakMap();
  renderer.__primed = false;
  ice.dirty = true;
  renderer.frameEvtHandler();
}

describe('dirty-rect 相交级门控', () => {
  test('不可缓存的 risky 组件远离脏区域 → 允许局部重绘（旧实现会整场景回退）', () => {
    const { ice, renderer } = makeHarness();
    const group: any[] = [];
    for (let i = 0; i < 6; i++) {
      const r = opaque(20 + i * 40, 20, i);
      ice.addChild(r);
      group.push(r);
    }
    const farStar = smallStar(600, 500, 50); // 不可缓存的 risky，但离脏区域很远
    ice.addChild(farStar);

    prime(renderer, ice);
    group[0].setState({ left: 22 }); // 只脏一个不透明组件
    ice.dirty = true;

    expect(renderer.__preCount(renderer.componentQueue).dirty).toBe(1);
    expect(renderer.__collect()).not.toBeNull();
  });

  test('干净但不可缓存的 risky 组件与脏区域相交 → 回退全量（clip 会切断其抗锯齿边缘）', () => {
    const { ice, renderer } = makeHarness();
    const group: any[] = [];
    for (let i = 0; i < 6; i++) {
      const r = opaque(20 + i * 40, 20, i);
      ice.addChild(r);
      group.push(r);
    }
    const nearStar = smallStar(30, 30, 50); // 与 group[0] 的脏区域相交，且不可缓存
    ice.addChild(nearStar);

    prime(renderer, ice);
    expect(renderer.cache.isCachable(nearStar)).toBe(false);
    expect(renderer.cache.has(nearStar)).toBe(false);

    group[0].setState({ left: 22 });
    ice.dirty = true;

    expect(renderer.__collect()).toBeNull();
  });

  test('刚变脏的 risky 组件一律回退（即使离脏区域很远、墨迹可能超出几何盒）', () => {
    const { ice, renderer } = makeHarness();
    const group: any[] = [];
    for (let i = 0; i < 6; i++) {
      const r = opaque(20 + i * 40, 20, i);
      ice.addChild(r);
      group.push(r);
    }
    const farStar = smallStar(600, 500, 50);
    ice.addChild(farStar);

    prime(renderer, ice);
    group[0].setState({ left: 22 });
    farStar.setState({ outerRadius: 11 }); // risky、不可缓存，且脏
    ice.dirty = true;

    expect(renderer.__collect()).toBeNull();
  });

  test('干净且已缓存的半透明组件即使与区域相交也不阻塞（主画布只是不透明位图贴图）', () => {
    const { ice, renderer } = makeHarness();
    const group: any[] = [];
    for (let i = 0; i < 6; i++) {
      const r = opaque(20 + i * 40, 20, i);
      ice.addChild(r);
      group.push(r);
    }
    const cachedAlpha = alpha(30, 30, 50); // 与脏区域相交，但会被离屏缓存
    ice.addChild(cachedAlpha);

    prime(renderer, ice);
    // 先让它进入离屏缓存（需要一次 dirty 渲染）
    cachedAlpha.setState({ style: { fillStyle: 'rgba(59,130,246,0.55)' } });
    ice.dirty = true;
    renderer.frameEvtHandler();
    expect(renderer.cache.has(cachedAlpha)).toBe(true);

    group[0].setState({ left: 24 });
    ice.dirty = true;
    expect(renderer.__collect()).not.toBeNull();
  });

  test('risky 组件干净但无上屏快照 → 保守回退全量', () => {
    const { ice, renderer } = makeHarness();
    const group: any[] = [];
    for (let i = 0; i < 6; i++) {
      const r = opaque(20 + i * 40, 20, i);
      ice.addChild(r);
      group.push(r);
    }
    const ghost = smallStar(300, 300, 50); // 不可缓存
    ice.addChild(ghost);

    prime(renderer, ice);
    renderer.__snap.delete(ghost); // 模拟「干净但没有可信盒子」
    group[0].setState({ left: 26 });
    ice.dirty = true;

    expect(renderer.__collect()).toBeNull();
  });

  test('拖拽容器时：子组件「仅位置变化 + 已缓存」不再阻塞（富场景终于能局部重绘）', () => {
    const { ice, renderer } = makeHarness();
    // 足够多的静止组件，把「脏组件占比」压到 20% 阈值以下（否则会先被那条门拦掉）
    for (let i = 0; i < 24; i++) {
      ice.addChild(opaque(20 + (i % 12) * 40, 20 + Math.floor(i / 12) * 30, i));
    }

    // 容器里放一个 risky 子组件（半透明 → 非不透明落墨），首帧会被离屏缓存
    const box = new ICEGroup({
      left: 300,
      top: 300,
      width: 120,
      height: 80,
      style: { fillStyle: '#ffffff', strokeStyle: '#111827', lineWidth: 1 },
    });
    const inner = alpha(20, 20, 10);
    box.addChild(inner);
    ice.addChild(box);
    prime(renderer, ice);
    expect(renderer.cache.has(inner)).toBe(true);

    // 只移动容器：后代只被标 dirty，**不**重量测参数（dirty / paramsDirty 拆级的语义）
    box.setState({ left: 330 });
    ice.dirty = true;
    expect(inner.dirty).toBe(true);
    expect(inner.paramsDirty).toBe(false);

    // 仅位置变化 + 已缓存 → 主画布只是把位图平移贴回，clip 只作用整像素采样，与全量逐像素一致
    expect(renderer.__collect()).not.toBeNull();
  });

  test('非文本 risky 的「几何变化」也放行：盒 = 几何 + paint pad，且 old∪new 已进脏区', () => {
    const { ice, renderer } = makeHarness();
    for (let i = 0; i < 24; i++) {
      ice.addChild(opaque(20 + (i % 12) * 40, 20 + Math.floor(i / 12) * 30, i));
    }
    const star = smallStar(300, 300, 50); // 不可缓存的 risky（点集路径）
    ice.addChild(star);
    prime(renderer, ice);

    star.setState({ outerRadius: 11 }); // 几何变了 → paramsDirty
    ice.dirty = true;
    expect(star.paramsDirty).toBe(true);
    // 非文本组件的墨迹 = 几何 + paint pad，且脏区已并进它的旧盒∪新盒 → clip 切不到墨迹
    expect(renderer.__collect()).not.toBeNull();
  });

  test('文本的「内容变化」放行：文本 pad（0.4em + 余量）已罩住字形墨迹', () => {
    const { ice, renderer } = makeHarness();
    for (let i = 0; i < 24; i++) {
      ice.addChild(opaque(20 + (i % 12) * 40, 20 + Math.floor(i / 12) * 30, i));
    }
    const label: any = new ICEText({ left: 300, top: 300, text: 'hi' });
    ice.addChild(label);
    prime(renderer, ice);

    label.setState({ text: 'changed' }); // 内容变了 → paramsDirty
    ice.dirty = true;
    expect(renderer.__collect()).not.toBeNull();
  });

  test('粗描边文本（stroke 且 lineWidth>1）的内容变化仍回退：斜接尖刺罩不住', () => {
    const { ice, renderer } = makeHarness();
    for (let i = 0; i < 24; i++) {
      ice.addChild(opaque(20 + (i % 12) * 40, 20 + Math.floor(i / 12) * 30, i));
    }
    const label: any = new ICEText({
      left: 300,
      top: 300,
      text: 'MMM',
      stroke: true,
      style: { fontSize: 44, fontWeight: 'bold', fillStyle: '#fff', strokeStyle: '#dc2626', lineWidth: 8 },
    });
    ice.addChild(label);
    prime(renderer, ice);

    label.setState({ text: 'A' });
    ice.dirty = true;
    expect(renderer.__collect()).toBeNull();
  });

  test('平移不变的非文本 risky（点集路径、不可缓存）也不阻塞：盒 + paint pad 已覆盖墨迹', () => {
    const { ice, renderer } = makeHarness();
    for (let i = 0; i < 24; i++) {
      ice.addChild(opaque(20 + (i % 12) * 40, 20 + Math.floor(i / 12) * 30, i));
    }

    // 容器里的不可缓存 risky（小星形：点集路径 + 面积小 → 不走离屏缓存）
    const box = new ICEGroup({
      left: 300,
      top: 300,
      width: 120,
      height: 80,
      style: { fillStyle: '#ffffff', strokeStyle: '#111827', lineWidth: 1 },
    });
    const star = smallStar(20, 20, 10);
    box.addChild(star);
    ice.addChild(box);
    prime(renderer, ice);
    expect(renderer.cache.isCachable(star)).toBe(false);

    box.setState({ left: 330 }); // 只平移：星形自身只被标 dirty，几何没变
    ice.dirty = true;
    expect(star.dirty).toBe(true);
    expect(star.paramsDirty).toBe(false);

    // 脏组件的 old∪new 盒（含 paint pad）本来就会并进脏区 → clip 切不到它的墨迹
    expect(renderer.__collect()).not.toBeNull();
  });

  test('编辑态文本仍回退；非编辑态文本（含平移）由文本 pad 罩住后放行', () => {
    const { ice, renderer } = makeHarness();
    for (let i = 0; i < 24; i++) {
      ice.addChild(opaque(20 + (i % 12) * 40, 20 + Math.floor(i / 12) * 30, i));
    }

    const box = new ICEGroup({
      left: 300,
      top: 300,
      width: 120,
      height: 80,
      style: { fillStyle: '#ffffff', strokeStyle: '#111827', lineWidth: 1 },
    });
    const label: any = new ICEText({ left: 10, top: 10, text: 'hi' });
    box.addChild(label);
    ice.addChild(box);

    // ① 编辑态（带光标 / 选区）→ 保守回退
    label.setState({ editing: true });
    prime(renderer, ice);
    expect(renderer.cache.isCachable(label)).toBe(false);
    box.setState({ left: 330 });
    ice.dirty = true;
    expect(renderer.__collect()).toBeNull();

    // ② 非编辑态：文本 pad 罩住墨迹 → 放行（是否命中离屏缓存不再影响门控）
    label.setState({ editing: false });
    prime(renderer, ice);
    box.setState({ left: 340 });
    ice.dirty = true;
    expect(renderer.__collect()).not.toBeNull();
  });

  test('带阴影的大块不透明容器：脏区落在不透明内核里 → 放行；碰到边缘带 → 回退', () => {
    const { ice, renderer } = makeHarness();
    // 占满画布的「卡片」：不透明填充 + 阴影（isOpaqueDrawing 因 shadow 判成 risky，且不可缓存）
    const panel = new ICERect({
      left: 20,
      top: 20,
      width: 760,
      height: 560,
      style: { fillStyle: '#ffffff', strokeStyle: '#111827', lineWidth: 1, shadowBlur: 6 },
    });
    ice.addChild(panel);
    // 足够多的「不透明小方块」把脏占比压到 20% 以下
    for (let i = 0; i < 24; i++) {
      ice.addChild(opaque(40 + (i % 12) * 40, 40 + Math.floor(i / 12) * 30, i + 1));
    }
    const mover = opaque(400, 300, 99);
    ice.addChild(mover);
    prime(renderer, ice);
    // 清掉离屏缓存 → 面板走「干净、不可用缓存」的 risky 分支（gallery 里的 panel 正是这种）
    renderer.cache.clear();
    expect(renderer.cache.has(panel)).toBe(false);

    // ① 脏区在面板内核深处（离边 20px 以上）→ 面板不阻塞
    mover.setState({ left: 410 });
    ice.dirty = true;
    expect(renderer.__collect()).not.toBeNull();

    // ② 脏区贴着面板边缘（落在 pad + 圆角 + 2px 的边带里）→ 面板仍按 risky 回退
    prime(renderer, ice);
    renderer.cache.clear();
    mover.setState({ left: 22, top: 22 });
    ice.dirty = true;
    expect(renderer.__collect()).toBeNull();
  });

  test('干净且已缓存的连线与脏区相交 → 不阻塞（编辑器里最常见的阻塞源）', () => {
    const { ice, renderer } = makeHarness();
    for (let i = 0; i < 24; i++) {
      ice.addChild(opaque(20 + (i % 12) * 40, 20 + Math.floor(i / 12) * 30, i));
    }
    // 连线横跨画布：任何脏区都会与它相交 —— 这正是编辑器里局部重绘一直失效的原因
    const line = new ICEPolyLine({
      points: [
        [0, 0],
        [780, 580],
      ],
      style: { strokeStyle: '#334155', lineWidth: 2 },
    });
    ice.addChild(line);
    prime(renderer, ice);
    // 再走一帧让状态安定（真实使用中 rAF 连续跑；首帧还处在「刚挂载」的脏状态）
    ice.dirty = true;
    renderer.frameEvtHandler();
    expect(renderer.cache.isCachable(line)).toBe(true);
    expect(renderer.cache.has(line)).toBe(true);
    expect(line.dirty).toBe(false);

    const mover = ice.childNodes[0];
    mover.setState({ left: 26 });
    ice.dirty = true;
    expect(renderer.__collect()).not.toBeNull();
  });
});
