import type { Chart } from "./validation.ts";
import { element } from "./ui.ts";

const colors = ["#a6e9c8", "#ffac92", "#87b7ee", "#e8d487"];

function tickLabel(value: number): string {
  const magnitude = Math.abs(value);
  const label = magnitude !== 0 && (magnitude < 0.01 || magnitude >= 10000)
    ? value.toExponential(1) : String(Number(value.toPrecision(3)));
  return label.replace(".", ",");
}

export function drawChart(canvas: HTMLCanvasElement, key: HTMLElement, chart: Chart): void {
  const names = JSON.stringify(chart.series.map(line => line.name));
  if (key.dataset.names !== names) {
    key.replaceChildren(...chart.series.map((line, i) => {
      const label = element("span");
      const swatch = element("i");
      swatch.style.backgroundColor = colors[i % colors.length];
      label.append(swatch, line.name);
      return label;
    }));
    key.dataset.names = names;
  }
  canvas.setAttribute("aria-label", [chart.title, chart.xLabel, chart.yLabel].join(" · "));
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return;
  const dpr = Math.min(devicePixelRatio, 2);
  const w = Math.round(width * dpr), h = Math.round(height * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(w / width, 0, 0, h / height, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.font = "10px monospace";
  ctx.fillStyle = "#a1ada8";
  ctx.textAlign = "left";
  ctx.fillText(chart.yLabel, 3, 10);
  ctx.textAlign = "right";
  ctx.fillText(chart.xLabel, width - 5, height - 3);

  let xmin = Infinity, xmax = -Infinity, ymin = 0, ymax = 0;
  for (const line of chart.series) {
    for (const { x, y } of line.points) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      xmin = Math.min(xmin, x);
      xmax = Math.max(xmax, x);
      ymin = Math.min(ymin, y);
      ymax = Math.max(ymax, y);
    }
  }
  if (!Number.isFinite(xmin)) {
    ctx.textAlign = "center";
    ctx.fillText("Нет измерений", width / 2, height / 2);
    return;
  }
  if (xmin === xmax) xmax = xmin + 1;
  if (ymin === ymax) ymax = ymin + 1;
  const left = Math.max(37, ctx.measureText(tickLabel(ymin)).width + 8, ctx.measureText(tickLabel(ymax)).width + 8);
  const right = width - 18, top = 18, bottom = height - 30;
  const px = (x: number) => left + (x - xmin) / (xmax - xmin) * (right - left);
  const py = (y: number) => bottom - (y - ymin) / (ymax - ymin) * (bottom - top);
  ctx.lineWidth = 1;
  ctx.strokeStyle = "#384342";
  const horizontal = height > 150 ? 4 : 2;
  for (let i = 0; i <= horizontal; i++) {
    const y = ymin + (ymax - ymin) * i / horizontal;
    ctx.textAlign = "right";
    ctx.fillText(tickLabel(y), left - 5, py(y) + 3);
    ctx.beginPath();
    ctx.moveTo(left, py(y));
    ctx.lineTo(right, py(y));
    ctx.stroke();
  }
  const vertical = width > 370 ? 4 : 2;
  ctx.textAlign = "center";
  for (let i = 0; i <= vertical; i++) {
    const x = xmin + (xmax - xmin) * i / vertical;
    ctx.fillText(tickLabel(x), px(x), bottom + 12);
  }
  for (const [index, line] of chart.series.entries()) {
    const points = line.points.filter(p => Number.isFinite(p.x) && Number.isFinite(p.y));
    if (!points.length) continue;
    ctx.strokeStyle = ctx.fillStyle = colors[index % colors.length];
    ctx.lineWidth = 1.8;
    ctx.setLineDash(index % 2 ? [5, 3] : []);
    ctx.beginPath();
    ctx.moveTo(px(points[0].x), py(points[0].y));
    for (let i = 1; i < points.length; i++) ctx.lineTo(px(points[i].x), py(points[i].y));
    ctx.stroke();
    if (points.length <= 12) {
      for (const { x, y } of points) {
        ctx.beginPath();
        ctx.arc(px(x), py(y), 2.4, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
  }
  ctx.setLineDash([]);
}
