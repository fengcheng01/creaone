/** 只在有序、等间隔的日期序列上平滑，避免在离散类别、乱序或缺失日期间暗示连续趋势。 */
export function isRegularDateSeries(labels: readonly string[]): boolean {
  if (labels.length < 3) return false;
  let previous = 0;
  let interval = 0;
  for (const [index, label] of labels.entries()) {
    const match = /^(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})$/u.exec(label);
    if (!match) return false;
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    const date = new Date(Date.UTC(Number(match[1] ?? 2000), month, day));
    if (date.getUTCMonth() !== month || date.getUTCDate() !== day) return false;
    const delta = date.getTime() - previous;
    if (index === 1) interval = delta;
    if (index && (!interval || delta !== interval)) return false;
    previous = date.getTime();
  }
  return true;
}

/** 孤立的有效值没有相邻线段，需单独画点。 */
export function isolatedValue(values: readonly (number | null)[], index: number): boolean {
  return values[index] != null && values[index - 1] == null && values[index + 1] == null;
}
