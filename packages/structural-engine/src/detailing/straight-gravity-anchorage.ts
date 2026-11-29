import { STEEL_FY_MPA } from '../assembly/canonical-frame-assembler.js';
import { is456DeformedBondStressMPa } from '../codes/indian-code-rules.js';
import type { PhysicalBeam, PhysicalColumn } from '../types/physical-structural-model.js';

const geometryToleranceMm = 1e-7;
const orthogonalityTolerance = 1e-10;

export const STRAIGHT_GRAVITY_ANCHORAGE_RULE = {
  standard: 'IS 456:2000',
  clauses: ['26.2.1', '26.2.1.1', '26.2.2.1(a)', '26.2.2.2'],
  reference: 'https://law.resource.org/pub/in/bis/S03/is.456.2000.pdf',
  amendment6: 'https://services.bis.gov.in/tmp/CED19013804_03062024_1.pdf',
} as const;

export interface StraightGravityAnchorageReview {
  readonly reference: string;
  readonly standard: typeof STRAIGHT_GRAVITY_ANCHORAGE_RULE.standard | 'OTHER';
  readonly designBasis: 'ORDINARY_GRAVITY_LIMIT_STATE' | 'OTHER';
  readonly connection: 'MONOLITHIC_AT_CRITICAL_SUPPORT_FACE' | 'OTHER';
  readonly barType: 'UNCOATED_UNBUNDLED_IS1786' | 'OTHER';
  /** Design-load stress magnitude at the support face in the bar being checked. */
  readonly stress: { readonly state: 'TENSION' | 'COMPRESSION'; readonly magnitudeMPa: number };
  /** Reviewed minimum clearances from steel to the concrete boundary of the support. */
  readonly coverMm: {
    readonly farEnd: number;
    readonly sides: number;
    readonly top: number;
    readonly bottom: number;
  };
}

export interface GravityBeamAnchorageInput {
  readonly beam: Pick<PhysicalBeam, 'physicalMemberId' | 'startPointMm' | 'endPointMm' |
    'topElevationMm' | 'widthMm' | 'depthMm' | 'steelGrade'>;
  readonly end: 'START' | 'END';
  readonly column?: Pick<PhysicalColumn, 'physicalMemberId' | 'centerXMm' | 'centerYMm' |
    'widthMm' | 'depthMm' | 'rotationDeg' | 'baseElevationMm' | 'topElevationMm' | 'concreteGrade'>;
  readonly method: 'STRAIGHT' | 'HOOK' | 'LAP' | 'COUPLER';
  readonly bar: {
    readonly diameterMm: number;
    /** Across the beam section, measured from the side opposite the +90° normal to START→END in canonical XY. */
    readonly sectionXMm: number;
    /** Vertical coordinate of the bar centre above the physical beam soffit. */
    readonly sectionYMm: number;
    /** Explicit straight length past the support face. If omitted, the check proposes the required length. */
    readonly providedLengthMm?: number;
  };
  readonly review?: StraightGravityAnchorageReview;
}

interface BarPointMm {
  readonly xMm: number;
  readonly yMm: number;
  readonly zMm: number;
}

interface AnchorageLengths {
  readonly bondStressMPa: number;
  readonly requiredLengthMm: number;
  readonly availableLengthMm: number;
  readonly providedLengthMm: number;
}

export type GravityBeamAnchorageResult = {
  readonly beamPhysicalMemberId: string;
  readonly columnPhysicalMemberId?: string;
  readonly end: GravityBeamAnchorageInput['end'];
  readonly reviewReference?: string;
  readonly rule: typeof STRAIGHT_GRAVITY_ANCHORAGE_RULE;
} & (
  | ({ readonly status: 'PASSED'; readonly path: {
    readonly startMm: BarPointMm;
    readonly endMm: BarPointMm;
  } } & AnchorageLengths)
  | ({ readonly status: 'FAILED'; readonly reason: string } & Partial<AnchorageLengths>)
  | { readonly status: 'MISSING_INPUT' | 'UNSUPPORTED'; readonly reason: string }
);

export function isStraightGravityAnchorageReview(value: unknown): value is StraightGravityAnchorageReview {
  if (typeof value !== 'object' || value === null) return false;
  const { reference, standard, designBasis, connection, barType, stress, coverMm } = value as Partial<StraightGravityAnchorageReview>;
  return typeof reference === 'string' && reference.trim().length > 0 &&
    (standard === STRAIGHT_GRAVITY_ANCHORAGE_RULE.standard || standard === 'OTHER') &&
    (designBasis === 'ORDINARY_GRAVITY_LIMIT_STATE' || designBasis === 'OTHER') &&
    (connection === 'MONOLITHIC_AT_CRITICAL_SUPPORT_FACE' || connection === 'OTHER') &&
    (barType === 'UNCOATED_UNBUNDLED_IS1786' || barType === 'OTHER') &&
    stress != null && (stress.state === 'TENSION' || stress.state === 'COMPRESSION') &&
    Number.isFinite(stress.magnitudeMPa) && stress.magnitudeMPa > 0 && coverMm != null &&
    [coverMm.farEnd, coverMm.sides, coverMm.top, coverMm.bottom].every(value => Number.isFinite(value) && value >= 0);
}

/** Checks one bar at one beam end. A pass applies to the returned straight embedment segment only. */
export function checkStraightGravityBeamAnchorage(input: GravityBeamAnchorageInput): GravityBeamAnchorageResult {
  const { beam, end, column, method, bar, review } = input;
  const identity = {
    beamPhysicalMemberId: beam.physicalMemberId,
    columnPhysicalMemberId: column?.physicalMemberId,
    end,
    reviewReference: review?.reference,
    rule: STRAIGHT_GRAVITY_ANCHORAGE_RULE,
  };
  if (method !== 'STRAIGHT') {
    return { ...identity, status: 'UNSUPPORTED', reason: `${method} anchorage geometry requires a separate verified method.` };
  }
  if (!column || !isStraightGravityAnchorageReview(review)) {
    return { ...identity, status: 'MISSING_INPUT', reason: 'A physical support column and reviewed cover, stress, material and connection inputs are required.' };
  }
  if (review.standard !== STRAIGHT_GRAVITY_ANCHORAGE_RULE.standard || review.designBasis !== 'ORDINARY_GRAVITY_LIMIT_STATE' ||
      review.connection !== 'MONOLITHIC_AT_CRITICAL_SUPPORT_FACE' || review.barType !== 'UNCOATED_UNBUNDLED_IS1786') {
    return { ...identity, status: 'UNSUPPORTED', reason: 'The method covers ordinary gravity limit-state development of an uncoated, unbundled IS 1786 bar at a monolithic support face.' };
  }

  const { stress, coverMm } = review;
  const yieldStressMPa = STEEL_FY_MPA[beam.steelGrade];
  const tensileBondStressMPa = is456DeformedBondStressMPa(column.concreteGrade);
  if (!Number.isFinite(yieldStressMPa) || !Number.isFinite(tensileBondStressMPa)) {
    return { ...identity, status: 'UNSUPPORTED', reason: 'The beam steel grade or support concrete grade is outside the implemented material data.' };
  }
  if (stress.magnitudeMPa > 0.87 * yieldStressMPa) {
    return { ...identity, status: 'FAILED', reason: 'The reviewed design bar stress exceeds the steel design strength.' };
  }

  const coordinates = [beam.startPointMm.x, beam.startPointMm.y, beam.endPointMm.x, beam.endPointMm.y,
    beam.topElevationMm, column.centerXMm, column.centerYMm, column.rotationDeg,
    column.baseElevationMm, column.topElevationMm, bar.sectionXMm, bar.sectionYMm];
  const dimensions = [beam.widthMm, beam.depthMm, column.widthMm, column.depthMm, bar.diameterMm];
  const beamDx = beam.endPointMm.x - beam.startPointMm.x;
  const beamDy = beam.endPointMm.y - beam.startPointMm.y;
  const beamLengthMm = Math.hypot(beamDx, beamDy);
  if (!coordinates.every(Number.isFinite) || !dimensions.every(value => Number.isFinite(value) && value > 0) ||
      !Number.isFinite(beamLengthMm) || beamLengthMm <= geometryToleranceMm || column.topElevationMm <= column.baseElevationMm ||
      (end !== 'START' && end !== 'END') ||
      (bar.providedLengthMm !== undefined && (!Number.isFinite(bar.providedLengthMm) || bar.providedLengthMm <= 0))) {
    return { ...identity, status: 'MISSING_INPUT', reason: 'Provide finite physical member geometry, positive dimensions and a valid bar position and length.' };
  }

  const radiusMm = bar.diameterMm / 2;
  if (bar.sectionXMm < radiusMm || beam.widthMm - bar.sectionXMm < radiusMm ||
      bar.sectionYMm < radiusMm || beam.depthMm - bar.sectionYMm < radiusMm) {
    return { ...identity, status: 'FAILED', reason: 'The bar cross-section lies outside the beam concrete.' };
  }

  const axisX = beamDx / beamLengthMm;
  const axisY = beamDy / beamLengthMm;
  const angleRad = (column.rotationDeg % 360) * Math.PI / 180;
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  const alignmentWithWidth = axisX * cos + axisY * sin;
  const alignmentWithDepth = -axisX * sin + axisY * cos;
  if (Math.min(Math.abs(alignmentWithWidth), Math.abs(alignmentWithDepth)) > orthogonalityTolerance) {
    return { ...identity, status: 'UNSUPPORTED', reason: 'Straight anchorage is verified for beams normal to a rectangular column face.' };
  }

  const alongWidth = Math.abs(alignmentWithWidth) > Math.abs(alignmentWithDepth);
  const supportThicknessMm = alongWidth ? column.widthMm : column.depthMm;
  const supportHalfSideMm = (alongWidth ? column.depthMm : column.widthMm) / 2;
  const beamEnd = end === 'END' ? beam.endPointMm : beam.startPointMm;
  const direction = end === 'END' ? 1 : -1;
  const barSideOffsetMm = bar.sectionXMm - beam.widthMm / 2;
  const relativeX = beamEnd.x - column.centerXMm;
  const relativeY = beamEnd.y - column.centerYMm;
  const beamEndAlongMm = direction * (relativeX * axisX + relativeY * axisY);
  const beamEndAcrossMm = -relativeX * axisY + relativeY * axisX;
  const entryDistanceMm = beamEndAlongMm + supportThicknessMm / 2;
  if (entryDistanceMm < -geometryToleranceMm || entryDistanceMm > supportThicknessMm + geometryToleranceMm ||
      Math.abs(beamEndAcrossMm) > supportHalfSideMm + geometryToleranceMm ||
      entryDistanceMm >= beamLengthMm - geometryToleranceMm) {
    return { ...identity, status: 'FAILED', reason: 'The physical beam end does not approach and join the selected column face.' };
  }

  const bondStressMPa = stress.state === 'COMPRESSION' ? 1.25 * tensileBondStressMPa : tensileBondStressMPa;
  const requiredLengthMm = bar.diameterMm * stress.magnitudeMPa / (4 * bondStressMPa);
  const providedLengthMm = bar.providedLengthMm ?? requiredLengthMm;
  const zMm = beam.topElevationMm - beam.depthMm + bar.sectionYMm;
  const sideClearanceMm = supportHalfSideMm - Math.abs(beamEndAcrossMm + barSideOffsetMm) - radiusMm;
  if (sideClearanceMm + geometryToleranceMm < coverMm.sides ||
      column.topElevationMm - zMm - radiusMm + geometryToleranceMm < coverMm.top ||
      zMm - column.baseElevationMm - radiusMm + geometryToleranceMm < coverMm.bottom) {
    return { ...identity, status: 'FAILED', reason: 'The bar cannot enter the support with the reviewed side or vertical cover.',
      bondStressMPa, requiredLengthMm, providedLengthMm, availableLengthMm: 0 };
  }

  // A perpendicular straight cut has no radial projection toward the far face.
  const availableLengthMm = Math.max(0, supportThicknessMm - coverMm.farEnd);
  const lengths = { bondStressMPa, requiredLengthMm, availableLengthMm, providedLengthMm };
  if (requiredLengthMm > availableLengthMm) {
    return { ...identity, ...lengths, status: 'FAILED', reason: 'The available straight length is shorter than the required development length.' };
  }
  if (providedLengthMm < requiredLengthMm || providedLengthMm > availableLengthMm) {
    return { ...identity, ...lengths, status: 'FAILED', reason: 'The specified straight bar length does not meet development length and far-face cover together.' };
  }

  const startMm = {
    xMm: beamEnd.x - direction * entryDistanceMm * axisX - barSideOffsetMm * axisY,
    yMm: beamEnd.y - direction * entryDistanceMm * axisY + barSideOffsetMm * axisX,
    zMm,
  };
  const endMm = {
    xMm: startMm.xMm + direction * providedLengthMm * axisX,
    yMm: startMm.yMm + direction * providedLengthMm * axisY,
    zMm,
  };
  return { ...identity, ...lengths, status: 'PASSED', path: { startMm, endMm } };
}
