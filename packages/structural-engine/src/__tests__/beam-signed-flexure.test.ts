import {expect, it} from 'vitest';
import {
  AwatifStructuralSolver,
  computeRectangularSectionProps,
  designBeamLongitudinalCage,
  runFrameRccDesign,
  type AnalyticalFrameModel,
  type MemberDesignMetadata,
  type ReviewedStructuralInputs,
  type SixDofRestraint,
} from '../index.js';

const material = {concreteGrade: 'M25', steelGrade: 'Fe500'} as const;
const cageInput = {...material, widthMm: 350, depthMm: 550, clearCoverMm: 25, stirrupDiaMm: 8,
  demandHoggingKnM: 70, demandSaggingKnM: 400};

it('matches the closed-form rectangular stress block when the opposite steel carries zero force', () => {
  const forceN = 2 * (Math.PI * 16 ** 2 / 4) * 435;
  const neutralAxisDepthMm = 41;
  const widthMm = forceN / (0.36 * 25 * neutralAxisDepthMm);
  const bars = {barDiaMm: 16, barCount: 2};
  const check = designBeamLongitudinalCage({...cageInput, widthMm, depthMm: 500, topBars: bars, bottomBars: bars,
    demandHoggingKnM: 50, demandSaggingKnM: 65});
  const resistanceKnM = forceN * (459 - 0.42 * neutralAxisDepthMm) / 1e6;
  expect(check.passes).toBe(true);
  for (const direction of [check.hogging, check.sagging]) {
    expect(direction.neutralAxisDepthMm).toBeCloseTo(neutralAxisDepthMm, 6);
    expect(direction.compressionSteelForceKn).toBeCloseTo(0, 6);
    expect(direction.forceResidualN).toBeCloseTo(0, 5);
    expect(direction.momentResistanceKnM).toBeCloseTo(resistanceKnM, 6);
  }
});

it('resists a moment above the singly reinforced limit with actual compression steel', () => {
  const check = designBeamLongitudinalCage({...cageInput,
    topBars: {barDiaMm: 20, barCount: 4}, bottomBars: {barDiaMm: 25, barCount: 5}});
  expect(check.passes).toBe(true);
  expect(check.layout).toMatchObject({effectiveDepthHoggingMm: 507, effectiveDepthSaggingMm: 504.5});
  expect(check.sagging.singlyReinforcedLimitKnM).toBeCloseTo(295.58743, 4);
  // Independent force equilibrium with d=504.5 mm and d'=43 mm, solved by Newton iteration:
  // Cc = 0.36*25*350*x, Cs = Asc*(fs(0.0035*(1-43/x)) - 0.447*25), Ts = Ast*435.
  // x=182.9853 mm, M=[Cc*(d-0.42*x)+Cs*(d-43)]/1e6.
  expect(check.sagging.neutralAxisDepthMm).toBeCloseTo(182.98532, 4);
  expect(check.sagging.compressionSteelForceKn).toBeCloseTo(491.24686, 4);
  expect(check.sagging.momentResistanceKnM).toBeCloseTo(473.20729, 4);
  const excessive = designBeamLongitudinalCage({...cageInput, widthMm: 320, depthMm: 530,
    topBars: {barDiaMm: 16, barCount: 2}, bottomBars: {barDiaMm: 25, barCount: 4}, demandSaggingKnM: 260});
  expect(excessive.sagging.neutralAxisDepthMm).toBeGreaterThan(excessive.sagging.limitingNeutralAxisDepthMm);
  expect(excessive.sagging.momentResistanceKnM).toBeNull();
  expect(excessive.passes).toBe(false);
});

it('locates only occupied, vertically aligned layers and rejects inadequate aggregate clearance', () => {
  const check = designBeamLongitudinalCage({...cageInput, widthMm: 200, depthMm: 350,
    topBars: {barDiaMm: 16, barCount: 5}, bottomBars: {barDiaMm: 20, barCount: 2}, demandSaggingKnM: 50});
  expect(check.layout?.top.map(point => [point.xMm, point.yMm, point.diaMm])).toEqual([
    [41,309,16], [100,309,16], [159,309,16], [41,268,16], [159,268,16],
  ]);
  expect(check.layout?.effectiveDepthHoggingMm).toBeCloseTo(292.6, 6);
  expect(check.layout?.effectiveDepthSaggingMm).toBe(307);
  const narrow = {...cageInput, widthMm: 146, depthMm: 320, demandHoggingKnM: 5, demandSaggingKnM: 5,
    topBars: {barDiaMm: 16, barCount: 2}, bottomBars: {barDiaMm: 16, barCount: 2}};
  expect(designBeamLongitudinalCage(narrow).layout).toBeDefined();
  const blocked = designBeamLongitudinalCage({...narrow, maxAggregateSizeMm: 50});
  expect(blocked.layout).toBeUndefined();
  expect(blocked.passes).toBe(false);
});

it('designs independently from signed stations on the actual analytical children with fixed concrete size', async () => {
  const fixed: SixDofRestraint = [true, true, true, true, true, true];
  const widthMm = 230, depthMm = 400, w = 40, spanM = 5;
  const section = computeRectangularSectionProps({widthMm, depthMm, elasticityMPa: 25_000, unitWeightKnM3: 0});
  const model: AnalyticalFrameModel = {
    modelId: 'beam-signed-flexure',
    nodes: [
      {id: 'A', index: 0, positionM: [0, 0, 0], restraint: fixed},
      {id: 'B', index: 1, positionM: [2, 0, 0]},
      {id: 'C', index: 2, positionM: [spanM, 0, 0], restraint: fixed},
    ],
    elements: [
      {id: 'A-B', index: 0, category: 'BEAM', startNodeIndex: 0, endNodeIndex: 1, section},
      {id: 'B-C', index: 1, category: 'BEAM', startNodeIndex: 1, endNodeIndex: 2, section},
    ],
    loadCases: [{id: 'UDL', name: 'Uniform gravity load', nature: 'DEAD', nodalLoads: [], memberUniformLoads: [
      {elementIndex: 0, coordinateSystem: 'GLOBAL', qStartKnPerM: [0, 0, -w]},
      {elementIndex: 1, coordinateSystem: 'GLOBAL', qStartKnPerM: [0, 0, -w]},
    ]}],
    combinations: [],
  };
  const meta: MemberDesignMetadata = {...material, elementId: 'A-C', elementIndex: 0, analyticalElementIndices: [0, 1],
    analyticalElementIds: ['A-B', 'B-C'], category: 'BEAM', floorId: 'floor', storeyLevel: 0,
    widthMm, depthMm, clearSpanOrHeightMm: spanM * 1000, supportedWallThicknessMm: 0,
    supportedWallHeightMm: 0, wallOpeningFraction: 0, sizingProvenance: 'CANONICAL_EXPLICIT'};
  const system = {nodes: model.nodes, elements: model.elements, memberMetadata: [meta]};
  const inputs: ReviewedStructuralInputs = {...material, ductileDetailingIS13920: false,
    floorFinishKnM2: 1, masonryUnitWeightKnM3: 19, roofLiveLoadKnM2: 1.5, geotechnical: null,
    seismic: {enabled: false, zone: 'II', soilType: 'MEDIUM', importanceFactorI: 1,
      responseReductionFactorR: 3, frameSystemType: 'BARE_RC_MRF'}};
  const solver = new AwatifStructuralSolver();
  try {
    const response = await solver.analyze(model, {preferredBackend: 'TYPESCRIPT_SPARSE_LU_REFERENCE'});
    const deficient = runFrameRccDesign(system, inputs, response, {'A-C': {barDiaMm: 12, barCount: 2}}).beams[0]!;
    const designed = runFrameRccDesign(system, inputs, response).beams[0]!;
    expect(deficient.status).toBe('FAILED');
    expect(designed.status).toBe('PASSED');
    expect(designed.widthMm).toBe(widthMm);
    expect(designed.depthMm).toBe(depthMm);
    expect(designed.topBarsSupport.areaProvidedMm2).toBeGreaterThan(designed.bottomBarsMidspan.areaProvidedMm2);
    expect(designed.flexureHogging?.demandKnM).toBeCloseTo(w * spanM ** 2 / 12, 6);
    expect(designed.flexureHogging?.governingStation?.signedMomentKnM).toBeGreaterThan(0);
    expect(designed.flexureSagging?.governingStation?.signedMomentKnM).toBeCloseTo(-w * spanM ** 2 / 24, 6);
    expect(designed.flexureSagging?.governingStation?.stationPhysicalM).toBeCloseTo(spanM / 2, 6);
    expect(designed.flexureSagging?.governingStation?.analyticalElementId).toBe('B-C');
    const explicit = runFrameRccDesign(system, inputs, response, {'A-C': {
      beamTopBars: {barDiaMm: 16, barCount: 4}, beamBottomBars: {barDiaMm: 12, barCount: 3},
      providedLinkDiameterMm: 12, providedLinkSpacingMm: 175,
    }}).beams[0]!;
    expect(explicit.barLayout?.top.map(bar => bar.diaMm)).toEqual([16, 16, 16, 16]);
    expect(explicit.barLayout?.bottom.map(bar => bar.yMm)).toEqual([43, 43, 43]);
    expect(explicit.stirrups.barDiaMm).toBe(12);
    expect(explicit.stirrups.spacingMidZoneMm).toBe(175);

    const shallowDepthMm = 130;
    const shallow = {...model, elements: model.elements.map(element => ({...element,
      section: computeRectangularSectionProps({widthMm, depthMm: shallowDepthMm, elasticityMPa: 25_000, unitWeightKnM3: 0}),
    })), loadCases: model.loadCases.map(load => ({...load, memberUniformLoads: load.memberUniformLoads.map(uniform => ({
      ...uniform, qStartKnPerM: [0, 0, -2] as const,
    }))}))};
    const shallowResponse = await solver.analyze(shallow, {preferredBackend: 'TYPESCRIPT_SPARSE_LU_REFERENCE'});
    const shallowResult = runFrameRccDesign({...system, elements: shallow.elements,
      memberMetadata: [{...meta, depthMm: shallowDepthMm}]}, inputs, shallowResponse).beams[0]!;
    expect(shallowResult.nominalShearStressMPa).toBeLessThan(shallowResult.maxShearLimitTauCMaxMPa);
    expect(shallowResult.stirrups.spacingMidZoneMm).toBe(60);
    expect(shallowResult.stirrups.spacingMidZoneMm).toBeLessThanOrEqual(shallowResult.maxUniformLinkSpacingMm!);
    expect(shallowResult.ruleChecks.find(rule => rule.ruleId === 'IS456-BEAM-SHEAR-TORSION')?.status).toBe('PASSED');
    const overPitch = runFrameRccDesign({...system, elements: shallow.elements,
      memberMetadata: [{...meta, depthMm: shallowDepthMm}]}, inputs, shallowResponse,
      {'A-C': {providedLinkSpacingMm: 75}}).beams[0]!;
    expect(overPitch.stirrups.spacingMidZoneMm).toBeGreaterThan(overPitch.maxUniformLinkSpacingMm!);
    expect(overPitch.ruleChecks.find(rule => rule.ruleId === 'IS456-BEAM-SHEAR-TORSION')?.status).toBe('FAILED');
  } finally {
    solver.dispose();
  }
});
