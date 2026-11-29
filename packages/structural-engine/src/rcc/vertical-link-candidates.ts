export const VERTICAL_LINK_SEARCH_RULE = {
  standard: 'IS 456:2000',
  clauses: ['26.5.1.5', '26.5.1.6', '40.1', '40.2.3', '40.4(a)'],
  reference: 'https://law.resource.org/pub/in/bis/S03/is.456.2000.pdf',
} as const;

export interface VerticalLinkSection {
  readonly diameterMm: number;
  readonly effectiveLegCount: number;
  /** Effective depth of the actual beam cage at this link diameter. */
  readonly effectiveDepthMm: number;
  readonly concreteShearStrengthMPa: number;
  /** Optional tighter project or trial spacing limit. */
  readonly maximumSpacingMm?: number;
}

export interface VerticalLinkSearchInput {
  readonly widthMm: number;
  readonly depthMm: number;
  readonly clearCoverMm: number;
  readonly designShearKn: number;
  readonly concreteShearCapMPa: number;
  readonly linkYieldStrengthMPa: number;
  readonly spacingIncrementMm: number;
  readonly minimumClearBetweenLegsMm: number;
  readonly sections: readonly VerticalLinkSection[];
}

export interface VerticalLinkCandidate extends VerticalLinkSection {
  readonly effectiveLegAreaMm2: number;
  readonly totalEffectiveAreaMm2: number;
  readonly linkDesignYieldStrengthMPa: number;
  readonly nominalShearStressMPa: number;
  readonly requiredLinkShearKn: number;
  readonly providedLinkShearCapacityKn: number;
  readonly sectionSpacingLimitMm: number;
  readonly minimumReinforcementSpacingLimitMm: number;
  readonly strengthSpacingLimitMm?: number;
  readonly limitingSpacingMm: number;
  readonly linkSpacingMm: number;
}

export interface RejectedVerticalLinkSection extends VerticalLinkSection {
  readonly reason: 'CONCRETE_SHEAR_CAP' | 'LINK_GEOMETRY' | 'NO_GRID_SPACING';
}

export interface VerticalLinkSearchResult {
  readonly status: 'PROPOSALS_AVAILABLE' | 'NO_FEASIBLE_PROPOSAL' | 'INVALID_INPUT';
  readonly rule: typeof VERTICAL_LINK_SEARCH_RULE;
  readonly candidates: readonly VerticalLinkCandidate[];
  readonly rejected: readonly RejectedVerticalLinkSection[];
}

const positive = (value: number) => Number.isFinite(value) && value > 0;
const nonnegative = (value: number) => Number.isFinite(value) && value >= 0;

/** Bounds a discrete vertical-link trial. Detailed link anchorage, torsion and ductile checks are separate. */
export function proposeVerticalLinkCandidates(input: VerticalLinkSearchInput): VerticalLinkSearchResult {
  const { widthMm, depthMm, clearCoverMm, designShearKn, concreteShearCapMPa,
    linkYieldStrengthMPa, spacingIncrementMm, minimumClearBetweenLegsMm, sections } = input;
  const rule = VERTICAL_LINK_SEARCH_RULE;
  if (![widthMm, depthMm, concreteShearCapMPa, linkYieldStrengthMPa].every(positive) ||
      ![clearCoverMm, designShearKn, minimumClearBetweenLegsMm].every(nonnegative) ||
      !Number.isSafeInteger(spacingIncrementMm) || spacingIncrementMm <= 0 || sections.length === 0 ||
      sections.some(({ diameterMm, effectiveLegCount, effectiveDepthMm, concreteShearStrengthMPa, maximumSpacingMm }) =>
        !positive(diameterMm) || !positive(effectiveDepthMm) || !Number.isSafeInteger(effectiveLegCount) || effectiveLegCount < 2 ||
        !nonnegative(concreteShearStrengthMPa) || concreteShearStrengthMPa > concreteShearCapMPa ||
        (maximumSpacingMm !== undefined && !positive(maximumSpacingMm)))) {
    return { status: 'INVALID_INPUT', rule, candidates: [], rejected: [] };
  }

  const linkDesignYieldStrengthMPa = Math.min(linkYieldStrengthMPa, 415);
  const candidates: VerticalLinkCandidate[] = [];
  const rejected: RejectedVerticalLinkSection[] = [];
  for (const section of sections) {
    const { diameterMm, effectiveLegCount, effectiveDepthMm, concreteShearStrengthMPa, maximumSpacingMm } = section;
    const nominalShearStressMPa = designShearKn * 1000 / (widthMm * effectiveDepthMm);
    if (nominalShearStressMPa > concreteShearCapMPa) {
      rejected.push({ ...section, reason: 'CONCRETE_SHEAR_CAP' });
      continue;
    }

    // This is the best achievable clear gap across the width with equally spaced legs.
    const maximumClearBetweenLegsMm = (widthMm - 2 * clearCoverMm - diameterMm) / (effectiveLegCount - 1) - diameterMm;
    if (maximumClearBetweenLegsMm <= 0 || maximumClearBetweenLegsMm < minimumClearBetweenLegsMm ||
        depthMm - 2 * (clearCoverMm + diameterMm) <= 0 || effectiveDepthMm >= depthMm - clearCoverMm - diameterMm) {
      rejected.push({ ...section, reason: 'LINK_GEOMETRY' });
      continue;
    }

    const effectiveLegAreaMm2 = Math.PI * (diameterMm / 2) ** 2;
    const totalEffectiveAreaMm2 = effectiveLegAreaMm2 * effectiveLegCount;
    const factoredSteelForceN = 0.87 * linkDesignYieldStrengthMPa * totalEffectiveAreaMm2;
    const requiredLinkShearN = Math.max(0, designShearKn * 1000 - concreteShearStrengthMPa * widthMm * effectiveDepthMm);
    const sectionSpacingLimitMm = Math.min(0.75 * effectiveDepthMm, 300);
    const minimumReinforcementSpacingLimitMm = factoredSteelForceN / (0.4 * widthMm);
    const strengthSpacingLimitMm = requiredLinkShearN > 0 ? factoredSteelForceN * effectiveDepthMm / requiredLinkShearN : undefined;
    const limitingSpacingMm = Math.min(sectionSpacingLimitMm, minimumReinforcementSpacingLimitMm,
      strengthSpacingLimitMm ?? Infinity, maximumSpacingMm ?? Infinity);
    const linkSpacingMm = Math.floor(limitingSpacingMm / spacingIncrementMm) * spacingIncrementMm;
    if (linkSpacingMm <= diameterMm) {
      rejected.push({ ...section, reason: 'NO_GRID_SPACING' });
      continue;
    }

    candidates.push({ ...section, effectiveLegAreaMm2, totalEffectiveAreaMm2, linkDesignYieldStrengthMPa,
      nominalShearStressMPa, requiredLinkShearKn: requiredLinkShearN / 1000,
      providedLinkShearCapacityKn: factoredSteelForceN * effectiveDepthMm / (linkSpacingMm * 1000),
      sectionSpacingLimitMm, minimumReinforcementSpacingLimitMm, strengthSpacingLimitMm, limitingSpacingMm, linkSpacingMm });
  }
  return { status: candidates.length > 0 ? 'PROPOSALS_AVAILABLE' : 'NO_FEASIBLE_PROPOSAL', rule, candidates, rejected };
}
