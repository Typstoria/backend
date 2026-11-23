import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsObject,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { entityIdSchema } from '../../common/http/entity-id-schema';

export class TextAnchorDto {
  @ApiProperty(entityIdSchema) @IsInt() @Min(1) @Max(2147483647) fileId!: number;
  /** Zero-based UTF-16 offset into the full file text. */
  @ApiProperty({ type: 'integer', minimum: 0 }) @IsInt() @Min(0) @Max(1048576) start!: number;
  /** Exclusive UTF-16 offset. Must match quote exactly. */
  @ApiProperty({ type: 'integer', minimum: 1 }) @IsInt() @Min(1) @Max(1048576) end!: number;
  @IsString() @Length(1, 2000) quote!: string;
  @IsString() @MaxLength(80) prefix: string = '';
  @IsString() @MaxLength(80) suffix: string = '';
}
export class CreateAnnotationDto {
  @ApiProperty(entityIdSchema) @IsInt() @Min(1) @Max(2147483647) revisionId!: number;
  @IsObject() @ValidateNested() @Type(() => TextAnchorDto) anchor!: TextAnchorDto;
  @IsString() @Length(1, 5000) body!: string;
}
export class UpdateAnnotationDto {
  @IsInt() @Min(1) @Max(2147483647) expectedAnnotationVersion!: number;
  @ApiPropertyOptional()
  @ValidateIf((_o, v: unknown) => v !== undefined)
  @IsString()
  @Length(1, 5000)
  body?: string;
  @ApiPropertyOptional({ enum: ['active', 'resolved'] })
  @ValidateIf((_o, v: unknown) => v !== undefined)
  @IsIn(['active', 'resolved'])
  status?: 'active' | 'resolved';
  @ApiPropertyOptional({ type: TextAnchorDto })
  @ValidateIf((_o, v: unknown) => v !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => TextAnchorDto)
  anchor?: TextAnchorDto;
  @ApiPropertyOptional(entityIdSchema)
  @ValidateIf((_o, v: unknown) => v !== undefined)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  revisionId?: number;
}
export class AnnotationPositionDto {
  @ApiProperty({ enum: ['attached', 'outdated', 'orphaned'] }) state!:
    'attached' | 'outdated' | 'orphaned';
  @ApiProperty({ type: Number, nullable: true }) start!: number | null;
  @ApiProperty({ type: Number, nullable: true }) end!: number | null;
}
export class AnnotationDto {
  @ApiProperty(entityIdSchema) id!: number;
  @ApiProperty(entityIdSchema) projectId!: number;
  @ApiProperty(entityIdSchema) revisionId!: number;
  @ApiProperty(entityIdSchema) fileId!: number;
  @ApiProperty(entityIdSchema) viewedRevisionId!: number;
  @ApiProperty({ type: TextAnchorDto }) anchor!: TextAnchorDto;
  body!: string;
  status!: 'active' | 'resolved';
  version!: number;
  creatorId!: number;
  channel!: 'web' | 'mcp';
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  position!: AnnotationPositionDto;
}
export class AnnotationListDto {
  items!: AnnotationDto[];
  @ApiProperty({ ...entityIdSchema, nullable: true }) nextCursor!: number | null;
}
