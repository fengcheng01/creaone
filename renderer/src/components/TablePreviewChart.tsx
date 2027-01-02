import { isRegularDateSeries, isolatedValue } from "../utils/chartDisplay";
import { Select } from "./ui/Select";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { BarChart, LineChart, PieChart } from "echarts/charts";
import { GridComponent, LegendComponent, TooltipComponent } from "echarts/components";
import { init, use, type EChartsCoreOption } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import {
  formatCellText,
  toFiniteNumber,
  donutChartPoints,
  horizontalChartPoints,
  lineAxisLabelInterval,
  TABLE_CHART_TYPES,
  tableChartPoints,
  tableChartRangeLabel,
  type TableChartRange,
  type TableChartType
} from "../../../common/table-view";
import type { TablePreviewChart as TableChartSpec, TablePreviewPayload } from "../types/contract";

use([BarChart, LineChart, PieChart, GridComponent, LegendComponent, TooltipComponent, SVGRenderer]);

const EXTRA_COLORS = ["#7c6ee6", "#2aa6b5", "#d56b9d", "#6b9e32"];

function cssToken(styles: CSSStyleDeclaration, name: string, fallback: string): string {
  return styles.getPropertyValue(name).trim() || fallback;
}

function compactNumber(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (abs >= 1_000) return `${Number((value / 1_000).toFixed(1))}K`;
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}

function chartHeight(type: TableChartType, pointCount: number): number {
  if (type === "horizontalBar") return Math.max(220, pointCount * 24 + 58);
  if (type === "donut") return 246;
  return 192;
}

function buildChartOption(
  type: TableChartType,
  points: Array<{ label: string; value: number | null }>,
  valueName: string,
  unit: string | undefined,
  reduceMotion: boolean
): EChartsCoreOption {
  const rootStyles = getComputedStyle(document.documentElement);
  const accent = cssToken(rootStyles, "--accent", "#087866");
  const fill = cssToken(rootStyles, "--chart-fill", "rgba(8, 120, 102, 0.16)");
  const panel = cssToken(rootStyles, "--bg-elevated", "#ffffff");
  const border = cssToken(rootStyles, "--border-hairline", "#e5e7ec");
  const primary = cssToken(rootStyles, "--text-primary", "#20232b");
  const secondary = cssToken(rootStyles, "--text-secondary", "#565e6d");
  const muted = cssToken(rootStyles, "--text-muted", "#757d8a");
  const font = cssToken(rootStyles, "--font-sans", "sans-serif");
  const uiSize = parseFloat(cssToken(rootStyles, "--ui-font-size", "13.5px"));
  const palette = [
    accent,
    cssToken(rootStyles, "--green", "#1d7a56"),
    cssToken(rootStyles, "--amber", "#c27812"),
    cssToken(rootStyles, "--red", "#c93b30"),
    ...EXTRA_COLORS
  ];
  const labels = points.map(point => point.label);
  const values = points.map(point => point.value);
  const textStyle = { color: secondary, fontFamily: font, fontSize: Math.max(10, Math.min(13.5, uiSize - 2.5)) };
  const tooltip = {
    trigger: type === "donut" ? "item" : "axis",
    confine: type !== "horizontalBar",
    appendToBody: type === "horizontalBar",
    axisPointer: { type: "line", lineStyle: { width: 1, color: muted, opacity: 0.45 } },
    backgroundColor: panel,
    borderColor: border,
    borderWidth: 1,
    padding: [8, 12],
    extraCssText: "font-variant-numeric: tabular-nums;",
    textStyle: { color: primary, fontFamily: font, fontSize: Math.max(11, Math.min(15, uiSize - 1.5)) },
    valueFormatter: (value: unknown) => {
      if (typeof value !== "number" || !Number.isFinite(value)) return "—";
      return `${value}${unit ? ` ${unit}` : ""}`;
    }
  };
  const animation = !reduceMotion;

  if (type === "donut") {
    return {
      animation,
      color: palette,
      tooltip,
      legend: {
        type: "scroll",
        bottom: 0,
        left: "center",
        icon: "circle",
        itemWidth: 8,
        itemHeight: 8,
        itemGap: 10,
        textStyle: { color: secondary, fontFamily: font, fontSize: Math.max(11, Math.min(15, uiSize - 1.5)) },
        pageTextStyle: { color: muted },
        pageIconColor: accent,
        pageIconInactiveColor: muted
      },
      series: [{
        name: valueName,
        type: "pie",
        center: ["50%", "43%"],
        radius: ["46%", "72%"],
        avoidLabelOverlap: true,
        minAngle: 2,
        padAngle: 1.5,
        itemStyle: { borderColor: panel, borderWidth: 1.5, borderRadius: 2 },
        label: { show: false },
        emphasis: { scaleSize: 5 },
        data: points.map(point => ({ name: point.label, value: point.value }))
      }]
    };
  }

  const horizontal = type === "horizontalBar";
  const line = type === "line";
  const hasIsolated = line && values.some((_, index) => isolatedValue(values, index));
  return {
    animation,
    color: palette,
    tooltip,
    grid: {
      left: horizontal ? 118 : 50,
      right: horizontal ? 18 : 14,
      top: 16,
      bottom: horizontal ? 24 : 42,
      containLabel: false
    },
    xAxis: horizontal ? {
      type: "value",
      splitNumber: 4,
      axisLabel: { ...textStyle, color: muted, formatter: (value: unknown) => compactNumber(Number(value)) },
      splitLine: { lineStyle: { color: border, type: "dashed" } }
    } : {
      type: "category",
      data: labels,
      boundaryGap: line ? false : true,
      axisLine: { lineStyle: { color: border } },
      axisTick: { show: false },
      axisLabel: {
        ...textStyle,
        color: muted,
        interval: lineAxisLabelInterval(labels.length),
        hideOverlap: true,
        margin: 10
      }
    },
    yAxis: horizontal ? {
      type: "category",
      inverse: true,
      data: labels,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        ...textStyle,
        color: secondary,
        width: 106,
        overflow: "truncate",
        margin: 10
      }
    } : {
      type: "value",
      splitNumber: 4,
      axisLabel: { ...textStyle, color: muted, formatter: (value: unknown) => compactNumber(Number(value)) },
      splitLine: { lineStyle: { color: border, type: "dashed" } }
    },
    series: [{
      name: valueName,
      type: line ? "line" : "bar",
      data: hasIsolated ? values.map((value, index) => value === null || isolatedValue(values, index)
        ? value : { value, symbolSize: 0 }) : values,
      smooth: line && isRegularDateSeries(labels) ? 0.32 : false,
      smoothMonotone: "x",
      connectNulls: false,
      showSymbol: hasIsolated,
      symbol: "circle",
      symbolSize: 5,
      lineStyle: line ? { color: accent, width: 2 } : undefined,
      areaStyle: line ? { color: fill, opacity: 1 } : undefined,
      itemStyle: {
        color: accent,
        borderRadius: horizontal ? [0, 4, 4, 0] : line ? 0 : [4, 4, 0, 0]
      },
      barMaxWidth: horizontal ? 15 : 20,
      emphasis: { focus: "series" }
    }]
  };
}

export const TablePreviewChart: React.FC<{
  table: TablePreviewPayload;
  chart: TableChartSpec;
  rows: TablePreviewPayload["rows"];
  numericColumns: string[];
  type: TableChartType;
  range: TableChartRange;
  filterActive: boolean;
  loading: boolean;
  onTypeChange(type: TableChartType): void;
  onLabelKeyChange(labelKey: string): void;
  onValueKeyChange(valueKey: string): void;
  onRangeChange(range: TableChartRange): void;
}> = ({
  table, chart, rows, numericColumns, type, range, filterActive, loading,
  onTypeChange, onLabelKeyChange, onValueKeyChange, onRangeChange
}) => {
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<ReturnType<typeof init> | null>(null);
  const [themeRevision, setThemeRevision] = useState(0);
  const allPoints = useMemo(
    () => tableChartPoints({ rows }, chart.labelKey, chart.valueKey),
    [rows, chart.labelKey, chart.valueKey]
  );
  const points = useMemo(() => {
    if (type === "donut") return donutChartPoints(allPoints);
    if (type === "horizontalBar") return horizontalChartPoints(allPoints);
    // 非数值行在折线中形成断点，其他图表仍使用原有筛选和统计口径。
    if (type === "line" && allPoints.length && allPoints.length !== rows.length) {
      return rows.map(row => ({
        label: formatCellText(row[chart.labelKey]), value: toFiniteNumber(row[chart.valueKey])
      }));
    }
    return allPoints;
  }, [allPoints, type, rows, chart.labelKey, chart.valueKey]);
  const height = chartHeight(type, points.length);
  const scopeSummary = tableChartRangeLabel(range, allPoints.length);
  const pointSummary = type === "horizontalBar" && allPoints.length > points.length
    ? `${scopeSummary} · 显示前 ${points.length} 项`
    : type === "donut" && allPoints.filter(point => point.value > 0).length > points.length
      ? `${scopeSummary} · 主要 ${points.length - 1} 项 + 其他`
      : scopeSummary;
  const labelOptions = table.columns.filter(column => column !== chart.valueKey);
  const valueOptions = numericColumns.filter(column => column !== chart.labelKey);

  useEffect(() => {
    const element = canvasRef.current;
    if (!element) return;
    const instance = init(element, undefined, { renderer: "svg" });
    chartRef.current = instance;
    const resize = new ResizeObserver(() => instance.resize());
    resize.observe(element);
    const themeObserver = new MutationObserver(() => setThemeRevision(value => value + 1));
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style", "data-reduced-motion"] });
    return () => {
      resize.disconnect();
      themeObserver.disconnect();
      chartRef.current = null;
      instance.dispose();
    };
  }, []);

  useEffect(() => {
    if (!chartRef.current) return;
    const reduceMotion = document.documentElement.dataset.reducedMotion === "on";
    chartRef.current.setOption(
      buildChartOption(type, points, chart.valueKey, chart.unit, reduceMotion),
      { notMerge: true, lazyUpdate: true }
    );
  }, [chart.unit, chart.valueKey, points, themeRevision, type]);

  return (
    <section className="svg-chart-card table-chart-card" aria-label={`${table.title} 数据图表`}>
      <div className="svg-chart-head">
        <span className="table-chart-title">
          {chart.valueKey}{chart.unit ? ` (${chart.unit})` : ""}
        </span>
        <span className="table-chart-count">{loading ? "正在更新…" : pointSummary}</span>
      </div>
      {filterActive && (
        <div className="table-chart-range" role="group" aria-label="图表数据范围">
          <span>数据范围</span>
          <div>
            <button
              type="button"
              aria-pressed={range === "filtered"}
              onClick={() => onRangeChange("filtered")}
            >
              筛选结果
            </button>
            <button
              type="button"
              aria-pressed={range === "all"}
              onClick={() => onRangeChange("all")}
            >
              查看全表
            </button>
          </div>
        </div>
      )}
      <div className="table-chart-controls">
        <label>
          <span>图表类型</span>
          <Select value={type} onChange={event => onTypeChange(event.target.value as TableChartType)}>
            {TABLE_CHART_TYPES.map(option => (
              <Select.Option key={option.value} value={option.value}>{option.label}</Select.Option>
            ))}
          </Select>
        </label>
        <label>
          <span>分类列</span>
          <Select value={chart.labelKey} onChange={event => onLabelKeyChange(event.target.value)}>
            {labelOptions.map(column => <Select.Option key={column} value={column}>{column}</Select.Option>)}
          </Select>
        </label>
        <label>
          <span>数值列</span>
          <Select value={chart.valueKey} onChange={event => onValueKeyChange(event.target.value)}>
            {valueOptions.map(column => <Select.Option key={column} value={column}>{column}</Select.Option>)}
          </Select>
        </label>
      </div>
      <div className="table-chart-scroll">
        <div
          ref={canvasRef}
          className="table-chart-canvas"
          style={{ height }}
          role="img"
          aria-label={`${table.title}：${chart.labelKey} 与 ${chart.valueKey} 的${TABLE_CHART_TYPES.find(option => option.value === type)?.label ?? "统计图"}`}
        />
        {(loading || points.length === 0) && (
          <div className="table-chart-empty" role="status">
            {loading ? "正在按所选字段更新图表…" : type === "donut"
              ? `${range === "filtered" ? "筛选结果" : "当前数据"}中没有可用于环形图的正数`
              : `${range === "filtered" ? "筛选结果" : "当前数据"}中没有可绘制的数值`}
          </div>
        )}
      </div>
    </section>
  );
};
