import { APPROACH, DEFAULT, PRESETS, PANE_CENTER_Y, TICK, frontSurfaceZ } from "./config.ts";
import { flightPath } from "./flight.ts";
import { makeMesh, partition, type Mesh } from "./mesh.ts";
import { RailMotion } from "./rail.ts";
import { Simulation } from "./simulation.ts";
import { PVB_BREAK_STRAIN } from "./film-tear.ts";
import { ROUND_OFF_RELATIVE, exact, metric, near, type Check, type PointOnPlot } from "./validation-metrics.ts";

function directionBias(mesh: Mesh): number {
  let x = 0, y = 0, length = 0;
  for (const e of mesh.edges) {
    if (e.faces[1] < 0) continue;
    const [a, b] = e.left.map(c => mesh.points[mesh.cornerVertex[c]]);
    const u = (b.x - a.x) / e.length, v = (b.y - a.y) / e.length;
    // Cube the unit direction and square it to obtain exp(6iφ).
    const real = u * (u * u - 3 * v * v), imag = v * (3 * u * u - v * v);
    x += e.length * (real * real - imag * imag); y += e.length * 2 * real * imag; length += e.length;
  }
  return Math.sqrt(x * x + y * y) / length;
}

export const operationChecks: Check[] = [
  {
    id: "separate-reset", title: "Раздельный сброс", class: "Инвариант",
    detail: "Повторный запуск сферы по повреждённому триплексу и замена образца во время полёта.",
    investigate: "Сверьте счётчики, скорость и прогиб в строках CSV до и после отметки сброса.",
    evaluate() {
      const sim = new Simulation(PRESETS.laminated), launch = sim.sphereZ;
      sim.start(); sim.step(30);
      const before = sim.snapshot(), z = sim.z.slice(), v = sim.vz.slice(), film = sim.film!.z.slice();
      sim.resetSphere();
      const after = sim.snapshot();
      const kept = z.every((x, i) => x === sim.z[i]) && v.every((x, i) => x === sim.vz[i]) && film.every((x, i) => x === sim.film!.z[i]);
      sim.start(); sim.step();
      const fresh = sim.withRestoredGlass(), glass = fresh.snapshot();
      return { measurements: [
        metric("Разрывы до возврата", before.broken, "", "Опыт должен включать повреждённое стекло.", { lower: 1 }),
        exact("Сохранённые узлы и разрывы", Number(kept && before.broken === after.broken && before.interlayerDissipation === after.interlayerDissipation), 1, "Возврат сферы сохраняет состояние обоих листов и плёнки."),
        exact("Старт и покой сферы", Number(after.sphereZ === launch && after.sphereVz === 0 && after.contactForce === 0), 1, "В стартовой позиции до запуска сфера покоится и свободна от контактного усилия."),
        exact("Часы при двух сбросах", Number(before.tick === after.tick && sim.ticks === fresh.ticks), 1, "Мгновенная операция выполняется между физическими кадрами."),
        exact("Траектория при замене", Number(sim.sphereZ === fresh.sphereZ && sim.sphereVz === fresh.sphereVz && sim.sphereVz === -sim.config.speed), 1, "В свободном полёте скорость равна скорости запуска. Замена образца сохраняет координату и скорость."),
        exact("Целые листы и ненагруженная плёнка", Number(glass.broken === 0 && glass.detached === 0 && glass.deflection === 0 && glass.interlayerDissipation === 0), 1, "Новый плоский образец имеет исходную топологию и нулевое накопленное повреждение."),
      ] };
    },
  },
  {
    id: "flight", title: "Предпросмотр броска", class: "Аналитика",
    detail: "Свободный полёт к плоскости переднего листа для трёх материалов при смещении точки у кромки.",
    investigate: "Сверьте радиус, исходный зазор, смещение переднего листа триплекса и знак скорости Z.",
    evaluate() {
      let positionError = 0, timeError = 0, alignmentError = 0;
      for (const config of [DEFAULT, PRESETS.tempered, PRESETS.laminated]) {
        const cfg = { ...config, aimX: config.width / 2, aimY: -config.height / 4 };
        const sim = new Simulation(cfg), path = flightPath(cfg);
        sim.start(); sim.step();
        positionError = Math.max(positionError, Math.abs(sim.sphereZ - (path.start[2] - cfg.speed * TICK)),
          Math.abs(path.end[2] - cfg.radius - frontSurfaceZ(cfg)));
        timeError = Math.max(timeError, Math.abs(path.seconds - APPROACH / cfg.speed));
        alignmentError = Math.max(alignmentError, Math.abs(path.target[0] - cfg.aimX), Math.abs(path.target[1] - (PANE_CENTER_Y + cfg.aimY)));
      }
      return { measurements: [
        near("Центр сферы и первое касание", positionError, 0, ROUND_OFF_RELATIVE * APPROACH, "м", "На участке свободного хода скорость постоянна. У поверхности расстояние от центра равно радиусу."),
        near("Время до касания", timeError, 0, ROUND_OFF_RELATIVE * APPROACH / DEFAULT.speed, "с", "Для целой неподвижной панели t = зазор / скорость."),
        exact("Смещение линии по X или Y", alignmentError, 0, "До касания траектория направлена по нормали."),
      ] };
    },
  },
  {
    id: "mesh-directions", title: "Направления трещин и сетки", class: "Инвариант",
    detail: "Три seed на одинаковом прямоугольнике. Измеряется выраженность трёх направлений решётки.",
    investigate: "Проверьте размещение точек, рёбра Делоне, ориентацию треугольников и покрытие края.",
    evaluate() {
      const current: PointOnPlot[] = [], old: PointOnPlot[] = [];
      let areaError = 0, affineError = 0;
      for (const seed of [1, DEFAULT.seed, 65537]) {
        const cfg = { ...DEFAULT, seed }, mesh = makeMesh(cfg);
        current.push({ x: seed, y: directionBias(mesh) }); old.push({ x: seed, y: directionBias(makeMesh(cfg, .11)) });
        areaError = Math.max(areaError, Math.abs(mesh.area / (cfg.width * cfg.height) - 1));
        for (const e of mesh.edges) {
          if (e.faces[1] < 0) continue;
          const corners = [e.left[0], e.left[1], e.left[2], e.right[2]];
          const bend = corners.reduce((sum, c, i) => { const p = mesh.points[mesh.cornerVertex[c]]; return sum + e.coefficients[i] * (.3 * p.x - .4 * p.y); }, 0);
          affineError = Math.max(affineError, Math.abs(bend));
        }
      }
      return { measurements: [
        exact("Снижение направленности на каждой сетке", Number(current.every((p, i) => p.y < old[i].y)), 1, "Для трёх осей решётки шестая гармоника равна единице, для изотропного набора стремится к нулю. Сравниваются одинаковые размеры и seed."),
        near("Относительная ошибка площади", areaError, 0, ROUND_OFF_RELATIVE, "", "Треугольники должны покрывать прямоугольник один раз. Допуск совпадает с исходной проверкой площади."),
        near("Изгиб при общем наклоне", affineError, 0, ROUND_OFF_RELATIVE, "рад", "У плоскости градиент одинаков с обеих сторон каждого ребра."),
      ], chart: { title: "Шестая гармоника направлений", xLabel: "seed", yLabel: "модуль", series: [{ name: "Делоне", points: current }, { name: "Исходная сетка", points: old }] } };
    },
  },
  {
    id: "rail", title: "Осколок на боковой опоре", class: "Аналитика",
    detail: "Изолированная ячейка поворачивается вокруг ребра опоры на 60°. Проверяются все три длины и обе опорные вершины.",
    investigate: "Проверьте радиус относительно оси опоры и переход от длины дуги к мировым координатам.",
    evaluate() {
      const cfg = { ...DEFAULT, support: "sides" as const }, mesh = makeMesh(cfg);
      const edge = mesh.edges.find(e => e.supported)!, face = edge.faces[0], vertices = mesh.faces[face].vertices.map(i => mesh.points[i]);
      const cut = new Uint8Array(mesh.edges.length);
      for (const e of mesh.faces[face].edges) if (mesh.edges[e].faces[1] >= 0) cut[e] = 1;
      const top = partition(mesh, cut), u = new Float64Array(top.nodeMass.length);
      const motion = RailMotion.bind(mesh, top, u, u.slice(), new RailMotion(), top);
      const axis = mesh.points[mesh.cornerVertex[edge.left[0]]].x, angle = Math.PI / 3;
      const nodes = [0, 1, 2].map(k => top.cornerNode[3 * face + k]);
      for (const [i, n] of nodes.entries()) u[n] = (vertices[i].x - axis) * angle;
      motion.update(u);
      const p = vertices.map((v, i) => motion.position(nodes[i], [v.x, v.y, u[nodes[i]]]));
      let lengthError = 0, positionError = 0;
      for (let i = 0; i < 3; i++) {
        const j = (i + 1) % 3, v = vertices[i], d = v.x - axis;
        const length = Math.hypot(...p[i].map((x, k) => x - p[j][k]));
        lengthError = Math.max(lengthError, Math.abs(length / Math.hypot(v.x - vertices[j].x, v.y - vertices[j].y) - 1));
        positionError = Math.max(positionError, Math.hypot(p[i][0] - axis - d * Math.cos(angle), p[i][1] - v.y, p[i][2] - d * Math.sin(angle)));
      }
      return { measurements: [
        near("Изменение длин рёбер", lengthError, 0, ROUND_OFF_RELATIVE, "", "Жёсткий поворот сохраняет длину каждого ребра."),
        near("Положение вершин", positionError, 0, ROUND_OFF_RELATIVE * cfg.width, "м", "Обе точки на оси неподвижны. Свободная вершина движется по окружности."),
      ] };
    },
  },
  {
    id: "tempered-side", title: "Разрушение у боковых опор", class: "Сценарий",
    detail: "Воспроизведение опыта с листом 960 × 680 × 6 мм, боковыми рейками, 75 МПа и ударом в точке (99,896; 95,371) мм.",
    investigate: "Сверьте конечный поворот закреплённых ячеек и перенос координат в момент отделения.",
    evaluate() {
      const sim = new Simulation(PRESETS.temperedSide), original = new Map<number, number[]>();
      const trace: PointOnPlot[] = [];
      let drift = 0;
      sim.start();
      for (let i = 0; i < 300; i++) {
        sim.step();
        if (i > 8 && i % 12 !== 11) continue;
        for (const c of sim.topology.components) {
          if (!c.supported || c.faces.length !== 1) continue;
          const f = c.faces[0], p = [0, 1, 2].map(k => sim.cornerPosition(3 * f + k));
          const lengths = p.map((v, k) => Math.hypot(...v.map((x, j) => x - p[(k + 1) % 3][j])));
          const first = original.get(f);
          if (first) for (let k = 0; k < 3; k++) drift = Math.max(drift, Math.abs(lengths[k] / first[k] - 1));
          else original.set(f, lengths);
        }
        trace.push({ x: sim.time * 1000, y: sim.rigidBodies.length });
      }
      return { measurements: [
        metric("Проверенные ячейки у опор", original.size, "", "Должна существовать хотя бы одна ячейка с одним опорным ребром для проверки вращения.", { lower: 1 }),
        near("Дрейф длины после изоляции ячейки", drift, 0, ROUND_OFF_RELATIVE, "", "Вращение вокруг прямой рейки сохраняет расстояния между всеми точками жёсткого треугольника."),
        metric("Свободные фрагменты", sim.rigidBodies.length, "", "Разрушающее нагружение должно проверить переход в свободное движение.", { lower: 1 }),
      ], chart: { title: "Отделение от рамы", xLabel: "t, мс", yLabel: "шт.", series: [{ name: "Свободные фрагменты", points: trace }] } };
    },
  },
  {
    id: "pvb-tear", title: "Сквозной разрыв плёнки PVB", class: "Сценарий",
    detail: "Порог растяжения проверяется заданным наклоном плёнки. Затем триплекс 6 + 0,76 + 3 мм нагружается в центре до 2500 Н.",
    investigate: "Проверьте удлинение по нормали к разрезу, раздельную нумерацию узлов и последний путь к опоре через все три слоя.",
    evaluate() {
      const sim = new Simulation(PRESETS.tearable), film = sim.film!, tears = film.tears!;
      const edgeID = tears.mesh.edges.findIndex(e => e.faces[1] >= 0), edge = tears.mesh.edges[edgeID];
      const [a, b] = edge.left.map(c => tears.mesh.points[tears.mesh.cornerVertex[c]]);
      const setStrain = (strain: number) => {
        const slope = Math.sqrt((1 + strain) ** 2 - 1);
        for (const [c, n] of tears.topology.cornerNode.entries()) {
          const p = tears.mesh.points[tears.mesh.cornerVertex[c]];
          film.z[n] = slope * (-(b.y - a.y) * p.x + (b.x - a.x) * p.y) / edge.length;
          film.vz[n] = p.x - p.y;
        }
      };
      setStrain(.99 * PVB_BREAK_STRAIN);
      const below = film.split(), momentum = () => film.mass.reduce((sum, m, i) => sum + m * film.vz[i], 0);
      setStrain(1.01 * PVB_BREAK_STRAIN);
      const p0 = momentum(), split = film.split(), p1 = momentum(), repeated = film.split();
      const run = new Simulation(PRESETS.tearable), mass = run.snapshot().mass;
      const cracks: PointOnPlot[] = [], parts: PointOnPlot[] = [];
      let massError = 0;
      run.start();
      for (let i = 0; i < 30; i++) {
        run.step();
        const s = run.snapshot();
        massError = Math.max(massError, Math.abs(s.mass - mass));
        cracks.push({ x: s.time * 1000, y: s.filmTears }); parts.push({ x: s.time * 1000, y: s.detached });
      }
      const last = run.snapshot();
      return { measurements: [
        exact("Разрыв ниже порога", Number(below), 0, "При однородном наклоне все направленные удлинения ниже заданного главного удлинения."),
        exact("Срабатывание на заданном ребре", Number(split && tears.broken[edgeID] && !repeated), 1, "В направлении максимального растяжения порог превышен. Повторное вычисление на той же форме не создаёт нового разрыва."),
        near("Изменение импульса при разрезе", p1 - p0, 0, ROUND_OFF_RELATIVE * film.totalMass, "Н·с", "Массы углов переносятся с той же скоростью. Масштаб контрольной скорости 1 м/с."),
        metric("Разрывы плёнки в опыте", last.filmTears, "", "Сильное нагружение должно перекрыть порог хотя бы в одном сечении.", { lower: 1 }),
        metric("Отделённые пакеты", last.detached, "", "Сценарий проверяет потерю последнего пути к опоре после сквозного разрыва всех слоёв.", { lower: 1 }),
        near("Максимальный дрейф общей массы", massError, 0, mass * ROUND_OFF_RELATIVE, "кг", "Масса каждого участка PVB и стекла учитывается один раз, включая отделённые пакеты."),
      ], chart: { title: "Разрыв и отделение", xLabel: "t, мс", yLabel: "количество", series: [{ name: "Разрывы PVB", points: cracks }, { name: "Свободные пакеты", points: parts }] } };
    },
  },
];
