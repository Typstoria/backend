import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, Max, Min } from 'class-validator';
import { entityIdSchema } from '../../../common/http/entity-id-schema';
import type { CompileErrorCode, CompileStatus } from '../domain/compilation';

export class CreateCompilationDto {
  @ApiProperty(entityIdSchema)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  revisionId!: number;
}

export class DiagnosticPositionDto {
  line!: number;
  character!: number;
}
export class DiagnosticRangeDto {
  start!: DiagnosticPositionDto;
  end!: DiagnosticPositionDto;
}
export class CompileDiagnosticDto {
  @ApiProperty({ ...entityIdSchema, nullable: true }) fileId!: number | null;
  @ApiProperty({ type: String, nullable: true, example: 'main.typ' }) path!: string | null;
  severity!: 'error' | 'warning';
  @ApiProperty({ example: 'unclosed delimiter' }) message!: string;
  /** Zero-based UTF-16 point. start=end because CLI does not provide an end span; null for unknown source locations. */
  @ApiProperty({ nullable: true, type: DiagnosticRangeDto }) range!: DiagnosticRangeDto | null;
}

export class CompilationDto {
  @ApiProperty({ type: String, required: false }) editorSessionId?: string;
  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'integer' } })
  documentVersions?: Record<string, number> | null;
  @ApiProperty(entityIdSchema) id!: number;
  @ApiProperty(entityIdSchema) projectId!: number;
  @ApiProperty({
    ...entityIdSchema,
    nullable: true,
    description: 'Accepted revision ID; null for proposal previews.',
  })
  revisionId!: number | null;
  @ApiProperty({ ...entityIdSchema, nullable: true }) proposalId!: number | null;
  @ApiProperty({ type: 'integer', nullable: true, minimum: 1 }) candidateVersion!: number | null;
  @ApiProperty({ ...entityIdSchema, nullable: true }) candidateSnapshotId!: number | null;
  @ApiProperty({ enum: ['queued', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled'] })
  status!: CompileStatus;
  @ApiProperty({ type: String, nullable: true }) errorCode!: CompileErrorCode | null;
  @ApiProperty({ example: 'a'.repeat(64) }) inputManifestHash!: string;
  @ApiProperty({ type: String, nullable: true, example: 'b'.repeat(64) }) compilerFingerprint!:
    string | null;
  isCurrent!: boolean;
  artifactAvailable!: boolean;
  @ApiProperty({ format: 'date-time', nullable: true, type: String }) artifactExpiresAt!:
    string | null;
  diagnostics!: CompileDiagnosticDto[];
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time', nullable: true, type: String }) startedAt!: string | null;
  @ApiProperty({ format: 'date-time', nullable: true, type: String }) finishedAt!: string | null;
}

export class WorkspaceCompilationDto {
  @ApiProperty({ type: CompilationDto, nullable: true })
  job!: CompilationDto | null;

  @ApiProperty({ type: 'integer', minimum: 1, nullable: true })
  revisionNumber!: number | null;
}
