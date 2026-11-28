import { AnnealedTips } from "./annealed-tips.ts";
import { PRESETS } from "./config.ts";
import { Simulation } from "./simulation.ts";
import { exact, metric, type Check, type Series } from "./validation-metrics.ts";

// Reference boundary from the vertices of all front faces actually inside the
// force stencil. The rear ply is compared to the projection of this footprint.
function footprint(sim: Simulation) {
  const { aimX, aimY, radius, width, columns } = sim.config;
  const { points, faces, ply } = sim.mesh;
  const distance = points.map(p => Math.hypot(p.x - aimX, p.y - aimY));
  const cutoff = 3 * Math.max(.55 * radius, .5 * width / columns);
  const vertices = new Set<number>();
  for (const face of faces.slice(0, ply!.faces)) {
    const [a, b, c] = face.vertices.map(i => points[i]);
    if (Math.hypot((a.x + b.x + c.x) / 3 - aimX, (a.y + b.y + c.y) / 3 - aimY) <= cutoff) {
      for (const v of face.vertices) vertices.add(v);
    }
  }
  return { vertices, distance, radius: Math.max(...Array.from(vertices, v => distance[v])) };
}

function connectedDamage(sim: Simulation, rear: boolean, load: ReturnType<typeof footprint>) {
  const { mesh } = sim, split = mesh.ply!.edges, offset = rear ? split : 0;
  const neighbors: { to: number; edge: number }[][] = Array.from({ length: mesh.points.length }, () => []);
  for (let i = offset; i < offset + split; i++) {
    if (!sim.broken[i]) continue;
    const [a, b] = mesh.edges[i].left.map(c => mesh.cornerVertex[c]);
    neighbors[a].push({ to: b, edge: i });
    neighbors[b].push({ to: a, edge: i });
  }
  const queue = [...load.vertices].filter(v => neighbors[v].length);
  const seen = new Set(queue), remoteExtensions = new Set<number>();
  let reach = 0;
  for (let i = 0; i < queue.length; i++) {
    const v = queue[i];
    reach = Math.max(reach, load.distance[v]);
    for (const { to, edge } of neighbors[v]) {
      if (sim.annealedTips!.propagated[edge] && Math.min(load.distance[v], load.distance[to]) > load.radius) remoteExtensions.add(edge);
      if (!seen.has(to)) { seen.add(to); queue.push(to); }
    }
  }
  return { reach, remote: remoteExtensions.size };
}

export const laminateChecks: Check[] = [
  {
    id: "crack-tip", title: "Удлинение одной трещины", class: "Инвариант",
    detail: "Заданный изгиб соседнего шарнира. Проверяются работа разрыва с поворотом, конечное время продвижения и независимость листов.",
    investigate: "Сверьте слой вершины, направление нового разрыва, время прихода фронта и собственную упругую энергию шарнира.",
    evaluate() {
      const config = PRESETS.laminated, sim = new Simulation(config), { mesh } = sim;
      const vertices = (i: number) => mesh.edges[i].left.slice(0, 2).map(c => mesh.cornerVertex[c]);
      const central = (i: number) => vertices(i).every(v => Math.hypot(mesh.points[v].x, mesh.points[v].y) < .15);
      const first = mesh.edges.findIndex((e, i) => e.faces[1] >= 0 && central(i));
      const [a, b] = vertices(first), p = mesh.points[a], q = mesh.points[b], seed = mesh.edges[first];
      let cosine = -1, next = -1;
      for (let i = 0; i < mesh.ply!.edges; i++) {
        const ends = vertices(i);
        if (i === first || !ends.includes(b) || mesh.edges[i].faces[1] < 0) continue;
        const r = mesh.points[ends.find(v => v !== b)!];
        const direction = ((q.x - p.x) * (r.x - q.x) + (q.y - p.y) * (r.y - q.y)) / (seed.length * mesh.edges[i].length);
        if (direction > cosine) { cosine = direction; next = i; }
      }
      const edge = mesh.edges[next], cost = edge.fractureWork / ((1 + cosine) / 2) ** 2;
      const inputs = new Float64Array(mesh.edges.length), batch = new Int32Array(mesh.edges.length);
      const trial = (tip: AnnealedTips, scale: number, time: number) => {
        inputs[next] = edge.stressFactor * Math.sqrt(2 * cost * scale / edge.stiffness);
        return tip.extend(time, inputs, batch, 0);
      };
      const tips = sim.annealedTips!;
      const virgin = trial(tips, 1.01, 1);
      const other = new AnnealedTips(mesh, config);
      other.open(first + mesh.ply!.edges, 0);
      const opposite = trial(other, 1.01, 1);
      tips.open(first, 0);
      const early = trial(tips, 1.01, 0), short = trial(tips, .99, 1);
      const admitted = trial(tips, 1.01, 1);
      return { measurements: [
        exact("Рост без зародыша", virgin, 0, "Ребро должно примыкать к концу существующей трещины."),
        exact("Переход с другого листа", opposite, 0, "Совпадение координат через плёнку не соединяет поверхности трещин."),
        exact("Мгновенное продвижение", early, 0, "Конечная скорость упругой волны требует положительного времени для прохождения ребра."),
        exact("Рост при 0,99 требуемой работы", short, 0, "Доступной энергии недостаточно для образования новых поверхностей."),
        exact("Выбрано заданное ребро при 1,01", Number(admitted === 1 && batch[0] === next), 1, "Единственное нагруженное продолжение покрывает работу поверхности с поправкой на угол."),
        metric("Напряжение к порогу зарождения", inputs[next] / edge.criticalStress, "", "В этом опыте макротрещина может расти при напряжении ниже порога первичного микродефекта.", { upper: 1 }),
      ] };
    },
  },
  {
    id: "laminate-cracks", title: "Рост трещин от места удара", class: "Сценарий",
    detail: "Триплекс 3 + 0,76 + 3 мм. Удар 8 м/с и слабый контроль 2 м/с в одной точке. Дальность измеряется вдоль связной сети каждого листа как наибольшее расстояние от точки удара.",
    investigate: "Сверьте открытие соседних рёбер в том же листе, рабочую зону контакта, затрату энергии на разрушение и удержание плёнкой.",
    evaluate() {
      const sim = new Simulation(PRESETS.laminated);
      const weak = new Simulation({ ...PRESETS.laminated, speed: 2 });
      const load = footprint(sim);
      const series: Series[] = ["Передний лист", "Задний лист", "Край пятна нагрузки"].map(name => ({ name, points: [] }));
      sim.start(); weak.start();
      let front, rear;
      for (let n = 0; n <= 30; n++) {
        if (n) sim.step();
        front = connectedDamage(sim, false, load); rear = connectedDamage(sim, true, load);
        for (const [i, length] of [front.reach, rear.reach, load.radius].entries()) {
          series[i].points.push({ x: sim.time * 1000, y: Math.round(1000 * length) });
        }
      }
      weak.step(30);
      const state = sim.snapshot();
      const reason = "Оба конца продолжения лежат за крайней нагруженной вершиной и связаны разрывами со следом удара.";
      return { measurements: [
        metric("Продолжения за пятном · передний", front!.remote, "", reason, { lower: 1 }),
        metric("Продолжения за пятном · задний", rear!.remote, "", reason, { lower: 1 }),
        exact("Разрывы при 2 м/с", weak.snapshot().broken, 0, "На том же образце при заведомо слабом ударе отсутствует начальный разрыв."),
        metric("Снятая энергия за вычетом работы разрыва", state.removedElasticEnergy - state.fractureWork, "Дж",
          "Каждый открытый шарнир может отдать не более собственной упругой энергии.", { lower: 0 }),
        exact("Свободные части при целой PVB", state.detached, 0, "Непрерывная плёнка соединяет удерживаемые участки с опорами."),
      ], chart: { title: "Дальность связной трещины", xLabel: "t, мс", yLabel: "мм от точки удара", series } };
    },
  },
];
