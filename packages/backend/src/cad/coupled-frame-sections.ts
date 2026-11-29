import * as acad from '@node-projects/acad-ts';
import type { BeamRccDesignResult, generateFrameCandidateSchedule } from '@ai-floor-planner/structural-engine';

type FrameSchedule = ReturnType<typeof generateFrameCandidateSchedule>;
type Bar = { readonly xMm: number; readonly yMm: number; readonly diaMm: number };
type Origin = readonly [x: number, y: number];
type Zone = readonly [startMm: number, endMm: number];

export interface CoupledFrameDrawingIdentity {
  readonly projectId: string;
  readonly evaluationId: string;
  readonly architectureSha256: string;
}

function sectionBars(beam: BeamRccDesignResult) {
  if (!beam.barLayout) return;
  return {
    // Before per-point diameters were persisted, each face used one scheduled diameter.
    top: beam.barLayout.top.map(bar => ({ ...bar, diaMm: bar.diaMm ?? beam.topBarsSupport.barDiaMm })),
    bottom: beam.barLayout.bottom.map(bar => ({ ...bar, diaMm: bar.diaMm ?? beam.bottomBarsMidspan.barDiaMm })),
  };
}

function diameters(bars: readonly Bar[]): string {
  const counts = new Map<number, number>();
  for (const bar of bars) counts.set(bar.diaMm, (counts.get(bar.diaMm) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a - b).map(([diameter, count]) => count + ' x D' + diameter).join(' + ');
}

/** Matches the candidate schedule's 50 mm offsets and capped end-zone lengths. */
function scheduledZones(lengthMm: number, endZoneLengthMm: number): Zone[] {
  if (!(lengthMm >= 200 && Number.isFinite(endZoneLengthMm) && endZoneLengthMm >= 0)) return [];
  const first = 50;
  const last = lengthMm - 50;
  const end = Math.min((last - first) / 2, endZoneLengthMm);
  return ([[first, first + end], [first + end, last - end], [last - end, last]] as const)
    .filter(([start, finish]) => finish > start);
}

/** Dimensionally true local sections and preliminary elevations. Sheet origins are for display only. */
export function coupledFrameSectionsDxf(
  schedule: FrameSchedule, beams: readonly BeamRccDesignResult[], resultId: string, revision: number,
  identity?: CoupledFrameDrawingIdentity,
) {
  const doc = new acad.CadDocument(acad.ACadVersion.AC1032);
  doc.header!.insUnits = acad.UnitsType.Millimeters;
  doc.header!.measurementUnits = acad.MeasurementUnits.Metric;
  const addLayer = (name: string, color: number) => {
    const layer = new acad.Layer(name);
    layer.color = new acad.Color(color);
    doc.layers!.add(layer);
    return layer;
  };
  const sectionBoundary = addLayer('SECTION-BOUNDARY', 7);
  const sectionSteel = addLayer('LONGITUDINAL-STEEL', 1);
  const elevationBoundary = addLayer('ELEVATION-BOUNDARY', 7);
  const beamTopSteel = addLayer('ELEVATION-BEAM-TOP', 1);
  const beamBottomSteel = addLayer('ELEVATION-BEAM-BOTTOM', 5);
  const columnSteel = addLayer('ELEVATION-COLUMN-STEEL', 1);
  const linkZones = addLayer('ELEVATION-LINK-ZONES', 4);
  const notes = addLayer('SECTION-NOTES', 3);
  const point = ([x, y]: Origin) => new acad.XYZ(x, y, 0);

  function note(value: string, origin: Origin) {
    const label = new acad.TextEntity(value.replace(/[\r\n]/g, ' '));
    label.layer = notes;
    label.height = 20;
    label.insertPoint = point(origin);
    doc.entities!.add(label);
  }
  function line(start: Origin, end: Origin, layer: acad.Layer) {
    const entity = new acad.Line(point(start), point(end));
    entity.layer = layer;
    doc.entities!.add(entity);
  }
  function boundary([x, y]: Origin, width: number, height: number, layer: acad.Layer) {
    const outline = new acad.LwPolyline();
    outline.layer = layer;
    outline.isClosed = true;
    for (const [dx, dy] of [[0, 0], [width, 0], [width, height], [0, height]] as const) {
      outline.vertices.push(new acad.LwPolylineVertex(new acad.XY(x + dx, y + dy)));
    }
    doc.entities!.add(outline);
  }

  let sectionX = 0;
  function section(id: string, width: number, depth: number, bars: readonly Bar[]) {
    boundary([sectionX, 0], width, depth, sectionBoundary);
    for (const bar of bars) {
      const circle = new acad.Circle(point([sectionX + bar.xMm, bar.yMm]), bar.diaMm / 2);
      circle.layer = sectionSteel;
      doc.entities!.add(circle);
    }
    note(id, [sectionX, -40]);
    sectionX += Math.max(width + 150, id.length * 22);
  }

  const beamSections = beams.map(beam => ({ beam, bars: sectionBars(beam) }));
  const missing = beamSections.filter(item => !item.bars).length;
  note('PRELIMINARY GRAVITY REINFORCEMENT SECTIONS AND ELEVATIONS - mm', [0, -150]);
  note('Result ' + resultId + ' / structural revision ' + revision, [0, -195]);
  note('Beam sections without explicit coordinates omitted: ' + missing, [0, -240]);
  note('Bar axes project within the scheduled member length. Joint details, anchorage, bends, hooks, laps and couplers omitted.', [0, -285]);
  note('Transverse bands show scheduled zones. Individual link/tie positions, restraint and confinement details omitted.', [0, -330]);
  if (identity) {
    note('Project ' + identity.projectId + ' / evaluation ' + identity.evaluationId, [0, -375]);
    note('Source architecture SHA-256 ' + identity.architectureSha256, [0, -420]);
  }

  for (const col of schedule.reinforcement.columns) section(col.physicalMemberId, col.layout.widthMm, col.layout.depthMm, col.layout.bars);
  for (const { beam, bars } of beamSections) {
    if (bars) section(beam.physicalMemberId, beam.widthMm, beam.depthMm, [...bars.top, ...bars.bottom]);
  }

  function zones(origin: Origin, length: number, endZoneLength: number, vertical: boolean) {
    const intervals = scheduledZones(length, endZoneLength);
    const [x, y] = origin;
    const locate = (along: number, across = 0): Origin => vertical ? [x + across, y + along] : [x + along, y + across];
    for (const [start, end] of intervals) line(locate(start), locate(end), linkZones);
    for (const marker of new Set(intervals.flat())) line(locate(marker, -15), locate(marker, 15), linkZones);
    return intervals.length > 0;
  }

  const beamSchedules = new Map((schedule.reinforcement.beams ?? []).map(record => [record.physicalMemberId, record]));
  const elevationY = Math.max(0, ...beams.map(beam => beam.depthMm), ...schedule.reinforcement.columns.map(col => col.layout.depthMm)) + 350;
  let beamY = elevationY;
  let columnX = 1000;
  for (const { beam, bars } of beamSections) {
    const record = beamSchedules.get(beam.physicalMemberId);
    if (!record || record.floorId !== beam.floorId || record.widthMm !== beam.widthMm || record.depthMm !== beam.depthMm ||
        record.clearSpanMm !== beam.clearSpanMm || !(Number.isFinite(record.clearSpanMm) && record.clearSpanMm > 0)) {
      note('Beam elevation omitted - schedule geometry unresolved for ' + beam.physicalMemberId, [0, beamY]);
      beamY += 90;
      continue;
    }
    const span = record.clearSpanMm;
    columnX = Math.max(columnX, span + 1000);
    boundary([0, beamY], span, beam.depthMm, elevationBoundary);
    note('Beam ' + beam.physicalMemberId + ' / floor ' + beam.floorId + ' / scheduled span ' + span + ' mm', [0, beamY + beam.depthMm + 145]);
    const completeAxes = bars && record.topContinuousCount === bars.top.length && record.topExtraSupportCount === 0 &&
      record.bottomMainCount === bars.bottom.length;
    if (completeAxes) {
      for (const [face, faceBars, layer, labelY] of [
        ['Top', bars.top, beamTopSteel, beamY + beam.depthMm + 100],
        ['Bottom', bars.bottom, beamBottomSteel, beamY - 155],
      ] as const) {
        for (const y of new Set(faceBars.map(bar => bar.yMm))) line([0, beamY + y], [span, beamY + y], layer);
        note(face + ' / ' + diameters(faceBars), [0, labelY]);
      }
    } else {
      note('Beam bar axes omitted - continuous coordinates or support-bar paths unresolved', [0, beamY + beam.depthMm + 100]);
    }
    const links = record.stirrups;
    const hasZones = zones([0, beamY - 70], span, links.hingeZoneLengthMm, false);
    note(hasZones ? 'Links D' + links.diaMm + ' / ' + links.legs + ' legs / spacing end ' + links.spacingHingeMm +
      ' mm, middle ' + links.spacingMidMm + ' mm / scheduled count ' + links.totalStirrupSets :
      'Link zones omitted - schedule extent unresolved', [0, beamY - 110]);
    beamY += beam.depthMm + 500;
  }

  let columnY = elevationY;
  for (const column of schedule.reinforcement.columns) {
    const lift = column.topElevationMm - column.baseElevationMm;
    const width = column.layout.widthMm;
    if (!(Number.isFinite(lift) && lift > 0 && Math.abs(lift - column.clearHeightMm) <= 1e-3)) {
      note('Column elevation omitted - registered elevations unresolved for ' + column.physicalMemberId, [columnX, columnY]);
      columnY += 90;
      continue;
    }
    boundary([columnX, columnY], width, lift, elevationBoundary);
    for (const x of new Set(column.layout.bars.map(bar => bar.xMm))) {
      line([columnX + x, columnY], [columnX + x, columnY + lift], columnSteel);
    }
    note('Column ' + column.physicalMemberId + ' / floor ' + column.floorId + ' / local width-axis elevation', [columnX, columnY - 40]);
    note('Base ' + column.baseElevationMm + ' mm / top ' + column.topElevationMm + ' mm / ' + diameters(column.layout.bars),
      [columnX, columnY - 80]);
    const ties = column.ties;
    const hasZones = zones([columnX + width + 70, columnY], lift, ties.endConfinementZoneLengthMm, true);
    note(hasZones ? 'Ties D' + ties.tieDiaMm + ' / spacing end ' + ties.spacingEndZoneMm + ' mm, middle ' + ties.spacingMidZoneMm +
      ' mm / scheduled count ' + ties.totalTieSets : 'Tie zones omitted - schedule extent unresolved', [columnX, columnY - 120]);
    columnY += lift + 275;
  }

  const chunks: string[] = [];
  const writer = new acad.DxfWriter({ write: (chunk: string) => { chunks.push(chunk); } }, doc, false);
  writer.write();
  return Buffer.from(chunks.join(''), 'utf8');
}
