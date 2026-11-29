import { describe, expect, it } from 'vitest';
import { checkColumnGravityRestraint, type ColumnGravityRestraintInput } from '../detailing/column-gravity-restraint.js';
import { buildColumnPerimeterBarCoordinates, columnCrossTiePairs, type ColumnPerimeterBarLayout } from '../rcc/column-perimeter-layout.js';

const cage = (overrides: Partial<Parameters<typeof buildColumnPerimeterBarCoordinates>[0]> = {}) =>
  buildColumnPerimeterBarCoordinates({ widthMm: 400, depthMm: 400, clearCoverMm: 40, tieDiaMm: 8,
    barDiaMm: 16, totalBarCount: 8, ...overrides });

const checkInput = (layout: ColumnPerimeterBarLayout = cage()): ColumnGravityRestraintInput => {
  const outerOffset = layout.clearCoverMm + layout.tieDiaMm / 2;
  return {
    basis: 'ORDINARY_GRAVITY',
    layout,
    clearHeightMm: 1000,
    outerHoop: { minXMm: outerOffset, maxXMm: layout.widthMm - outerOffset,
      minYMm: outerOffset, maxYMm: layout.depthMm - outerOffset },
    crossTies: columnCrossTiePairs(layout),
    tieStationsMm: [50, 250, 450, 650, 850],
  };
};

describe('ordinary-gravity geometric column bar restraint', () => {
  it('identifies the four hoop corners and both directional cross-ties from the physical cage', () => {
    const result = checkColumnGravityRestraint(checkInput());
    expect(result.status).toBe('PRELIMINARY_GEOMETRY_PASSED');
    expect(result.barCoverage.filter(bar => bar.status === 'HOOP_CORNER')).toHaveLength(4);
    expect(result.barCoverage.map(bar => [bar.barIndex, bar.hoopFaces, bar.matchingCrossTieAxes])).toEqual([
      [0, ['LEFT', 'BOTTOM'], []], [1, ['RIGHT', 'BOTTOM'], []], [2, ['RIGHT', 'TOP'], []], [3, ['LEFT', 'TOP'], []],
      [4, ['BOTTOM'], ['DEPTH']], [5, ['TOP'], ['DEPTH']], [6, ['LEFT'], ['WIDTH']], [7, ['RIGHT'], ['WIDTH']],
    ]);
    expect(result.barCoverage.map(bar => bar.longestUnrestrainedSegmentMm)).toEqual(Array(8).fill(200));
    // 16 × 16 = 256 governs over the 400 mm dimensions and the 300 mm cap.
    expect(result.pitch).toEqual({ limitMm: 256, maximumActualMm: 200, bottomEndDistanceMm: 50, topEndDistanceMm: 150, status: 'PASSED' });
    expect(result.tieDiameter).toEqual({ minimumMm: 6, actualMm: 8, status: 'PASSED' });
    expect(result.hookAnchorage).toBe('UNSUPPORTED');
    expect(result.ductileConfinement).toBe('UNSUPPORTED');
  });

  it('reports actual missing directional coverage rather than counting the outer hoop as the cross-tie', () => {
    const input = checkInput();
    const result = checkColumnGravityRestraint({ ...input, crossTies: input.crossTies.filter(tie => tie.axis === 'WIDTH') });
    expect(result.status).toBe('UNSUPPORTED');
    expect(result.barCoverage.filter(bar => bar.status === 'HOOP_FACE_ONLY').map(bar => [bar.barIndex, bar.longestUnrestrainedSegmentMm]))
      .toEqual([[4, 1000], [5, 1000]]);
    expect(result.barCoverage.filter(bar => bar.status === 'HOOP_AND_CROSS_TIE').map(bar => bar.barIndex)).toEqual([6, 7]);
  });

  it('rejects an incorrect tie endpoint and a hoop clashing with the actual longitudinal bar', () => {
    const input = checkInput();
    const first = input.crossTies[0]!;
    const wrongEnd = checkColumnGravityRestraint({ ...input, crossTies: [{ ...first, secondBarIndex: 7 }] });
    expect(wrongEnd.status).toBe('FAILED');
    expect(wrongEnd.issues[0]).toContain('does not span a matching opposite pair');

    const centerlineInsideBar = checkColumnGravityRestraint({ ...input, outerHoop: { ...input.outerHoop, minXMm: 46 } });
    expect(centerlineInsideBar.status).toBe('FAILED');
    expect(centerlineInsideBar.issues).toEqual(expect.arrayContaining([expect.stringContaining('extends through an outer hoop leg')]));
  });

  it('checks each actual tie gap and reports unsupported end distances separately from the pitch rule', () => {
    const input = checkInput();
    const result = checkColumnGravityRestraint({ ...input, tieStationsMm: [300, 500, 801] });
    expect(result.status).toBe('FAILED');
    expect(result.pitch).toEqual({ limitMm: 256, maximumActualMm: 301, bottomEndDistanceMm: 300, topEndDistanceMm: 199, status: 'FAILED' });
    expect(result.barCoverage[0]?.longestUnrestrainedSegmentMm).toBe(301);

    const endGap = checkColumnGravityRestraint({ ...input, tieStationsMm: [300, 500, 700, 900] });
    expect(endGap.pitch?.status).toBe('PASSED');
    expect(endGap.endRestraint).toBe('NOT_VERIFIED');
    expect(endGap.issues).toEqual(expect.arrayContaining([expect.stringContaining('Verify restraint at the physical end separately')]));
    expect(endGap.barCoverage[0]?.longestUnrestrainedSegmentMm).toBe(300);
  });

  it('checks both the amended 6 mm minimum and the largest longitudinal bar quarter-diameter', () => {
    const correctedMinimum = checkColumnGravityRestraint(checkInput(cage({ tieDiaMm: 6, barDiaMm: 20 })));
    expect(correctedMinimum.tieDiameter).toEqual({ minimumMm: 6, actualMm: 6, status: 'PASSED' });

    const largerLongitudinal = checkColumnGravityRestraint(checkInput(cage({ tieDiaMm: 8, barDiaMm: 36 })));
    expect(largerLongitudinal.status).toBe('FAILED');
    expect(largerLongitudinal.tieDiameter).toEqual({ minimumMm: 9, actualMm: 8, status: 'FAILED' });

    const narrowSection = checkColumnGravityRestraint(checkInput(cage({ widthMm: 190, depthMm: 330, barDiaMm: 20, totalBarCount: 4 })));
    expect(narrowSection.pitch).toMatchObject({ limitMm: 190, maximumActualMm: 200, status: 'FAILED' });
  });

  it('keeps missing locations and ductile geometry explicitly gated', () => {
    const input = checkInput();
    const missingStations = checkColumnGravityRestraint({ ...input, tieStationsMm: undefined });
    expect(missingStations.status).toBe('MISSING_INPUT');
    expect(missingStations.pitch).toEqual({ limitMm: 256, status: 'MISSING_INPUT' });
    expect(missingStations.barCoverage[0]).toMatchObject({ status: 'HOOP_CORNER' });
    expect(missingStations.barCoverage[0]?.longestUnrestrainedSegmentMm).toBeUndefined();

    expect(checkColumnGravityRestraint({ ...input, tieStationsMm: [50, 250, 250, 700] }).status).toBe('MISSING_INPUT');
    expect(checkColumnGravityRestraint({ ...input, basis: 'DUCTILE' })).toMatchObject({
      status: 'UNSUPPORTED', hookAnchorage: 'UNSUPPORTED', ductileConfinement: 'UNSUPPORTED',
    });
    expect(checkColumnGravityRestraint({ ...input, basis: 'UNREVIEWED' }).status).toBe('MISSING_INPUT');
  });
});
