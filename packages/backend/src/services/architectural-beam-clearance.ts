import {
  RoomType, architecturalSpaceRole, canonicalBuildingHash, isPhysicalBoundary, stableValueHash,
  type Building, type Door, type Floor, type Point, type Polygon, type Wall, type Window,
} from '@ai-floor-planner/core';
import {
  canonicalOpeningGeometry, canonicalStairSolids, isValidPolygon, partitionPlanarCells,
  polygonBoundingBox,
} from '@ai-floor-planner/geometry-engine';
import type { PhysicalBeam } from '@ai-floor-planner/structural-engine';

const HEIGHT_INPUTS = [
  'minimumRoomClearHeightMm', 'minimumCorridorClearHeightMm',
  'minimumStairHeadroomMm', 'minimumParkingClearHeightMm',
] as const;
type HeightInput = (typeof HEIGHT_INPUTS)[number];
type Status = 'PASSED' | 'FAILED' | 'NOT_VERIFIED';
type CheckKind = 'BEAM_GEOMETRY' | 'ROOM_HEIGHT' | 'CORRIDOR_HEIGHT' | 'STAIR_HEADROOM' |
  'PARKING_HEIGHT' | 'DOOR_OPENING' | 'WINDOW_OPENING' | 'LIFT_SHAFT' | 'SERVICE_SHAFT' | 'SERVICE_RESERVATION';

export interface ServiceReservation {
  readonly floorId: string;
  readonly roomId: string;
  readonly lowerElevationAboveFloorMm: number;
  readonly upperElevationAboveFloorMm: number;
}

export type ArchitectureClearanceReview = Readonly<Partial<Record<HeightInput, number>>> & {
  readonly architectureSha256: string;
  readonly sourceReference: string;
  /** Reviewed service envelopes refer to existing canonical room polygons. */
  readonly serviceReservations?: readonly ServiceReservation[];
};

export interface ClearanceCheck {
  readonly status: Status;
  readonly kind: CheckKind;
  readonly physicalMemberId: string;
  readonly floorId: string;
  readonly entityId: string;
  readonly soffitElevationMm: number;
  readonly overlapAreaMm2?: number;
  readonly referenceElevationMm?: number;
  readonly actualClearHeightMm?: number;
  readonly minimumClearHeightMm?: number;
  readonly protectedElevationRangeMm?: readonly [number, number];
  readonly verticalIntrusionMm?: number;
  readonly reason?: string;
}

const EXCLUDED_SCOPE = [
  'COLUMN_PROJECTIONS_AND_USABLE_AREA', 'HORIZONTAL_CIRCULATION_AND_PARKING_MANOEUVRING',
  'DOOR_AND_WINDOW_OPERATING_ENVELOPES', 'LIFT_EQUIPMENT_AND_UNREGISTERED_SERVICE_ENVELOPES',
  'NON_BEAM_OBSTRUCTIONS_AND_STATUTORY_COMPLIANCE',
] as const;

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
const identifier = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 500;
const REVIEW_KEYS = new Set<string>(['architectureSha256', 'sourceReference', 'serviceReservations', ...HEIGHT_INPUTS]);

export function isArchitectureClearanceReview(value: unknown): value is ArchitectureClearanceReview {
  if (!record(value) || !Object.keys(value).every(key => REVIEW_KEYS.has(key)) ||
      typeof value.architectureSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.architectureSha256) ||
      !identifier(value.sourceReference) || !HEIGHT_INPUTS.every(key => value[key] === undefined || positive(value[key]))) return false;
  const reservations = value.serviceReservations;
  return reservations === undefined || (Array.isArray(reservations) && reservations.length <= 64 && reservations.every(zone => {
    if (!record(zone) || Object.keys(zone).length !== 4 || !identifier(zone.floorId) || !identifier(zone.roomId)) return false;
    const lower = zone.lowerElevationAboveFloorMm;
    const upper = zone.upperElevationAboveFloorMm;
    return (lower === 0 || positive(lower)) && positive(upper) && upper > lower;
  }));
}

/** Geometry tolerance only. Touching prism faces have no positive intersection. */
const LINEAR_EPSILON_MM = 0.001;
const AREA_EPSILON_MM2 = 0.001;
type Box = ReturnType<typeof polygonBoundingBox>;
interface PlanRegion { readonly polygon: Polygon; readonly bounds: Box }
interface Story {
  readonly floor: Floor;
  readonly bottom: number;
  readonly top: number;
  readonly nextBottom: number | undefined;
}

const region = (polygon: Polygon): PlanRegion => ({ polygon, bounds: polygonBoundingBox(polygon) });
const within = (a: Box, b: Box): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const validPolygon = (polygon: Polygon): boolean =>
  polygon.points.every(point => Number.isFinite(point.x) && Number.isFinite(point.y)) && isValidPolygon(polygon);

/** Planar cell samples lie in cell interiors. Editor hit tolerances would fill narrow gaps. */
function inside({ x, y }: Point, { points }: Polygon): boolean {
  let contains = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i]!;
    const b = points[j]!;
    if ((a.y > y) !== (b.y > y) && x < a.x + (b.x - a.x) * (y - a.y) / (b.y - a.y)) contains = !contains;
  }
  return contains;
}

function overlap(beam: PlanRegion, polygon: Polygon, exclusions: readonly PlanRegion[] = []): number | undefined {
  if (!validPolygon(polygon)) return undefined;
  const target = region(polygon);
  if (!within(beam.bounds, target.bounds)) return 0;
  const masks = exclusions.filter(mask => within(beam.bounds, mask.bounds) && within(target.bounds, mask.bounds));
  const arrangement = partitionPlanarCells([beam.polygon, polygon, ...masks.map(mask => mask.polygon)]);
  if (!arrangement.supported) return undefined;
  return arrangement.cells.reduce((area, cell) => area + (inside(cell.point, beam.polygon) && inside(cell.point, polygon) &&
    !masks.some(mask => inside(cell.point, mask.polygon)) ? cell.area : 0), 0);
}

function footprint(start: Point, end: Point, width: number): Polygon | undefined {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (!(length > LINEAR_EPSILON_MM) || !Number.isFinite(length) || !positive(width)) return undefined;
  const x = -dy * width / (2 * length);
  const y = dx * width / (2 * length);
  return { points: [{ x: start.x + x, y: start.y + y }, { x: start.x - x, y: start.y - y },
    { x: end.x - x, y: end.y - y }, { x: end.x + x, y: end.y + y }] };
}

function stories(building: Building): Story[] {
  let elevation = 0;
  const levels = [...building.floors].sort((a, b) => a.level - b.level).map(floor => {
    const bottom = floor.elevationMm ?? elevation;
    elevation = bottom + floor.floorHeight;
    return { floor, bottom, top: elevation };
  });
  return levels.map((level, index) => ({ ...level, nextBottom: levels[index + 1]?.bottom }));
}

function wallPlan(wall: Wall): PlanRegion | undefined {
  const polygon = footprint(wall.startPoint, wall.endPoint, wall.thickness);
  return polygon && validPolygon(polygon) ? region(polygon) : undefined;
}

function nearCurvedWall(beam: PlanRegion, wall: Wall): boolean {
  const arc = wall.arc!;
  const extent = arc.radiusMm + wall.thickness / 2;
  return !positive(extent) || !Number.isFinite(arc.center.x) || !Number.isFinite(arc.center.y) ||
    within(beam.bounds, { x: arc.center.x - extent, y: arc.center.y - extent, width: 2 * extent, height: 2 * extent });
}

/** Screens the supplied physical beam prisms against the matching canonical architecture. */
export function evaluateArchitecturalBeamClearance(
  building: Building, beams: readonly PhysicalBeam[], review: ArchitectureClearanceReview,
) {
  const architectureSha256 = canonicalBuildingHash(building);
  const reviewValid = isArchitectureClearanceReview(review);
  const checks: ClearanceCheck[] = [];
  const result = (status: Status, reason?: string) => ({
    scope: 'CANONICAL_PHYSICAL_BEAM_CLEARANCE' as const, architectureSha256, status,
    review: reviewValid ? { ...review, fingerprintSha256: stableValueHash(review) } : undefined,
    checkedBeamIds: beams.map(beam => beam.physicalMemberId), checks, excludedScope: EXCLUDED_SCOPE,
    ...(reason ? { reason } : {}),
  });
  if (!reviewValid || review.architectureSha256 !== architectureSha256) return result('NOT_VERIFIED', 'Reviewed requirements must match the canonical architecture revision.');
  if (!beams.length || new Set(beams.map(beam => beam.physicalMemberId)).size !== beams.length) {
    return result('NOT_VERIFIED', 'A nonempty set of uniquely identified physical beams is required.');
  }
  const levels = stories(building);
  if (!levels.length || levels.some(({ bottom, top }) => !Number.isFinite(bottom) || !Number.isFinite(top) || top <= bottom)) {
    return result('NOT_VERIFIED', 'A finite canonical floor elevation and positive storey height are required.');
  }
  const levelsById = new Map(levels.map(level => [level.floor.id, level]));
  for (const envelope of review.serviceReservations ?? []) {
    const level = levelsById.get(envelope.floorId);
    if (!level?.floor.rooms.some(room => room.id === envelope.roomId) || envelope.upperElevationAboveFloorMm > level.top - level.bottom) {
      return result('NOT_VERIFIED', 'A reviewed service reservation has an unresolved canonical room or falls outside its storey.');
    }
  }

  for (const beam of beams) {
    const soffitElevationMm = beam.topElevationMm - beam.depthMm;
    const top = beam.topElevationMm;
    const polygon = footprint(beam.startPointMm, beam.endPointMm, beam.widthMm);
    const member = { physicalMemberId: beam.physicalMemberId, soffitElevationMm };
    const mark = (floorId: string, entityId: string, kind: CheckKind, reason: string) =>
      checks.push({ ...member, floorId, entityId, kind, status: 'NOT_VERIFIED', reason });
    const host = levelsById.get(beam.floorId);
    if (!polygon || !validPolygon(polygon) || !positive(beam.depthMm) || !Number.isFinite(soffitElevationMm) ||
        !host || Math.abs(host.top - top) > LINEAR_EPSILON_MM || !['BEAM', 'CANTILEVER_BEAM'].includes(beam.category)) {
      mark(beam.floorId, beam.physicalMemberId, 'BEAM_GEOMETRY', 'Beam footprint, section, or canonical top-of-storey elevation is unresolved.');
      continue;
    }
    checks.push({ ...member, floorId: host.floor.id, entityId: beam.physicalMemberId, kind: 'BEAM_GEOMETRY', status: 'PASSED' });
    const plan = region(polygon);

    for (const level of levels) {
      const { floor, bottom } = level;
      if (top <= bottom + LINEAR_EPSILON_MM) continue;
      const area = (boundary: Polygon, entityId: string, kind: CheckKind, exclusions?: readonly PlanRegion[]) => {
        const measured = overlap(plan, boundary, exclusions);
        if (measured === undefined) mark(floor.id, entityId, kind, 'Canonical plan geometry could not be evaluated.');
        return measured !== undefined && measured > AREA_EPSILON_MM2 ? measured : undefined;
      };
      const height = (entityId: string, kind: CheckKind, input: HeightInput, referenceElevationMm: number, overlapAreaMm2: number) => {
        const minimumClearHeightMm = review[input];
        const actualClearHeightMm = soffitElevationMm - referenceElevationMm;
        const status = minimumClearHeightMm === undefined ? 'NOT_VERIFIED' :
          actualClearHeightMm + LINEAR_EPSILON_MM < minimumClearHeightMm ? 'FAILED' : 'PASSED';
        checks.push({ ...member, floorId: floor.id, entityId, kind, status, overlapAreaMm2, referenceElevationMm,
          actualClearHeightMm, ...(minimumClearHeightMm === undefined ? { reason: `Reviewed ${input} is required.` } : { minimumClearHeightMm }) });
      };
      const reserved = (entityId: string, kind: CheckKind, boundary: Polygon, lower: number, upper: number, exclusions?: readonly PlanRegion[]) => {
        if (top <= lower + LINEAR_EPSILON_MM) return;
        const overlapAreaMm2 = area(boundary, entityId, kind, exclusions);
        if (overlapAreaMm2 === undefined) return;
        const verticalIntrusionMm = Math.max(0, Math.min(top, upper) - Math.max(soffitElevationMm, lower));
        checks.push({ ...member, floorId: floor.id, entityId, kind, overlapAreaMm2,
          status: verticalIntrusionMm > LINEAR_EPSILON_MM ? 'FAILED' : 'PASSED',
          protectedElevationRangeMm: [lower, upper], verticalIntrusionMm });
      };
      // A beam above the immediately higher storey can still obstruct upper treads of this stair.
      const stairUpper = level.nextBottom ?? level.top;
      const possibleStairHeadroom = review.minimumStairHeadroomMm ?? Number.POSITIVE_INFINITY;
      if (soffitElevationMm <= stairUpper + possibleStairHeadroom) {
        checkStairs(level, levels, plan, top, height, mark);
      }
      if (soffitElevationMm >= level.top - LINEAR_EPSILON_MM) continue;

      const walls = new Map(floor.walls.map(wall => [wall.id, wall]));
      const exclusions: PlanRegion[] = [];
      for (const wall of floor.walls.filter(isPhysicalBoundary)) {
        if (wall.arc) {
          if (nearCurvedWall(plan, wall)) mark(floor.id, wall.id, 'BEAM_GEOMETRY', 'A nearby curved wall needs an exact clearance method.');
          continue;
        }
        const wallRegion = wallPlan(wall);
        if (wallRegion) exclusions.push(wallRegion);
        else mark(floor.id, wall.id, 'BEAM_GEOMETRY', 'Canonical wall footprint is unresolved.');
      }
      const roomMasks = [...exclusions];
      for (const voidBoundary of floor.voidBoundaries ?? []) {
        if (validPolygon(voidBoundary)) roomMasks.push(region(voidBoundary));
        else mark(floor.id, floor.id, 'BEAM_GEOMETRY', 'Canonical void footprint is unresolved.');
      }

      for (const room of floor.rooms) {
        const role = architecturalSpaceRole(room);
        if (role === 'LIFT_SHAFT' || role === 'SERVICE_SHAFT') {
          reserved(room.id, role, room.boundary, bottom, level.top, exclusions);
          continue;
        }
        const parking = ['PARKING_BAY', 'PARKING_AREA', 'VEHICLE_AISLE'].includes(role);
        const corridor = ['OPEN_CIRCULATION', 'LIFT_LOBBY'].includes(role) &&
          ![RoomType.Garden, RoomType.Porch].includes(room.type) && room.spaceUse !== 'OUTDOOR';
        const enclosed = role === 'ENCLOSED_HABITABLE' || role === 'ENCLOSED_SERVICE';
        if (room.openToSky || room.spaceUse === 'VOID' || !(parking || corridor || enclosed)) continue;
        const kind = parking ? 'PARKING_HEIGHT' : corridor ? 'CORRIDOR_HEIGHT' : 'ROOM_HEIGHT';
        const input = parking ? 'minimumParkingClearHeightMm' : corridor ? 'minimumCorridorClearHeightMm' : 'minimumRoomClearHeightMm';
        if (room.curvedEdges?.length && within(plan.bounds, region(room.boundary).bounds)) {
          mark(floor.id, room.id, kind, 'Curved room boundary requires an exact clearance method.');
          continue;
        }
        const measured = area(room.boundary, room.id, kind, roomMasks);
        if (measured !== undefined) height(room.id, kind, input, bottom, measured);
      }
      if (floor.floorUse === 'STILT_PARKING' && floor.rooms.length === 0) {
        const measured = area(floor.boundary, floor.id, 'PARKING_HEIGHT', roomMasks);
        if (measured !== undefined) height(floor.id, 'PARKING_HEIGHT', 'minimumParkingClearHeightMm', bottom, measured);
      }

      const checkOpenings = (openings: readonly (Door | Window)[], kind: 'DOOR_OPENING' | 'WINDOW_OPENING') => {
        for (const opening of openings) {
          const hostWall = walls.get(opening.wallId);
          const hostPlan = hostWall && !hostWall.arc ? wallPlan(hostWall) : undefined;
          if (hostPlan && !within(plan.bounds, hostPlan.bounds)) continue;
          if (hostWall?.arc && !nearCurvedWall(plan, hostWall)) continue;
          try {
            if (!hostWall || !hostPlan || hostWall.floorId !== floor.id) throw new Error('Unresolved opening host');
            const openingGeometry = canonicalOpeningGeometry(opening, hostWall);
            const aperture = footprint(openingGeometry.startPoint, openingGeometry.endPoint, hostWall.thickness);
            const sill = 'sillHeight' in opening ? opening.sillHeight : opening.sillHeightMm ?? 0;
            if (!aperture || !Number.isFinite(sill) || sill < 0) throw new Error('Unresolved aperture');
            reserved(opening.id, kind, aperture, bottom + sill, bottom + sill + opening.height);
          } catch {
            mark(floor.id, opening.id, kind, 'A straight, hosted, centre-referenced canonical opening is required.');
          }
        }
      };
      checkOpenings(floor.doors, 'DOOR_OPENING');
      checkOpenings(floor.windows, 'WINDOW_OPENING');

      for (const envelope of review.serviceReservations ?? []) {
        if (envelope.floorId !== floor.id) continue;
        const room = floor.rooms.find(room => room.id === envelope.roomId)!;
        reserved(room.id, 'SERVICE_RESERVATION', room.boundary,
          bottom + envelope.lowerElevationAboveFloorMm, bottom + envelope.upperElevationAboveFloorMm, exclusions);
      }
    }
  }
  return result(checks.some(check => check.status === 'FAILED') ? 'FAILED' :
    checks.some(check => check.status === 'NOT_VERIFIED') ? 'NOT_VERIFIED' : 'PASSED');
}

function checkStairs(
  { floor, bottom, nextBottom }: Story, levels: readonly Story[], beam: PlanRegion, beamTop: number,
  height: (entityId: string, kind: 'STAIR_HEADROOM', input: 'minimumStairHeadroomMm', referenceElevationMm: number, overlapAreaMm2: number) => void,
  mark: (floorId: string, entityId: string, kind: 'STAIR_HEADROOM', reason: string) => void,
) {
  const canonicalStairs = floor.canonicalStaircases ?? [];
  const stairIssue = (id: string) => mark(floor.id, id, 'STAIR_HEADROOM', 'A canonical walking-surface model is required for this stair.');
  for (const stair of canonicalStairs) {
    const stairOverlap = overlap(beam, stair.polygon);
    if (stairOverlap === undefined) { stairIssue(stair.id); continue; }
    if (stairOverlap <= AREA_EPSILON_MM2) continue;
    if (!Number.isSafeInteger(stair.riserCount) || stair.riserCount > 200 || !stair.floorLanding || stair.floorId !== floor.id) {
      stairIssue(stair.id);
      continue;
    }
    try {
      const solids = canonicalStairSolids(stair, (nextBottom ?? bottom + floor.floorHeight) - bottom)
        .filter(solid => nextBottom !== undefined || solid.top === 0);
      let governingSurface: { elevation: number; area: number } | undefined;
      for (const solid of solids) {
        const elevation = bottom + solid.top;
        if (beamTop <= elevation + LINEAR_EPSILON_MM) continue;
        const measured = overlap(beam, solid.boundary);
        if (measured === undefined) throw new Error('Unresolved walking surface');
        if (measured > AREA_EPSILON_MM2 && (!governingSurface || elevation > governingSurface.elevation)) {
          governingSurface = { elevation, area: measured };
        }
      }
      if (governingSurface) height(stair.id, 'STAIR_HEADROOM', 'minimumStairHeadroomMm', governingSurface.elevation, governingSurface.area);
    } catch { stairIssue(stair.id); }
  }
  for (const stair of floor.stairs) {
    if (canonicalStairs.some(candidate => candidate.id === stair.id)) continue;
    // A saved stair can be repeated on its arrival storey. The source storey owns its flights.
    const lowerStorey = levels.find(level => level.floor.level === stair.connectsFloors[0]);
    if (lowerStorey && lowerStorey.floor.id !== floor.id && lowerStorey.floor.stairs.some(candidate =>
      (stair.verticalCoreId && candidate.verticalCoreId === stair.verticalCoreId) || candidate.id === stair.id)) continue;
    const measured = overlap(beam, stair.boundary);
    if (measured === undefined || measured > AREA_EPSILON_MM2) stairIssue(stair.id);
  }
  for (const room of floor.rooms) {
    if (!['STAIR_ENCLOSURE', 'PROTECTED_STAIR_ENCLOSURE', 'STAIR_MUMTY'].includes(architecturalSpaceRole(room))) continue;
    if ([...canonicalStairs.map(stair => stair.polygon), ...floor.stairs.map(stair => stair.boundary)]
      .some(boundary => (overlap(region(room.boundary), boundary) ?? 0) > AREA_EPSILON_MM2)) continue;
    const measured = overlap(beam, room.boundary);
    if (measured === undefined || measured > AREA_EPSILON_MM2) stairIssue(room.id);
  }
}
