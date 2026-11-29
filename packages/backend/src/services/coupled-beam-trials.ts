import {evaluateArchitecturalBeamClearance,type ArchitectureClearanceReview} from './architectural-beam-clearance.js';
import { canonicalBuildingHash,type Building } from '@ai-floor-planner/core';
import {checkJointBarClearance,checkStraightGravityBeamAnchorage,type JointBarPath,STEEL_FY_MPA,designBeamLongitudinalCage,proposeVerticalLinkCandidates,is456DesignShearStrengthTauCMPa,type StraightGravityAnchorageReview,type RebarOverrideSpec,type FoundationSystemPreference,type StructuralSolverBackend } from '@ai-floor-planner/structural-engine';
import { StructuralAnalysisEngine } from './structural-analysis-engine.js';
import { CoupledScopeError,solveReviewedGravity } from './coupled-gravity.js';
import { saveCoupledReceipt,saveEvaluation,type SavedEvaluation } from './structural-evaluation-store.js';

export type BeamTrialObjective = 'MIN_CONCRETE' | 'MIN_FRAME_STEEL';

export interface BeamSoffitLimit {
  readonly physicalMemberId:string;
  readonly minimumElevationMm:number;
}

export interface BeamTrialAnchorageReview {
  readonly architectureSha256:string;
  readonly physicalBeamId:string;
  readonly physicalColumnId:string;
  readonly end:'START'|'END';
  readonly face:'top'|'bottom';
  readonly review:StraightGravityAnchorageReview;
  readonly straightJointClearance?:{readonly reference:string;readonly minimumClearanceMm:number};
}

type GravityReceipt = Awaited<ReturnType<typeof solveReviewedGravity>>;

/** Trial sizes change physical beam depths. Each trial rebuilds self-weight, plate bearings, frame stiffness and footing reactions. */
export async function compareCoupledBeamDepths(building:Building,parent:SavedEvaluation,original:GravityReceipt,
  originalResultId:string,maxDepthMm:number,signal:AbortSignal,objective:BeamTrialObjective='MIN_CONCRETE',maxWidthMm?:number,linkSpacingIncrementMm=25,preserveDimensions=false,soffitLimit?:BeamSoffitLimit,architectureClearanceReview?:ArchitectureClearanceReview,anchorageReview?:BeamTrialAnchorageReview) {
  if (!Number.isSafeInteger(linkSpacingIncrementMm) || linkSpacingIncrementMm < 1 || linkSpacingIncrementMm > 100) {
    throw new CoupledScopeError('COUPLED_TRIAL_INPUT','Link spacing increment must be a whole number from 1 to 100 mm.');
  }
  const system = parent.snapshot.system;
  if (canonicalBuildingHash(building)!==system.sourceArchitecturalSha256 || parent.regeneration ||
      parent.analysisOptions.mode || original.frameDesign.status!=='PRELIMINARY_COUPLED_FRAME_CANDIDATES' ||
      original.foundation.status!=='PRELIMINARY_GRAVITY_PAD_CHECK') {
    throw new CoupledScopeError('COUPLED_TRIAL_SCOPE','Beam trials require the matching architecture, a plain gravity evaluation, and reviewed frame and pad checks.');
  }
  const failed = original.frameDesign.beams.filter(member=>member.status==='FAILED');
  const failedColumns=original.frameDesign.columns.filter(member=>member.status==='FAILED');
  if ((!failed.length && !failedColumns.length) || (!preserveDimensions && failed.some(member=>maxDepthMm<member.depthMm))) {
    throw new CoupledScopeError('COUPLED_TRIAL_RANGE','The reviewed envelope must accommodate the existing beam depth.');
  }
  if (soffitLimit && (!Number.isFinite(soffitLimit.minimumElevationMm) ||
      !system.physicalModel.beams.some(beam=>beam.physicalMemberId===soffitLimit.physicalMemberId))) {
    throw new CoupledScopeError('COUPLED_TRIAL_INPUT','A soffit limit requires a registered physical beam and a finite elevation.');
  }
  if(anchorageReview && (anchorageReview.architectureSha256!==system.sourceArchitecturalSha256 ||
      !['START','END'].includes(anchorageReview.end) || !['top','bottom'].includes(anchorageReview.face) ||
      !system.physicalModel.beams.some(beam=>beam.physicalMemberId===anchorageReview.physicalBeamId) ||
      !system.physicalModel.columns.some(column=>column.physicalMemberId===anchorageReview.physicalColumnId))) {
    throw new CoupledScopeError('COUPLED_TRIAL_INPUT','The anchorage review requires registered members from the current architecture revision.');
  }
  const reviewedBeamIds = new Set(failed.map(member=>member.physicalMemberId));
  const failedById = new Map(failed.map(member=>[member.physicalMemberId,member]));
  const engine = new StructuralAnalysisEngine();
  const trials = [];
  let best: {revised:SavedEvaluation;evaluated:GravityReceipt;index:number;score:number} | undefined;
  const seen = new Set<string>();
  const reinforcement:Record<string,RebarOverrideSpec>={...parent.rebarOverrides};
  const barOptions=failed.map(member=>{
    const cage=designBeamLongitudinalCage({
      widthMm:member.widthMm,depthMm:member.depthMm,clearCoverMm:member.clearCoverMm,
      stirrupDiaMm:member.stirrups.barDiaMm,concreteGrade:member.concreteGrade,steelGrade:member.steelGrade,
      demandHoggingKnM:member.equivalentHoggingMeKnM,demandSaggingKnM:member.equivalentSaggingMeKnM,
      ductileDetailing:parent.inputs.ductileDetailingIS13920,
      maxAggregateSizeMm:parent.inputs.maximumAggregateSizeMm,
    });
    if (!cage?.passes) return false;
    reinforcement[member.physicalMemberId]={...reinforcement[member.physicalMemberId],
      beamTopBars:{barDiaMm:cage.top.barDiaMm,barCount:cage.top.barCount},
      beamBottomBars:{barDiaMm:cage.bottom.barDiaMm,barCount:cage.bottom.barCount}};
    return true;
  });
  const canTryBars=barOptions.length>0 && barOptions.every(Boolean);
  const roundedLinkSpacing = (limit:number) => Math.floor(limit/linkSpacingIncrementMm)*linkSpacingIncrementMm;
  const revisedLinks:Record<string,RebarOverrideSpec>={...parent.rebarOverrides};
  const canTryLinks=failed.length>0 && failed.every(member=>{
    const provided=parent.rebarOverrides?.[member.physicalMemberId]?.providedLinkSpacingMm;
    if (!provided || member.nominalShearStressMPa>member.maxShearLimitTauCMaxMPa ||
        !member.maxUniformLinkSpacingMm || member.ruleChecks.some(rule=>rule.status==='FAILED' && rule.ruleId!=='IS456-BEAM-SHEAR-TORSION')) return false;
    const spacing=roundedLinkSpacing(member.maxUniformLinkSpacingMm);
    if (spacing>=provided || spacing<=member.stirrups.barDiaMm) return false;
    revisedLinks[member.physicalMemberId]={...revisedLinks[member.physicalMemberId],providedLinkSpacingMm:spacing};
    return true;
  });
  const thickerLinks:Record<string,RebarOverrideSpec>={...parent.rebarOverrides};
  const canTryThickerLinks=failed.length>0 && !failedColumns.length && failed.every(member=>{
    const current=parent.rebarOverrides?.[member.physicalMemberId];
    const provided=current?.providedLinkSpacingMm;
    const limit=member.maxUniformLinkSpacingMm;
    if (!provided || !limit || member.nominalShearStressMPa>member.maxShearLimitTauCMaxMPa ||
        member.ruleChecks.some(rule=>rule.status==='FAILED' && rule.ruleId!=='IS456-BEAM-SHEAR-TORSION')) return false;
    const diameter=[10,12].find(value=>value>member.stirrups.barDiaMm);
    if (!diameter) return false;
    const beamTopBars={barCount:member.topBarsSupport.barCount,barDiaMm:member.topBarsSupport.barDiaMm};
    const beamBottomBars={barCount:member.bottomBarsMidspan.barCount,barDiaMm:member.bottomBarsMidspan.barDiaMm};
    const ductile=parent.inputs.ductileDetailingIS13920;
    const aggregate=parent.inputs.maximumAggregateSizeMm;
    const cage=designBeamLongitudinalCage({
      widthMm:member.widthMm,depthMm:member.depthMm,clearCoverMm:member.clearCoverMm,stirrupDiaMm:diameter,
      concreteGrade:member.concreteGrade,steelGrade:member.steelGrade,maxAggregateSizeMm:aggregate,
      demandHoggingKnM:member.equivalentHoggingMeKnM,demandSaggingKnM:member.equivalentSaggingMeKnM,
      topBars:beamTopBars,bottomBars:beamBottomBars,ductileDetailing:ductile,
    });
    if(!cage.passes) return false;
    const effectiveDepthMm=Math.min(cage.hogging.effectiveDepthMm,cage.sagging.effectiveDepthMm);
    const minimumTensionSteelPercent=100*Math.min(
      cage.top.areaProvidedMm2/(member.widthMm*cage.hogging.effectiveDepthMm),
      cage.bottom.areaProvidedMm2/(member.widthMm*cage.sagging.effectiveDepthMm));
    const concreteShearStrengthMPa=is456DesignShearStrengthTauCMPa(member.concreteGrade,minimumTensionSteelPercent);
    const effectiveLegCount=member.widthMm>=350 || member.equivalentShearVeKn*1000/(member.widthMm*effectiveDepthMm)>2.2 ? 4 : 2;
    const maximumSpacingMm=ductile ? Math.min(provided,effectiveDepthMm/4,8*Math.min(beamTopBars.barDiaMm,beamBottomBars.barDiaMm),100) : provided;
    const proposal=proposeVerticalLinkCandidates({
      widthMm:member.widthMm,depthMm:member.depthMm,clearCoverMm:member.clearCoverMm,
      designShearKn:member.equivalentShearVeKn,concreteShearCapMPa:member.maxShearLimitTauCMaxMPa,
      linkYieldStrengthMPa:STEEL_FY_MPA[member.steelGrade],spacingIncrementMm:linkSpacingIncrementMm,
      minimumClearBetweenLegsMm:aggregate===undefined ? 0 : aggregate+5,
      sections:[{diameterMm:diameter,effectiveLegCount,effectiveDepthMm,concreteShearStrengthMPa,maximumSpacingMm}],
    }).candidates[0];
    if (!proposal) return false;
    thickerLinks[member.physicalMemberId]={...current,beamTopBars,beamBottomBars,providedLinkDiameterMm:diameter,
      providedLinkSpacingMm:proposal.linkSpacingMm};
    return true;
  });
  const columnRefit={...parent.rebarOverrides};
  for(const column of failedColumns) delete columnRefit[column.physicalMemberId];
  const coordinated:Record<string,RebarOverrideSpec>={...columnRefit};
  const coordinatedMethods=new Set<string>();
  if(failedColumns.length) coordinatedMethods.add('COLUMN_CAGE');
  for (const member of failed) {
    const id=member.physicalMemberId;
    const failedRules=member.ruleChecks.filter(rule=>rule.status==='FAILED');
    if (failedRules.some(rule=>rule.ruleId==='IS456-BEAM-FLEXURE') && reinforcement[id]!==parent.rebarOverrides?.[id]) {
      coordinated[id]={...coordinated[id],...reinforcement[id]};
      coordinatedMethods.add('BEAM_BARS');
    }
    const spacing=member.maxUniformLinkSpacingMm && roundedLinkSpacing(member.maxUniformLinkSpacingMm);
    if (failedRules.some(rule=>rule.ruleId==='IS456-BEAM-SHEAR-TORSION') && spacing &&
        member.nominalShearStressMPa<=member.maxShearLimitTauCMaxMPa && spacing>member.stirrups.barDiaMm &&
        spacing<(parent.rebarOverrides?.[id]?.providedLinkSpacingMm ?? 0)) {
      coordinated[id]={...coordinated[id],providedLinkSpacingMm:spacing};
      coordinatedMethods.add('BEAM_LINKS');
    }
  }
  const alternatives = failed.length && !preserveDimensions ? ['MID_DEPTH','MAX_DEPTH'] : [];
  if(failedColumns.some(column=>parent.rebarOverrides?.[column.physicalMemberId])) alternatives.push('COLUMN_PERIMETER_CAGE');
  if (!preserveDimensions && failed.length && maxWidthMm && failed.every(member=>maxWidthMm>=member.widthMm)) alternatives.push('WIDER_WEB','WIDER_AND_DEEPER');
  if (canTryBars) alternatives.unshift('LONGITUDINAL_BARS');
  if (canTryLinks) alternatives.unshift('TRANSVERSE_LINKS');
  if (canTryThickerLinks) alternatives.push('TRANSVERSE_LINK_DIAMETER');
  if(coordinatedMethods.size>1) alternatives.push('COORDINATED_REINFORCEMENT');
  for (const alternative of alternatives) {
    signal.throwIfAborted();
    const sectionOverrides = Object.fromEntries(system.memberMetadata.map(member=>{
      const defect = failedById.get(member.elementId);
      let widthMm = member.widthMm, depthMm = member.depthMm;
      if (defect) {
        if (alternative.startsWith('WIDER')) widthMm = maxWidthMm!;
        if (alternative==='MAX_DEPTH') depthMm = maxDepthMm;
        else if (alternative==='MID_DEPTH' || alternative==='WIDER_AND_DEEPER') depthMm = Math.min(maxDepthMm,Math.ceil((member.depthMm+maxDepthMm)/50)*25);
      }
      return [member.elementId,{widthMm,depthMm,concreteGrade:member.concreteGrade}];
    }));
    if (alternative!=='LONGITUDINAL_BARS' && alternative!=='TRANSVERSE_LINKS' && alternative!=='TRANSVERSE_LINK_DIAMETER' && alternative!=='COLUMN_PERIMETER_CAGE' && alternative!=='COORDINATED_REINFORCEMENT' && failed.every(member=>sectionOverrides[member.physicalMemberId]!.widthMm===member.widthMm && sectionOverrides[member.physicalMemberId]!.depthMm===member.depthMm)) continue;
    const rebarOverrides=alternative==='COORDINATED_REINFORCEMENT' ? coordinated : alternative==='LONGITUDINAL_BARS' ? reinforcement : alternative==='TRANSVERSE_LINKS' ? revisedLinks : alternative==='TRANSVERSE_LINK_DIAMETER' ? thickerLinks : alternative==='COLUMN_PERIMETER_CAGE' ? columnRefit : parent.rebarOverrides;
    const key = JSON.stringify([sectionOverrides,rebarOverrides]);
    if (seen.has(key)) continue;
    seen.add(key);
    const snapshot = await engine.analyzeReviewedBuilding(building,parent.inputs,{
      synthesisOptions:{sectionOverrides,rebarOverrides,structuralRevision:system.structuralRevision+1},
      footingOverrides:{preference:(parent.analysisOptions.foundationPreference ?? 'AUTO') as FoundationSystemPreference},
      preferredSolverBackend:parent.analysisOptions.preferredSolverBackend as StructuralSolverBackend,
      sectionCapacityBackend:'RH_IS456_ANALYTICAL',
    });
    signal.throwIfAborted();
    const revised:SavedEvaluation = {...parent,snapshot,rebarOverrides,analysisOptions:{...parent.analysisOptions,sectionOverrides}};
    const evaluated = await solveReviewedGravity(revised,'',signal);
    const frame = evaluated.frameDesign, pads = evaluated.foundation;
    const members = frame.status==='PRELIMINARY_COUPLED_FRAME_CANDIDATES' ? [...frame.beams,...frame.columns] : [];
    const changes = failed.map(member=>({physicalMemberId:member.physicalMemberId,previousDepthMm:member.depthMm,
      previousWidthMm:member.widthMm,trialWidthMm:sectionOverrides[member.physicalMemberId]!.widthMm,
      reinforcement:rebarOverrides?.[member.physicalMemberId],
      failedChecks:member.ruleChecks.filter(check=>check.status!=='PASSED').map(check=>check.ruleId),
      trialDepthMm:sectionOverrides[member.physicalMemberId]!.depthMm}));
    if((alternative==='COLUMN_PERIMETER_CAGE' || alternative==='COORDINATED_REINFORCEMENT') && frame.status==='PRELIMINARY_COUPLED_FRAME_CANDIDATES'){
      for(const prior of failedColumns){
        const next=frame.columns.find(column=>column.physicalMemberId===prior.physicalMemberId);
        if(next) changes.push({physicalMemberId:prior.physicalMemberId,previousDepthMm:prior.depthMm,trialDepthMm:next.depthMm,
          previousWidthMm:prior.widthMm,trialWidthMm:next.widthMm,
          failedChecks:prior.ruleChecks.filter(check=>check.status!=='PASSED').map(check=>check.ruleId),
          reinforcement:{barDiaMm:next.longitudinalBars.barDiaMm,barCount:next.longitudinalBars.barCount,
            columnIntermediateBarsPerDepthFace:next.barLayout?.intermediateBarsPerDepthFace}});
      }
    }
    const ledger = evaluated.slabLoadLedger as {bearingTransfer:Record<string,{requiresHoldDown:boolean}>}[] | undefined;
    const compressionOnly = Array.isArray(ledger) && ledger.length===snapshot.system.slabPanels.length && ledger.every(slab=>
      Object.keys(slab.bearingTransfer).length>0 && Object.values(slab.bearingTransfer).every(b=>b.requiresHoldDown===false));
    // The simple line-bearing model supplies no ledge, hanger or inverted-beam detail.
    // A shallow support therefore needs a reviewed load-transfer detail before selection.
    const bearingGeometryReviews = snapshot.system.slabPanels.flatMap(panel=>{
      if (!panel.deckReview) return [];
      const supporting = new Set(panel.supportingBeamElementIndices);
      return snapshot.system.memberMetadata.filter(member=>member.depthMm<=panel.deckReview!.thicknessMm &&
        member.analyticalElementIndices.some(index=>supporting.has(index))).map(member=>({
          physicalMemberId:member.elementId,panelId:panel.id,beamDepthMm:member.depthMm,
          slabThicknessMm:panel.deckReview!.thicknessMm,status:'MISSING_BEARING_DETAIL' as const,
        }));
    });
    const constrainedBeam = soffitLimit && snapshot.system.physicalModel.beams.find(beam=>beam.physicalMemberId===soffitLimit.physicalMemberId);
    const actualSoffitMm = constrainedBeam && constrainedBeam.topElevationMm-constrainedBeam.depthMm;
    const soffitCheck = soffitLimit && {
      ...soffitLimit,actualElevationMm:actualSoffitMm ?? null,
      passed:actualSoffitMm!==undefined && actualSoffitMm>=soffitLimit.minimumElevationMm,
    };
    const architectureClearance = architectureClearanceReview && evaluateArchitecturalBeamClearance(building,
      snapshot.system.physicalModel.beams.filter(beam=>reviewedBeamIds.has(beam.physicalMemberId)),architectureClearanceReview);
    const anchorageChecks:ReturnType<typeof checkStraightGravityBeamAnchorage>[]=[];
    let straightJointCheck:ReturnType<typeof checkJointBarClearance> | undefined;
    if(anchorageReview && frame.status==='PRELIMINARY_COUPLED_FRAME_CANDIDATES'){
      const physical=snapshot.system.physicalModel;
      const beam=physical.beams.find(item=>item.physicalMemberId===anchorageReview.physicalBeamId);
      const column=physical.columns.find(item=>item.physicalMemberId===anchorageReview.physicalColumnId);
      const checkedBeam=frame.beams.find(item=>item.physicalMemberId===anchorageReview.physicalBeamId);
      const nodesMatch=beam && column && column.endAnalyticalNodeIndex===(anchorageReview.end==='START'
        ? beam.startAnalyticalNodeIndex : beam.endAnalyticalNodeIndex);
      // A reusable review must bound the selected cage stress. The full steel
      // design-strength tension envelope is conservative across trial sizes.
      if(!parent.inputs.ductileDetailingIS13920 && nodesMatch && beam && checkedBeam?.barLayout && anchorageReview.review.stress.state==='TENSION' &&
          anchorageReview.review.stress.magnitudeMPa===0.87*STEEL_FY_MPA[beam.steelGrade]){
        const face=anchorageReview.face;
        const diameter=face==='top' ? checkedBeam.topBarsSupport.barDiaMm : checkedBeam.bottomBarsMidspan.barDiaMm;
        for(const point of checkedBeam.barLayout[face]) anchorageChecks.push(checkStraightGravityBeamAnchorage({
          beam,column,end:anchorageReview.end,method:'STRAIGHT',review:anchorageReview.review,
          bar:{diameterMm:point.diaMm ?? diameter,sectionXMm:point.xMm,sectionYMm:point.yMm},
        }));
        const jointReview=anchorageReview.straightJointClearance;
        const columnCage=frame.schedule.reinforcement.columns.find(item=>item.physicalMemberId===column.physicalMemberId);
        if(jointReview && columnCage && anchorageChecks.length && anchorageChecks.every(check=>check.status==='PASSED')){
          const bottomElevationMm=beam.topElevationMm-beam.depthMm,topElevationMm=beam.topElevationMm;
          const angle=column.rotationDeg*Math.PI/180,cos=Math.cos(angle),sin=Math.sin(angle);
          const paths:JointBarPath[]=columnCage.layout.bars.map(bar=>{
            const x=bar.xMm-column.widthMm/2,y=bar.yMm-column.depthMm/2;
            const point={xMm:column.centerXMm+x*cos-y*sin,yMm:column.centerYMm+x*sin+y*cos};
            return {barId:column.physicalMemberId+'/'+bar.barIndex,physicalMemberId:column.physicalMemberId,kind:'STRAIGHT',diameterMm:bar.diaMm,
              startMm:{...point,zMm:bottomElevationMm},endMm:{...point,zMm:topElevationMm}};
          });
          anchorageChecks.forEach((check,index)=>{
            if(check.status==='PASSED') paths.push({barId:beam.physicalMemberId+'/'+face+'/'+index,
              physicalMemberId:beam.physicalMemberId,kind:'STRAIGHT',diameterMm:checkedBeam.barLayout?.[face][index]?.diaMm ?? diameter,...check.path});
          });
          straightJointCheck=checkJointBarClearance({joint:{column,bottomElevationMm,topElevationMm},barPaths:paths,
            review:{...jointReview,physicalMemberIds:[beam.physicalMemberId,column.physicalMemberId]}});
        }
      }
    }
    const anchorageStatus=anchorageReview && (anchorageChecks.length===0 ? 'NOT_VERIFIED' :
      anchorageChecks.every(check=>check.status==='PASSED') ? 'PASSED' : 'FAILED');
    const failedGravityRestraints=frame.status==='PRELIMINARY_COUPLED_FRAME_CANDIDATES'
      ? frame.schedule.reinforcement.columns.filter(column=>column.ties.gravityRestraint.status==='FAILED')
        .map(column=>({physicalMemberId:column.physicalMemberId,check:column.ties.gravityRestraint}))
      : [];
    const straightJointPassed=!anchorageReview?.straightJointClearance || straightJointCheck?.status==='PASSED';
    const qualified = failedGravityRestraints.length===0 && straightJointPassed && (!anchorageStatus || anchorageStatus==='PASSED') && (!architectureClearance || architectureClearance.status==='PASSED') && (!soffitCheck || soffitCheck.passed) && bearingGeometryReviews.length===0 && compressionOnly && members.length===system.memberMetadata.length &&
      members.every(member=>member.status==='PASSED' && Number.isFinite(member.maxUtilization) && member.maxUtilization<=1) &&
      changes.every(change=>members.some(member=>member.physicalMemberId===change.physicalMemberId && member.depthMm===change.trialDepthMm && member.widthMm===change.trialWidthMm)) &&
      pads.status==='PRELIMINARY_GRAVITY_PAD_CHECK' && pads.checksPassed;
    const addedBeamVolumeM3 = changes.reduce((sum,change)=>{
      const span = failedById.get(change.physicalMemberId)?.clearSpanMm ?? 0;
      return sum+span*(change.trialWidthMm*change.trialDepthMm-change.previousWidthMm*change.previousDepthMm)/1e9;
    },0);
    const frameSteelKg = frame.status==='PRELIMINARY_COUPLED_FRAME_CANDIDATES' ? frame.schedule.quantities.massReconciliationAudit.totalCutSteelMassKg : null;
    trials.push({alternative,soffitCheck,architectureClearance,anchorageStatus,anchorageChecks,straightJointCheck,failedGravityRestraints,bearingGeometryReviews,addedBeamVolumeM3,frameSteelKg,changes,qualified,peakFrameUtilization:members.length ? Math.max(...members.map(member=>member.maxUtilization)) : null,
      failedMembers:members.filter(member=>member.status!=='PASSED').map(member=>({id:member.physicalMemberId,checks:member.ruleChecks.filter(check=>check.status!=='PASSED').map(check=>check.ruleId)})),
      failedPadChecks:pads.status==='PRELIMINARY_GRAVITY_PAD_CHECK' ? pads.footings.flatMap(f=>f.ruleChecks.filter(r=>r.status==='FAILED').map(r=>({id:f.footingId,rule:r.ruleId}))) : [],
      padChecksPassed:pads.status==='PRELIMINARY_GRAVITY_PAD_CHECK' && pads.checksPassed,foundationStatus:pads.status,compressionOnly});
    const score = objective==='MIN_FRAME_STEEL' ? frameSteelKg : addedBeamVolumeM3;
    if (qualified && score!==null && Number.isFinite(score) && (!best || score<best.score))
      best={revised,evaluated,index:trials.length-1,score};
  }
  if (best) {
    signal.throwIfAborted();
    const evaluationId = await saveEvaluation(best.revised);
    const receipt = {...best.evaluated,evaluationId,trial:{parentEvaluationId:original.evaluationId,parentResultId:originalResultId,
      objective,linkSpacingIncrementMm,preserveDimensions,architectureClearanceReview,anchorageReview,trials,selectedIndex:best.index,scope:'PRELIMINARY_GRAVITY_FRAME_AND_PADS',changes:trials[best.index]!.changes}};
    const resultId = await saveCoupledReceipt(evaluationId,receipt);
    return {status:'PRELIMINARY_GRAVITY_CANDIDATE',trials,receipt:{...receipt,resultId}};
  }
  return {status:'NO_QUALIFYING_GRAVITY_CANDIDATE',trials};
}
