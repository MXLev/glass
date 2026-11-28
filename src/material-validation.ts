import { DEFAULT, PRESETS, RAMP_TIME, TICK, parseConfig } from "./config.ts";
import { BOND_MODULUS, BOND_VISCOSITY, PVB_DENSITY } from "./interlayer.ts";
import { partition } from "./mesh.ts";
import { Simulation } from "./simulation.ts";
import { residualStress, Tempering } from "./tempering.ts";
import { type Check, type PointOnPlot, type Series, metric, near, exact, ROUND_OFF_RELATIVE, ELASTIC_RELATIVE, MOMENTUM_ABSOLUTE } from "./validation-metrics.ts";

const roundoff = "Нормирование на аналитический масштаб. 5·10⁻¹² покрывает округление при суммировании масс, сил и энергий сетки.";
const laminate = { ...PRESETS.laminated, columns: 12 };
const tempered = { ...PRESETS.tempered, columns: 12 };

export const materialChecks: Check[] = [
  {
    id: "same-impact", title: "Один удар по трём материалам", class: "Сценарий",
    detail: "Одинаковые сфера, опоры, точка и seed. Толщина переднего стекла 6 мм. У триплекса дополнительно PVB 0,76 мм и заднее стекло 3 мм. Длительность 125 мс.",
    investigate: "Сверьте материал в конфигурации, порог зарождения при закалке и номера слоёв у повреждённых рёбер.",
    evaluate() {
      const annealed = new Simulation(DEFAULT);
      const tempered = new Simulation({ ...DEFAULT, material: "tempered" });
      const laminated = new Simulation({ ...DEFAULT, material: "laminated" });
      const intact = new Simulation(DEFAULT, { fracture: false });
      const series: Series[] = ["Отожжённое", "Закалённое", "Триплекс · передний лист", "Триплекс · задний лист"]
        .map(name => ({ name, points: [{ x: 0, y: 0 }] }));
      const specimens = [annealed, tempered, laminated];
      for (const sim of specimens) sim.start();
      for (let tick = 1; tick <= 30; tick++) {
        for (const sim of specimens) sim.step();
        const a = annealed.snapshot(), t = tempered.snapshot(), l = laminated.snapshot();
        for (const [i, y] of [a.broken, t.broken, l.frontBroken, l.rearBroken].entries()) {
          series[i].points.push({ x: a.time * 1000, y });
        }
      }
      intact.start();
      intact.step(30);
      const minInitiation = DEFAULT.surfaceCompression + DEFAULT.toughness / (1.12 * Math.sqrt(Math.PI * 1.35 * DEFAULT.flaw));
      const a = annealed.snapshot(), t = tempered.snapshot(), l = laminated.snapshot();
      const split = laminated.mesh.ply!.edges;
      const count = (sum: number, broken: number) => sum + broken;
      const countBasis = "Независимый подсчёт помеченных разрывом рёбер в сетке этого листа, целочисленное тождество.";
      return { measurements: [
        metric("Разрывы отожжённого стекла", a.broken, "", "Исходный сценарий фрагментации требует хотя бы одного разрыва.", { lower: 1 }),
        metric("Свободные части отожжённого стекла", a.detached, "", "Штатный опыт с отожжённым стеклом даёт минимум одну часть без опоры.", { lower: 1 }),
        metric("Пик изгиба в контрольном целом листе", intact.snapshot().peakStress / 1e6, "МПа",
          "Верхняя граница опыта равна нижней границе порога зарождения трещины при закалке. Она получена из сжатия и предельного размера дефекта 1,35a.", { upper: minInitiation / 1e6 }),
        exact("Разрывы закалённого стекла", t.broken, 0, "При изгибном напряжении ниже порога зарождения фронту трещины неоткуда начаться."),
        exact("Разрывы переднего листа триплекса", l.frontBroken, laminated.broken.subarray(0, split).reduce(count, 0), countBasis),
        exact("Разрывы заднего листа триплекса", l.rearBroken, laminated.broken.subarray(split).reduce(count, 0), countBasis),
        exact("Свободные части триплекса", l.detached, 0, "При постоянной адгезии все стеклянные части связаны с непрерывной закреплённой плёнкой."),
        exact("Передача нагрузки на задний лист", Number(l.rearDeflection > 0), 1, "При контакте переднего листа плёнка передаёт усилие заднему стеклу."),
      ], chart: { title: "Разорванные рёбра при одинаковом ударе", xLabel: "t, мс", yLabel: "рёбра", series } };
    },
  },
  {
    id: "temper-profile", title: "Профиль остаточного напряжения", class: "Аналитика",
    detail: "Симметричное сечение. Напряжение по толщине, продольная сила, момент и энергия на площадь.",
    investigate: "Проверьте знак сжатия, центр координат и интеграл энергии для равноосного плоского напряжения.",
    evaluate() {
      const { thickness: h, surfaceCompression: C, poisson, young, width, height } = tempered;
      const sim = new Simulation(tempered);
      let n = 0, moment = 0, energy = 0;
      for (const [u, weight] of [[-Math.sqrt(3 / 5), 5 / 9], [0, 8 / 9], [Math.sqrt(3 / 5), 5 / 9]]) {
        const z = u * h / 2, stress = residualStress(z, h, C), dz = weight * h / 2;
        n += dz * stress;
        moment += dz * z * stress;
        energy += dz * stress * stress * (1 - poisson) / young;
      }
      const target = energy * width * height;
      return { measurements: [
        near("Поверхность z=+h/2", residualStress(h / 2, h, C) / C, -1, ROUND_OFF_RELATIVE, "× C", roundoff),
        near("Поверхность z=−h/2", residualStress(-h / 2, h, C) / C, -1, ROUND_OFF_RELATIVE, "× C", roundoff),
        near("Сердцевина", residualStress(0, h, C) / C, .5, ROUND_OFF_RELATIVE, "× C", roundoff),
        near("Продольная сила / Ch", n / (C * h), 0, ROUND_OFF_RELATIVE, "", roundoff),
        near("Момент / Ch²", moment / (C * h * h), 0, ROUND_OFF_RELATIVE, "", roundoff),
        near("Начальный запас листа", sim.snapshot().residualEnergy, target, target * ROUND_OFF_RELATIVE, "Дж",
          "Три точки Гаусса интегрируют квадрат параболы точно. " + roundoff),
      ], chart: { title: "Остаточное напряжение по толщине", xLabel: "z, мм", yLabel: "МПа", series: [{
        name: "σ(z)", points: Array.from({ length: 33 }, (_, i) => {
          const z = h * (i / 32 - .5);
          return { x: z * 1000, y: residualStress(z, h, C) / 1e6 };
        }),
      }] } };
    },
  },
  {
    id: "temper-front", title: "Фронт и энергия закалки", class: "Сценарий",
    detail: "Покой и локальный начальный изгиб с известным превышением порога. Учёт конечного запаса при распространении.",
    investigate: "Проверьте поверхностный порог, время прихода фронта и однократное списание резерва ребра.",
    evaluate() {
      const sim = new Simulation(tempered), rest = new Simulation(tempered);
      rest.step(2);
      const { mesh } = sim;
      const i = mesh.edges.findIndex(e => e.faces[1] >= 0 && e.left.every(c => {
        const p = mesh.points[mesh.cornerVertex[c]];
        return Math.abs(p.x) < tempered.width / 4 && Math.abs(p.y) < tempered.height / 4;
      }));
      const edge = mesh.edges[i], point = mesh.points[mesh.cornerVertex[edge.left[2]]];
      const material = new Tempering(tempered, mesh);
      const annealedThreshold = edge.criticalStress;
      const shielded = material.canBreak(i, annealedThreshold, edge.fractureWork, 0);
      const threshold = tempered.surfaceCompression + annealedThreshold;
      const seeded = material.canBreak(i, 1.01 * threshold, edge.fractureWork, 0);
      material.open(i, 0);
      const j = material.arrival.findIndex(Number.isFinite);
      if (j < 0) throw new Error("Контрольная трещина не продолжилась ни от одной вершины.");
      const early = material.canBreak(j, 0, mesh.edges[j].fractureWork, 0);
      const arrived = material.canBreak(j, 0, mesh.edges[j].fractureWork, material.arrival[j]);
      const dz = 2 * threshold / Math.abs(edge.coefficients[2] * edge.stressFactor);
      sim.initializeDeflection((x, y) => x === point.x && y === point.y ? dz : 0);
      const initial = sim.tempering!.initialEnergy, remaining: PointOnPlot[] = [], released: PointOnPlot[] = [];
      let imbalance = 0;
      for (let k = 0; k <= 4; k++) {
        if (k) sim.step();
        const row = sim.snapshot();
        imbalance = Math.max(imbalance, Math.abs(row.residualEnergy + row.releasedEnergy - initial) / initial);
        remaining.push({ x: sim.time * 1000, y: row.residualEnergy });
        released.push({ x: sim.time * 1000, y: row.releasedEnergy });
      }
      const last = sim.snapshot();
      return { measurements: [
        exact("Разрывы в покое", rest.snapshot().broken, 0, "Уравновешенный профиль сам по себе не инициирует поверхностную трещину."),
        exact("Экранирование поверхностного дефекта", Number(!shielded && seeded), 1, "Поверхностное сжатие вычитается из растягивающего изгибного напряжения."),
        exact("Приход фронта к соседней связи", Number(!early && arrived && material.arrival[j] > 0), 1, "Путь между серединами рёбер имеет конечную длину и положительное время прохождения."),
        metric("Раскрытые связи", last.broken, "", "Локальное начальное смещение даёт удвоенный аналитический порог выбранного шарнира.", { lower: 1 }),
        exact("Положительная высвобожденная энергия", Number(last.releasedEnergy > 0 && last.residualEnergy >= 0), 1, "Разрыв списывает ограниченный запас открытой связи."),
        metric("Невязка запаса энергии", imbalance, "", roundoff, { upper: ROUND_OFF_RELATIVE }),
      ], chart: { title: "Баланс энергии закалки", xLabel: "t, мс", yLabel: "Дж", series: [
        { name: "Осталось", points: remaining }, { name: "Высвобождено", points: released },
      ] } };
    },
  },
  {
    id: "film-law", title: "Упругость и вязкость PVB", class: "Аналитика",
    detail: "Одинаковое поступательное движение трёх слоёв и равномерное раскрытие только переднего контакта.",
    investigate: "Проверьте площадь привязки каждого узла, относительные скорости и знак силы в переднем слое.",
    evaluate() {
      const sim = new Simulation(laminate), film = sim.film!, ply = sim.mesh.ply!;
      const d = 1e-5, v = .02, area = laminate.width * laminate.height;
      film.z.fill(d); film.vz.fill(v); sim.z.fill(d); sim.vz.fill(v);
      const force = new Float64Array(sim.z.length);
      film.evaluate(sim.z, sim.vz, force);
      const drift = Math.max(...force.map(Math.abs), ...film.force.map(Math.abs));
      for (let i = 0; i < sim.z.length; i++) {
        if (sim.topology.nodeFace[i] < ply.faces) { sim.z[i] += d; sim.vz[i] += v; }
      }
      force.fill(0);
      film.evaluate(sim.z, sim.vz, force);
      const k = area * BOND_MODULUS / (laminate.filmThickness / 2);
      const c = area * BOND_VISCOSITY / (laminate.filmThickness / 2);
      const f = k * d + c * v, u = .5 * k * d ** 2, p = c * v ** 2;
      return { measurements: [
        exact("Сила при совместном переносе", drift, 0, "Нулевые относительные скорости, раскрытие и удлинение дают нулевые силы."),
        near("Реакция стекла", force.reduce((a, b) => a + b), -f, f * ROUND_OFF_RELATIVE, "Н", roundoff),
        near("Реакция полимера", film.force.reduce((a, b) => a + b), f, f * ROUND_OFF_RELATIVE, "Н", roundoff),
        near("Энергия", film.energy, u, u * ROUND_OFF_RELATIVE, "Дж", roundoff),
        near("Мощность диссипации", film.dissipationRate, p, p * ROUND_OFF_RELATIVE, "Вт", roundoff),
      ] };
    },
  },
  {
    id: "laminate-impact", title: "Масса и передача импульса в триплексе", class: "Инвариант",
    detail: "Сфера, два стекла и плёнка. Гладкий удар без разрыва и внешнего демпфирования.",
    investigate: "Проверьте приложение силы к переднему листу, массы плёнки и реакции всех закреплённых узлов.",
    evaluate() {
      const sim = new Simulation(laminate, { fracture: false, damping: 0 });
      const area = laminate.width * laminate.height;
      const mass = area * (2 * laminate.thickness * laminate.density + laminate.filmThickness * PVB_DENSITY);
      sim.start();
      const initial = sim.normalMomentum(), rear: PointOnPlot[] = [], film: PointOnPlot[] = [];
      let massError = 0, momentumError = 0, loaded = 0;
      for (let i = 0; i < 10; i++) {
        sim.step();
        const s = sim.snapshot();
        massError = Math.max(massError, Math.abs(s.mass - mass) / mass);
        momentumError = Math.max(momentumError, Math.abs(sim.normalMomentum() - initial - sim.supportImpulse));
        if (s.filmDeflection > 0 && s.rearDeflection > 0 && s.interlayerDissipation > 0) loaded++;
        rear.push({ x: sim.time * 1000, y: s.rearDeflection * 1000 });
        film.push({ x: sim.time * 1000, y: s.filmDeflection * 1000 });
      }
      return { measurements: [
        metric("Относительное отклонение полной массы", massError, "", roundoff, { upper: ROUND_OFF_RELATIVE }),
        metric("Невязка нормального импульса", momentumError, "Н·с", "Все внутренние силы взаимны. Исходный допуск накопления округления равен 2·10⁻¹⁰ Н·с.", { upper: MOMENTUM_ABSOLUTE }),
        metric("Кадры с откликом плёнки и заднего листа", loaded, "", "После контакта оба ненагруженных непосредственно слоя должны прийти в движение, вязкая связь рассеивает энергию.", { lower: 1 }),
      ], chart: { title: "Передача прогиба через плёнку", xLabel: "t, мс", yLabel: "w, мм", series: [
        { name: "Задний лист", points: rear }, { name: "Плёнка", points: film },
      ] } };
    },
  },
  {
    id: "film-retention", title: "Удержание при совпадающих разрезах", class: "Инвариант",
    detail: "Вокруг одного внутреннего треугольника удалены по три стеклянных связи в обоих листах. Плёнка остаётся непрерывной.",
    investigate: "Проверьте индекс плёнки после разделения стеклянных узлов и сохранение площади связей.",
    evaluate() {
      const sim = new Simulation(laminate), mesh = sim.mesh, film = sim.film!;
      const front = mesh.faces.findIndex(face => face.vertices.every(i => Math.hypot(mesh.points[i].x, mesh.points[i].y) < .14));
      const rear = mesh.ply!.faces + front, cut = new Uint8Array(mesh.edges.length);
      for (const f of [front, rear]) for (const e of mesh.faces[f].edges) cut[e] = 1;
      const parted = partition(mesh, cut);
      film.rebind(parted);
      const z = new Float64Array(parted.nodeMass.length), vz = new Float64Array(z.length), force = new Float64Array(z.length);
      const d = 1e-5;
      for (const f of [front, rear]) {
        for (let j = 0; j < 3; j++) z[parted.cornerNode[3 * f + j]] = d;
      }
      film.evaluate(z, vz, force);
      const reaction = film.force.reduce((sum, f) => sum + f);
      const expected = 2 * mesh.faces[front].area * 2 * BOND_MODULUS / laminate.filmThickness * d;
      film.drift(1e-7, 1);
      force.fill(0);
      film.evaluate(z, vz, force);
      const returned = force.some((value, i) => z[i] === 0 && value > 0);
      const m = laminate.width * laminate.height * (2 * laminate.density * laminate.thickness + PVB_DENSITY * laminate.filmThickness);
      return { measurements: [
        exact("Стеклянные части на плёнке", film.retained, 2, "Каждый разрез изолирует один внутренний треугольник своего листа."),
        exact("Число узлов непрерывной плёнки", film.mass.length, mesh.points.length, "Разрезы стекла не дублируют исходные вершины плёнки."),
        near("Возвращающая сила на плёнке", reaction, expected, expected * ROUND_OFF_RELATIVE, "Н", roundoff),
        exact("Нагрузка вернулась в соседнее стекло", Number(returned), 1, "Непрерывная плёнка должна передать силу участку вне совпадающих разрезов."),
        near("Масса после двух разрезов", parted.nodeMass.reduce((a, b) => a + b, film.totalMass), m, m * ROUND_OFF_RELATIVE, "кг", roundoff),
      ] };
    },
  },
  {
    id: "mixed-plies", title: "Разная толщина и закалка листов", class: "Аналитика",
    detail: "Триплекс 3 + 0,76 + 6 мм. Сборки с закалкой переднего, заднего и обоих листов.",
    investigate: "Проверьте толщину в массе углов и жёсткости шарниров, принадлежность рёбер и объём обработанного стекла.",
    evaluate() {
      const config = { ...laminate, rearThickness: .006, plyTreatment: "rear" as const };
      const sim = new Simulation(config), { mesh } = sim, ply = mesh.ply!;
      const area = config.width * config.height, h = config.thickness, rear = config.rearThickness;
      const m = area * (config.density * (h + rear) + PVB_DENSITY * config.filmThickness);
      const frontEdge = mesh.edges.findIndex(e => e.faces[1] >= 0), e1 = mesh.edges[frontEdge], e2 = mesh.edges[frontEdge + ply.edges];
      const energy = area * (1 - config.poisson) * config.surfaceCompression ** 2 / (5 * config.young);
      const ratio = rear / h;
      const measurements = [
        near("Масса сборки", sim.snapshot().mass, m, m * ROUND_OFF_RELATIVE, "кг", roundoff),
        near("Отношение масс углов", mesh.cornerMass[3 * ply.faces] / mesh.cornerMass[0], ratio, ratio * ROUND_OFF_RELATIVE, "", roundoff),
        near("Отношение изгибных жёсткостей", e2.stiffness / e1.stiffness, ratio ** 3, ratio ** 3 * ROUND_OFF_RELATIVE, "", "D пропорциональна h³. " + roundoff),
      ];
      for (const [plyTreatment, depth, label] of [["front", h, "передний"], ["rear", rear, "задний"], ["both", h + rear, "оба"]] as const) {
        const specimen = new Simulation({ ...config, plyTreatment });
        measurements.push(near("Запас закалки · " + label, specimen.snapshot().residualEnergy, energy * depth,
          energy * depth * ROUND_OFF_RELATIVE, "Дж", "В интеграл энергии входят только обработанные слои. " + roundoff));
      }
      return { measurements };
    },
  },
  {
    id: "aim-domain", title: "Нагрузка в углах и на кромках", class: "Сценарий",
    detail: "Девять положений нагрузки во всём замкнутом прямоугольнике образца.",
    investigate: "Проверьте пересечение с пластиной, принадлежность граничным треугольникам и нормирование пятна силы.",
    evaluate() {
      let accepted = 0, error = 0;
      const config = { ...DEFAULT, columns: 10, load: "ramp" as const };
      const expected = config.loadN * TICK / RAMP_TIME;
      for (const x of [-.5, 0, .5]) for (const y of [-.5, 0, .5]) {
        const sim = new Simulation({ ...config, aimX: x * config.width, aimY: y * config.height });
        sim.start(); sim.step();
        error = Math.max(error, Math.abs(sim.snapshot().contactForce - expected) / expected);
        accepted++;
      }
      let rejected = 0;
      for (const point of [{ aimX: config.width / 2 + 1e-6 }, { aimY: -config.height / 2 - 1e-6 }]) {
        try { parseConfig({ ...config, ...point }); } catch { rejected++; }
      }
      return { measurements: [
        exact("Принятые позиции", accepted, 9, "Обе границы каждого интервала входят в область нагрузки."),
        exact("Отклонённые внешние позиции", rejected, 2, "Проверены координаты за вертикальной и горизонтальной кромками."),
        metric("Относительная ошибка силы на конце кадра", error, "", "Линейный закон F·t/T и прежний бюджет округления для гладкого нагружения.", { upper: ELASTIC_RELATIVE }),
      ] };
    },
  },
];
