import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { BeamRccDesignResult, ColumnRccDesignResult, generateFrameCandidateSchedule } from '@ai-floor-planner/structural-engine';

interface CoupledGravityPdfInput {
  readonly projectId: string;
  readonly evaluationId: string;
  readonly resultId: string;
  readonly architectureSha256: string;
  readonly structuralRevision: number;
  readonly solver: string;
  readonly beams: readonly BeamRccDesignResult[];
  readonly columns: readonly ColumnRccDesignResult[];
  readonly schedule: ReturnType<typeof generateFrameCandidateSchedule>;
  readonly foundationStatus: string;
  readonly slabCount: number;
  readonly padChecks: readonly {readonly footingId:string;readonly status:string;readonly grossMaxSoilPressureKPa:number}[];
}

export async function coupledGravityPdf(input: CoupledGravityPdfInput): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Courier);
  document.setTitle('Preliminary coupled gravity report');
  document.setSubject(input.resultId);
  document.setKeywords([input.projectId, input.evaluationId, input.architectureSha256, String(input.structuralRevision)]);
  const grossBeamVolumeM3=input.beams.reduce((sum,beam)=>sum+beam.widthMm*beam.depthMm*beam.clearSpanMm/1e9,0);
  const grossColumnVolumeM3=input.columns.reduce((sum,column)=>sum+column.widthMm*column.depthMm*column.clearHeightMm/1e9,0);
  const lines = [
    'PRELIMINARY COUPLED GRAVITY REPORT',
    'Professional structural review required',
    '',
    'Project ' + input.projectId,
    'Evaluation ' + input.evaluationId,
    'Result ' + input.resultId,
    'Architectural SHA-256 ' + input.architectureSha256,
    'Structural revision ' + input.structuralRevision,
    'Solver ' + input.solver,
    'Coupled slabs ' + input.slabCount + ' | Foundation status ' + input.foundationStatus,
    'Preliminary frame cut steel (kg) ' + input.schedule.quantities.massReconciliationAudit.totalCutSteelMassKg,
    'Gross member concrete (m3, before overlap deductions)',
    'Beams over clear spans ' + grossBeamVolumeM3.toFixed(3) + ' | Columns over lift heights ' + grossColumnVolumeM3.toFixed(3),
    '',
    'Beam members - section mm, top steel, bottom steel, links, checks',
    ...input.beams.map(beam => [
      beam.physicalMemberId, beam.widthMm + 'x' + beam.depthMm,
      beam.topBarsSupport.barCount + 'T' + beam.topBarsSupport.barDiaMm,
      beam.bottomBarsMidspan.barCount + 'T' + beam.bottomBarsMidspan.barDiaMm,
      'T' + beam.stirrups.barDiaMm + '@' + beam.stirrups.spacingHingeZoneMm + '/' + beam.stirrups.spacingMidZoneMm,
      beam.status + ' ' + beam.maxUtilization,
    ].join(' | ')),
    '',
    'Column members - section mm, longitudinal steel, ties, checks',
    ...input.columns.map(column => [
      column.physicalMemberId, column.widthMm + 'x' + column.depthMm,
      column.longitudinalBars.barCount + 'T' + column.longitudinalBars.barDiaMm,
      'T' + column.lateralTies.barDiaMm + '@' + column.lateralTies.spacingHingeZoneMm + '/' + column.lateralTies.spacingMidZoneMm,
      column.status + ' ' + column.maxUtilization,
    ].join(' | ')),
    '',
    'Preliminary pad checks - maximum gross soil pressure (kPa)',
    ...input.padChecks.map(pad=>pad.footingId+' | '+pad.grossMaxSoilPressureKPa+' | '+pad.status),
    '',
    'This report covers preliminary frame steel. See the matching BBS for bar marks.',
    'Fabrication geometry, joint detailing, and coupled slab steel are outside scope.',
  ];
  let page = document.addPage([612, 792]);
  let y = 752;
  for (const line of lines) {
    const safeLine = line.replace(/[^ -~]/g, '?');
    for (const part of safeLine.match(/.{1,103}/g) ?? ['']) {
      if (y < 40) {
        page = document.addPage([612, 792]);
        page.drawText('Coupled gravity | revision ' + input.structuralRevision + ' | ' + input.resultId, { x: 36, y: 768, size: 8, font });
        y = 744;
      }
      page.drawText(part, { x: 36, y, size: 8, font });
      y -= 13;
    }
  }
  return document.save();
}
