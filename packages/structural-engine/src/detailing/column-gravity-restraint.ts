import type { ColumnPerimeterBarLayout, columnCrossTiePairs } from '../rcc/column-perimeter-layout.js';

const geometryToleranceMm = 1e-7;

export const COLUMN_GRAVITY_RESTRAINT_RULE = {
  standard: 'IS 456:2000',
  clauses: ['26.5.3.2(a)', '26.5.3.2(b)', '26.5.3.2(c)(1)', '26.5.3.2(c)(2)'],
  applicableCorrection: 'Amendment No. 1 (June 2001), clause 26.5.3.2(c)(2)',
  reference: 'https://law.resource.org/pub/in/bis/S03/is.456.2000.pdf',
} as const;

type HoopFace = 'LEFT' | 'RIGHT' | 'BOTTOM' | 'TOP';
type CrossTie = ReturnType<typeof columnCrossTiePairs>[number];

export interface ColumnGravityRestraintInput {
  readonly basis: 'ORDINARY_GRAVITY' | 'DUCTILE' | 'UNREVIEWED';
  readonly layout: ColumnPerimeterBarLayout;
  readonly clearHeightMm: number;
  /** Rectangular hoop straight-leg centreline bounds in column-local coordinates. */
  readonly outerHoop: { readonly minXMm: number; readonly maxXMm: number; readonly minYMm: number; readonly maxYMm: number };
  readonly crossTies: readonly CrossTie[];
  /** Actual ordered tie-centre elevations measured from the column base. All listed ties recur at each station. */
  readonly tieStationsMm?: readonly number[];
}

export interface ColumnBarRestraintCoverage {
  readonly barIndex: number;
  readonly hoopFaces: readonly HoopFace[];
  readonly matchingCrossTieAxes: readonly CrossTie['axis'][];
  readonly status: 'HOOP_CORNER' | 'HOOP_AND_CROSS_TIE' | 'HOOP_FACE_ONLY' | 'UNRESTRAINED';
  /** Largest distance between preliminary geometric restraint locations, including intervals to each end. */
  readonly longestUnrestrainedSegmentMm?: number;
}

export interface ColumnGravityRestraintResult {
  readonly status: 'PRELIMINARY_GEOMETRY_PASSED' | 'FAILED' | 'MISSING_INPUT' | 'UNSUPPORTED';
  readonly rule: typeof COLUMN_GRAVITY_RESTRAINT_RULE;
  readonly barCoverage: readonly ColumnBarRestraintCoverage[];
  readonly pitch?: {
    readonly limitMm: number;
    readonly maximumActualMm?: number;
    readonly bottomEndDistanceMm?: number;
    readonly topEndDistanceMm?: number;
    readonly status: 'PASSED' | 'FAILED' | 'MISSING_INPUT';
  };
  readonly tieDiameter?: { readonly minimumMm: number; readonly actualMm: number; readonly status: 'PASSED' | 'FAILED' };
  readonly hookAnchorage: 'UNSUPPORTED';
  readonly endRestraint: 'NOT_VERIFIED';
  readonly ductileConfinement: 'UNSUPPORTED';
  readonly issues: readonly string[];
}

function tiePitch(input: ColumnGravityRestraintInput, limitMm: number): NonNullable<ColumnGravityRestraintResult['pitch']> {
  const { tieStationsMm: stations, clearHeightMm } = input;
  if (!stations || stations.length < 2 || stations.some((station, index) =>
    !Number.isFinite(station) || station < 0 || station > clearHeightMm || (index > 0 && station <= stations[index - 1]!))) {
    return { limitMm, status: 'MISSING_INPUT' };
  }
  const maximumActualMm = stations.slice(1).reduce((max, station, index) => Math.max(max, station - stations[index]!), 0);
  return {
    limitMm,
    maximumActualMm,
    bottomEndDistanceMm: stations[0],
    topEndDistanceMm: clearHeightMm - stations[stations.length - 1]!,
    status: maximumActualMm > limitMm ? 'FAILED' : 'PASSED',
  };
}

/** Checks the straight-leg geometry of a single-layer rectangular column cage and reports ordinary tie limits. */
export function checkColumnGravityRestraint(input: ColumnGravityRestraintInput): ColumnGravityRestraintResult {
  const { layout, outerHoop, crossTies, clearHeightMm, basis } = input;
  const { widthMm, depthMm, clearCoverMm, tieDiaMm, bars } = layout;
  const { minXMm, maxXMm, minYMm, maxYMm } = outerHoop;
  const base = { rule: COLUMN_GRAVITY_RESTRAINT_RULE, hookAnchorage: 'UNSUPPORTED', endRestraint: 'NOT_VERIFIED',
    ductileConfinement: 'UNSUPPORTED', barCoverage: [] } as const;
  if (![widthMm, depthMm, tieDiaMm, clearHeightMm].every(value => Number.isFinite(value) && value > 0) ||
      ![clearCoverMm, minXMm, maxXMm, minYMm, maxYMm].every(Number.isFinite) || clearCoverMm < 0 ||
      minXMm >= maxXMm || minYMm >= maxYMm || bars.length < 4 || bars.length !== layout.uniqueBarCount ||
      !bars.every(bar => Number.isInteger(bar.barIndex) && bar.barIndex >= 0 && [bar.xMm, bar.yMm, bar.diaMm].every(Number.isFinite) && bar.diaMm > 0) ||
      new Set(bars.map(bar => bar.barIndex)).size !== bars.length) {
    return { ...base, status: 'MISSING_INPUT', issues: ['Provide a rectangular hoop, actual perimeter bars and positive physical member dimensions.'] };
  }

  const hoopMinimumCoverMm = Math.min(minXMm, widthMm - maxXMm, minYMm, depthMm - maxYMm) - tieDiaMm / 2;
  const maxLongitudinalDiaMm = Math.max(...bars.map(bar => bar.diaMm));
  const minLongitudinalDiaMm = Math.min(...bars.map(bar => bar.diaMm));
  // The published correction to clause 26.5.3.2(c)(2) sets the minimum at 6 mm.
  const minimumTieDiaMm = Math.max(6, maxLongitudinalDiaMm / 4);
  const tieDiameter = { minimumMm: minimumTieDiaMm, actualMm: tieDiaMm, status: tieDiaMm >= minimumTieDiaMm ? 'PASSED' : 'FAILED' } as const;
  const pitch = tiePitch(input, Math.min(widthMm, depthMm, 16 * minLongitudinalDiaMm, 300));
  const barByIndex = new Map(bars.map(bar => [bar.barIndex, bar]));
  const axesByBarIndex = new Map<number, Set<CrossTie['axis']>>();
  const geometryIssues: string[] = [];
  if (hoopMinimumCoverMm + geometryToleranceMm < clearCoverMm) geometryIssues.push('The outer hoop extends beyond the specified cover.');
  if (new Set(bars.map(bar => `${bar.xMm},${bar.yMm}`)).size !== bars.length) geometryIssues.push('Longitudinal bar centres are duplicated.');
  for (const tie of crossTies) {
    const first = barByIndex.get(tie.firstBarIndex);
    const second = barByIndex.get(tie.secondBarIndex);
    const alongWidth = tie.axis === 'WIDTH';
    const expectedFaces = alongWidth ? ['LEFT_FACE', 'RIGHT_FACE'] : ['BOTTOM_FACE', 'TOP_FACE'];
    const outerDistance = alongWidth ? maxXMm - minXMm : maxYMm - minYMm;
    if (!first || !second || (tie.axis !== 'WIDTH' && tie.axis !== 'DEPTH') || !Number.isFinite(tie.straightMm) ||
        Math.abs(tie.straightMm - outerDistance) > geometryToleranceMm || first.locationRole === second.locationRole ||
        !expectedFaces.includes(first.locationRole) || !expectedFaces.includes(second.locationRole) ||
        Math.abs(alongWidth ? first.yMm - second.yMm : first.xMm - second.xMm) > geometryToleranceMm) {
      geometryIssues.push(`Cross-tie ${tie.firstBarIndex}–${tie.secondBarIndex} does not span a matching opposite pair.`);
      continue;
    }
    for (const index of [first.barIndex, second.barIndex]) {
      const axes = axesByBarIndex.get(index) ?? new Set<CrossTie['axis']>();
      if (axes.has(tie.axis)) geometryIssues.push(`Bar ${index} repeats a cross-tie on the same axis.`);
      axes.add(tie.axis);
      axesByBarIndex.set(index, axes);
    }
  }

  const preliminaryLongestMm = pitch.maximumActualMm === undefined ? undefined :
    Math.max(pitch.maximumActualMm, pitch.bottomEndDistanceMm!, pitch.topEndDistanceMm!);
  const coveredCorners = new Set<string>();
  const coverageIssues: string[] = [];
  const barCoverage: ColumnBarRestraintCoverage[] = bars.map(bar => {
    const contactDistance = (bar.diaMm + tieDiaMm) / 2;
    const edgeDistances: ReadonlyArray<readonly [HoopFace, number]> = [
      ['LEFT', bar.xMm - minXMm], ['RIGHT', maxXMm - bar.xMm],
      ['BOTTOM', bar.yMm - minYMm], ['TOP', maxYMm - bar.yMm],
    ];
    if (edgeDistances.some(([, distance]) => distance < contactDistance - geometryToleranceMm)) {
      geometryIssues.push(`Bar ${bar.barIndex} extends through an outer hoop leg.`);
    }
    const hoopFaces = edgeDistances.filter(([, distance]) => Math.abs(distance - contactDistance) <= geometryToleranceMm).map(([face]) => face);
    const matchingCrossTieAxes = [...(axesByBarIndex.get(bar.barIndex) ?? [])];
    const inCorner = bar.locationRole === 'CORNER' && hoopFaces.some(face => face === 'LEFT' || face === 'RIGHT') &&
      hoopFaces.some(face => face === 'BOTTOM' || face === 'TOP');
    const onFace = hoopFaces.some(face => `${face}_FACE` === bar.locationRole);
    let status: ColumnBarRestraintCoverage['status'] = 'UNRESTRAINED';
    if (inCorner) {
      status = 'HOOP_CORNER';
      coveredCorners.add(hoopFaces.join('|'));
    } else if (onFace) {
      status = matchingCrossTieAxes.length > 0 ? 'HOOP_AND_CROSS_TIE' : 'HOOP_FACE_ONLY';
    }
    const covered = status === 'HOOP_CORNER' || status === 'HOOP_AND_CROSS_TIE';
    if (!covered) coverageIssues.push(`Bar ${bar.barIndex} has no verified corner or corresponding cross-tie geometry.`);
    return { barIndex: bar.barIndex, hoopFaces, matchingCrossTieAxes, status,
      longestUnrestrainedSegmentMm: covered ? preliminaryLongestMm : clearHeightMm };
  });

  if (coveredCorners.size !== 4) geometryIssues.push('The rectangular hoop does not enclose one bar at each distinct corner.');
  if (tieDiameter.status === 'FAILED') geometryIssues.push('Tie diameter is below the ordinary gravity minimum.');
  if (pitch.status === 'FAILED') geometryIssues.push('The actual pitch between tie stations exceeds the ordinary gravity limit.');
  const issues = [...geometryIssues, ...coverageIssues];
  if (pitch.status === 'MISSING_INPUT') issues.push('Actual ordered tie stations are required to verify pitch and end distances.');
  if (Math.max(pitch.bottomEndDistanceMm ?? 0, pitch.topEndDistanceMm ?? 0) > pitch.limitMm) {
    issues.push('A tie-to-member-end distance exceeds the internal tie pitch limit. Verify restraint at the physical end separately.');
  }
  if (basis !== 'ORDINARY_GRAVITY') issues.push('The ordinary gravity tie check does not establish the applicable ductile or unreviewed detailing basis.');
  const receipt = { ...base, barCoverage, pitch, tieDiameter, issues };
  if (geometryIssues.length > 0) return { ...receipt, status: 'FAILED' };
  if (basis === 'DUCTILE' || coverageIssues.length > 0) return { ...receipt, status: 'UNSUPPORTED' };
  if (basis !== 'ORDINARY_GRAVITY' || pitch.status === 'MISSING_INPUT') return { ...receipt, status: 'MISSING_INPUT' };
  return { ...receipt, status: 'PRELIMINARY_GEOMETRY_PASSED' };
}
