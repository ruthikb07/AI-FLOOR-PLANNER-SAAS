import { describe, expect, it } from 'vitest';
import {
  checkStraightGravityBeamAnchorage,
  isStraightGravityAnchorageReview,
  type GravityBeamAnchorageInput,
  type StraightGravityAnchorageReview,
} from '../detailing/straight-gravity-anchorage.js';

const beam: GravityBeamAnchorageInput['beam'] = {
  physicalMemberId: 'BEAM-GRAVITY',
  startPointMm: { x: 0, y: 0 },
  endPointMm: { x: 4000, y: 0 },
  topElevationMm: 3000,
  widthMm: 300,
  depthMm: 500,
  steelGrade: 'Fe500',
};

const column: NonNullable<GravityBeamAnchorageInput['column']> = {
  physicalMemberId: 'COLUMN-GRAVITY',
  centerXMm: 4000,
  centerYMm: 0,
  widthMm: 700,
  depthMm: 300,
  rotationDeg: 0,
  baseElevationMm: 0,
  topElevationMm: 3000,
  concreteGrade: 'M30',
};

const review: StraightGravityAnchorageReview = {
  reference: 'synthetic support-face calculation',
  standard: 'IS 456:2000',
  designBasis: 'ORDINARY_GRAVITY_LIMIT_STATE',
  connection: 'MONOLITHIC_AT_CRITICAL_SUPPORT_FACE',
  barType: 'UNCOATED_UNBUNDLED_IS1786',
  stress: { state: 'TENSION', magnitudeMPa: 288 },
  coverMm: { farEnd: 45, sides: 40, top: 35, bottom: 40 },
};

const input: GravityBeamAnchorageInput = {
  beam,
  column,
  review,
  end: 'END',
  method: 'STRAIGHT',
  bar: { diameterMm: 20, sectionXMm: 100, sectionYMm: 450 },
};

describe('ordinary-gravity straight beam development at a column face', () => {
  it('derives tensile bond and the actual end segment from the support face and bar centre', () => {
    const result = checkStraightGravityBeamAnchorage(input);
    expect(result.status).toBe('PASSED');
    if (result.status !== 'PASSED') throw new Error('Expected a verified straight segment');

    // M30 plain bond = 1.5 MPa. Deformed bond = 2.4 MPa. 20 × 288 ÷ 9.6 = 600 mm.
    expect(result.bondStressMPa).toBeCloseTo(2.4, 12);
    expect(result.requiredLengthMm).toBeCloseTo(600, 10);
    expect(result.availableLengthMm).toBe(655);
    expect(result.path.startMm).toEqual({ xMm: 3650, yMm: -50, zMm: 2950 });
    expect(result.path.endMm).toEqual({ xMm: 4250, yMm: -50, zMm: 2950 });
    expect(result.reviewReference).toBe(review.reference);
  });

  it('checks compression bond and reverses the segment direction at START', () => {
    const result = checkStraightGravityBeamAnchorage({
      ...input,
      end: 'START',
      column: { ...column, centerXMm: 0, physicalMemberId: 'START-COLUMN' },
      review: { ...review, stress: { state: 'COMPRESSION', magnitudeMPa: 288 } },
      bar: { ...input.bar, providedLengthMm: 500 },
    });
    expect(result.status).toBe('PASSED');
    if (result.status !== 'PASSED') throw new Error('Expected a verified straight segment');

    // The compression factor raises bond from 2.4 to 3 MPa. 20 × 288 ÷ 12 = 480 mm.
    expect(result.bondStressMPa).toBeCloseTo(3, 12);
    expect(result.requiredLengthMm).toBeCloseTo(480, 10);
    expect(result.providedLengthMm).toBe(500);
    expect(result.path.startMm).toEqual({ xMm: 350, yMm: -50, zMm: 2950 });
    expect(result.path.endMm).toEqual({ xMm: -150, yMm: -50, zMm: 2950 });
    expect(result.columnPhysicalMemberId).toBe('START-COLUMN');
  });

  it('uses column rotation and real plan coordinates at a diagonal world orientation', () => {
    const result = checkStraightGravityBeamAnchorage({
      ...input,
      beam: { ...beam, startPointMm: { x: 100, y: 200 }, endPointMm: { x: 2500, y: 3400 } },
      column: { ...column, centerXMm: 2500, centerYMm: 3400, rotationDeg: Math.atan2(4, 3) * 180 / Math.PI },
    });
    expect(result.status).toBe('PASSED');
    if (result.status !== 'PASSED') throw new Error('Expected a verified straight segment');

    // Member direction (3/5, 4/5), near-face setback 350 mm and +90° bar offset -50 mm.
    expect(result.path.startMm).toEqual({ xMm: 2330, yMm: 3090, zMm: 2950 });
    expect(result.path.endMm.xMm).toBeCloseTo(2690, 10);
    expect(result.path.endMm.yMm).toBeCloseTo(3570, 10);
    expect(result.path.endMm.zMm).toBe(2950);
  });

  it('reports insufficient support depth for full tensile stress without supplying a path', () => {
    const result = checkStraightGravityBeamAnchorage({
      ...input,
      column: { ...column, widthMm: 300, depthMm: 700, rotationDeg: 90, concreteGrade: 'M20' },
      review: { ...review, stress: { state: 'TENSION', magnitudeMPa: 435 } },
    });
    expect(result.status).toBe('FAILED');
    if (result.status !== 'FAILED') throw new Error('Expected insufficient anchorage');

    // M20 deformed tension bond = 1.92 MPa. 20 × 435 ÷ 7.68 = 1132.8125 mm.
    expect(result.requiredLengthMm).toBeCloseTo(1132.8125, 10);
    expect(result.availableLengthMm).toBe(655);
    expect(result).not.toHaveProperty('path');
  });

  it('checks the actual proposed bar against the development and cover bounds', () => {
    const check = (providedLengthMm: number) => checkStraightGravityBeamAnchorage({
      ...input,
      bar: { ...input.bar, providedLengthMm },
    });
    expect(check(-620).status).toBe('MISSING_INPUT');
    expect(check(590)).toMatchObject({ status: 'FAILED', providedLengthMm: 590 });
    expect(check(655)).toMatchObject({ status: 'PASSED', providedLengthMm: 655, path: { endMm: { xMm: 4305 } } });
    expect(check(655.001)).toMatchObject({ status: 'FAILED', providedLengthMm: 655.001 });
  });

  it('rejects physical side or vertical cover violations and a disconnected column', () => {
    for (const invalidBar of [{ ...input.bar, sectionXMm: 40 }, { ...input.bar, sectionYMm: 460 }]) {
      const result = checkStraightGravityBeamAnchorage({ ...input, bar: invalidBar });
      expect(result).toMatchObject({ status: 'FAILED', availableLengthMm: 0 });
      expect(result).not.toHaveProperty('path');
    }
    expect(checkStraightGravityBeamAnchorage({ ...input, column: { ...column, centerXMm: 4400 } })).toMatchObject({
      status: 'FAILED', reason: expect.stringContaining('does not approach and join'),
    });
  });

  it('keeps unreviewed conditions, other connection methods and oblique faces outside the straight check', () => {
    expect(checkStraightGravityBeamAnchorage({ ...input, review: undefined }).status).toBe('MISSING_INPUT');
    expect(checkStraightGravityBeamAnchorage({ ...input, column: undefined }).status).toBe('MISSING_INPUT');
    expect(checkStraightGravityBeamAnchorage({ ...input, review: { ...review, barType: 'OTHER' } }).status).toBe('UNSUPPORTED');
    expect(checkStraightGravityBeamAnchorage({ ...input, column: { ...column, rotationDeg: 30 } }).status).toBe('UNSUPPORTED');
    for (const method of ['HOOK', 'LAP', 'COUPLER'] as const) {
      expect(checkStraightGravityBeamAnchorage({ ...input, method }).status).toBe('UNSUPPORTED');
    }
  });

  it('validates unknown review payloads and preserves explicit unsupported conditions', () => {
    expect(isStraightGravityAnchorageReview(review)).toBe(true);
    expect(isStraightGravityAnchorageReview({ ...review, designBasis: 'OTHER' })).toBe(true);
    for (const badReview of [null, [], { ...review, reference: ' ' }, { ...review, standard: 'UNRECOGNIZED' },
      { ...review, stress: { state: 'TENSION', magnitudeMPa: NaN } }, { ...review, coverMm: { farEnd: 35 } },
      { ...review, coverMm: { ...review.coverMm, farEnd: -1 } }]) {
      expect(isStraightGravityAnchorageReview(badReview)).toBe(false);
    }
  });
});
