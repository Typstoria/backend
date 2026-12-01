import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsString, Length, Matches, Max, Min, ValidateIf } from 'class-validator';
export class ConnectGithubDto {
  @IsString() @Length(1, 500) code!: string;
  @IsString() @Matches(/^[A-Za-z0-9_-]{43}$/) state!: string;
  @ApiProperty({ example: '12345678', description: 'GitHub installation ID as a decimal string' })
  @IsString()
  @Matches(/^[1-9]\d{0,18}$/)
  installationId!: string;
}
export class GithubStartDto {
  installUrl!: string;
  authorizeUrl!: string;
  state!: string;
  expiresAt!: string;
}
export class GithubConnectionDto {
  configured!: boolean;
  connected!: boolean;
  @ApiProperty({ type: String, nullable: true }) installationId!: string | null;
  @ApiProperty({ type: String, nullable: true }) login!: string | null;
}
export class GithubRepositoryDto {
  id!: string;
  name!: string;
  private!: boolean;
  defaultBranch!: string;
}
export class GithubBranchesDto {
  items!: string[];
  @ApiProperty({ type: Number, nullable: true }) nextPage!: number | null;
}
export class GithubRepositoriesDto {
  items!: GithubRepositoryDto[];
  @ApiProperty({ type: Number, nullable: true }) nextPage!: number | null;
}
export class GithubRepositoriesQueryDto {
  @ApiPropertyOptional({ type: Number, default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10)
  page: number = 1;
}
export class ConfigureBackupDto {
  @IsString() @Matches(/^[1-9]\d{0,18}$/) repositoryId!: string;
  @IsString() @Length(1, 200) branch!: string;
  @ApiPropertyOptional({ type: Boolean, default: false })
  @IsBoolean()
  existingBranch?: boolean = false;
  @IsBoolean() includeContext = false;
  @ApiPropertyOptional({ type: Boolean, default: false })
  @IsBoolean()
  includeAnnotations = false;
  @IsBoolean() acknowledgePublicRepository = false;
  @IsBoolean() enabled = true;
  @ApiPropertyOptional()
  @ValidateIf((_o, v: unknown) => v !== undefined)
  @IsInt()
  @Min(0)
  @Max(2147483647)
  expectedVersion?: number;
}
export class BackupTargetDto {
  projectId!: number;
  repositoryId!: string;
  repositoryName!: string;
  repositoryPrivate!: boolean;
  branch!: string;
  @ApiProperty({ type: String, nullable: true }) directory!: string | null;
  includeContext!: boolean;
  includeAnnotations!: boolean;
  enabled!: boolean;
  version!: number;
  @ApiProperty({ type: String, nullable: true }) lastCommitSha!: string | null;
  lastSyncedRevisionNumber!: number;
}
export class BackupContentsDto {
  revisionId!: number;
  includeContext!: boolean;
  includeAnnotations!: boolean;
  entrypoint!: string;
  files!: string[];
  materials!: string[];
  annotationCount!: number;
  sizeBytes!: number;
}
export class CreateBackupRunDto {
  @ApiPropertyOptional()
  @ValidateIf((_o, v: unknown) => v !== undefined)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  revisionId?: number;
}
export class BackupRunDto {
  id!: number;
  projectId!: number;
  revisionId!: number;
  revisionNumber!: number;
  targetVersion!: number;
  repositoryName!: string;
  branch!: string;
  includeContext!: boolean;
  includeAnnotations!: boolean;
  @ApiProperty({ enum: ['queued', 'running', 'succeeded', 'failed', 'conflict', 'cancelled'] })
  status!: string;
  attempts!: number;
  @ApiProperty({ type: String, nullable: true }) commitSha!: string | null;
  @ApiProperty({ type: String, nullable: true }) errorCode!: string | null;
  @ApiProperty({ type: String, nullable: true }) commitUrl!: string | null;
  createdAt!: string;
  @ApiProperty({ type: String, nullable: true }) finishedAt!: string | null;
}
export class BackupRunListDto {
  items!: BackupRunDto[];
  @ApiProperty({ type: Number, nullable: true }) nextCursor!: number | null;
}
