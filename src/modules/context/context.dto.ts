import { MaterialMetadataDto } from './material-metadata.dto';
import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsString, Length, Max, Min, ValidateIf } from 'class-validator';
import { FileRevisionQueryDto } from '../projects/http/projects.dto';

export class MaterialVersionDto {
  versionId!: number;
  filename!: string;
  sha256!: string;
  sizeBytes!: number;
  mediaType!: string;
  @ApiProperty({ enum: ['pending', 'running', 'ready', 'failed'] }) status!:
    'pending' | 'running' | 'ready' | 'failed';
  @ApiProperty({ type: String, nullable: true }) errorCode!: string | null;
  @ApiProperty({ type: String, nullable: true }) parserFingerprint!: string | null;
  createdAt!: string;
}
export class MaterialChunkDto {
  index!: number;
  text!: string;
  @ApiPropertyOptional() page?: number;
  @ApiPropertyOptional() sheet?: string;
  @ApiPropertyOptional() row?: number;
  @ApiPropertyOptional() line?: number;
}
export class MaterialReadDto extends MaterialVersionDto {
  materialId!: number;
  revisionId!: number;
  name!: string;
  chunks!: MaterialChunkDto[];
  @ApiProperty({ type: Number, nullable: true }) nextOffset!: number | null;
}
export class MaterialListDto {
  revisionId!: number;
  items!: MaterialMetadataDto[];
}
export class ReadMaterialQueryDto extends FileRevisionQueryDto {
  @Type(() => Number) @IsInt() @Min(0) @Max(2000) offset = 0;
  @Type(() => Number) @IsInt() @Min(1) @Max(10) limit = 5;
}
export class SearchMaterialsDto extends FileRevisionQueryDto {
  @Type(() => Number) @IsInt() @Min(1) @Max(50) limit = 20;
  @IsString() @Length(1, 200) query!: string;
  @ApiPropertyOptional({
    description:
      'Continue from this material ID and chunk index (nextCursor). Use offset=0 for a new material.',
  })
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  materialId?: number;
  @Type(() => Number) @IsInt() @Min(0) @Max(2000) offset = 0;
}
export class MaterialSearchMatchDto extends MaterialChunkDto {
  materialId!: number;
  versionId!: number;
  sha256!: string;
  name!: string;
}
export class MaterialSearchCursorDto {
  materialId!: number;
  offset!: number;
}
export class MaterialSearchDto {
  revisionId!: number;
  matches!: MaterialSearchMatchDto[];
  @ApiProperty({ type: MaterialSearchCursorDto, nullable: true })
  nextCursor!: MaterialSearchCursorDto | null;
}

export class CandidateMaterialQueryDto {
  @ApiPropertyOptional()
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  version?: number;
  @Type(() => Number) @IsInt() @Min(0) @Max(2000) offset = 0;
  @Type(() => Number) @IsInt() @Min(1) @Max(10) limit = 5;
}
export class CandidateMaterialReadDto extends OmitType(MaterialReadDto, ['revisionId'] as const) {
  proposalId!: number;
  candidateVersion!: number;
  baseRevisionId!: number;
}
