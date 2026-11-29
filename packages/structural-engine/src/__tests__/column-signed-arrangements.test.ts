import {expect, it} from 'vitest';
import {
  AwatifStructuralSolver,
  buildColumnPerimeterBarCoordinates,
  computeRectangularSectionProps,
  runFrameRccDesign,
  type AnalyticalFrameModel,
  type MemberDesignMetadata,
  type ReviewedStructuralInputs,
  type SixDofRestraint,
} from '../index.js';

it('selects the passing perimeter distribution at the same diameter, count and concrete size', async () => {
  const fixed: SixDofRestraint = [true, true, true, true, true, true];
  const widthMm = 300, depthMm = 390;
  const material = {concreteGrade: 'M25', steelGrade: 'Fe500'} as const;
  const section = computeRectangularSectionProps({widthMm, depthMm, elasticityMPa: 25_000, unitWeightKnM3: 0});
  const model: AnalyticalFrameModel = {
    modelId: 'biaxial-column-perimeter-placement',
    nodes: [
      {id: 'base', index: 0, positionM: [0, 0, 0], restraint: fixed},
      {id: 'split', index: 1, positionM: [0, 0, 1.2]},
      {id: 'top', index: 2, positionM: [0, 0, 3]},
    ],
    elements: [
      {id: 'lower', index: 0, category: 'COLUMN', startNodeIndex: 0, endNodeIndex: 1, section},
      {id: 'upper', index: 1, category: 'COLUMN', startNodeIndex: 1, endNodeIndex: 2, section},
    ],
    loadCases: [
      {id: 'SIGNED', name: 'Concurrent axial and opposite-sense bending', nature: 'DEAD',
        nodalLoads: [{nodeIndex: 2, vectorKnM: [0, 0, -325, -5, -100, 0]}], memberUniformLoads: []},
      {id: 'SEPARATE', name: 'Larger single-axis and axial demand', nature: 'LIVE',
        nodalLoads: [{nodeIndex: 2, vectorKnM: [0, 0, -490, 0, 107, 0]}], memberUniformLoads: []},
    ],
    combinations: [],
  };
  const meta: MemberDesignMetadata = {...material, elementId: 'base-top', elementIndex: 0, analyticalElementIndices: [0, 1],
    analyticalElementIds: ['lower', 'upper'], category: 'COLUMN', floorId: 'floor', storeyLevel: 0,
    widthMm, depthMm, clearSpanOrHeightMm: 3000, supportedWallThicknessMm: 0, supportedWallHeightMm: 0,
    wallOpeningFraction: 0, sizingProvenance: 'CANONICAL_EXPLICIT'};
  const system = {nodes: model.nodes, elements: model.elements, memberMetadata: [meta]};
  const inputs: ReviewedStructuralInputs = {...material, ductileDetailingIS13920: false,
    floorFinishKnM2: 1, masonryUnitWeightKnM3: 19, roofLiveLoadKnM2: 1.5, geotechnical: null,
    seismic: {enabled: false, zone: 'II', soilType: 'MEDIUM', importanceFactorI: 1,
      responseReductionFactorR: 3, frameSystemType: 'BARE_RC_MRF'}};
  const solver = new AwatifStructuralSolver();
  try {
    const response = await solver.analyze(model, {preferredBackend: 'TYPESCRIPT_SPARSE_LU_REFERENCE'});
    const defaultCage = runFrameRccDesign(system, inputs, response, {'base-top': {barDiaMm: 16, barCount: 6}}).columns[0]!;
    const automatic = runFrameRccDesign(system, inputs, response).columns[0]!;
    expect(defaultCage.status).toBe('FAILED');
    expect(defaultCage.barLayout?.intermediateBarsPerDepthFace).toBe(1);
    expect(automatic.status).toBe('PASSED');
    expect(automatic.longitudinalBars).toMatchObject({barCount: 6, barDiaMm: 16});
    expect(automatic.barLayout?.intermediateBarsPerDepthFace).toBe(0);
    expect(automatic.barLayout?.bars.slice(4).map(bar => [bar.xMm, bar.yMm])).toEqual([[150, 56], [150, 334]]);
    expect(automatic.signedConcurrentDemand).toMatchObject({combinationId: 'SIGNED'});
    expect(automatic.signedConcurrentDemand?.puKn).toBeCloseTo(325, 6);
    expect(automatic.signedConcurrentDemand?.muxKnM).toBeCloseTo(-100, 6);
    expect(automatic.signedConcurrentDemand?.muyKnM).toBeCloseTo(5, 6);
    // Independent midpoint integration of concrete stress and actual steel coordinates gives 117.7929 and 71.8545 kN·m.
    expect(automatic.capacityMux1AtPuKnM).toBeCloseTo(117.7929, 2);
    expect(automatic.capacityMuy1AtPuKnM).toBeCloseTo(71.8545, 2);
    expect(automatic.biaxialInteractionRatio).toBeCloseTo(100 / 117.7929 + 5 / 71.8545, 3);
    const missing = runFrameRccDesign(system, inputs, {...response, loadCaseResults: {}, combinationResults: {}}).columns[0]!;
    expect(missing.status).toBe('UNSUPPORTED');
    expect(missing.signedConcurrentDemand).toBeUndefined();
  } finally {
    solver.dispose();
  }
});

it('applies the reviewed maximum aggregate size to the actual perimeter-face clearance', () => {
  const layout = {widthMm: 250, depthMm: 390, barDiaMm: 16, totalBarCount: 6,
    intermediateBarsPerDepthFace: 0};
  expect(buildColumnPerimeterBarCoordinates(layout).minClearSpacingMm).toBe(53);
  expect(buildColumnPerimeterBarCoordinates(layout).spacingCompliantIS456).toBe(true);
  expect(buildColumnPerimeterBarCoordinates({...layout, maximumAggregateSizeMm: 50}).spacingCompliantIS456).toBe(false);
  expect(() => buildColumnPerimeterBarCoordinates({...layout, intermediateBarsPerDepthFace: 2})).toThrow(RangeError);
});
