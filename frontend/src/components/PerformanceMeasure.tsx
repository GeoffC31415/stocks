import { useMemo, useRef, useState, type PointerEvent } from "react";
import { usePlotArea, useXAxisScale, ZIndexLayer } from "recharts";
import { MetricInfo } from "./MetricInfo";
import { formatChartDayTick } from "../lib/chartDates";
import { toGbpExact } from "../lib/formatters";
import { indexToGbp, type PerformanceDisplayRow } from "../lib/performanceChart";

const DAY = 86_400_000;

type Point = { time: number; adjusted: number; raw: number | null };
type Range = [Point, Point];

function signed(value: number) {
  return (value >= 0.005 ? "+" : "") + toGbpExact(value);
}

export function usePerformanceMeasure(rows: PerformanceDisplayRow[], startGbp: number | null | undefined) {
  // Use exactly the solid curve's GBP scale, even in index view. Neither
  // benchmark dates nor raw-only observations inside bridges are selectable.
  const points = useMemo(() => rows.flatMap(row => {
    const adjusted = indexToGbp(row.flowAdjusted, startGbp);
    if (adjusted == null || !Number.isFinite(adjusted)) return [];
    return [{ time: row.chartTime, adjusted, raw: row.rawGbp ?? null }];
  }), [rows, startGbp]);
  const [selection, setSelection] = useState<Range | null>(null);
  // New scoped observations invalidate both endpoints, not just their indexes.
  const range = selection && points.includes(selection[0]) && points.includes(selection[1]) ? selection : null;
  return { points, range, setSelection, startGbp };
}

type Measure = ReturnType<typeof usePerformanceMeasure>;

type Drag = { pointer: number; start: Point; previous: Range | null; last: Point };
type PlotEvent = PointerEvent<SVGRectElement>;

/** Only the data rectangle is interactive; timeline buttons keep their own strip. */
export function MeasurementLayer({ points, range, setSelection }: Measure) {
  const area = usePlotArea();
  const scale = useXAxisScale();
  const drag = useRef<Drag | null>(null);
  if (!area || !scale || area.width <= 0 || points.length < 2) return null;

  // Compare pixel distances, not row indices: the time axis also contains
  // non-selectable dates and gaps of different durations.
  const nearest = (event: PlotEvent) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = area.x + (event.clientX - rect.left) * area.width / rect.width;
    const distance = (point: Point) => Math.abs((scale(point.time) ?? Infinity) - x);
    return points.reduce((best, p) => distance(p) < distance(best) ? p : best);
  };
  const begin = (event: PlotEvent) => {
    if (!event.isPrimary || event.button !== 0 || drag.current) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const start = nearest(event);
    drag.current = { pointer: event.pointerId, start, previous: range, last: start };
  };
  const move = (event: PlotEvent) => {
    const active = drag.current;
    if (!active || event.pointerId !== active.pointer) return;
    const end = nearest(event);
    if (end === active.last) return;
    active.last = end;
    const { start, previous } = active;
    setSelection(start === end ? previous : start.time < end.time ? [start, end] : [end, start]);
  };
  const finish = (event: PlotEvent) => {
    if (drag.current?.pointer !== event.pointerId) return;
    move(event);
    drag.current = null;
  };
  const cancel = (event: PlotEvent) => {
    if (drag.current?.pointer !== event.pointerId) return;
    setSelection(drag.current.previous);
    drag.current = null;
  };
  const left = range && scale(range[0].time);
  const right = range && scale(range[1].time);
  return <ZIndexLayer zIndex={2000}>
    {left != null && right != null && <g pointerEvents="none" aria-hidden="true">
      <rect x={left} y={area.y} width={right - left} height={area.height} fill="#38bdf8" opacity={0.14} />
      {[left, right].map(x => <line key={x} x1={x} x2={x} y1={area.y} y2={area.y + area.height} stroke="#7dd3fc" />)}
    </g>}
    <rect data-measure-plot="" x={area.x} y={area.y} width={area.width} height={area.height}
      fill="transparent" className="cursor-crosshair"
      onPointerDown={begin} onPointerMove={move} onPointerUp={finish}
      onPointerCancel={cancel} onLostPointerCapture={cancel} />
  </ZIndexLayer>;
}

// Keep pence through division: converting 57p to pounds before dividing
// by six puts the result just below 9.5p. Round ties away from zero.
function change(from: number, to: number, days: number) {
  const pence = Math.round(to * 100) - Math.round(from * 100);
  const dailyPence = Math.sign(pence) * Math.round(Math.abs(pence) / days);
  return { total: pence / 100, daily: dailyPence / 100 };
}

export function MeasurementReadout({ points, range, setSelection, startGbp }: Measure) {
  if (points.length < 2) return null;
  if (!range) return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 text-xs text-slate-400">
      Drag across the chart to measure £/day
      <button type="button" className="action-link min-h-9" onClick={() => setSelection([points[0], points[points.length - 1]])}>Choose dates</button>
    </div>
  );
  const [from, to] = range;
  const days = (to.time - from.time) / DAY;
  const adjusted = change(from.adjusted, to.adjusted, days);
  const raw = to.raw != null && from.raw != null ? change(from.raw, to.raw, days) : null;
  const context = `Period opening: ${toGbpExact(startGbp)} · Adjusted: ${toGbpExact(from.adjusted)} → ${toGbpExact(to.adjusted)}`
    + (raw == null ? "" : ` · Account: ${toGbpExact(from.raw)} → ${toGbpExact(to.raw)}`);
  return (
    <div className="border-t tufte-rule py-1 text-xs text-slate-300 tabular">
      <div className="flex flex-wrap items-center gap-x-2">
        {(["from", "to"] as const).map(side => (
          <select key={side} aria-label={`Measure ${side}`} value={points.indexOf(side === "from" ? from : to)}
            className="min-h-9 bg-transparent text-sky-200"
            onChange={event => {
              const point = points[Number(event.target.value)];
              setSelection(side === "from" ? [point, to] : [from, point]);
            }}>
            {points.map((p, i) => <option key={p.time} value={i}
              disabled={side === "from" ? p.time >= to.time : p.time <= from.time}>
              {formatChartDayTick(p.time)}
            </option>)}
          </select>
        ))}
        <MetricInfo label="Average change" iconOnly topic="averageChange" context={context} />
        <button type="button" aria-label="Clear measurement" className="action-link ml-auto min-h-9 px-1" onClick={() => setSelection(null)}>Clear</button>
      </div>
      <div role="status" aria-label="Average change"
        className="grid max-w-md grid-cols-[auto_1fr_1fr] items-baseline gap-x-2 gap-y-1 pb-1 text-right [overflow-wrap:anywhere]">
        <span className="text-left text-slate-400">{days} {days === 1 ? "day" : "days"}</span>
        <span className="text-slate-400">Average</span>
        <span className="text-slate-400">Change</span>
        <span className="text-left">Flow-adjusted</span>{" "}
        <strong className="num text-sky-300">{signed(adjusted.daily)}/day</strong>
        <span className="num">{signed(adjusted.total)}</span>
        {raw != null && <>
          <span className="text-left">Account value</span>{" "}
          <strong className="num text-white">{signed(raw.daily)}/day</strong>
          <span className="num">{signed(raw.total)}</span>
        </>}
      </div>
    </div>
  );
}
