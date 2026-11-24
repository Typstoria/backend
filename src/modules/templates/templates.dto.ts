import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { entityIdSchema } from '../../common/http/entity-id-schema';
import { CreateProjectDto } from '../projects/http/projects.dto';
export class CreateTemplateDto extends CreateProjectDto {
  @ApiProperty(entityIdSchema) @IsInt() @Min(1) @Max(2147483647) revisionId!: number;
  @IsBoolean() includeContext = false;
  @ApiPropertyOptional({ type: Boolean, default: false })
  @IsBoolean()
  includeAnnotations = false;
  @ApiPropertyOptional()
  @ValidateIf((_o, v: unknown) => v !== undefined)
  @IsString()
  @MaxLength(2000)
  description?: string;
}
export class CopyTemplateDto {
  @ApiPropertyOptional()
  @ValidateIf((_o, v: unknown) => v !== undefined)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 200)
  @Matches(/^\P{Cc}+$/u)
  title?: string;
}
export class TemplateDto {
  @ApiProperty(entityIdSchema) id!: number;
  title!: string;
  description!: string;
  includeContext!: boolean;
  sizeBytes!: number;
  createdAt!: string;
}
export class TemplateListDto {
  items!: TemplateDto[];
  @ApiProperty({ ...entityIdSchema, nullable: true }) nextCursor!: number | null;
}
export class SystemTemplateDto {
  key!: string;
  title!: string;
  description!: string;
}
export class TemplateFileDto {
  path!: string;
  contentKind!: 'text' | 'binary';
  mediaType!: string;
  sizeBytes!: number;
  sha256!: string;
}
export class TemplateMaterialDto {
  index!: number;
  name!: string;
  filename!: string;
  mediaType!: string;
  sizeBytes!: number;
  sha256!: string;
}
export class TemplatePreviewDto {
  directories!: string[];
  title!: string;
  description!: string;
  includeContext!: boolean;
  entrypoint!: string;
  contextText!: string;
  annotationCount!: number;
  files!: TemplateFileDto[];
  materials!: TemplateMaterialDto[];
}
export class TemplatePathDto {
  @IsString() @Length(1, 1024) path!: string;
}
export class CreateTemplateShareDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 90, default: 7 })
  @IsInt()
  @Min(1)
  @Max(90)
  expiresInDays = 7;
}
export class TemplateShareDto {
  @ApiProperty(entityIdSchema) id!: number;
  expiresAt!: string;
  createdAt!: string;
  @ApiProperty({ type: String, nullable: true }) revokedAt!: string | null;
}
export class CreatedTemplateShareDto extends TemplateShareDto {
  token!: string;
  shareUrl!: string;
}
export class TemplateShareListDto {
  items!: TemplateShareDto[];
  @ApiProperty({ ...entityIdSchema, nullable: true }) nextCursor!: number | null;
}
