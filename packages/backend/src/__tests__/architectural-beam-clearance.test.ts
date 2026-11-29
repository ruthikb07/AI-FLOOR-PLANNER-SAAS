import { describe, expect, it } from 'vitest';
import {
  DaylightLevel, DoorType, PrivacyLevel, RoomType, SwingDirection, WallType, WindowType, canonicalBuildingHash,
  type Building, type Floor, type Polygon, type Room, type Wall,
} from '@ai-floor-planner/core';
import type { PhysicalBeam } from '@ai-floor-planner/structural-engine';
import { createMockCanonicalBuilding } from '../__fixtures__/canonical-building.js';
import {
  evaluateArchitecturalBeamClearance, isArchitectureClearanceReview, type ArchitectureClearanceReview,
} from '../services/architectural-beam-clearance.js';

const rectangle = (x: number, y: number, right: number, bottom: number): Polygon => ({
  points: [{ x, y }, { x: right, y }, { x: right, y: bottom }, { x, y: bottom }],
});
const storey = (overrides: Partial<Floor> = {}): Floor => ({
  id: 's1', buildingId: 'clearance-fixture', level: 0, name: 'Test storey', elevationMm: 1400,
  floorHeight: 3200, boundary: rectangle(0, 0, 6000, 5000),
  rooms: [], columns: [], doors: [], windows: [], walls: [], stairs: [], ...overrides,
});
const project = (...floors: Floor[]): Building => ({ ...createMockCanonicalBuilding(), id: 'clearance-fixture', floors });
const space = (id: string, type: RoomType, x: number, y: number, right: number, bottom: number): Room => ({
  id, floorId: 's1', name: id, type, boundary: rectangle(x, y, right, bottom),
  x, y, width: right - x, height: bottom - y, area: (right - x) * (bottom - y),
  rotation: 0, priority: 0, tags: [], adjacencyRequirements: [], daylightRequirement: DaylightLevel.None,
  privacyRequirement: PrivacyLevel.None, ventilationRequired: false, isFixed: true,
});
const beam = (changes: Partial<PhysicalBeam> = {}): PhysicalBeam => ({
  kind: 'PHYSICAL_BEAM', physicalMemberId: 'B1', beamMark: 'B1', category: 'BEAM', floorId: 's1',
  storeyLevel: 0, startPointMm: { x: 500, y: 1500 }, endPointMm: { x: 5500, y: 1500 },
  topElevationMm: 4600, clearSpanMm: 5000, widthMm: 250, depthMm: 400, concreteGrade: 'M25', steelGrade: 'Fe500',
  supportedWallThicknessMm: 0, supportedWallHeightMm: 0, wallOpeningFraction: 0, sizingProvenance: 'OPTIMIZED',
  analyticalElementIds: [], analyticalElementIndices: [], startAnalyticalNodeIndex: 0, endAnalyticalNodeIndex: 1,
  intermediateAnalyticalNodeIndices: [], ...changes,
});
const reviewed = (building: Building, requirements: Partial<ArchitectureClearanceReview> = {}): ArchitectureClearanceReview => ({
  architectureSha256: canonicalBuildingHash(building), sourceReference: 'Fixture design brief / clearance schedule R1', ...requirements,
});
const hostedWall: Wall = {
  id: 'host', floorId: 's1', startPoint: { x: 0, y: 1000 }, endPoint: { x: 6000, y: 1000 },
  thickness: 230, type: WallType.Internal, boundaryRole: 'FULL_HEIGHT_WALL', roomIds: [], hasOpening: true, loadBearing: false,
};

describe('canonical physical beam clearance', () => {
  it('rejects a deeper beam against reviewed room clearance at the actual finished floor elevation', () => {
    const building = project(storey({ rooms: [
      space('lounge', RoomType.Living, 0, 0, 3000, 3000), space('corridor', RoomType.Corridor, 3000, 0, 6000, 3000),
    ] }));
    const requirements = reviewed(building, { minimumRoomClearHeightMm: 2700, minimumCorridorClearHeightMm: 2400 });
    const sameSize = evaluateArchitecturalBeamClearance(building, [beam()], requirements);
    const deeper = evaluateArchitecturalBeamClearance(building, [beam({ depthMm: 550 })], requirements);
    expect(sameSize.status).toBe('PASSED');
    expect(sameSize.review?.fingerprintSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(deeper.status).toBe('FAILED');
    expect(deeper.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'ROOM_HEIGHT', entityId: 'lounge', status: 'FAILED', referenceElevationMm: 1400,
        soffitElevationMm: 4050, actualClearHeightMm: 2650, minimumClearHeightMm: 2700, overlapAreaMm2: 625_000 }),
      expect.objectContaining({ kind: 'CORRIDOR_HEIGHT', entityId: 'corridor', status: 'PASSED', overlapAreaMm2: 625_000 }),
    ]));
    expect(canonicalBuildingHash(building)).toBe(requirements.architectureSha256);
  });

  it('checks the usable side of a shared wall when beam width increases', () => {
    const building = project(storey({ rooms: [space('lounge', RoomType.Living, 0, 0, 6000, 1000)], walls: [hostedWall] }));
    const requirements = reviewed(building, { minimumRoomClearHeightMm: 2800 });
    const narrow = beam({ startPointMm: { x: 1000, y: 1000 }, endPointMm: { x: 4000, y: 1000 }, widthMm: 230, depthMm: 500 });
    expect(evaluateArchitecturalBeamClearance(building, [narrow], requirements).status).toBe('PASSED');
    const wide = evaluateArchitecturalBeamClearance(building, [{ ...narrow, widthMm: 350 }], requirements);
    expect(wide.status).toBe('FAILED');
    expect(wide.checks).toContainEqual(expect.objectContaining({ kind: 'ROOM_HEIGHT', overlapAreaMm2: 180_000, actualClearHeightMm: 2700 }));
  });

  it('checks opening solid intersections with exact relative vertical ranges, including face contact', () => {
    const building = project(storey({ floorHeight: 3100, walls: [hostedWall], doors: [{
      id: 'd1', floorId: 's1', wallId: 'host', openingGeometryVersion: 1, positionReference: 'CENTER',
      position: { x: 1500, y: 1000 }, width: 1000, height: 2500, type: DoorType.Single,
      swingDirection: SwingDirection.Inward, connectsRooms: ['r1', 'r2'],
    }], windows: [{
      id: 'w1', floorId: 's1', wallId: 'host', openingGeometryVersion: 1, positionReference: 'CENTER',
      position: { x: 4000, y: 1000 }, width: 1000, height: 1900, sillHeight: 850, type: WindowType.Fixed, roomId: 'r1',
    }] }));
    const prism = beam({ startPointMm: { x: 500, y: 1000 }, endPointMm: { x: 5000, y: 1000 }, topElevationMm: 4500, depthMm: 600 });
    const result = evaluateArchitecturalBeamClearance(building, [prism], reviewed(building));
    expect(result.status).toBe('FAILED');
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'DOOR_OPENING', entityId: 'd1', status: 'PASSED',
        protectedElevationRangeMm: [1400, 3900], verticalIntrusionMm: 0, overlapAreaMm2: 230_000 }),
      expect.objectContaining({ kind: 'WINDOW_OPENING', entityId: 'w1', status: 'FAILED',
        protectedElevationRangeMm: [2250, 4150], verticalIntrusionMm: 250, overlapAreaMm2: 230_000 }),
    ]));
  });

  it('measures headroom from intersected canonical stair treads and uses the connected floor elevation', () => {
    const lower = storey({ elevationMm: 1000, floorHeight: 3000, canonicalStaircases: [{
      id: 's-main', floorId: 's1', polygon: rectangle(0, 0, 1600, 3500),
      floorLanding: rectangle(0, 0, 1600, 500), flight1: rectangle(0, 500, 800, 3000),
      flight2: rectangle(800, 500, 1600, 3000), midLanding: rectangle(0, 3000, 1600, 3500),
      riserCount: 20, flightRiserCounts: [10, 10], treadWidthMm: 2500 / 9, clearWidthMm: 800,
      accessEdge: { type: 'OPEN_PASSAGE', startPoint: { x: 0, y: 0 }, endPoint: { x: 800, y: 0 } },
    }] });
    const building = project(lower, storey({ id: 's2', level: 1, elevationMm: 4000 }));
    const requirements = reviewed(building, { minimumStairHeadroomMm: 1900 });
    const aboveFlight = beam({ startPointMm: { x: 0, y: 1750 }, endPointMm: { x: 750, y: 1750 },
      topElevationMm: 4000, widthMm: 100, depthMm: 300 });
    const before = evaluateArchitecturalBeamClearance(building, [aboveFlight], requirements);
    const after = evaluateArchitecturalBeamClearance(building, [{ ...aboveFlight, depthMm: 450 }], requirements);
    expect(before.status).toBe('PASSED');
    expect(after.status).toBe('FAILED');
    expect(after.checks).toContainEqual(expect.objectContaining({ kind: 'STAIR_HEADROOM', entityId: 's-main', status: 'FAILED',
      referenceElevationMm: 1750, actualClearHeightMm: 1800, overlapAreaMm2: 75_000 }));
  });

  it('checks parking, shaft prisms and reviewed service envelopes independently', () => {
    const building = project(storey({ elevationMm: 0, floorHeight: 3100, floorUse: 'STILT_PARKING', rooms: [
      space('bay', RoomType.Parking, 0, 0, 1800, 2500),
      space('lift', RoomType.Lift, 1800, 0, 2600, 2500),
      space('riser', RoomType.ServiceShaft, 2600, 0, 3300, 2500),
      { ...space('equipment', RoomType.Custom, 3300, 0, 4500, 2500), architecturalRole: 'ROOF_EQUIPMENT_ZONE' },
    ] }));
    const requirements = reviewed(building, { minimumParkingClearHeightMm: 2600,
      serviceReservations: [{ floorId: 's1', roomId: 'equipment', lowerElevationAboveFloorMm: 2250, upperElevationAboveFloorMm: 2700 }],
    });
    const result = evaluateArchitecturalBeamClearance(building, [beam({ topElevationMm: 3100, depthMm: 600 })], requirements);
    expect(result.status).toBe('FAILED');
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'PARKING_HEIGHT', entityId: 'bay', status: 'FAILED', actualClearHeightMm: 2500 }),
      expect.objectContaining({ kind: 'LIFT_SHAFT', entityId: 'lift', status: 'FAILED', verticalIntrusionMm: 600 }),
      expect.objectContaining({ kind: 'SERVICE_SHAFT', entityId: 'riser', status: 'FAILED', verticalIntrusionMm: 600 }),
      expect.objectContaining({ kind: 'SERVICE_RESERVATION', entityId: 'equipment', status: 'FAILED', verticalIntrusionMm: 200 }),
    ]));
  });

  it('keeps stale requirements and missing thresholds unresolved without using a room metadata default', () => {
    const building = project(storey({ rooms: [{ ...space('study', RoomType.Study, 0, 0, 6000, 4000), clearHeightMm: 2200 }] }));
    expect(isArchitectureClearanceReview(reviewed(building, { minimumRoomClearHeightMm: -1 }))).toBe(false);
    expect(isArchitectureClearanceReview(reviewed(building, { sourceReference: '  ' }))).toBe(false);
    const stale = evaluateArchitecturalBeamClearance({ ...building, version: building.version + 1 }, [beam()], reviewed(building));
    expect(stale).toMatchObject({ status: 'NOT_VERIFIED', checks: [] });
    const incomplete = evaluateArchitecturalBeamClearance(building, [beam()], reviewed(building));
    expect(incomplete.status).toBe('NOT_VERIFIED');
    expect(incomplete.checks).toContainEqual(expect.objectContaining({ kind: 'ROOM_HEIGHT', status: 'NOT_VERIFIED', actualClearHeightMm: 2800 }));
  });
});
