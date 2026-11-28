import { DEFAULT, PANE_CENTER_Y, TICK, VERSION, type Config } from "./config.ts";
import { cross, add, scale, sub, type Vec3 } from "./math.ts";
import { makeMesh, partition, type Edge, type Mesh } from "./mesh.ts";
import { collideDeck, makeRigidBody, type MassPoint } from "./rigid.ts";
import { PlaybackClock, Simulation } from "./simulation.ts";

import { type PointOnPlot, type Series, type Check, type CaseInfo, type CaseResult, type ValidationReport,
  metric, near, exact, ROUND_OFF_RELATIVE, PATCH_RELATIVE, ELASTIC_RELATIVE, MOMENTUM_ABSOLUTE,
  RIGID_ABSOLUTE, REFINEMENT_RATIO } from "./validation-metrics.ts";
import { materialChecks } from "./material-validation.ts";
import { operationChecks } from "./operation-validation.ts";
import { laminateChecks } from "./laminate-validation.ts";
export { metric, type Chart, type CaseInfo, type CaseResult, type Measurement, type ValidationReport } from "./validation-metrics.ts";

function rmsDifference(a: Float64Array, b: Float64Array): number {
  return Math.sqrt(a.reduce((sum, value, i) => sum + (value - b[i]) ** 2, 0) / a.length);
}

function sampleSeries(name: string, points: PointOnPlot[]): Series { return { name, points }; }

function hingeAngle(mesh: Mesh, edge: Edge, field: (x: number, y: number) => number): number {
  const corners = [edge.left[0], edge.left[1], edge.left[2], edge.right[2]];
  return corners.reduce((sum, corner, k) => {
    const { x, y } = mesh.points[mesh.cornerVertex[corner]];
    return sum + field(x, y) * edge.coefficients[k];
  }, 0);
}

function patchEnergy(config: Config, angle: number): number {
  const mesh = makeMesh(config, 0);
  const h = config.width / config.columns;
  const cellArea = Math.sqrt(3) * h ** 2 / 2;
  const directions = new Map<number, Edge>();
  for (const edge of mesh.edges) {
    if (edge.faces[1] < 0 || Math.abs(edge.length - h) > 1e-12) continue;
    if (edge.faces.some(id => Math.abs(mesh.faces[id].area - cellArea / 2) > 1e-12)) continue;
    const a = mesh.points[mesh.cornerVertex[edge.left[0]]], b = mesh.points[mesh.cornerVertex[edge.left[1]]];
    const direction = Math.round(Math.atan2(b.y - a.y, b.x - a.x) / (Math.PI / 3));
    directions.set((direction + 3) % 3, edge);
  }
  if (directions.size !== 3) throw new Error("В эталонной ячейке нужны три направления шарниров.");
  let energy = 0;
  for (const hinge of directions.values()) {
    const bend = hingeAngle(mesh, hinge, (x, y) => 0.5 * CURVATURE * (x * Math.cos(angle) + y * Math.sin(angle)) ** 2);
    energy += 0.5 * hinge.stiffness * bend ** 2;
  }
  return energy / cellArea;
}

const CURVATURE = 0.008;
const AREA_EXPLANATION = "Точное покрытие прямоугольника. 5·10⁻¹² относительно покрывает погрешность суммирования Float64 для этой сетки.";
const MASS_EXPLANATION = "Масса равна ρ·t·A. Разделение узлов сохраняет массы углов. 5·10⁻¹² относительно покрывает погрешность суммирования.";

const checks: Check[] = [
  {
    id: "geometry", title: "Площадь и масса", class: "Инвариант",
    detail: "Суммы площадей и масс для штатного образца сверяются с прямоугольником.",
    investigate: "Проверьте ориентацию треугольников, крайние полосы сетки и распределение массы по углам.",
    evaluate() {
      const sim = new Simulation(DEFAULT);
      const area = DEFAULT.width * DEFAULT.height;
      const mass = DEFAULT.density * DEFAULT.thickness * area;
      return { measurements: [
        near("Площадь триангуляции", sim.mesh.area, area, area * ROUND_OFF_RELATIVE, "м²", AREA_EXPLANATION),
        near("Масса узлов", sim.snapshot().mass, mass, mass * ROUND_OFF_RELATIVE, "кг", MASS_EXPLANATION),
        exact("Связных компонентов", sim.snapshot().components, 1, "Свежий прямоугольник связен по рёбрам."),
      ] };
    },
  },
  {
    id: "rest", title: "Покой без нагрузки", class: "Инвариант",
    detail: "100 мс работы решателя на плоском образце без нормальной нагрузки.",
    investigate: "Проверьте исходные деформации, нулевое усилие шарниров и граничные условия.",
    evaluate() {
      const sim = new Simulation({ ...DEFAULT, columns: 12 });
      const points: PointOnPlot[] = [];
      for (let i = 0; i < 24; i++) {
        sim.step();
        points.push({ x: sim.time * 1000, y: sim.snapshot().deflection * 1000 });
      }
      return {
        measurements: [
          near("Максимальный прогиб", Math.max(...points.map(p => p.y)), 0, 1e-10, "мм",
            "Нулевое состояние является точным решением. Численный допуск 10⁻¹³ м существенно ниже любой моделируемой длины."),
          exact("Раскрытых рёбер", sim.snapshot().broken, 0, "При нулевой энергии отсутствует причина разрушения."),
        ],
        chart: { title: "Прогиб во времени", xLabel: "t, мс", yLabel: "w, мм", series: [sampleSeries("Решатель", points)] },
      };
    },
  },
  {
    id: "bending", title: "Изгибная жёсткость", class: "Аналитика",
    detail: "Постоянная кривизна в регулярной ячейке. Проверяются три направления и удвоение толщины.",
    investigate: "Проверьте коэффициенты скачка наклона, площади ячейки и закон D ∝ t³.",
    evaluate() {
      const width = 0.96, columns = 12, height = 10 * (width / columns) * Math.sqrt(3) / 2;
      const config = { ...DEFAULT, width, columns, height };
      const expected = 0.5 * DEFAULT.young * DEFAULT.thickness ** 3 / (12 * (1 - DEFAULT.poisson ** 2)) * CURVATURE ** 2;
      const angles = [0, 27, 90];
      const energy = angles.map(a => patchEnergy(config, a * Math.PI / 180));
      const doubled = patchEnergy({ ...config, thickness: 2 * config.thickness }, 0);
      return {
        measurements: [
          ...energy.map((value, i) => near(`Плотность энергии · ${angles[i]}°`, value, expected,
            expected * PATCH_RELATIVE, "Дж/м²", "Для регулярной ячейки цилиндрический изгиб точно даёт Dκ²/2. Допуск покрывает вычитание близких наклонов.")),
          near("Отношение жёсткостей при удвоении толщины", doubled / energy[0], 8, 8 * PATCH_RELATIVE, "×",
            "При неизменных E и ν теория тонких пластин даёт (2t/t)³ = 8."),
        ],
        chart: { title: "Энергия по направлению кривизны", xLabel: "угол, °", yLabel: "Дж/м²", series: [
          sampleSeries("Решатель", angles.map((x, i) => ({ x, y: energy[i] }))),
          sampleSeries("Теория", angles.map(x => ({ x, y: expected }))),
        ] },
      };
    },
  },
  {
    id: "elastic", title: "Линейный отклик", class: "Аналитика",
    detail: "Два малых плавных нагружения на одной сетке, одинаковое время интегрирования.",
    investigate: "Проверьте нормирование отпечатка нагрузки, матрицу упругости и обработку опор.",
    evaluate() {
      const make = (loadN: number) => new Simulation({ ...DEFAULT, load: "ramp", loadN, columns: 12 });
      const a = make(30), b = make(60);
      const expected: PointOnPlot[] = [], measured: PointOnPlot[] = [];
      let mismatch = 0, peak = 0;
      a.start(); b.start();
      for (let i = 0; i < 24; i++) {
        a.step(); b.step();
        const w = a.snapshot().deflection * 1000 * 2, w2 = b.snapshot().deflection * 1000;
        peak = Math.max(peak, w);
        mismatch = Math.max(mismatch, Math.abs(w - w2));
        expected.push({ x: a.time * 1000, y: w });
        measured.push({ x: b.time * 1000, y: w2 });
      }
      return {
        measurements: [
          metric("Относительная невязка 2w₃₀ → w₆₀", mismatch / peak, "", "Линейность даёт точное масштабирование. 10⁻⁸ даёт запас для накопления ошибок Float64 за много подшагов.", { upper: ELASTIC_RELATIVE }),
          metric("Пиковый отклик", peak, "мм", "Отклик должен превосходить 0,1 мкм, чтобы нулевой выход не прошёл тест. Простая оценка F·L²/D даёт порядок миллиметров до коэффициента геометрии.", { lower: 1e-4 }),
          exact("Разрушенных рёбер", a.snapshot().broken + b.snapshot().broken, 0, "Оба малых нагружения лежат в упругом режиме контрольного образца."),
        ],
        chart: { title: "Удвоение усилия", xLabel: "t, мс", yLabel: "w, мм", series: [sampleSeries("60 Н", measured), sampleSeries("2 × 30 Н", expected)] },
      };
    },
  },
  {
    id: "contact", title: "Баланс импульса при ударе", class: "Инвариант",
    detail: "Изменение нормального импульса стекла и сферы сверяется с интегралом реакции опор.",
    investigate: "Проверьте знаки контактных сил, веса в узлах, реакцию закрепления и два полуимпульса Verlet.",
    evaluate() {
      const sim = new Simulation({ ...DEFAULT, speed: 0.9, columns: 12 }, { damping: 0, fracture: false });
      sim.start();
      const initial = sim.normalMomentum();
      const reaction: PointOnPlot[] = [], momentum: PointOnPlot[] = [];
      let error = 0;
      for (let i = 0; i < 40; i++) {
        sim.step();
        const delta = sim.normalMomentum() - initial;
        error = Math.max(error, Math.abs(delta - sim.supportImpulse));
        momentum.push({ x: sim.time * 1000, y: delta });
        reaction.push({ x: sim.time * 1000, y: sim.supportImpulse });
      }
      return {
        measurements: [
          metric("Максимальная невязка Δp − ∫Rdt", error, "Н·с", "Дискретный баланс сил точен до округления. 2·10⁻¹⁰ Н·с даёт запас к оценке накопления Float64 для тысяч операций.", { upper: MOMENTUM_ABSOLUTE }),
          metric("Пиковое контактное усилие", sim.snapshot().peakForce, "Н", "Нижний предел 1 Н исключает проход без столкновения. Оценка v√(km) для нагрузки даёт сотни ньютонов до податливости пластины.", { lower: 1 }),
        ],
        chart: { title: "Импульс вдоль нормали", xLabel: "t, мс", yLabel: "Н·с", series: [sampleSeries("Δp", momentum), sampleSeries("∫Rdt", reaction)] },
      };
    },
  },
  {
    id: "topology", title: "Разделение связных частей", class: "Инвариант",
    detail: "В эталонном разрезе удалены три связи одного внутреннего треугольника.",
    investigate: "Проверьте таблицу смежности, обход вокруг узла и крепление по граничным рёбрам.",
    evaluate() {
      // Preserve the geometry of the archived manufactured cut, including the summed reference mass.
      const m = makeMesh({ ...DEFAULT, columns: 12 }, 0.11);
      const center = m.faces.findIndex(face => face.vertices.every(i => Math.hypot(m.points[i].x, m.points[i].y) < 0.14));
      if (center < 0) throw new Error("В контрольной области отсутствует треугольник.");
      const cut = new Uint8Array(m.edges.length);
      for (const edge of m.faces[center].edges) cut[edge] = 1;
      const before = partition(m, new Uint8Array(m.edges.length)), after = partition(m, cut);
      const isolated = after.components[after.faceComponent[center]];
      const totalMass = after.nodeMass.reduce((sum, mass) => sum + mass, 0);
      return { measurements: [
        exact("Компоненты после разреза", after.components.length, 2, "Один изолированный треугольник и весь оставшийся связный лист."),
        exact("Элементы свободной части", isolated.faces.length, 1, "Контрольный разрез проходит по границе одного треугольника."),
        exact("Новые узлы", after.nodeMass.length - before.nodeMass.length, 3, "Каждая вершина изолированного треугольника получает отдельный узел."),
        exact("Опора у свободной части", Number(isolated.supported), 0, "Внутренняя часть не имеет граничного ребра."),
        near("Масса после разреза", totalMass, m.totalMass, m.totalMass * ROUND_OFF_RELATIVE, "кг", MASS_EXPLANATION),
      ] };
    },
  },
  {
    id: "fracture", title: "Фрагментация при ударе", class: "Сценарий",
    detail: "Штатный удар на исходной контрольной сетке с проверкой разрушения, пика усилия, отделения и массы.",
    investigate: "Проверьте нагрузку, пороги шарниров, перепривязку степеней свободы и массы отделившихся тел.",
    evaluate() {
      const sim = new Simulation(DEFAULT, { jitter: 0.11 });
      const expectedMass = DEFAULT.width * DEFAULT.height * DEFAULT.thickness * DEFAULT.density;
      const breaks: PointOnPlot[] = [], pieces: PointOnPlot[] = [];
      let drift = 0, maximumRecordedForce = 0;
      sim.start();
      for (let i = 0; i < 30; i++) {
        sim.step();
        const state = sim.snapshot();
        maximumRecordedForce = Math.max(maximumRecordedForce, state.framePeakForce);
        drift = Math.max(drift, Math.abs(state.mass - expectedMass));
        breaks.push({ x: state.time * 1000, y: state.broken });
        pieces.push({ x: state.time * 1000, y: state.detached });
      }
      const state = sim.snapshot();
      return {
        measurements: [
          metric("Раскрытые рёбра", state.broken, "", "Сценарий считается разрушающим, если срабатывает хотя бы одна связь. Это критерий покрытия функции.", { lower: 1 }),
          metric("Свободные фрагменты", state.detached, "", "Должен образоваться хотя бы один фрагмент без опор. Это критерий покрытия перехода в жёсткое тело.", { lower: 1 }),
          near("Пик истории по кадрам", maximumRecordedForce, state.peakForce, 0, "Н",
            "Максимум всех покадровых максимумов равен максимуму по всем подшагам. Выбор максимума не добавляет округления."),
          metric("Максимальный дрейф массы", drift, "кг", MASS_EXPLANATION, { upper: expectedMass * ROUND_OFF_RELATIVE }),
          exact("Конечное состояние", Number(sim.finite()), 1, "NaN и бесконечности делают дальнейшую интеграцию недопустимой."),
        ],
        chart: { title: "История разрыва и отделения", xLabel: "t, мс", yLabel: "количество", series: [sampleSeries("Рёбра", breaks), sampleSeries("Свободные части", pieces)] },
      };
    },
  },
  {
    id: "rigid", title: "Импульс и инерция фрагмента", class: "Аналитика",
    detail: "Асимметричные точки с разными массами и скоростями передаются в жёсткое тело.",
    investigate: "Проверьте центр масс, тензор инерции и момент импульса относительно центра масс.",
    evaluate() {
      const samples: MassPoint[] = [
        { position: [-0.2, PANE_CENTER_Y - 0.1, 0], velocity: [0, 0, -2.1], mass: 0.2 },
        { position: [0.1, PANE_CENTER_Y + 0.2, 0.01], velocity: [0, 0, 0.6], mass: 0.3 },
        { position: [0.3, PANE_CENTER_Y - 0.2, -0.01], velocity: [0, 0, -1.2], mass: 0.4 },
      ];
      const body = makeRigidBody(samples, DEFAULT.thickness, 0);
      const p = samples.reduce<Vec3>((sum, s) => add(sum, scale(s.velocity, s.mass)), [0, 0, 0]);
      const l0 = samples.reduce<Vec3>((sum, s) => add(sum, cross(s.position, scale(s.velocity, s.mass))), [0, 0, 0]);
      const l = sub(l0, cross(body.position, p));
      const refIzz = samples.reduce((sum, a) => sum + samples.reduce((pair, b) => pair
        + a.mass * b.mass * ((a.position[0] - b.position[0]) ** 2 + (a.position[1] - b.position[1]) ** 2), 0), 0) / 1.8;
      const [a, b, c, d, e, f] = body.inverseInertia;
      const determinant = a * (b * c - f * f) + d * (e * f - d * c) + e * (d * f - b * e);
      const reference = "Точное тождество для системы дискретных масс. 10⁻¹² покрывает округление при суммировании и обращении тензора.";
      return { measurements: [
        near("Суммарная масса", body.mass, 0.9, RIGID_ABSOLUTE, "кг", reference),
        near("Нормальный импульс", body.mass * body.velocity[2], p[2], RIGID_ABSOLUTE, "Н·с", reference),
        near("Невязка вектора углового импульса", Math.hypot(...sub(body.angularMomentum, l)), 0, RIGID_ABSOLUTE, "кг·м²/с", reference),
        near("Izz из обратного тензора", (a * b - d * d) / determinant, refIzz, RIGID_ABSOLUTE, "кг·м²", reference),
      ] };
    },
  },
  {
    id: "deck", title: "Контакт с основанием", class: "Аналитика",
    detail: "Симметричное тело с центральным ударом о жёсткую плоскость, без трения.",
    investigate: "Проверьте определение точки контакта, коррекцию проникновения и знак нормального импульса.",
    evaluate() {
      const points: MassPoint[] = [];
      for (const x of [-0.1, 0.1]) for (const z of [-0.12, 0.12]) {
        points.push({ position: [x, -0.01, z], velocity: [0, -2, 0], mass: 0.25 });
      }
      const body = makeRigidBody(points, DEFAULT.thickness, 0);
      const e = 0.19;
      const impulse = collideDeck(body, 0, e, 0);
      const explanation = "Для центрального удара v′ = −ev и J = m(v′−v). 10⁻¹² покрывает округление малого числа операций.";
      return { measurements: [
        near("Нормальная скорость после контакта", body.velocity[1], 2 * e, RIGID_ABSOLUTE, "м/с", explanation),
        near("Нормальный импульс", impulse, 2 * (1 + e), RIGID_ABSOLUTE, "Н·с", explanation),
        near("Высота точки контакта", body.position[1], 0, RIGID_ABSOLUTE, "м", "Проекция на контрольную плоскость y = 0."),
        near("Угловой импульс", Math.hypot(...body.angularMomentum), 0, RIGID_ABSOLUTE, "кг·м²/с", "Центральный удар симметричного тела не создаёт момента."),
      ] };
    },
  },
  {
    id: "time", title: "Сходимость по времени", class: "Аналитика",
    detail: "Свободные колебания с одинаковым начальным прогибом. Внутренний шаг делится на 2 и 4.",
    investigate: "Проверьте порядок интегратора, расчёт внутренних шагов и зависимость сил от состояния.",
    evaluate() {
      const config = { ...DEFAULT, load: "ramp" as const, columns: 12 };
      const sims = [1, 2, 4].map(refinement => new Simulation(config, { refinement, damping: 0, fracture: false }));
      for (const sim of sims) {
        sim.initializeDeflection((x, y) =>
          0.0004 * Math.sin(3 * Math.PI * (x / config.width + 0.5)) * Math.sin(3 * Math.PI * (y / config.height + 0.5)));
        sim.step(2);
      }
      const coarse = rmsDifference(sims[0].z, sims[1].z);
      const fine = rmsDifference(sims[1].z, sims[2].z);
      return {
        measurements: [
          metric("Отношение соседних RMS-ошибок", coarse / fine, "×",
            "Глобальная ошибка Verlet второго порядка. При делении шага пополам отношение стремится к 4. Окно ±20% определяет допустимую близость к асимптотике.",
            { lower: REFINEMENT_RATIO[0], upper: REFINEMENT_RATIO[1], target: 4 }),
          metric("RMS(wₕ − wₕ/₂)", coarse, "м", "Разность выше 10⁻¹³ м исключает бесполезное сравнение на уровне округления.", { lower: 1e-13 }),
        ],
        chart: { title: "Изменение прогиба при уточнении", xLabel: "коэффициент уточнения", yLabel: "RMS, м", series: [
          sampleSeries("Соседние сетки времени", [{ x: 1, y: coarse }, { x: 2, y: fine }]),
          sampleSeries("Второй порядок", [{ x: 1, y: coarse }, { x: 2, y: coarse / 4 }]),
        ] },
      };
    },
  },
  {
    id: "replay", title: "Воспроизводимость и замедление", class: "Инвариант",
    detail: "Один seed, 30 физических кадров. Разные интервалы вызовов и скорости воспроизведения.",
    investigate: "Проверьте накопитель времени, порядок обхода рёбер и начальные данные генератора.",
    evaluate() {
      const a = new Simulation(DEFAULT), b = new Simulation(DEFAULT);
      a.start(); b.start();
      a.step(30);
      const clock = new PlaybackClock();
      for (let i = 0; i < 20; i++) b.step(clock.take((i % 2 === 0 ? 10 : 2) * TICK, 0.25));
      const maxDifference = Math.max(
        rmsDifference(a.z, b.z), rmsDifference(a.vz, b.vz),
        Math.abs(a.sphereZ - b.sphereZ), Math.abs(a.sphereVz - b.sphereVz),
      );
      return { measurements: [
        exact("Число физических кадров", b.ticks, 30, "Сумма 10 пар (10 + 2)T · 0,25 составляет 30T."),
        exact("Совпадение отпечатков состояния", Number(a.digest() === b.digest()), 1,
          "На одном JS-движке ожидается одинаковая последовательность операций для узлов, связей и жёстких частей."),
        near("Максимальная невязка численного состояния", maxDifference, 0, 0, "",
          "Равенство сравнивается без допуска внутри одного JS-движка и одной конфигурации."),
      ] };
    },
  },
  ...materialChecks,
  ...operationChecks,
  ...laminateChecks,
];

export const CASES: CaseInfo[] = checks.map(({ id, title, class: type, detail }) => ({ id, title, class: type, detail }));

export function validateCase(id: string): CaseResult {
  const check = checks.find(c => c.id === id);
  if (!check) throw new Error(`Неизвестный сценарий «${id}».`);
  const info = CASES.find(c => c.id === id)!;
  const start = performance.now();
  try {
    const result = check.evaluate();
    const violations = result.measurements.filter(m => !m.pass);
    const failure = violations.length ? `${violations.map(m => m.label).join(", ")}. ${check.investigate}` : undefined;
    return { ...info, ...result, pass: !failure, duration: performance.now() - start, failure };
  } catch (error) {
    return { ...info, pass: false, duration: performance.now() - start, measurements: [],
      failure: `${error instanceof Error ? error.message : String(error)} ${check.investigate}` };
  }
}

export function validate(environment: string): ValidationReport {
  return { version: VERSION, environment, results: CASES.map(c => validateCase(c.id)) };
}
