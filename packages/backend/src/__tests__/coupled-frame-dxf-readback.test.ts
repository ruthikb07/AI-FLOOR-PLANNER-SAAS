import * as acad from '@node-projects/acad-ts';
import { expect, it } from 'vitest';
import {
  generateFrameCandidateSchedule, synthesizeCanonicalStructuralSystem, type BeamRccDesignResult, type ColumnRccDesignResult,
} from '@ai-floor-planner/structural-engine';
import { coupledFrameSectionsDxf } from '../cad/coupled-frame-sections.js';
import { createMockCanonicalBuilding } from '../__fixtures__/canonical-building.js';

const bars = { barCount: 2, barDiaMm: 16, layers: 1, areaProvidedMm2: 402, clearSpacingFeasible: true, label: '2 D16' };
const legacyLayout = {
  top: [{ xMm: 50, yMm: 400, diaMm: 16 }, { xMm: 250, yMm: 400, diaMm: 16 }],
  bottom: [{ xMm: 50, yMm: 50, diaMm: 16 }, { xMm: 250, yMm: 50, diaMm: 16 }],
  topCentroidFromTopMm: 50, bottomCentroidFromBottomMm: 50,
  effectiveDepthHoggingMm: 400, effectiveDepthSaggingMm: 400, centroidMm: 50, effectiveDepthMm: 400,
};
const beam: BeamRccDesignResult = {
  physicalMemberId: 'B-47', elementId: 'B-47', elementIndex: 0, analyticalElementIndices: [0, 1],
  analyticalElementIds: ['B-47-a', 'B-47-b'], scheduleGroupMark: 'B-A', floorId: 'test-storey', category: 'BEAM',
  widthMm: 300, depthMm: 450, barLayout: legacyLayout, effectiveDepthMm: 400, clearCoverMm: 35,
  clearSpanMm: 4870, concreteGrade: 'M25', steelGrade: 'Fe500', governingComboId: 'DL',
  governingAnalyticalElementId: 'B-47-a', governingStationPhysicalM: 0, demandHoggingMuKnM: 0, demandSaggingMuKnM: 0,
  demandShearVuKn: 0, demandTorsionTuKnM: 0, equivalentHoggingMeKnM: 0, equivalentSaggingMeKnM: 0, equivalentShearVeKn: 0,
  muLimKnM: 0, isDoublyReinforcedHogging: false, isDoublyReinforcedSagging: false,
  astTopRequiredMm2: 0, astBottomRequiredMm2: 0, topBarsSupport: bars, bottomBarsMidspan: bars,
  stirrups: { legs: 2, barDiaMm: 8, spacingHingeZoneMm: 125, spacingMidZoneMm: 200, hingeZoneLengthMm: 900, label: 'D8' },
  developmentLengthMm: 400, nominalShearStressMPa: 0, concreteShearCapacityTauCMPa: 0, maxShearLimitTauCMaxMPa: 0,
  slsDeflectionMm: 0, slsAllowableDeflectionMm: 0, utilizationFlexure: 0, utilizationShear: 0, utilizationDeflection: 0,
  maxUtilization: 0, status: 'PASSED', ruleChecks: [],
};

it('reads back DXF identity, per-point diameters and dimensionally true beam and column elevations', () => {
  const analyzed = synthesizeCanonicalStructuralSystem(createMockCanonicalBuilding());
  const physical = analyzed.physicalModel.columns[0]!;
  const column: ColumnRccDesignResult = {
    physicalMemberId: physical.physicalMemberId, elementId: physical.physicalMemberId, elementIndex: 2,
    analyticalElementIndices: physical.analyticalElementIndices, analyticalElementIds: physical.analyticalElementIds,
    scheduleGroupMark: 'C-A', floorId: physical.floorId, storeyLevel: physical.storeyLevel, widthMm: 400, depthMm: 500,
    clearHeightMm: physical.clearHeightMm, concreteGrade: 'M25', steelGrade: 'Fe500', governingComboId: 'DL',
    governingAnalyticalElementId: physical.analyticalElementIds[0]!, demandPuKn: 0, demandMuxKnM: 0, demandMuyKnM: 0,
    demandVuKn: 0, slendernessRatioX: 0, slendernessRatioY: 0, isSlender: false, designMuxWithEccentricityAndSlendernessKnM: 0,
    designMuyWithEccentricityAndSlendernessKnM: 0, capacityPuzKn: 0,
    capacityMux1AtPuKnM: 0, capacityMuy1AtPuKnM: 0, breslerAlphaN: 1, biaxialInteractionRatio: 0,
    longitudinalBars: { ...bars, barCount: 4 }, steelPercentagePt: 0,
    lateralTies: { legs: 2, barDiaMm: 8, spacingHingeZoneMm: 100, spacingMidZoneMm: 200, hingeZoneLengthMm: 400, label: 'D8' },
    spliceLengthMm: 400, maxUtilization: 0, status: 'PASSED', ruleChecks: [],
  };
  const actual = { ...beam, barLayout: {
    ...legacyLayout,
    top: [{ xMm: 48, yMm: 403, diaMm: 20 }, { xMm: 250, yMm: 380, diaMm: 12 }],
  } };
  // An earlier saved result has positions and only a common diameter per face.
  const legacy = { ...beam, physicalMemberId: 'B-legacy', barLayout: {
    ...legacyLayout, top: legacyLayout.top.map(({ xMm, yMm }) => ({ xMm, yMm })),
  } } as unknown as BeamRccDesignResult;
  const scheduled = generateFrameCandidateSchedule(analyzed, { beams: [actual, legacy], columns: [column] });
  const digest = 'ab'.repeat(32);
  const drawing = coupledFrameSectionsDxf(scheduled, [actual, legacy], 'result-47', 19, {
    projectId: 'project-47', evaluationId: 'evaluation-47', architectureSha256: digest,
  });
  const loaded = new acad.DxfReader(drawing).read();
  const entities = [...loaded.entities!];
  expect(loaded.header?.insUnits).toBe(acad.UnitsType.Millimeters);

  const circles = entities.filter(entity => entity instanceof acad.Circle);
  expect(circles).toHaveLength(12);
  expect(circles.slice(4, 8).map(circle => [circle.center.y, circle.radius])).toEqual([[403, 10], [380, 6], [50, 8], [50, 8]]);
  expect(circles.slice(8).map(circle => circle.radius)).toEqual([8, 8, 8, 8]);

  const boxes = entities.filter((entity): entity is acad.LwPolyline =>
    entity instanceof acad.LwPolyline && entity.layer?.name === 'ELEVATION-BOUNDARY');
  const dimensions = boxes.map(outline => {
    const [start, , opposite] = outline.vertices.map(vertex => vertex.location);
    return [opposite!.x - start!.x, opposite!.y - start!.y];
  });
  expect(dimensions).toEqual([[4870, 450], [4870, 450], [400, physical.topElevationMm - physical.baseElevationMm]]);

  const lines = entities.filter(entity => entity instanceof acad.Line);
  const beamBottomY = boxes[0]!.vertices[0]!.location.y;
  const topAxes = lines.filter(line => line.layer?.name === 'ELEVATION-BEAM-TOP').slice(0, 2);
  expect(topAxes.map(line => [line.startPoint.y - beamBottomY, line.endPoint.x - line.startPoint.x, line.endPoint.y - line.startPoint.y]))
    .toEqual([[403, 4870, 0], [380, 4870, 0]]);
  const columnAxes = lines.filter(line => line.layer?.name === 'ELEVATION-COLUMN-STEEL');
  expect(columnAxes).toHaveLength(2);
  expect(columnAxes.map(line => line.endPoint.y - line.startPoint.y)).toEqual([physical.clearHeightMm, physical.clearHeightMm]);
  const linkBands = lines.filter(line => line.layer?.name === 'ELEVATION-LINK-ZONES' && line.endPoint.y === line.startPoint.y);
  expect(linkBands.slice(0, 3).map(line => [line.startPoint.x, line.endPoint.x])).toEqual([[50, 950], [950, 3920], [3920, 4820]]);

  const labels = entities.filter(entity => entity instanceof acad.TextEntity).map(text => text.value);
  expect(labels).toEqual(expect.arrayContaining([
    'Result result-47 / structural revision 19', 'Project project-47 / evaluation evaluation-47',
    'Source architecture SHA-256 ' + digest, 'Top / 1 x D12 + 1 x D20',
    expect.stringContaining('anchorage, bends, hooks, laps and couplers omitted'),
    expect.stringContaining('Individual link/tie positions'),
  ]));
});
