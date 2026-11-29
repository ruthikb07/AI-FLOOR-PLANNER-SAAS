import { describe, expect, it } from 'vitest';
import { proposeVerticalLinkCandidates, type VerticalLinkSearchInput, type VerticalLinkSection } from '../rcc/vertical-link-candidates.js';

const tenByTwo: VerticalLinkSection = { diameterMm: 10, effectiveLegCount: 2, effectiveDepthMm: 450, concreteShearStrengthMPa: 0.706 };
const iitProblem: VerticalLinkSearchInput = {
  widthMm: 250, depthMm: 500, clearCoverMm: 25, designShearKn: 250, concreteShearCapMPa: 2.8,
  linkYieldStrengthMPa: 415, spacingIncrementMm: 5, minimumClearBetweenLegsMm: 25,
  sections: [{ ...tenByTwo, diameterMm: 8 }, tenByTwo],
};

describe('ordinary vertical beam link candidate bounds', () => {
  it('reproduces the c/c choices in IIT Kharagpur NPTEL Lesson 14, Problem 1', () => {
    // https://archive.nptel.ac.in/content/storage2/courses/105105104/pdf/m6l14.pdf
    // The worked example uses rounded steel areas of 100 and 157 mm². This helper retains the circular areas.
    const result = proposeVerticalLinkCandidates(iitProblem);
    expect(result.status).toBe('PROPOSALS_AVAILABLE');
    expect(result.candidates.map(link => [link.diameterMm, link.effectiveLegCount, link.linkSpacingMm]))
      .toEqual([[8, 2, 95], [10, 2, 145]]);
    const tenMm = result.candidates[1]!;
    expect(tenMm.effectiveLegAreaMm2).toBeCloseTo(78.53981634, 7);
    expect(tenMm.totalEffectiveAreaMm2).toBeCloseTo(157.07963268, 7);
    expect(tenMm.nominalShearStressMPa).toBeCloseTo(2.22222222, 7);
    expect(tenMm.requiredLinkShearKn).toBeCloseTo(170.575, 8);
    expect(tenMm.strengthSpacingLimitMm).toBeCloseTo(149.61817746, 7);
    expect(tenMm.providedLinkShearCapacityKn).toBeGreaterThan(170.575);
    expect(tenMm.sectionSpacingLimitMm).toBe(300);
  });

  it('uses effective legs and limits Fe500 link strength to the same result as Fe415', () => {
    const twoAndFour = [tenByTwo, { ...tenByTwo, effectiveLegCount: 4 }];
    const highGrade = proposeVerticalLinkCandidates({ ...iitProblem, linkYieldStrengthMPa: 500, sections: twoAndFour });
    const grade415 = proposeVerticalLinkCandidates({ ...iitProblem, sections: twoAndFour });
    expect(highGrade.candidates).toEqual(grade415.candidates);
    expect(highGrade.candidates.map(link => link.linkSpacingMm)).toEqual([145, 295]);
    expect(highGrade.candidates[1]?.totalEffectiveAreaMm2).toBeCloseTo(314.15926536, 7);
    expect(highGrade.candidates[1]?.linkDesignYieldStrengthMPa).toBe(415);
  });

  it('rejects all reinforcement-only alternatives above the concrete cap and rechecks each actual depth', () => {
    const allRejected = proposeVerticalLinkCandidates({ ...iitProblem, designShearKn: 316 });
    expect(allRejected.status).toBe('NO_FEASIBLE_PROPOSAL');
    expect(allRejected.rejected.map(link => link.reason)).toEqual(['CONCRETE_SHEAR_CAP', 'CONCRETE_SHEAR_CAP']);

    const changedDepth = proposeVerticalLinkCandidates({ ...iitProblem, designShearKn: 314,
      sections: [tenByTwo, { ...tenByTwo, diameterMm: 12, effectiveDepthMm: 446 }] });
    expect(changedDepth.candidates.map(link => link.diameterMm)).toEqual([10]);
    expect(changedDepth.rejected).toMatchObject([{ diameterMm: 12, reason: 'CONCRETE_SHEAR_CAP' }]);
  });

  it('rejects link counts that cannot fit the reviewed clearance or beam effective depth', () => {
    const twelve = { ...tenByTwo, diameterMm: 12, effectiveDepthMm: 340 };
    const result = proposeVerticalLinkCandidates({ ...iitProblem, widthMm: 150, depthMm: 400, clearCoverMm: 40,
      designShearKn: 40, sections: [twelve, { ...twelve, effectiveLegCount: 4 }, { ...twelve, effectiveDepthMm: 355 }] });
    expect(result.candidates.map(link => [link.effectiveLegCount, link.effectiveDepthMm])).toEqual([[2, 340]]);
    expect(result.rejected.map(link => link.reason)).toEqual(['LINK_GEOMETRY', 'LINK_GEOMETRY']);
  });

  it('applies minimum web reinforcement even when concrete covers the demand', () => {
    const result = proposeVerticalLinkCandidates({ ...iitProblem, widthMm: 350, designShearKn: 50, linkYieldStrengthMPa: 250,
      spacingIncrementMm: 25, sections: [{ ...tenByTwo, diameterMm: 8, effectiveDepthMm: 390 }] });
    const candidate = result.candidates[0]!;
    // 2 × π × 4² × 0.87 × 250 ÷ (0.4 × 350) = 156.182 mm.
    expect(candidate.minimumReinforcementSpacingLimitMm).toBeCloseTo(156.182035, 5);
    expect(candidate.requiredLinkShearKn).toBe(0);
    expect(candidate.linkSpacingMm).toBe(150);
  });

  it('honours a tighter reviewed limit and reports an empty grid without forcing a size', () => {
    const tighter = proposeVerticalLinkCandidates({ ...iitProblem, spacingIncrementMm: 25,
      sections: [{ ...tenByTwo, maximumSpacingMm: 112 }] });
    expect(tighter.candidates[0]).toMatchObject({ linkSpacingMm: 100, limitingSpacingMm: 112 });
    const empty = proposeVerticalLinkCandidates({ ...iitProblem, spacingIncrementMm: 30,
      sections: [{ ...tenByTwo, maximumSpacingMm: 29 }] });
    expect(empty).toMatchObject({ status: 'NO_FEASIBLE_PROPOSAL', candidates: [], rejected: [{ reason: 'NO_GRID_SPACING' }] });
    expect(proposeVerticalLinkCandidates({ ...iitProblem, spacingIncrementMm: 0.5 }).status).toBe('INVALID_INPUT');
  });
});
