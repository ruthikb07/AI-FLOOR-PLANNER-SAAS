import { describe, expect, it } from 'vitest';
import { checkStraightGravityBeamAnchorage } from '../detailing/straight-gravity-anchorage.js';
import {
  checkJointBarClearance,
  isJointBarClearanceReview,
  type JointBarClearanceInput,
  type JointBarClearanceReview,
  type JointBarPath,
} from '../detailing/joint-bar-clearance.js';

const joint: JointBarClearanceInput['joint'] = {
  column: {
    physicalMemberId: 'COLUMN', centerXMm: 0, centerYMm: 0, widthMm: 600, depthMm: 600,
    rotationDeg: 0, baseElevationMm: 0, topElevationMm: 3000,
  },
  bottomElevationMm: 2500,
  topElevationMm: 3000,
};

const review: JointBarClearanceReview = {
  reference: 'synthetic joint path review', minimumClearanceMm: 25, physicalMemberIds: ['COLUMN', 'BEAM'],
};

const intentionalContact = { firstBarId: 'COLUMN-1', secondBarId: 'BEAM-1', reference: 'contact at bar crossing detail J-1' };

const point = (xMm: number, yMm: number, zMm: number) => ({ xMm, yMm, zMm });
const straight = (barId: string, physicalMemberId: string, startMm: ReturnType<typeof point>, endMm: ReturnType<typeof point>) =>
  ({ kind: 'STRAIGHT', barId, physicalMemberId, startMm, endMm, diameterMm: 20 } as const);
const beamBar = straight('BEAM-1', 'BEAM', point(-300, 0, 2800), point(200, 0, 2800));
const columnBar = (x: number, y: number) => straight('COLUMN-1', 'COLUMN', point(x, y, 2500), point(x, y, 3000));
const check = (barPaths: readonly JointBarPath[], jointReview: JointBarClearanceReview = review) =>
  checkJointBarClearance({ joint, barPaths, review: jointReview });

describe('reviewed joint bar coordination', () => {
  it('rejects an actual volumetric beam and column clash despite an approved contact entry', () => {
    const result = check([beamBar, columnBar(0, 15)], { ...review, intentionalContacts: [intentionalContact] });
    expect(result).toMatchObject({ status: 'FAILED', columnPhysicalMemberId: 'COLUMN', pairs: [{
      firstBarId: 'BEAM-1', secondBarId: 'COLUMN-1', status: 'OVERLAP', clearanceMm: 0, clearanceEvidence: 'EXACT',
    }] });
    expect(result.pairs[0]).not.toHaveProperty('contactReviewReference');
  });

  it('requires explicit approval for touching cylinders and measures positive clearance exactly', () => {
    const touching = [beamBar, columnBar(0, 20)];
    expect(check(touching)).toMatchObject({ status: 'FAILED', pairs: [{ status: 'UNREVIEWED_CONTACT', clearanceMm: 0 }] });
    expect(check(touching, { ...review, intentionalContacts: [intentionalContact] })).toMatchObject({
      status: 'PASSED', pairs: [{ status: 'INTENTIONAL_CONTACT', clearanceMm: 0, contactReviewReference: intentionalContact.reference }],
    });
    expect(check([beamBar, columnBar(0, 40)])).toMatchObject({
      status: 'FAILED', pairs: [{ status: 'INSUFFICIENT_CLEARANCE', clearanceMm: 20, clearanceEvidence: 'EXACT' }],
    });
    expect(check([beamBar, columnBar(0, 45)])).toMatchObject({
      status: 'PASSED', pairs: [{ status: 'CLEAR', clearanceMm: 25, clearanceEvidence: 'EXACT' }],
    });
  });

  it('checks perpendicular beam layers using vertical separation even with crossing plan projections', () => {
    const otherBeamBar = straight('BEAM-2', 'OTHER-BEAM', point(0, -200, 2850), point(0, 200, 2850));
    const result = check([beamBar, otherBeamBar, columnBar(280, 280)], {
      ...review, physicalMemberIds: ['COLUMN', 'BEAM', 'OTHER-BEAM'],
    });
    expect(result).toMatchObject({ status: 'PASSED' });
    expect(result.pairs[0]).toMatchObject({ status: 'CLEAR', clearanceMm: 30, clearanceEvidence: 'EXACT' });
  });

  it('honours finite flat caps when aligned segments are separated axially', () => {
    const first = straight('BEAM-1', 'BEAM', point(-200, 0, 2800), point(-20, 0, 2800));
    const reversedSecond = straight('COLUMN-TIE-1', 'COLUMN', point(200, 0, 2800), point(-15, 0, 2800));
    expect(check([first, reversedSecond], { ...review, minimumClearanceMm: 5 })).toMatchObject({
      status: 'PASSED', pairs: [{ status: 'CLEAR', clearanceMm: 5, clearanceEvidence: 'EXACT' }],
    });
    const shiftedSecond = { ...reversedSecond, startMm: point(200, 23, 2800), endMm: point(-16, 23, 2800) };
    expect(check([first, shiftedSecond], { ...review, minimumClearanceMm: 5 })).toMatchObject({
      status: 'PASSED', pairs: [{ status: 'CLEAR', clearanceMm: 5, clearanceEvidence: 'EXACT' }],
    });
  });

  it('proves an endpoint overlap when inside the other cylinder and preserves an ambiguous cap case', () => {
    const first = { ...beamBar, endMm: point(-5, 0, 2800) };
    expect(check([first, columnBar(0, 0)])).toMatchObject({
      status: 'FAILED', pairs: [{ status: 'OVERLAP', clearanceEvidence: 'EXACT' }],
    });
    // These capsule envelopes overlap, but the vertical bar's far-left surface is at y=12 mm at x=-5 mm.
    expect(check([first, columnBar(5, 12)], { ...review, intentionalContacts: [intentionalContact] })).toMatchObject({
      status: 'UNSUPPORTED', pairs: [{ status: 'POTENTIAL_INTERFERENCE', clearanceEvidence: 'LOWER_BOUND' }],
    });
    const distant = check([{ ...first, endMm: point(-60, 0, 2800) }, columnBar(5, 12)]);
    expect(distant).toMatchObject({ status: 'PASSED', pairs: [{ status: 'CLEAR', clearanceEvidence: 'LOWER_BOUND' }] });
    expect(distant.pairs[0]?.clearanceMm).toBeCloseTo(Math.sqrt(65 ** 2 + 12 ** 2) - 20, 10);
  });

  it('rejects unavailable geometry and records unsupported paths without erasing a confirmed clash', () => {
    expect(checkJointBarClearance({ joint, barPaths: [beamBar, columnBar(0, 0)] })).toMatchObject({ status: 'MISSING_INPUT' });
    expect(check([beamBar])).toMatchObject({ status: 'MISSING_INPUT' });
    expect(check([beamBar, { ...columnBar(0, 0), startMm: point(0, 0, 2499) }])).toMatchObject({ status: 'MISSING_INPUT' });
    expect(check([beamBar, { ...columnBar(0, 0), barId: beamBar.barId }])).toMatchObject({ status: 'MISSING_INPUT' });
    expect(check([beamBar, columnBar(0, 0)], { ...review, intentionalContacts: [intentionalContact, intentionalContact] }))
      .toMatchObject({ status: 'MISSING_INPUT' });

    const hook = { ...beamBar, barId: 'HOOK-1', kind: 'HOOK' } as const;
    expect(check([hook, columnBar(0, 0)])).toMatchObject({ status: 'UNSUPPORTED', unsupportedBarIds: ['HOOK-1'] });
    expect(check([beamBar, hook, columnBar(0, 0)])).toMatchObject({
      status: 'FAILED', unsupportedBarIds: ['HOOK-1'], pairs: [{ status: 'OVERLAP' }],
    });
    expect(isJointBarClearanceReview({ ...review, minimumClearanceMm: '25' })).toBe(false);
    expect(isJointBarClearanceReview({ ...review, physicalMemberIds: ['COLUMN', 'COLUMN'] })).toBe(false);
    expect(isJointBarClearanceReview({ ...review, intentionalContacts: [intentionalContact] })).toBe(true);
  });

  it('accepts the physical joint-face endpoint from C01 while rejecting its clash with a column bar', () => {
    const anchorage = checkStraightGravityBeamAnchorage({
      beam: { physicalMemberId: 'BEAM', startPointMm: { x: -3500, y: 0 }, endPointMm: { x: 0, y: 0 },
        widthMm: 300, depthMm: 500, topElevationMm: 3000, steelGrade: 'Fe500' },
      column: { ...joint.column, concreteGrade: 'M30' },
      end: 'END', method: 'STRAIGHT',
      bar: { diameterMm: 20, sectionXMm: 150, sectionYMm: 300 },
      review: { reference: 'synthetic gravity development review', standard: 'IS 456:2000',
        designBasis: 'ORDINARY_GRAVITY_LIMIT_STATE', connection: 'MONOLITHIC_AT_CRITICAL_SUPPORT_FACE',
        barType: 'UNCOATED_UNBUNDLED_IS1786', stress: { state: 'TENSION', magnitudeMPa: 192 },
        coverMm: { farEnd: 40, sides: 40, top: 35, bottom: 40 } },
    });
    expect(anchorage.status).toBe('PASSED');
    if (anchorage.status !== 'PASSED') throw new Error('Expected an independently fitting straight anchorage');

    expect(anchorage.path.startMm).toEqual(point(-300, 0, 2800));
    const fittedBeamBar = { ...beamBar, ...anchorage.path };
    expect(check([fittedBeamBar, columnBar(-100, 0)])).toMatchObject({ status: 'FAILED', pairs: [{ status: 'OVERLAP' }] });
  });
});
