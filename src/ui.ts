export function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error("В разметке отсутствует элемент " + id);
  return element as T;
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function message(id: string, value = ""): void {
  const target = byId(id);
  target.textContent = value;
  target.hidden = !value;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function workerFromPage(id: "scene-worker" | "lab-worker"): Worker {
  const url = URL.createObjectURL(new Blob([byId(id).textContent], { type: "text/javascript" }));
  try {
    return new Worker(url, { name: id });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function download(name: string, contents: string, type: string): void {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const link = element("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadJSON(name: string, value: unknown): void {
  download(name, JSON.stringify(value, null, 2) + "\n", "application/json");
}

export function fixed(value: number, digits = 0): string {
  return value.toFixed(digits).replace(".", ",");
}
