import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsString, Length, Matches, ValidateIf } from 'class-validator';
import { FileRevisionQueryDto } from '../projects/http/projects.dto';
export class ImportProjectDto {
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 200)
  @Matches(/^\P{Cc}+$/u)
  title!: string;
  @ApiPropertyOptional()
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @IsString()
  @Length(1, 1024)
  entrypoint?: string;
}
export class ExportProjectDto extends FileRevisionQueryDto {
  @ApiProperty({ enum: ['document', 'project'], required: false, default: 'document' })
  @IsIn(['document', 'project'])
  profile: 'document' | 'project' = 'document';
}
