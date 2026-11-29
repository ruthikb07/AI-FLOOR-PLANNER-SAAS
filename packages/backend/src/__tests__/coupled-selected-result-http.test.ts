import {PDFDocument} from 'pdf-lib';
import * as acad from '@node-projects/acad-ts';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { canonicalBuildingHash, type Building } from '@ai-floor-planner/core';
import { shutdownSharedPythonStructuralWorker, synthesizeCanonicalStructuralSystem, type ReviewedStructuralInputs } from '@ai-floor-planner/structural-engine';
import { createBackendServer } from '../server.js';
import { type compareCoupledBeamDepths } from '../services/coupled-beam-trials.js';
import { type solveReviewedGravity } from '../services/coupled-gravity.js';
import { StructuralAnalysisEngine } from '../services/structural-analysis-engine.js';
import { saveEvaluation } from '../services/structural-evaluation-store.js';

const fixtures = new URL('../../../../docs/structural/6a-evidence/', import.meta.url);
type GravityReceipt = Awaited<ReturnType<typeof solveReviewedGravity>> & { readonly resultId: string };
type TrialResult = Awaited<ReturnType<typeof compareCoupledBeamDepths>>;

async function startBackend() {
  const server = createBackendServer({ gemini: null, briefInterpreterKind: 'gemini' });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/v1/structural/';
  const post = (route: string, body: object) => fetch(base + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { server, post };
}

function closeBackend(server: Server) {
  return new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

it('reloads an optimized coupled result through HTTP, checks revision identity, and exports its selected frame', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'rh-coupled-selected-'));
  vi.stubEnv('RH_LOCAL_PROJECTS_DIR', directory);
  let backend: Awaited<ReturnType<typeof startBackend>> | undefined;
  try {
    const building: Building = JSON.parse(await readFile(new URL('synthetic-two-storey-building.json', fixtures), 'utf8'));
    const { fixtureInputs }: { fixtureInputs: ReviewedStructuralInputs } = JSON.parse(
      await readFile(new URL('synthetic-two-storey-coupled.json', fixtures), 'utf8'),
    );
    const architectureSha256 = canonicalBuildingHash(building);
    const inputs: ReviewedStructuralInputs = {
      ...fixtureInputs, concreteGrade: 'M25', steelGrade: 'Fe500', ductileDetailingIS13920: false,
      rectangularDeckReviews: fixtureInputs.rectangularDeckReviews!.map(deck => ({ ...deck, architectureSha256 })),
    };
    const system = synthesizeCanonicalStructuralSystem(building);
    const longBeams = system.memberMetadata.filter(member => member.category === 'BEAM' && member.clearSpanOrHeightMm > 3000);
    expect(longBeams).toHaveLength(4);
    const sectionOverrides = Object.fromEntries(longBeams.map(member => [member.elementId, { widthMm: 250, depthMm: 350 }]));
    const rebarOverrides = Object.fromEntries(longBeams.map(member => [member.elementId, { barDiaMm: 8, barCount: 2 }]));
    const snapshot = await new StructuralAnalysisEngine().analyzeReviewedBuilding(building, inputs, {
      synthesisOptions: { sectionOverrides, rebarOverrides },
    });
    const evaluationId = await saveEvaluation({ snapshot, inputs, name: building.name, analysisOptions: { sectionOverrides }, rebarOverrides });
    backend = await startBackend();
    const baselineResponse = await backend.post('coupled-gravity', { evaluationId, architectureSha256 });
    const baseline = await baselineResponse.json() as GravityReceipt;
    expect(baselineResponse.status, JSON.stringify(baseline)).toBe(200);
    const optimizeResponse = await backend.post('optimize', {
      mode: 'COUPLED_BEAM_DEPTH_TRIAL', building, architectureSha256, evaluationId, resultId: baseline.resultId,
      maxDepthMm: 350, preserveDimensions: true,
    });
    const optimized = await optimizeResponse.json() as TrialResult;
    expect(optimizeResponse.status, JSON.stringify(optimized)).toBe(200);
    expect(optimized.status, JSON.stringify(optimized.trials)).toBe('PRELIMINARY_GRAVITY_CANDIDATE');
    const selected = optimized.receipt!;
    expect(selected.trial).toMatchObject({ parentEvaluationId: evaluationId, parentResultId: baseline.resultId });
    expect(selected.evaluationId).not.toBe(evaluationId);
    expect(selected.structuralRevision).toBe(baseline.structuralRevision + 1);
    expect(selected.resultId).not.toBe(baseline.resultId);

    await closeBackend(backend.server);
    backend = await startBackend();
    const selection = {
      analysisMethod: 'COUPLED_GRAVITY', projectId: selected.projectId, evaluationId: selected.evaluationId,
      resultId: selected.resultId, resultChecksum: selected.resultId, architectureSha256,
      structuralRevision: selected.structuralRevision, solverIdentity: selected.solverIdentity,
    };
    const reloadResponse = await backend.post('evaluation', { selection });
    expect(reloadResponse.status).toBe(200);
    const reloaded = await reloadResponse.json();
    expect(reloaded).toMatchObject({
      projectId: selected.projectId, evaluationId: selected.evaluationId, resultId: selected.resultId,
      architectureSha256, structuralRevision: selected.structuralRevision, solverIdentity: selected.solverIdentity,
      trial: selected.trial,
    });
    for (const patch of [
      { structuralRevision: baseline.structuralRevision }, { architectureSha256: '0'.repeat(64) },
      { evaluationId }, { solverIdentity: 'different-solver' }, { projectId: 'different-project' },
    ]) {
      const stale = await backend.post('evaluation', { selection: { ...selection, ...patch } });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: { code: 'COUPLED_RESULT_MISMATCH' } });
    }
    const invalidChecksum = await backend.post('drawings', {
      format: 'frame_sections_dxf', selection: { ...selection, resultChecksum: baseline.resultId },
    });
    expect(invalidChecksum.status).toBe(409);
    expect(await invalidChecksum.json()).toMatchObject({ error: { code: 'INVALID_RESULT_SELECTION' } });

    const bbs = await backend.post('drawings', { format: 'frame_bbs_csv', selection });
    expect(bbs.status).toBe(200);
    const [identity, metadata, columns, ...rows] = (await bbs.text()).trimEnd().split(/\r?\n/);
    expect(identity).toBe('# EvaluationId=' + selected.evaluationId + ',ResultId=' + selected.resultId);
    expect(metadata).toContain('ArchSHA256=' + architectureSha256 + ',StructRev=' + selected.structuralRevision);
    const header = columns!.split(',');
    const total = rows.pop()!.split(',');
    expect(total[0]).toBe('TOTAL_RECONCILED');
    const diameter = header.indexOf('DIA_MM');
    const count = header.indexOf('TOTAL_BARS');
    const length = header.indexOf('CUT_LEN_MM');
    const independentlyMeasuredMassKg = rows.reduce((sum, row) => {
      const cells = row.split(',');
      return sum + Math.PI * (Number(cells[diameter]) / 2000) ** 2 * Number(cells[count]) * Number(cells[length]) / 1000 * 7850;
    }, 0);
    expect(rows.length).toBeGreaterThan(0);
    expect(independentlyMeasuredMassKg).toBeCloseTo(Number(total[header.indexOf('TOTAL_CUT_MASS_KG')]), 2);
    const pdf = await backend.post('drawings',{format:'coupled_gravity_pdf',selection});
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    const report = await PDFDocument.load(await pdf.arrayBuffer());
    expect(report.getSubject()).toBe(selected.resultId);
    expect(report.getKeywords()).toContain(selected.evaluationId);
    expect(report.getKeywords()).toContain(architectureSha256);
    expect(report.getPageCount()).toBeGreaterThan(0);
    const stalePdf = await backend.post('drawings',{format:'coupled_gravity_pdf',selection:{...selection,structuralRevision:-1}});
    expect(stalePdf.status).toBe(409);
    const dxf = await backend.post('drawings', { format: 'frame_sections_dxf', selection });
    expect(dxf.status).toBe(200);
    const document = new acad.DxfReader(Buffer.from(await dxf.arrayBuffer())).read();
    const labels = [...document.entities!].filter(entity => entity instanceof acad.TextEntity).map(entity => entity.value);
    expect(labels).toEqual(expect.arrayContaining([
      'Project ' + selected.projectId + ' / evaluation ' + selected.evaluationId,
      'Result ' + selected.resultId + ' / structural revision ' + selected.structuralRevision,
      'Source architecture SHA-256 ' + architectureSha256,
    ]));
  } finally {
    if (backend) await closeBackend(backend.server);
    shutdownSharedPythonStructuralWorker();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}, 75_000);
