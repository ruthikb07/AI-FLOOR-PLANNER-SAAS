import type { PhysicalColumn } from '../types/physical-structural-model.js';

const geometryToleranceMm = 1e-7;
const parallelToleranceSquared = 1e-24;

interface PointMm {
  readonly xMm: number;
  readonly yMm: number;
  readonly zMm: number;
}

export type JointBarPath = {
  readonly barId: string;
  readonly physicalMemberId: string;
} & (
  | { readonly kind: 'STRAIGHT'; readonly startMm: PointMm; readonly endMm: PointMm; readonly diameterMm: number }
  | { readonly kind: 'BEND' | 'HOOK' | 'LAP' | 'COUPLER' | 'OTHER' }
);

export interface IntentionalJointBarContact {
  readonly firstBarId: string;
  readonly secondBarId: string;
  readonly reference: string;
}

export interface JointBarClearanceReview {
  readonly reference: string;
  readonly minimumClearanceMm: number;
  readonly physicalMemberIds: readonly string[];
  readonly intentionalContacts?: readonly IntentionalJointBarContact[];
}

export interface JointBarClearanceInput {
  readonly joint: {
    readonly column: Pick<PhysicalColumn, 'physicalMemberId' | 'centerXMm' | 'centerYMm' |
      'widthMm' | 'depthMm' | 'rotationDeg' | 'baseElevationMm' | 'topElevationMm'>;
    readonly bottomElevationMm: number;
    readonly topElevationMm: number;
  };
  /** Canonical centreline segments clipped to the reviewed column-joint bounds. */
  readonly barPaths: readonly JointBarPath[];
  readonly review?: JointBarClearanceReview;
}

type PairStatus = 'CLEAR' | 'OVERLAP' | 'INSUFFICIENT_CLEARANCE' | 'UNREVIEWED_CONTACT' |
  'INTENTIONAL_CONTACT' | 'POTENTIAL_INTERFERENCE';

export interface JointBarClearancePair {
  readonly firstBarId: string;
  readonly secondBarId: string;
  readonly status: PairStatus;
  /** Separation between the solid bars. An intersection has zero separation. */
  readonly clearanceMm: number;
  readonly clearanceEvidence: 'EXACT' | 'LOWER_BOUND';
  readonly contactReviewReference?: string;
}

export interface JointBarClearanceResult {
  readonly columnPhysicalMemberId: string;
  readonly status: 'PASSED' | 'FAILED' | 'MISSING_INPUT' | 'UNSUPPORTED';
  readonly reviewReference?: string;
  readonly reason?: string;
  readonly pairs: readonly JointBarClearancePair[];
  readonly unsupportedBarIds: readonly string[];
}

interface Cylinder {
  readonly barId: string;
  readonly start: VectorMm;
  readonly end: VectorMm;
  readonly direction: VectorMm;
  readonly lengthMm: number;
  readonly radiusMm: number;
}

type VectorMm = readonly [number, number, number];

const vector = ({ xMm, yMm, zMm }: PointMm): VectorMm => [xMm, yMm, zMm];
const subtract = (a: VectorMm, b: VectorMm): VectorMm => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: VectorMm, b: VectorMm): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: VectorMm): number => Math.hypot(...a);
const cross = (a: VectorMm, b: VectorMm): VectorMm => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0],
];

function pointAt(cylinder: Cylinder, distanceMm: number): VectorMm {
  const { start, direction } = cylinder;
  return [start[0] + direction[0] * distanceMm, start[1] + direction[1] * distanceMm, start[2] + direction[2] * distanceMm];
}

function nearestAxisPoint(cylinder: Cylinder, point: VectorMm): VectorMm {
  const distance = dot(subtract(point, cylinder.start), cylinder.direction);
  return pointAt(cylinder, Math.max(0, Math.min(cylinder.lengthMm, distance)));
}

function cylinderContainsInterior(cylinder: Cylinder, point: VectorMm): boolean {
  const relative = subtract(point, cylinder.start);
  const distance = dot(relative, cylinder.direction);
  return distance > geometryToleranceMm && distance < cylinder.lengthMm - geometryToleranceMm &&
    norm(cross(relative, cylinder.direction)) < cylinder.radiusMm - geometryToleranceMm;
}

type Separation = { gapMm: number; evidence: JointBarClearancePair['clearanceEvidence']; provenOverlap?: true };

function determineSeparation(first: Cylinder, second: Cylinder): Separation {
  const directionsCross = cross(first.direction, second.direction);
  const sineSquared = dot(directionsCross, directionsCross);
  const startOffset = subtract(second.start, first.start);
  const radiiMm = first.radiusMm + second.radiusMm;

  if (sineSquared <= parallelToleranceSquared) {
    // For parallel flat-ended cylinders, the axial intervals and transverse discs are independent.
    const secondStartMm = dot(startOffset, first.direction);
    const secondEndMm = dot(subtract(second.end, first.start), first.direction);
    const axialGapMm = Math.max(-Math.max(secondStartMm, secondEndMm), Math.min(secondStartMm, secondEndMm) - first.lengthMm);
    const radialGapMm = norm(cross(startOffset, first.direction)) - radiiMm;
    const gapMm = Math.max(axialGapMm, radialGapMm) <= 0
      ? Math.max(axialGapMm, radialGapMm)
      : Math.hypot(Math.max(0, axialGapMm), Math.max(0, radialGapMm));
    return { gapMm, evidence: 'EXACT' };
  }

  const firstDistanceMm = dot(cross(startOffset, second.direction), directionsCross) / sineSquared;
  const secondDistanceMm = dot(cross(startOffset, first.direction), directionsCross) / sineSquared;
  if (firstDistanceMm > geometryToleranceMm && firstDistanceMm < first.lengthMm - geometryToleranceMm &&
      secondDistanceMm > geometryToleranceMm && secondDistanceMm < second.lengthMm - geometryToleranceMm) {
    // The common perpendicular is radial to both cylinders, and both witnesses lie between the end caps.
    const axisDistanceMm = norm(subtract(pointAt(first, firstDistanceMm), pointAt(second, secondDistanceMm)));
    return { gapMm: axisDistanceMm - radiiMm, evidence: 'EXACT' };
  }

  const endpointPairs: readonly (readonly [VectorMm, VectorMm])[] = [
    [first.start, nearestAxisPoint(second, first.start)],
    [first.end, nearestAxisPoint(second, first.end)],
    [nearestAxisPoint(first, second.start), second.start],
    [nearestAxisPoint(first, second.end), second.end],
  ];
  // A centreline point inside the other solid proves overlap even when that point is on its own end cap.
  if (endpointPairs.some(([a, b]) => cylinderContainsInterior(second, a) || cylinderContainsInterior(first, b))) {
    return { gapMm: 0, evidence: 'EXACT', provenOverlap: true };
  }
  // Capsules enclose the flat-ended cylinders, so their separation is a conservative lower bound near a cap.
  const candidates = endpointPairs.map(([a, b]) => norm(subtract(a, b)));
  // An interior line minimum within the numerical cap tolerance is valid for the lower bound as well.
  if (firstDistanceMm >= 0 && firstDistanceMm <= first.lengthMm && secondDistanceMm >= 0 && secondDistanceMm <= second.lengthMm) {
    candidates.push(norm(subtract(pointAt(first, firstDistanceMm), pointAt(second, secondDistanceMm))));
  }
  return { gapMm: Math.min(...candidates) - radiiMm, evidence: 'LOWER_BOUND' };
}

function contactKey(firstBarId: string, secondBarId: string): string {
  return JSON.stringify([firstBarId, secondBarId].sort());
}

function evaluatePair(first: Cylinder, second: Cylinder, minimumClearanceMm: number,
  contactReference: string | undefined): JointBarClearancePair {
  const { gapMm, evidence, provenOverlap } = determineSeparation(first, second);
  const identity = { firstBarId: first.barId, secondBarId: second.barId, clearanceMm: Math.max(0, gapMm), clearanceEvidence: evidence };
  if (evidence === 'LOWER_BOUND') {
    const provenClear = gapMm > geometryToleranceMm && gapMm >= minimumClearanceMm;
    return { ...identity, status: provenClear ? 'CLEAR' : 'POTENTIAL_INTERFERENCE' };
  }
  if (provenOverlap || gapMm < -geometryToleranceMm) return { ...identity, status: 'OVERLAP' };
  if (gapMm < 0) return { ...identity, status: 'POTENTIAL_INTERFERENCE' };
  if (gapMm <= geometryToleranceMm) {
    return contactReference
      ? { ...identity, status: 'INTENTIONAL_CONTACT', contactReviewReference: contactReference }
      : { ...identity, status: 'UNREVIEWED_CONTACT' };
  }
  return { ...identity, status: gapMm >= minimumClearanceMm ? 'CLEAR' : 'INSUFFICIENT_CLEARANCE' };
}

function nonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isJointBarClearanceReview(value: unknown): value is JointBarClearanceReview {
  if (typeof value !== 'object' || value === null) return false;
  const { reference, minimumClearanceMm, physicalMemberIds, intentionalContacts } = value as Partial<JointBarClearanceReview>;
  return nonemptyString(reference) && typeof minimumClearanceMm === 'number' &&
    Number.isFinite(minimumClearanceMm) && minimumClearanceMm >= 0 && Array.isArray(physicalMemberIds) &&
    physicalMemberIds.length >= 2 && physicalMemberIds.every(nonemptyString) &&
    new Set(physicalMemberIds).size === physicalMemberIds.length && (intentionalContacts === undefined ||
      (Array.isArray(intentionalContacts) && intentionalContacts.every(contact => contact != null &&
        nonemptyString(contact.firstBarId) && nonemptyString(contact.secondBarId) &&
        contact.firstBarId !== contact.secondBarId && nonemptyString(contact.reference))));
}

/** Checks reviewed straight bars and reports the finite-cylinder pair evidence for a single physical joint. */
export function checkJointBarClearance(input: JointBarClearanceInput): JointBarClearanceResult {
  const { joint, barPaths, review } = input;
  const { column, bottomElevationMm, topElevationMm } = joint;
  const base = { columnPhysicalMemberId: column.physicalMemberId, reviewReference: review?.reference, pairs: [], unsupportedBarIds: [] };
  if (!isJointBarClearanceReview(review) || !review.physicalMemberIds.includes(column.physicalMemberId)) {
    return { ...base, status: 'MISSING_INPUT', reason: 'Provide a joint review identifying the physical column, connected members and required clear spacing.' };
  }
  if (![column.centerXMm, column.centerYMm, column.rotationDeg, column.widthMm, column.depthMm,
    column.baseElevationMm, column.topElevationMm, bottomElevationMm, topElevationMm].every(Number.isFinite) ||
    column.widthMm <= 0 || column.depthMm <= 0 || topElevationMm <= bottomElevationMm ||
    bottomElevationMm < column.baseElevationMm || topElevationMm > column.topElevationMm) {
    return { ...base, status: 'MISSING_INPUT', reason: 'Provide a valid reviewed joint elevation band within the canonical column.' };
  }

  const barIds = new Set<string>();
  const expectedMembers = new Set(review.physicalMemberIds);
  const coveredMembers = new Set<string>();
  const cylinders: Cylinder[] = [];
  const unsupportedBarIds: string[] = [];
  const rotation = (column.rotationDeg % 360) * Math.PI / 180;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const insideJoint = (point: PointMm): boolean => {
    const dx = point.xMm - column.centerXMm;
    const dy = point.yMm - column.centerYMm;
    return Math.abs(dx * cos + dy * sin) <= column.widthMm / 2 + geometryToleranceMm &&
      Math.abs(-dx * sin + dy * cos) <= column.depthMm / 2 + geometryToleranceMm &&
      point.zMm >= bottomElevationMm - geometryToleranceMm && point.zMm <= topElevationMm + geometryToleranceMm;
  };

  for (const bar of barPaths) {
    if (!nonemptyString(bar.barId) || barIds.has(bar.barId) || !expectedMembers.has(bar.physicalMemberId)) {
      return { ...base, status: 'MISSING_INPUT', reason: 'Bar IDs must be unique and each bar must belong to a member covered by the joint review.' };
    }
    barIds.add(bar.barId);
    coveredMembers.add(bar.physicalMemberId);
    if (bar.kind !== 'STRAIGHT') {
      unsupportedBarIds.push(bar.barId);
      continue;
    }
    if (!bar.startMm || !bar.endMm || !insideJoint(bar.startMm) || !insideJoint(bar.endMm) ||
      !Number.isFinite(bar.diameterMm) || bar.diameterMm <= 0) {
      return { ...base, status: 'MISSING_INPUT', reason: `Bar ${bar.barId} requires a valid diameter and endpoints within the reviewed joint.` };
    }
    const start = vector(bar.startMm);
    const end = vector(bar.endMm);
    const delta = subtract(end, start);
    const lengthMm = norm(delta);
    if (!Number.isFinite(lengthMm) || lengthMm <= geometryToleranceMm) {
      return { ...base, status: 'MISSING_INPUT', reason: `Bar ${bar.barId} requires a positive straight segment length.` };
    }
    const direction: VectorMm = [delta[0] / lengthMm, delta[1] / lengthMm, delta[2] / lengthMm];
    cylinders.push({ barId: bar.barId, start, end, direction, lengthMm, radiusMm: bar.diameterMm / 2 });
  }
  if (coveredMembers.size !== expectedMembers.size) {
    return { ...base, status: 'MISSING_INPUT', reason: 'Provide joint reinforcement paths for each reviewed physical member.' };
  }

  const contactReferences = new Map<string, string>();
  for (const contact of review.intentionalContacts ?? []) {
    const key = contactKey(contact.firstBarId, contact.secondBarId);
    if (!barIds.has(contact.firstBarId) || !barIds.has(contact.secondBarId) || contactReferences.has(key)) {
      return { ...base, status: 'MISSING_INPUT', reason: 'Each reviewed contact must identify one unique pair of joint bars.' };
    }
    contactReferences.set(key, contact.reference);
  }

  const pairs = cylinders.flatMap((first, index) => cylinders.slice(index + 1).map(second => evaluatePair(first, second,
    review.minimumClearanceMm, contactReferences.get(contactKey(first.barId, second.barId)))));
  const result = { ...base, pairs, unsupportedBarIds };
  if (pairs.some(pair => pair.status === 'OVERLAP' || pair.status === 'UNREVIEWED_CONTACT' || pair.status === 'INSUFFICIENT_CLEARANCE')) {
    return { ...result, status: 'FAILED', reason: 'Joint bar overlap, unreviewed contact or inadequate clear spacing is confirmed.' };
  }
  if (unsupportedBarIds.length > 0 || pairs.some(pair => pair.status === 'POTENTIAL_INTERFERENCE')) {
    return { ...result, status: 'UNSUPPORTED', reason: 'Some joint paths or end-cap separations require additional geometric verification.' };
  }
  return { ...result, status: 'PASSED' };
}
