import { Inject, Injectable } from '@nestjs/common';
import type { ScannerRunRecord, TestRunRecord } from '@aether/contracts';
import { eq } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service.js';
import { newId } from '../common/ids.js';
import { ProblemException, problems } from '../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../database/database.module.js';
import { agentRuns, artifacts, scannerRuns, testRuns, workspaces } from '../database/schema.js';
import { verifyEvidenceSignature } from './signature.js';

/** Stores executor-signed test runs (doc 11 §8, TH6): verified, bound to the workspace's task, kept with the signed record. */
@Injectable()
export class EvidenceService {
  /** The current key and, during a rotation (M7d), the previous one: records signed before the executor restarted. */
  private readonly keys: Buffer[];

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) config: AppConfig,
    private readonly audit: AuditService,
  ) {
    this.keys = [config.evidenceSigningKey, config.evidenceSigningKeyPrevious].filter((k): k is string => Boolean(k)).map((k) => Buffer.from(k, 'utf8'));
  }

  /** Returns whether the record was newly stored (false: an identical replay). */
  async recordTestRun(record: TestRunRecord): Promise<{ id: string; created: boolean }> {
    if (!this.keys.some((k) => verifyEvidenceSignature(k, record))) {
      throw new ProblemException(401, 'EVIDENCE_SIGNATURE_INVALID', 'Evidence signature invalid', 'the record does not match its executor signature');
    }
    return this.db.transaction(async (tx) => {
      const [existing] = await tx.select({ sig: testRuns.executorSignature }).from(testRuns).where(eq(testRuns.id, record.id));
      if (existing) {
        if (existing.sig === record.executorSignature) return { id: record.id, created: false };
        throw problems.conflict('ALREADY_EXISTS', `test run ${record.id} is already recorded with another signature`);
      }
      const [ws] = await tx.select({ taskId: workspaces.taskId, repositoryId: workspaces.repositoryId })
        .from(workspaces).where(eq(workspaces.id, record.workspaceId));
      const [run] = await tx.select({ taskId: agentRuns.taskId, projectId: agentRuns.projectId })
        .from(agentRuns).where(eq(agentRuns.id, record.runId));
      if (!ws || !run || run.taskId !== ws.taskId) {
        throw problems.forbidden('the run is not a run of the workspace\'s task');
      }
      const artifact = (kind: 'stdout' | 'stderr') => {
        const ref = record.artifacts[kind];
        return {
          id: newId(), projectId: run.projectId, runId: record.runId, kind, mediaType: 'text/plain', sizeBytes: ref.sizeBytes,
          sha256: ref.sha256, storagePath: ref.storagePath, redacted: true, // where the executor's store holds it (signed)
        };
      };
      const [stdout, stderr] = [artifact('stdout'), artifact('stderr')];
      await tx.insert(artifacts).values([stdout, stderr]);
      await tx.insert(testRuns).values({
        id: record.id, workspaceId: record.workspaceId, runId: record.runId, headSha: record.headSha, suite: record.suite,
        argv: record.argv, sandboxImage: record.sandboxImage, exitCode: record.exitCode ?? null, durationMs: record.durationMs,
        stdoutArtifactId: stdout.id, stderrArtifactId: stderr.id, executorSignature: record.executorSignature,
        startedAt: new Date(record.startedAt), timedOut: record.timedOut, dirty: record.dirty, scriptsChanged: record.scriptsChanged,
        freshInstall: record.freshInstall,
        record: record as unknown as Record<string, unknown>,
      });
      await this.audit.append(tx, {
        actor: { type: 'service', service: 'executor' }, action: 'evidence.test_run_recorded', projectId: run.projectId,
        subject: { type: 'test_run', id: record.id },
        data: {
          workspaceId: record.workspaceId, runId: record.runId, headSha: record.headSha, suite: record.suite,
          exitCode: record.exitCode, timedOut: record.timedOut, dirty: record.dirty, scriptsChanged: record.scriptsChanged,
          freshInstall: record.freshInstall,
        },
      });
      return { id: record.id, created: true };
    });
  }

  /** M5c (IN-102): a signed scanner run, bound to the workspace's task like a test run, with its report artifact. */
  async recordScannerRun(record: ScannerRunRecord): Promise<{ id: string; created: boolean }> {
    if (!this.keys.some((k) => verifyEvidenceSignature(k, record))) {
      throw new ProblemException(401, 'EVIDENCE_SIGNATURE_INVALID', 'Evidence signature invalid', 'the record does not match its executor signature');
    }
    return this.db.transaction(async (tx) => {
      const [existing] = await tx.select({ sig: scannerRuns.executorSignature }).from(scannerRuns).where(eq(scannerRuns.id, record.id));
      if (existing) {
        if (existing.sig === record.executorSignature) return { id: record.id, created: false };
        throw problems.conflict('ALREADY_EXISTS', `scanner run ${record.id} is already recorded with another signature`);
      }
      const [ws] = await tx.select({ taskId: workspaces.taskId }).from(workspaces).where(eq(workspaces.id, record.workspaceId));
      const [run] = await tx.select({ taskId: agentRuns.taskId, projectId: agentRuns.projectId }).from(agentRuns).where(eq(agentRuns.id, record.runId));
      if (!ws || !run || run.taskId !== ws.taskId) {
        throw problems.forbidden('the run is not a run of the workspace\'s task');
      }
      const ref = record.artifacts.report;
      const reportId = newId();
      await tx.insert(artifacts).values({
        id: reportId, projectId: run.projectId, runId: record.runId, kind: 'scanner_report', mediaType: 'application/json',
        sizeBytes: ref.sizeBytes, sha256: ref.sha256, storagePath: ref.storagePath, redacted: true,
      });
      await tx.insert(scannerRuns).values({
        id: record.id, workspaceId: record.workspaceId, runId: record.runId, headSha: record.headSha, scanner: record.scanner,
        version: record.version, exitCode: record.exitCode ?? null, status: record.status, findings: record.findings,
        reportArtifactId: reportId, durationMs: record.durationMs, executorSignature: record.executorSignature,
        record: record as unknown as Record<string, unknown>, startedAt: new Date(record.startedAt),
      });
      await this.audit.append(tx, {
        actor: { type: 'service', service: 'executor' }, action: 'evidence.scanner_run_recorded', projectId: run.projectId,
        subject: { type: 'scanner_run', id: record.id },
        data: {
          workspaceId: record.workspaceId, runId: record.runId, headSha: record.headSha, scanner: record.scanner, version: record.version,
          status: record.status, findings: record.findings.length,
        },
      });
      return { id: record.id, created: true };
    });
  }
}
